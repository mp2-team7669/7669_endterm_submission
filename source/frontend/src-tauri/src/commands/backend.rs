//! Routes wallet operations locally and calls Node for transaction and network operations.
//!
//! The Node process is started on first use and talks over stdin/stdout, one JSON object per line.
//! There is no network listener. Wallet credentials stay on the Rust path.
//!
//! Node can also push events: a line with no `id` and an `event` name. Only names in
//! FORWARDED_EVENTS reach the window, as the Tauri event `backend://<name>` with the line's `data`;
//! every other line without a matching id is dropped, as before. A reply (a line with an `id`) may
//! also carry `events`: notification events, which go to the notification manager, never the window.
//!
//! A package (goal 261201-linux-ship) ships the bridge bundled (`<resources>/bridge/bridge.mjs`, built by
//! `scripts/build-phone-bridge.mjs --desktop`) and its own Node, `paws-node`, next to the app binary: that pair runs
//! when present.
//! Dev setup otherwise: the backend folder is found next to this crate (`../../backend`), or via
//! `PAWS_BACKEND_DIR`. `node` must be on PATH and the backend's deps installed (pnpm install).
//!
//! Two entry points, never mixed:
//!   backend_call   the webview's generic command. Refuses every `internal.*` method. The manual
//!                  send steps go through the scheduler's lanes (owner mode, priority 0).
//!   call_internal  Rust only (the scheduler and schedule commands): `internal.*` methods, which
//!                  use public transaction data and signed bytes.

use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
#[cfg(not(target_os = "android"))]
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock, mpsc};
use std::time::Duration;

use serde_json::Value;
use tauri::{AppHandle, Emitter};

use crate::error::AppError;
use crate::notifications::{Job, NotificationEvent, NotificationManager, observe};
use crate::scheduler::Scheduler;
use crate::storage::Storage;

/// Methods only native code may call. The webview gets an error for these.
pub const INTERNAL_PREFIX: &str = "internal.";

/// Events Node may push to the window (backend/server/bridge.ts). Anything else is dropped.
pub const FORWARDED_EVENTS: &[&str] = &[
    "price",
    "model-download",
    "llm-fallback",
    "llm-connection",
    "llm-renew",
    "zkapi-escape-offer",
];

/// The Tauri event name and payload for a pushed line, if it is one we forward.
/// A line with an `id` is a reply, never an event.
fn forwarded_event(line: &Value) -> Option<(String, Value)> {
    if line.get("id").is_some() {
        return None;
    }
    let name = line.get("event")?.as_str()?;
    if !FORWARDED_EVENTS.contains(&name) {
        return None;
    }
    Some((
        format!("backend://{name}"),
        line.get("data").cloned().unwrap_or(Value::Null),
    ))
}

type Pending = Arc<Mutex<HashMap<u64, mpsc::Sender<String>>>>;

struct Process {
    stdin: Mutex<Box<dyn Write + Send>>,
    pending: Pending,
    alive: Arc<AtomicBool>,
}

#[derive(Default)]
pub struct Backend {
    process: Mutex<Option<Arc<Process>>>,
    next_id: AtomicU64,
    pub(crate) network: super::network::WalletNetwork,
    /// Set once at startup; pushed events are dropped until then.
    app: OnceLock<AppHandle>,
    /// Where the `events` on bridge replies go (the notification manager's queue).
    events: Arc<Mutex<Option<mpsc::Sender<Job>>>>,
    /// Whether this Node process holds the open profile's saved API keys (`sync_api_keys`).
    keys_synced: AtomicBool,
    /// Held while saved keys go to Node and while Settings saves one, so a sync that read the profile before a save
    /// can't hand Node the old (empty) key after it.
    keys_lock: tokio::sync::Mutex<()>,
}

/// The `events` list a bridge reply line carries, if any (notification events from Node).
pub(crate) fn reply_events(reply: &Value) -> Option<Vec<Value>> {
    let events = reply.get("events")?.as_array()?;
    (!events.is_empty()).then(|| events.iter().take(20).cloned().collect())
}

/// SG-15: a request's JSON holds the PIN while it is handled; its secret strings are wiped when the
/// request ends, on every path (copies taken from it are `Zeroizing`).
struct Wiped(Value);

impl std::ops::Deref for Wiped {
    type Target = Value;
    fn deref(&self) -> &Value {
        &self.0
    }
}

impl std::ops::DerefMut for Wiped {
    fn deref_mut(&mut self) -> &mut Value {
        &mut self.0
    }
}

impl Drop for Wiped {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        if let Some(fields) = self.0.as_object_mut() {
            for key in ["pin", "passphrase", "password", "key"] {
                if let Some(Value::String(text)) = fields.get_mut(key) {
                    text.zeroize();
                }
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn bundled_macos_backend() -> Option<(PathBuf, PathBuf)> {
    let exe = std::env::current_exe().ok()?;
    let bin = exe.parent()?;
    let node = bin.join("paws-node");
    let backend = bin.join("../Resources/bridge/backend");
    (node.is_file() && backend.join("server/bridge.ts").is_file()).then_some((node, backend))
}

pub(crate) fn backend_dir() -> PathBuf {
    #[cfg(target_os = "macos")]
    if let Some((_, backend)) = bundled_macos_backend() {
        return backend;
    }
    std::env::var_os("PAWS_BACKEND_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../backend"))
}

fn internal(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}

impl Backend {
    /// Lets pushed events reach the window. Called once from setup.
    pub fn set_app(&self, app: AppHandle) {
        let _ = self.app.set(app);
    }

    /// Connects bridge reply events to the notification manager (called once at startup).
    pub fn set_event_sink(&self, sink: mpsc::Sender<Job>) {
        if let Ok(mut slot) = self.events.lock() {
            *slot = Some(sink);
        }
    }

    /// Whether Node is running now (calling it otherwise would start it).
    pub(crate) fn running(&self) -> bool {
        self.process.lock().is_ok_and(|slot| {
            slot.as_ref()
                .is_some_and(|p| p.alive.load(Ordering::SeqCst))
        })
    }

    fn process(&self) -> Result<Arc<Process>, AppError> {
        let mut slot = self.process.lock().map_err(internal)?;
        if let Some(p) = slot.as_ref()
            && p.alive.load(Ordering::SeqCst)
        {
            return Ok(p.clone());
        }

        let (stdin, stdout, on_exit) = self.start_node()?;
        // A new Node process starts without the saved API keys.
        self.keys_synced.store(false, Ordering::SeqCst);

        let pending: Pending = Arc::default();
        let alive = Arc::new(AtomicBool::new(true));
        {
            let pending = pending.clone();
            let alive = alive.clone();
            let app = self.app.get().cloned();
            let events = self.events.clone();
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    let Ok(value) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    // A pushed event (no id), e.g. live prices: straight to the window.
                    if let Some((name, data)) = forwarded_event(&value) {
                        if let Some(app) = &app {
                            let _ = app.emit(&name, data);
                        }
                        continue;
                    }
                    let id = value.get("id").and_then(Value::as_u64);
                    let found = reply_events(&value);
                    if let Some(tx) = id.and_then(|id| pending.lock().ok()?.remove(&id)) {
                        let _ = tx.send(line);
                    }
                    // Notification events go to the manager's queue; never blocks this reader.
                    if let (Some(found), Ok(sink)) = (found, events.lock())
                        && let Some(sink) = sink.as_ref()
                    {
                        let _ = sink.send(Job::NodeEvents(found));
                    }
                }
                // Process ended: fail everything still waiting; the next call restarts it
                alive.store(false, Ordering::SeqCst);
                if let Ok(mut p) = pending.lock() {
                    p.clear();
                }
                on_exit();
            });
        }

        let p = Arc::new(Process {
            stdin: Mutex::new(stdin),
            pending,
            alive,
        });
        *slot = Some(p.clone());
        Ok(p)
    }

    /// Starts Node: a child process on desktop, nodejs-mobile in this process on Android (no `node` to spawn).
    /// Returns its request writer, its reply reader, and what to run once replies end.
    #[cfg(not(target_os = "android"))]
    #[allow(clippy::type_complexity)]
    fn start_node(
        &self,
    ) -> Result<
        (
            Box<dyn Write + Send>,
            Box<dyn Read + Send>,
            Box<dyn FnOnce() + Send>,
        ),
        AppError,
    > {
        let mut cmd = match self.bundled_bridge() {
            // laid out like a checkout: config and models are found from PAWS_REPO_ROOT (cli/paws/context.ts)
            Some((node, dir)) => {
                let mut c = Command::new(node);
                c.arg("bridge.mjs")
                    .current_dir(&dir)
                    .env("PAWS_REPO_ROOT", &dir)
                    .env("PAWS_MODELS_DIR", dir.join("models"));
                c
            }
            None => {
                let mut c = Command::new("node");
                c.args(["--import", "tsx", "server/bridge.ts"])
                    .current_dir(backend_dir());
                c
            }
        };
        #[cfg(target_os = "macos")]
        if let Some((node, backend)) = bundled_macos_backend() {
            use tauri::Manager;
            let app = self.app.get().ok_or_else(|| internal("the app is not ready"))?;
            let models = app.path().app_data_dir().map_err(internal)?.join("local-models");
            cmd = Command::new(node);
            cmd.args(["--import", "tsx", "server/bridge.ts"])
                .current_dir(backend)
                .env_remove("NODE_PATH")
                .env_remove("NODE_OPTIONS")
                .env("PAWS_LOCAL_MODELS_DIR", models);
        }
        cmd.env("PAWS_BROKER_MANAGED", "1")
            .env(
                "PAWS_BROKER_DEV",
                if cfg!(debug_assertions) { "1" } else { "0" },
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }
        let mut child = cmd.spawn().map_err(|e| {
            AppError::Backend(format!(
                "could not start the Node backend (is node on PATH?): {e}"
            ))
        })?;
        let stdin = child.stdin.take().ok_or_else(|| internal("no stdin"))?;
        let stdout = child.stdout.take().ok_or_else(|| internal("no stdout"))?;
        Ok((
            Box::new(stdin),
            Box::new(stdout),
            Box::new(move || {
                let _ = child.wait();
            }),
        ))
    }

    /// The bridge a package ships, and the `paws-node` beside the app binary that runs it; None in a dev build.
    #[cfg(not(target_os = "android"))]
    fn bundled_bridge(&self) -> Option<(PathBuf, PathBuf)> {
        use tauri::Manager;
        let dir = self.app.get()?.path().resource_dir().ok()?.join("bridge");
        let exe = if cfg!(windows) {
            "paws-node.exe"
        } else {
            "paws-node"
        };
        let node = std::env::current_exe().ok()?.parent()?.join(exe);
        (dir.join("bridge.mjs").is_file() && node.is_file()).then_some((node, dir))
    }

    #[cfg(target_os = "android")]
    #[allow(clippy::type_complexity)]
    fn start_node(
        &self,
    ) -> Result<
        (
            Box<dyn Write + Send>,
            Box<dyn Read + Send>,
            Box<dyn FnOnce() + Send>,
        ),
        AppError,
    > {
        let app = self
            .app
            .get()
            .ok_or_else(|| internal("the app is not ready"))?;
        let (requests, replies) = crate::embedded_node::start(app).map_err(AppError::Backend)?;
        Ok((Box::new(requests), Box::new(replies), Box::new(|| {})))
    }

    /// Writes one request and returns the channel its reply arrives on.
    fn send(
        &self,
        method: &str,
        params: Value,
    ) -> Result<(u64, Arc<Process>, mpsc::Receiver<String>), AppError> {
        let process = self.process()?;
        let id = self.next_id.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = mpsc::channel();
        process.pending.lock().map_err(internal)?.insert(id, tx);
        let line = serde_json::json!({ "id": id, "method": method, "params": params }).to_string();
        {
            let mut stdin = process.stdin.lock().map_err(internal)?;
            if let Err(e) = writeln!(stdin, "{line}").and_then(|_| stdin.flush()) {
                process.alive.store(false, Ordering::SeqCst);
                return Err(AppError::Backend(format!("the Node backend stopped: {e}")));
            }
        }
        Ok((id, process, rx))
    }

    fn parse_reply(reply: &str) -> Result<Value, AppError> {
        let reply: Value = serde_json::from_str(reply).map_err(internal)?;
        if reply.get("ok").and_then(Value::as_bool) == Some(true) {
            Ok(reply.get("result").cloned().unwrap_or(Value::Null))
        } else {
            let msg = reply
                .get("error")
                .and_then(Value::as_str)
                .unwrap_or("unknown error");
            Err(AppError::Backend(msg.to_string()))
        }
    }

    /// The open profile changed (unlock, lock): its API keys go to Node again before the next model call.
    pub(crate) fn forget_api_keys(&self) {
        self.keys_synced.store(false, Ordering::SeqCst);
    }

    /// Gives Node the open profile's saved API keys (an absent one is cleared), once per Node process and profile.
    /// Locked local data leaves Node as it is; the next model call after unlock tries again.
    async fn sync_api_keys(&self, storage: &Storage) -> Result<(), AppError> {
        if self.keys_synced.load(Ordering::SeqCst) {
            return Ok(());
        }
        let _keys = self.keys_lock.lock().await;
        // Settings opens with several status calls at once: only the first one to get here sends the keys.
        if self.keys_synced.load(Ordering::SeqCst) {
            return Ok(());
        }
        let Ok(saved) = storage.api_keys().await else {
            return Ok(());
        };
        for (kind, method) in crate::storage::api_keys::KINDS {
            let value = saved
                .iter()
                .find(|(k, _)| k == kind)
                .map_or("", |(_, v)| v.as_str());
            // One key Node can't take (a sidecar older than the app, without that setter) must not stop every model
            // call and status check: that key stays unset in Node, and the error says which.
            if let Err(e) = self
                .call(method, crate::storage::api_keys::setter_params(kind, value))
                .await
            {
                eprintln!("[paws] the saved {kind} key could not be given to Node: {e}");
            }
        }
        self.keys_synced.store(true, Ordering::SeqCst);
        Ok(())
    }

    /// Async call for any non-internal method (the webview path).
    pub async fn call(&self, method: &str, params: Value) -> Result<Value, AppError> {
        if method.starts_with(INTERNAL_PREFIX) {
            return Err(AppError::Backend(
                "This backend method is not available to the app UI.".into(),
            ));
        }
        let (route, params) = match method {
            "network.read" => (
                "internal.network.read",
                super::network::broker_read(&params)?,
            ),
            "network.resolveEns" => ("internal.network.resolveEns", params),
            _ => (method, params),
        };
        let (_, _, rx) = self.send(route, params)?;
        let reply = tauri::async_runtime::spawn_blocking(move || rx.recv())
            .await
            .map_err(internal)?
            .map_err(|_| AppError::Backend("the Node backend stopped; try again".into()))?;
        Self::parse_reply(&reply)
    }

    /// Blocking call for native code only: `internal.*` methods. Times out after `timeout`
    /// (the outcome is then unknown to the caller, which must treat it that way).
    pub fn call_internal(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, AppError> {
        if !method.starts_with(INTERNAL_PREFIX) {
            return Err(AppError::Internal(
                "call_internal only runs internal.* methods".into(),
            ));
        }
        let (id, process, rx) = self.send(method, params)?;
        match rx.recv_timeout(timeout) {
            Ok(reply) => Self::parse_reply(&reply),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                if let Ok(mut pending) = process.pending.lock() {
                    pending.remove(&id);
                }
                Err(AppError::Backend(
                    "the Node backend did not answer in time".into(),
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(AppError::Backend(
                "the Node backend stopped; try again".into(),
            )),
        }
    }
}

/// The webview may turn the emergency stop on, never off (SG-08): a script there could otherwise lift it. It lives in
/// the sidecar's memory, so restarting the app lifts it.
fn stop_only(method: &str, params: &Value) -> Result<(), AppError> {
    if method == "setPaused" && params.get("paused") != Some(&Value::Bool(true)) {
        return Err(AppError::Backend(
            "The emergency stop can't be lifted from the app window. Restart PAWS to lift it."
                .into(),
        ));
    }
    Ok(())
}

/// Calls `method` on the Node backend. `params` and the result are JSON text.
/// `internal.*` methods are refused: they are reserved for native code.
#[tauri::command]
#[specta::specta]
pub async fn backend_call(
    state: tauri::State<'_, Backend>,
    scheduler: tauri::State<'_, Scheduler>,
    storage: tauri::State<'_, Storage>,
    notifications: tauri::State<'_, NotificationManager>,
    documents: tauri::State<'_, super::documents::Documents>,
    method: String,
    params: String,
) -> Result<String, AppError> {
    if !method.starts_with("wallet.") && !super::network::public_method(&method) {
        // A real, detectable event: the UI tried to reach a native-only operation.
        notifications.submit(Job::Event(Box::new(refused_internal_event(
            &method,
            crate::scheduler::now_ms(),
        ))));
        return Err(AppError::Backend(
            "This backend method is not available to the app UI.".into(),
        ));
    }
    let params = zeroize::Zeroizing::new(params);
    let mut params = Wiped(serde_json::from_str(&params).map_err(internal)?);
    stop_only(&method, &params)?;
    if method == "message.sign" {
        return Ok(
            crate::commands::signing::sign_message(&state, &storage, &mut params)
                .await?
                .to_string(),
        );
    }
    if method.starts_with("wallet.")
        && !matches!(method.as_str(), "wallet.mainStatus" | "wallet.agentStatus")
    {
        // manage takes its secrets out of the value itself, and zeroizes them
        let result =
            crate::commands::wallet::manage(&storage, method.clone(), std::mem::take(&mut *params))
                .await?;
        if result.get("accounts").is_some() {
            let observed = observe(&method, &Value::Null, &result);
            if !observed.is_empty() {
                notifications.submit(Job::Observe(observed));
            }
        }
        return Ok(result.to_string());
    }
    // A payment drafted from an attached invoice goes only to that invoice's payee (spec document-attachments
    // §2.2.10): checked here, in Rust, against the record kept since documents_take; Node never sees `document`.
    let doc_payment = super::documents::Documents::take_payment(&mut params)?;
    if let Some((session, key)) = &doc_payment {
        match method.as_str() {
            "send.prepare" => {
                let to = params
                    .get("to")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned();
                documents.check_recipient(&state, session, key, &to).await?;
            }
            "send.sign" => {
                let id = params.get("id").and_then(Value::as_str).unwrap_or_default();
                if !documents.prepared_with(id, key) {
                    return Err(AppError::Backend("doc.payee_mismatch".into()));
                }
            }
            _ => return Err(AppError::Backend("doc.payee_mismatch".into())),
        }
    }
    if method == "send.prepare" {
        crate::commands::wallet::check_sender_or_agent(&storage, &params).await?;
        let field = |k: &str| {
            params
                .get(k)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_owned()
        };
        crate::commands::wallet::check_recipient(&storage, &field("wallet"), &field("to")).await?;
    }
    state.network.authorize(&storage, &method, &params).await?;
    if method == "llm.complete" || method == "llm.prepare" {
        // Pays the node route's next connection with a zkAPI proof when this profile has a usable note; llm.prepare
        // comes at unlock and while the user types, so the connection opens before the message is sent, and with
        // `renew` when Node says the open one is near its age limit (Node decides whether it is due).
        let renew =
            method == "llm.prepare" && params.get("renew").and_then(Value::as_bool) == Some(true);
        super::zkapi::before_llm(&state, &storage, renew).await;
    }
    let mut result = match method.as_str() {
        "send.prepare" | "send.sign" | "send.broadcast" => {
            scheduler
                .manual_send(&state, &storage, &method, params.clone())
                .await?
        }
        // Rust signs swap steps in commands/signing.rs.
        "swap.prepare" => {
            match crate::commands::batch::prepare_swap(&state, &storage, &params).await? {
                Some(atomic) => atomic,
                None => {
                    crate::commands::wallet::check_sender_or_agent(&storage, &params).await?;
                    state.call(&method, params.clone()).await?
                }
            }
        }
        "swap.atomicStatus" => {
            crate::commands::batch::atomic_status(&state, &storage, &params).await?
        }
        "swap.sign" => crate::commands::signing::sign_swap_step(&state, &storage, &params).await?,
        // Batch payments: Rust resolves every recipient and signs (commands/batch.rs).
        "batch.prepare" => crate::commands::batch::prepare_app(&state, &storage, &params).await?,
        "batch.revoke" => crate::commands::batch::revoke_app(&state, &storage, &params).await?,
        // Stealth addresses (commands/stealth.rs); a stealth payment is batch.prepare with `stealth`.
        "stealth.meta" => crate::commands::stealth::meta(&state, &storage, &params).await?,
        // The zkAPI note's transactions (commands/zkapi.rs): checked and signed in Rust after the PIN.
        "zkapi.status" => {
            let status = crate::commands::zkapi::status(&storage).await?;
            if let Some(ready) =
                crate::commands::zkapi::payout_ready(&status, crate::scheduler::now_ms())
            {
                notifications.submit(Job::Event(Box::new(ready)));
            }
            status
        }
        "zkapi.deposit" => crate::commands::zkapi::deposit(&state, &storage, &params).await?,
        "zkapi.close" => crate::commands::zkapi::close(&state, &storage, &params).await?,
        "zkapi.escape" => crate::commands::zkapi::escape(&state, &storage, &params).await?,
        "zkapi.finishEscape" => {
            crate::commands::zkapi::finish_escape(&state, &storage, &params).await?
        }
        "stealth.register" => crate::commands::stealth::register(&state, &storage, &params).await?,
        "stealth.lookup" => crate::commands::stealth::lookup(&state, &storage, &params).await?,
        "stealth.scan" => crate::commands::stealth::scan(&state, &storage, &params).await?,
        "stealth.list" => crate::commands::stealth::list(&*state, &storage, &params).await?,
        "stealth.sweep" => {
            crate::commands::stealth::sweep_found(&*state, &storage, &params).await?
        }
        // Lane B, the agent's own transaction (commands/batch.rs); then batch.sign, batch.broadcast.
        "grants.revoke" | "grants.freeze" | "grants.gasFloat" => {
            let text = |k: &str| params.get(k).and_then(Value::as_str).unwrap_or_default();
            if method == "grants.gasFloat" {
                crate::commands::batch::prepare_gas_float(&state, &storage, text("wallet")).await?
            } else if method == "grants.revoke" {
                crate::commands::batch::prepare_grant_revocation(
                    &state,
                    &storage,
                    text("wallet"),
                    text("schedule"),
                )
                .await?
            } else {
                crate::commands::batch::prepare_freeze(&state, &storage, text("wallet")).await?
            }
        }
        "wallet.mainStatus" => {
            let wallet = params
                .get("wallet")
                .and_then(Value::as_str)
                .unwrap_or_default();
            crate::commands::wallet::main_status(&state, &storage, wallet).await?
        }
        "wallet.agentStatus" => {
            let wallet = params
                .get("wallet")
                .and_then(Value::as_str)
                .unwrap_or_default();
            crate::commands::wallet::agent_status(&state, &storage, wallet).await?
        }
        "batch.sign" => {
            let text = |k: &str| {
                params
                    .get(k)
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_owned()
            };
            let pin = zeroize::Zeroizing::new(text("pin"));
            crate::commands::batch::sign(
                &state,
                &storage,
                &text("wallet"),
                &text("id"),
                &text("digest"),
                pin,
            )
            .await?
        }
        #[cfg(target_os = "android")]
        "voice.transcribe" => {
            match crate::whisper::transcribe_wav(state.app.get(), &params).await? {
                None => crate::whisper::empty_refusal(),
                Some(text) => {
                    state
                        .call(
                            "voice.review",
                            serde_json::json!({ "text": text, "language": "en" }),
                        )
                        .await?
                }
            }
        }
        // A key from Settings is saved in the encrypted profile first, so it survives a restart, then given to Node.
        m if crate::storage::api_keys::kind_of(m).is_some() => {
            let kind = crate::storage::api_keys::kind_of(m).unwrap_or_default();
            let value = crate::storage::api_keys::stored_value(kind, &params)
                .map_err(|e| AppError::Backend(e.into()))?;
            let _keys = state.keys_lock.lock().await;
            storage
                .api_key_set(kind, &value)
                .await
                .map_err(|_| AppError::Backend("Unlock your local data to save a key.".into()))?;
            state
                .call(
                    &method,
                    crate::storage::api_keys::setter_params(kind, &value),
                )
                .await?
        }
        // The saved keys reach Node before any model call or web search (the search key lives only there).
        m if m.starts_with("llm.") || m == "web.search" => {
            state.sync_api_keys(&storage).await?;
            state.call(&method, params.clone()).await?
        }
        _ => state.call(&method, params.clone()).await?,
    };
    if let (Some((_, key)), "send.prepare") = (&doc_payment, method.as_str())
        && let Some(id) = result.get("id").and_then(Value::as_str)
    {
        documents.remember_prepared(id, key);
    }
    if matches!(
        method.as_str(),
        "send.sign" | "swap.sign" | "batch.sign" | "stealth.sweep" | "stealth.register"
    ) {
        state.network.record_signed(&storage, &result).await;
    }
    state.network.annotate(&method, &mut result);
    // Public facts for lifecycle notifications (hashes, amounts, addresses). Never request secrets.
    let observed = observe(&method, &params, &result);
    if !observed.is_empty() {
        notifications.submit(Job::Observe(observed));
    }
    Ok(result.to_string())
}

/// One record per minute at most, whatever the method name (which is not echoed).
pub(crate) fn refused_internal_event(method: &str, now: i64) -> NotificationEvent {
    let _ = method;
    NotificationEvent::new(
        "security.unauthorized_access",
        format!("security:internal_method:{}", now / 60_000),
        now,
    )
    .variant("internal_method")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_webview_turns_the_emergency_stop_on_never_off() {
        assert!(stop_only("setPaused", &serde_json::json!({"paused": true})).is_ok());
        for p in [
            serde_json::json!({"paused": false}),
            serde_json::json!({}),
            serde_json::json!({"paused": "true"}),
        ] {
            assert!(stop_only("setPaused", &p).is_err(), "lifted with {p}");
        }
        assert!(stop_only("pause.status", &serde_json::json!({})).is_ok());
    }

    #[test]
    fn internal_methods_are_refused_on_the_webview_path_and_required_on_the_native_path() {
        let backend = Backend::default();
        // Neither call reaches Node: both are refused before a process is started.
        let refused =
            tauri::async_runtime::block_on(backend.call("internal.schedule.sign", Value::Null));
        assert!(matches!(refused, Err(AppError::Backend(m)) if m.contains("not available")));
        let wrong = backend.call_internal("send.sign", Value::Null, Duration::from_millis(1));
        assert!(matches!(wrong, Err(AppError::Internal(_))));
        assert!(
            backend.process.lock().unwrap().is_none(),
            "no Node process was started"
        );
    }

    #[test]
    fn only_allowlisted_events_without_an_id_are_forwarded() {
        let price = serde_json::json!({ "event": "price", "data": { "prices": [] } });
        assert_eq!(
            forwarded_event(&price),
            Some((
                "backend://price".to_string(),
                serde_json::json!({ "prices": [] })
            ))
        );
        // The connection progress carries its state only
        let connection =
            serde_json::json!({ "event": "llm-connection", "data": { "state": "opening" } });
        assert_eq!(
            forwarded_event(&connection),
            Some((
                "backend://llm-connection".to_string(),
                serde_json::json!({ "state": "opening" })
            ))
        );
        // The escape offer carries its reason only; the escape itself needs the PIN (commands/zkapi.rs)
        let offer =
            serde_json::json!({ "event": "zkapi-escape-offer", "data": { "reason": "withheld" } });
        assert_eq!(
            forwarded_event(&offer),
            Some((
                "backend://zkapi-escape-offer".to_string(),
                serde_json::json!({ "reason": "withheld" })
            ))
        );
        // A reply is never an event, even with an event field
        assert_eq!(
            forwarded_event(&serde_json::json!({ "id": 1, "event": "price", "ok": true })),
            None
        );
        // Unknown or malformed event names are dropped
        assert_eq!(
            forwarded_event(&serde_json::json!({ "event": "wallet.unlocked", "data": {} })),
            None
        );
        assert_eq!(forwarded_event(&serde_json::json!({ "event": 7 })), None);
        assert_eq!(forwarded_event(&serde_json::json!({ "ok": true })), None);
        // A pushed price line carries no notification events
        assert_eq!(reply_events(&price), None);
    }

    #[test]
    fn reply_events_reach_the_manager_and_refused_internal_calls_are_recorded_once_a_minute() {
        use crate::notifications::{Producer, normalize};
        assert_eq!(
            reply_events(&serde_json::json!({ "id": 1, "ok": true, "result": null })),
            None
        );
        assert_eq!(
            reply_events(&serde_json::json!({ "id": 1, "ok": true, "events": [] })),
            None
        );
        let events = reply_events(&serde_json::json!({ "id": 1, "ok": false, "error": "x",
            "events": [{ "type": "swap.insufficient_balance", "eventId": "insufficient:swap:a" }] })).unwrap();
        assert_eq!(events.len(), 1, "error replies carry their events too");

        let t = 1_800_000_000_000;
        let n = normalize(
            &refused_internal_event("internal.schedule.sign", t),
            Producer::Rust,
        )
        .unwrap();
        assert_eq!((n.category(), n.priority()), ("security", "important"));
        assert!(
            !n.message().contains("internal."),
            "the attempted method is not echoed"
        );
        assert_eq!(
            refused_internal_event("internal.a", t).event_id,
            refused_internal_event("internal.b", t + 59_000 - t % 60_000).event_id
        );
    }
}
