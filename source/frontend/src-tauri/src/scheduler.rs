//! Native scheduler for scheduled payments (schema v2). Rust owns timing, the persistent queue,
//! limits and execution order; the Node bridge only computes time-zone instants, prepares, signs
//! (delegated mode), broadcasts saved bytes and reads the chain.
//!
//! It runs on its own thread while PAWS is open, and does nothing while local storage is locked.
//! It does NOT run after PAWS quits or after a reboot until the owner unlocks again; occurrences
//! that passed meanwhile are recorded as `missed` (owner review) once it runs again.
//!
//! Each pass (`tick`):
//!   1. expire authorizations; queued occurrences past their grace window become `missed`
//!   2. end the priority of manual sends abandoned after signing
//!   3. record occurrences that came due: queued, missed (late) or skipped (paused)
//!   4. resume tasks a crash left behind: re-send the SAME signed bytes, never re-sign
//!   5. reconcile submitted/unclear transactions by hash, then by nonce at confirmation depth
//!   6. start queued payments in queue order, one per free lane, each on its own worker thread
//!
//! A new unlock first settles interrupted tasks (`recover`).
// @pipeline scheduler
pub mod lanes;
pub mod terminal;

use std::future::Future;
use std::sync::{Arc, Mutex, mpsc};
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

use alloy_primitives::{Address, B256, U256};

use crate::commands::backend::Backend;
use crate::commands::signing;
use crate::error::AppError;
use crate::notifications::monitor::Monitor;
use crate::notifications::{
    Job, NotificationEvent, NotificationManager, Producer, normalize, tx_event,
};
use crate::secrets::session_key::{self, SealedSessionKey};
use crate::signing::grant::StoredDelegation;
use crate::signing::schedule_check::{ScheduleTerms, sign_redemption};
use crate::storage::notifications::TxKind;
use crate::storage::schedules::{
    self as sch, Arrival, Claim, ClaimResult, NewOccurrence, Recurrence, SchedulePlan,
    SignedRecord, TaskKind, TaskOutcome, TaskRecord,
};
use crate::storage::transactions::Inclusion;
use crate::storage::{Storage, StorageError};
use lanes::{LaneGuard, LaneKey, Lanes};

/// Wait before retrying a payment that failed before signing (low balance, fee above cap, RPC down).
pub const RETRY_MS: i64 = 5 * 60 * 1000;
const IDLE_POLL: Duration = Duration::from_secs(30);
const RECONCILE_EVERY_MS: i64 = 20_000;
const POOL_TREE_SYNC_EVERY_MS: i64 = 120_000;
const STATUS_EVERY_MS: i64 = 5 * 60 * 1000;
/// Re-sends of the same signed bytes after an unclear result, before waiting for the owner.
const MAX_REBROADCASTS: i64 = 10;
const MANUAL_PREPARE_HOLD_MS: i64 = 30_000;
const MANUAL_SIGNED_HOLD_MS: i64 = 10 * 60 * 1000;
const MANUAL_KEEP_MS: i64 = 60 * 60 * 1000;
const BRIDGE_TIMEOUT: Duration = Duration::from_secs(120);
const LANE_WAIT: Duration = Duration::from_secs(60);

pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn run<F: Future>(future: F) -> F::Output {
    tauri::async_runtime::block_on(future)
}

pub(crate) fn hex0x(bytes: &[u8]) -> String {
    format!("0x{}", hex::encode(bytes))
}

pub(crate) fn addr20(s: &str) -> Option<[u8; 20]> {
    let h = s.strip_prefix("0x")?;
    hex::decode(h).ok()?.try_into().ok()
}

fn short(text: &str) -> String {
    text.chars().take(240).collect()
}

fn internal(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}

fn lane_busy() -> AppError {
    AppError::Backend(
        "A scheduled payment from this account is being sent right now. Try again in a moment."
            .into(),
    )
}

/// The Node bridge as the scheduler sees it. Implemented by Backend; tests use a fake.
pub trait Bridge: Send + Sync {
    fn call(&self, method: &str, params: Value) -> Result<Value, AppError>;
}

impl Bridge for Backend {
    fn call(&self, method: &str, params: Value) -> Result<Value, AppError> {
        self.call_internal(method, params, BRIDGE_TIMEOUT)
    }
}

/// Everything a scheduler pass needs. The app uses AppHandle state; tests use plain values.
pub trait Context: Clone + Send + Sync + 'static {
    fn storage(&self) -> &Storage;
    fn bridge(&self) -> &dyn Bridge;
    fn lanes(&self) -> &Arc<Lanes>;
    fn now(&self) -> i64;
    /// Runs a worker job (the app: a new thread; tests: inline).
    fn spawn(&self, job: Box<dyn FnOnce() + Send>);
    /// Whether to reconcile on this pass (throttled in the app).
    fn reconcile_due(&self, now: i64) -> bool;
    fn report(&self, error: &AppError);
    /// The incoming-payment monitor (notifications/monitor.rs).
    fn monitor(&self) -> &Monitor;
    /// New notifications may exist: deliver natively and tell the webview (the app: queue a job).
    fn notifications_changed(&self);
    /// Wakes the scheduler loop early (e.g. when incoming catch-up has more blocks waiting).
    fn wake_scheduler(&self) {}
}

/// Records a notification produced on this thread (validated by the manager's normalizer).
fn record<C: Context>(ctx: &C, event: NotificationEvent) {
    if let Ok(n) = normalize(&event, Producer::Rust)
        && run(ctx.storage().insert_notification(&n)).unwrap_or(false)
    {
        ctx.notifications_changed();
    }
}

// ---- status ------------------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SchedulerStatus {
    /// The scheduler thread is running (it only acts while local data is unlocked).
    pub running: bool,
    pub unlocked: bool,
    /// Delegated (scheduled) signing works on this platform and install.
    pub platform_supported: bool,
    pub platform_reason: Option<String>,
    pub backend_reachable: Option<bool>,
    /// The app's emergency stop also stops scheduled payments.
    pub emergency_stop: Option<bool>,
    pub last_tick_at: Option<f64>,
    pub next_wake_at: Option<f64>,
    pub last_error: Option<String>,
    pub lanes_in_flight: u32,
    pub note: String,
}

#[derive(Default)]
struct StatusInner {
    running: bool,
    unlocked: bool,
    last_tick_at: Option<i64>,
    next_wake_at: Option<i64>,
    last_error: Option<String>,
    backend: Option<Value>,
    backend_checked_at: i64,
}

#[derive(Default)]
pub struct Scheduler {
    lanes: Arc<Lanes>,
    wake: Mutex<Option<mpsc::Sender<()>>>,
    status: Mutex<StatusInner>,
    last_reconcile: Mutex<i64>,
    last_pool_sync: Mutex<i64>,
}

impl Scheduler {
    /// Runs a pass soon (after a command changed something).
    pub fn wake(&self) {
        if let Some(tx) = self.wake.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
            let _ = tx.send(());
        }
    }

    fn record(&self, f: impl FnOnce(&mut StatusInner)) {
        f(&mut self.status.lock().unwrap_or_else(|e| e.into_inner()));
    }

    /// Reconcile at most every RECONCILE_EVERY_MS.
    fn reconcile_due(&self, now: i64) -> bool {
        let mut last = self
            .last_reconcile
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        if now - *last >= RECONCILE_EVERY_MS {
            *last = now;
            true
        } else {
            false
        }
    }

    fn report(&self, error: &AppError) {
        let text = short(&error.to_string());
        self.record(|s| s.last_error = Some(text));
    }

    fn spawn_worker(&self, job: Box<dyn FnOnce() + Send>) {
        if let Err(e) = std::thread::Builder::new()
            .name("paws-payment".into())
            .spawn(job)
        {
            self.report(&internal(e));
        }
    }

    /// Ends the loop after its current pass. Payments already in flight finish on their own
    /// threads: see `is_idle`.
    pub fn stop(&self) {
        self.wake.lock().unwrap_or_else(|e| e.into_inner()).take();
    }

    fn running(&self) -> bool {
        self.status
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .running
    }

    /// Stop was asked and the loop hasn't ended yet (it holds no wake sender).
    pub fn is_stopping(&self) -> bool {
        self.running()
            && self
                .wake
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .is_none()
    }

    /// The loop has ended and no payment is between signing and the end of its broadcast.
    pub fn is_idle(&self) -> bool {
        !self.running() && self.lanes.busy_count() == 0
    }

    /// `stop`, then waits up to `max` for `is_idle`. Returns whether it is idle.
    pub fn stop_and_wait(&self, max: Duration) -> bool {
        self.stop();
        let until = std::time::Instant::now() + max;
        while !self.is_idle() && std::time::Instant::now() < until {
            std::thread::sleep(Duration::from_millis(100));
        }
        self.is_idle()
    }

    pub fn status(&self, unlocked: bool) -> SchedulerStatus {
        let s = self.status.lock().unwrap_or_else(|e| e.into_inner());
        let backend = s.backend.as_ref();
        // The backend reports whether its transaction preparation and broadcast are available.
        let (mut supported, mut reason) = (false, None);
        if let Some(b) = backend {
            supported = b.get("supported").and_then(Value::as_bool).unwrap_or(false);
            reason = b.get("reason").and_then(Value::as_str).map(str::to_owned);
        }
        SchedulerStatus {
            running: s.running,
            unlocked,
            platform_supported: supported,
            platform_reason: reason,
            backend_reachable: backend.map(|b| !b.is_null()),
            emergency_stop: backend
                .and_then(|b| b.get("paused"))
                .and_then(Value::as_bool),
            last_tick_at: s.last_tick_at.map(|t| t as f64),
            next_wake_at: s.next_wake_at.map(|t| t as f64),
            last_error: s.last_error.clone(),
            lanes_in_flight: self.lanes.busy_count() as u32,
            note: "Scheduled payments run only while PAWS is open and local data is unlocked. \
                   Payments missed while it was closed or locked need your review."
                .to_owned(),
        }
    }

    // ---- manual sends (webview -> backend_call), owner mode, priority 0 --------------------------

    /// Routes the manual send steps through their lane, so a manual send and a scheduled payment
    /// never pick the same nonce, and an open manual send goes first. The webview API is unchanged.
    pub async fn manual_send(
        &self,
        backend: &Backend,
        storage: &Storage,
        method: &str,
        params: Value,
    ) -> Result<Value, AppError> {
        let lanes = self.lanes.clone();
        match method {
            "send.prepare" => {
                if let Some(from) = params.get("from").and_then(Value::as_str).and_then(addr20) {
                    let (l, key) = (lanes.clone(), LaneKey::new(sch::SEPOLIA, from));
                    tauri::async_runtime::spawn_blocking(move || l.wait_idle(&key, LANE_WAIT))
                        .await
                        .map_err(internal)?
                        .map_err(|_| lane_busy())?;
                }
                let result = backend.call(method, params).await?;
                let id = result.get("id").and_then(Value::as_str);
                let chain = result.get("chainId").and_then(Value::as_str);
                let from = result.get("from").and_then(Value::as_str).and_then(addr20);
                let expires = result.get("expiresAt").and_then(Value::as_f64);
                if let (Some(id), Some(chain), Some(from), Some(expires)) =
                    (id, chain, from, expires)
                {
                    lanes.open_manual(
                        id,
                        LaneKey::new(chain, from),
                        expires as i64 + MANUAL_PREPARE_HOLD_MS,
                    );
                }
                Ok(result)
            }
            "send.sign" | "send.broadcast" => {
                let id = params
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let Some(manual) = lanes.manual(&id) else {
                    if method == "send.sign" {
                        // Rust signs the prepared transaction (commands/signing.rs).
                        return Err(AppError::Backend(
                            "Unknown or expired send. Prepare it again.".into(),
                        ));
                    }
                    return backend.call(method, params).await; // unknown id: Node refuses it
                };
                let (l, key, sid) = (lanes.clone(), manual.lane.clone(), id.clone());
                let guard = tauri::async_runtime::spawn_blocking(move || {
                    l.acquire_manual(&key, &sid, LANE_WAIT)
                })
                .await
                .map_err(internal)?
                .map_err(|_| lane_busy())?;
                let result = if method == "send.sign" {
                    self.manual_sign(backend, storage, &manual, &id, params)
                        .await
                } else {
                    self.manual_broadcast(backend, storage, &manual, &id, params)
                        .await
                };
                drop(guard);
                result
            }
            _ => backend.call(method, params).await,
        }
    }

    async fn manual_sign(
        &self,
        backend: &Backend,
        storage: &Storage,
        manual: &lanes::ManualSend,
        id: &str,
        params: Value,
    ) -> Result<Value, AppError> {
        // Record the task when local data is unlocked; the database then enforces the lane too.
        let task_id = sch::new_id()?;
        let task_id = match storage
            .begin_manual_task(
                &task_id,
                &manual.lane.chain_id,
                manual.lane.account,
                now_ms(),
            )
            .await
        {
            Ok(()) => Some(task_id),
            Err(StorageError::Locked) => None,
            Err(e) => return Err(e.into()),
        };
        // Signed in Rust with the PIN for this one signature; the bridge verifies and holds the bytes.
        let result = crate::commands::signing::sign_prepared_send(backend, storage, &params).await;
        if let Some(task) = &task_id {
            // Best effort: the signature already exists in Node; a bookkeeping error must not hide it.
            let saved = match &result {
                Ok(v) => {
                    let nonce = v
                        .get("nonce")
                        .and_then(Value::as_str)
                        .filter(|n| sch::parse_wei(n).is_some());
                    let hash = v
                        .get("hash")
                        .and_then(Value::as_str)
                        .and_then(|h| hex::decode(h.strip_prefix("0x")?).ok()?.try_into().ok());
                    match (nonce, hash) {
                        (Some(n), Some(h)) => storage
                            .manual_signed(task, n, h, now_ms())
                            .await
                            .unwrap_or(false),
                        _ => false,
                    }
                }
                Err(_) => false,
            };
            if !saved {
                let reason = match &result {
                    Err(e) => short(&e.to_string()),
                    Ok(_) => "The signed send's details could not be recorded.".to_owned(),
                };
                let outcome = if result.is_ok() {
                    TaskOutcome::Cancelled { reason }
                } else {
                    TaskOutcome::NotBroadcast {
                        reason,
                        retry_at: None,
                        block_schedule: false,
                    }
                };
                let _ = storage.finish_task(task, outcome, now_ms()).await;
            }
        }
        if result.is_ok() {
            self.lanes
                .update_manual(id, task_id, now_ms() + MANUAL_SIGNED_HOLD_MS);
        }
        result
    }

    async fn manual_broadcast(
        &self,
        backend: &Backend,
        storage: &Storage,
        manual: &lanes::ManualSend,
        id: &str,
        params: Value,
    ) -> Result<Value, AppError> {
        let task = manual.task_id.as_deref();
        if let Some(t) = task {
            let _ = storage.mark_broadcasting(t, now_ms()).await;
        }
        let result = backend.call("send.broadcast", params).await;
        let status = result
            .as_ref()
            .ok()
            .and_then(|v| v.get("status"))
            .and_then(Value::as_str)
            .unwrap_or("");
        if let Some(t) = task {
            let detail = result
                .as_ref()
                .ok()
                .and_then(|v| v.get("detail"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_owned();
            let _ = match (&result, status) {
                (Err(_), _) => storage.manual_unbroadcast(t, now_ms()).await,
                (Ok(_), "accepted" | "already-known") => {
                    storage
                        .finish_task(t, TaskOutcome::Submitted { detail }, now_ms())
                        .await
                }
                (Ok(_), "rejected") => {
                    storage
                        .finish_task(
                            t,
                            TaskOutcome::NotBroadcast {
                                reason: detail,
                                retry_at: None,
                                block_schedule: false,
                            },
                            now_ms(),
                        )
                        .await
                }
                (Ok(_), _) => {
                    storage
                        .finish_task(t, TaskOutcome::Ambiguous { detail }, now_ms())
                        .await
                }
            };
        }
        if result.is_ok() && status != "unknown" {
            self.lanes.close_manual(id);
        }
        result
    }
}

// ---- the thread ----------------------------------------------------------------------------------

/// A process that runs the scheduler loop: the desktop app (`AppContext`) or a terminal
/// (`terminal::TerminalContext`). Both run the same passes on the same database.
pub trait LoopHost: Context {
    fn scheduler(&self) -> &Scheduler;
}

#[derive(Clone)]
struct AppContext {
    app: AppHandle,
}

impl LoopHost for AppContext {
    fn scheduler(&self) -> &Scheduler {
        self.app.state::<Scheduler>().inner()
    }
}

impl Context for AppContext {
    fn storage(&self) -> &Storage {
        self.app.state::<Storage>().inner()
    }
    fn bridge(&self) -> &dyn Bridge {
        self.app.state::<Backend>().inner()
    }
    fn lanes(&self) -> &Arc<Lanes> {
        &self.scheduler().lanes
    }
    fn now(&self) -> i64 {
        now_ms()
    }
    fn spawn(&self, job: Box<dyn FnOnce() + Send>) {
        self.scheduler().spawn_worker(job);
    }
    fn reconcile_due(&self, now: i64) -> bool {
        self.scheduler().reconcile_due(now)
    }
    fn report(&self, error: &AppError) {
        self.scheduler().report(error);
    }
    fn monitor(&self) -> &Monitor {
        self.app.state::<Monitor>().inner()
    }
    fn notifications_changed(&self) {
        self.app.state::<NotificationManager>().submit(Job::Deliver);
    }
    fn wake_scheduler(&self) {
        self.scheduler().wake();
    }
}

/// Starts the scheduler thread. Call once, from setup, after Storage/Backend/Scheduler are managed.
pub fn start(app: AppHandle) {
    start_loop(AppContext { app });
}

/// Starts the loop thread for a host. Returns false (and records why) if the thread can't start.
/// Only when no loop of this `Scheduler` runs: never started, or stopped and no longer `is_stopping`.
pub fn start_loop<H: LoopHost>(ctx: H) -> bool {
    let (tx, rx) = mpsc::channel();
    let scheduler = ctx.scheduler();
    *scheduler.wake.lock().unwrap_or_else(|e| e.into_inner()) = Some(tx);
    // Set before the thread starts, so a status read right after start never says "not running".
    scheduler.record(|s| s.running = true);
    let host = ctx.clone();
    match std::thread::Builder::new()
        .name("paws-scheduler".into())
        .spawn(move || run_loop(host, rx))
    {
        Ok(_) => true,
        Err(e) => {
            scheduler.record(|s| {
                s.running = false;
                s.last_error = Some(format!("The scheduler could not start: {e}"));
            });
            false
        }
    }
}

fn run_loop<H: LoopHost>(ctx: H, rx: mpsc::Receiver<()>) {
    let mut recovered_session: Option<u64> = None;
    loop {
        let wait = match run(ctx.storage().session_generation()) {
            None => {
                recovered_session = None;
                ctx.scheduler().record(|s| {
                    s.unlocked = false;
                    s.next_wake_at = None;
                });
                IDLE_POLL
            }
            Some(generation) => {
                let now = ctx.now();
                ctx.scheduler().record(|s| s.unlocked = true);
                let pass = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    refresh_backend_status(&ctx, now, recovered_session != Some(generation));
                    if recovered_session != Some(generation) {
                        recover(&ctx, now)?;
                        recovered_session = Some(generation);
                    }
                    let next = tick(&ctx, now)?;
                    refresh_pool_trees(&ctx, now);
                    Ok(next)
                }));
                let next = match pass {
                    Ok(Ok(next)) => {
                        ctx.scheduler().record(|s| s.last_error = None);
                        next
                    }
                    Ok(Err(e)) => {
                        ctx.report(&e);
                        None
                    }
                    Err(_) => {
                        ctx.report(&AppError::Internal(
                            "A scheduler pass failed unexpectedly; it will run again.".into(),
                        ));
                        None
                    }
                };
                ctx.scheduler().record(|s| {
                    s.last_tick_at = Some(now);
                    s.next_wake_at = next;
                });
                let now_after = ctx.now();
                let monitor_next = ctx.monitor().next_due_at(now_after);
                let earliest = match (next, monitor_next) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (a, b) => a.or(b),
                };
                let until =
                    earliest.map(|t| (t - now_after).clamp(1_000, IDLE_POLL.as_millis() as i64));
                Duration::from_millis(until.unwrap_or(IDLE_POLL.as_millis() as i64) as u64)
            }
        };
        if let Err(mpsc::RecvTimeoutError::Disconnected) = rx.recv_timeout(wait) {
            ctx.scheduler().record(|s| {
                s.running = false;
                s.next_wake_at = None;
            });
            return;
        }
    }
}

fn refresh_pool_trees<H: LoopHost>(ctx: &H, now: i64) {
    let due = {
        let mut last = ctx
            .scheduler()
            .last_pool_sync
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let due = now - *last >= POOL_TREE_SYNC_EVERY_MS;
        if due {
            *last = now;
        }
        due
    };
    if due {
        let host = ctx.clone();
        ctx.spawn(Box::new(move || {
            if run(host.storage().session_generation()).is_none() {
                return;
            }
            if let Err(error) = host.bridge().call("internal.pool.refreshTrees", json!({})) {
                eprintln!(
                    "[paws] Pool tree refresh deferred: {}",
                    short(&error.to_string())
                );
            }
        }));
    }
}

fn refresh_backend_status<H: LoopHost>(ctx: &H, now: i64, force: bool) {
    let checked = ctx
        .scheduler()
        .status
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .backend_checked_at;
    if !force && now - checked < STATUS_EVERY_MS {
        return;
    }
    let value = ctx
        .bridge()
        .call("internal.status", json!({}))
        .unwrap_or(Value::Null);
    ctx.scheduler().record(|s| {
        s.backend = Some(value);
        s.backend_checked_at = now;
    });
}

// ---- passes ----------------------------------------------------------------------------------

/// At a new unlock: settle tasks a crash or quit interrupted (see Storage::recover_interrupted).
pub fn recover<C: Context>(ctx: &C, now: i64) -> Result<(), AppError> {
    run(ctx.storage().recover_interrupted(now))?;
    Ok(())
}

/// One scheduler pass. Returns when it next needs to run (None: nothing scheduled).
pub fn tick<C: Context>(ctx: &C, now: i64) -> Result<Option<i64>, AppError> {
    let storage = ctx.storage();
    run(storage.expire_overdue(now))?;
    for (_, manual) in ctx.lanes().expire_manual(now, MANUAL_KEEP_MS) {
        if let Some(task) = manual.task_id
            && run(storage.task(&task))?
                .is_some_and(|t| matches!(t.state.as_str(), "preparing" | "signed"))
        {
            run(storage.finish_task(
                &task,
                TaskOutcome::Cancelled {
                    reason: "The manual send was not broadcast within 10 minutes of signing."
                        .into(),
                },
                now,
            ))?;
        }
    }
    let mut first_error = None;
    for plan in run(storage.due_schedules(now))? {
        if let Err(e) = advance(storage, ctx.bridge(), &plan, now) {
            ctx.report(&e);
            first_error.get_or_insert(e);
        }
    }
    resume_orphans(ctx, now)?;
    if ctx.reconcile_due(now) {
        reconcile(ctx, now)?;
        reconcile_swaps(ctx, now)?;
        reconcile_revocations(ctx, now)?;
    }
    start_runnable(ctx, now)?;
    // Incoming payments: never treated as a payment failure (see monitor.rs), and off this thread:
    // one pass downloads up to 100 full blocks through Tor (minutes), and due payments can't wait.
    if ctx.monitor().due(now) {
        let c = ctx.clone();
        ctx.spawn(Box::new(move || {
            match c.monitor().pass(c.storage(), c.bridge(), now) {
                Ok(changed) => {
                    if changed {
                        c.notifications_changed();
                    }
                    if c.monitor().has_backlog() {
                        c.wake_scheduler();
                    }
                }
                Err(e) => c.report(&e),
            }
        }));
    }
    // Price alerts (notifications/price_alerts.rs): only with an active alert, off this thread
    // (the first price request may wait for Tor), at most every 30 s.
    if ctx.monitor().alerts.due(now) {
        let c = ctx.clone();
        ctx.spawn(Box::new(move || {
            let checked = c.monitor().alerts.run(now, || {
                crate::notifications::price_alerts::pass(c.storage(), c.bridge(), now)
            });
            match checked {
                Some(Ok(true)) => c.notifications_changed(),
                Some(Err(e)) => c.report(&e),
                _ => {}
            }
        }));
    }
    // Lifecycle notifications written inside this pass's transactions: deliver them.
    ctx.notifications_changed();
    if let Some(e) = first_error {
        return Err(e);
    }
    Ok(run(storage.next_wake())?)
}

/// Lane B revocations (the agent's disable or freeze transaction, storage `grant_revocations`): by
/// hash, then nonce, via `internal.tx.reconcile`. Confirmed and successful: the grants are marked
/// disabled (a freeze already stopped everything when it was signed). Reverted, or another
/// transaction took its nonce: failed, and the grants stay unused here, so it can be sent again.
fn reconcile_revocations<C: Context>(ctx: &C, now: i64) -> Result<(), AppError> {
    let storage = ctx.storage();
    for (hash, account, nonce) in run(storage.pending_revocations())? {
        let Ok(reply) = ctx.bridge().call(
            "internal.tx.reconcile",
            json!({ "hash": hex0x(&hash), "from": hex0x(&account), "nonce": nonce.to_string(), "rpc": "selected" }),
        ) else {
            continue; // RPC trouble: next pass
        };
        match reply.get("state").and_then(Value::as_str) {
            Some("confirmed") => {
                let ok = reply.get("receiptStatus").and_then(Value::as_u64) == Some(1);
                run(storage.finish_revocation(hash, ok, now))?;
            }
            Some("conflict") => run(storage.finish_revocation(hash, false, now))?,
            _ => {}
        }
    }
    Ok(())
}

/// Swap approvals and swaps (tracked_transactions rows the app saved, with the context recorded
/// when they were signed): confirmed at the chain's depth, failed if reverted or replaced.
/// Reuses `internal.tx.reconcile`; approval and swap are separate transactions.
fn reconcile_swaps<C: Context>(ctx: &C, now: i64) -> Result<(), AppError> {
    let storage = ctx.storage();
    for c in run(storage.open_swap_contexts(25))? {
        let Ok(reply) = ctx.bridge().call(
            "internal.tx.reconcile",
            json!({ "hash": hex0x(&c.tx_hash), "from": hex0x(&c.account), "nonce": c.nonce, "rpc": "selected" }),
        ) else {
            continue; // RPC trouble: next pass
        };
        let (confirmed, failed) = match c.kind {
            TxKind::SwapApprove => ("swap.approval.confirmed", "swap.approval.failed"),
            TxKind::Swap => ("swap.confirmed", "swap.failed"),
            TxKind::Send => continue,
        };
        let event = |t: &str| {
            let e = tx_event(t, &c.chain_id, c.tx_hash, now).wallet(c.account);
            match &c.resource_id {
                Some(id) => e.resource("swap", id.clone()).meta("swapId", id.clone()),
                None => e,
            }
        };
        match reply.get("state").and_then(Value::as_str) {
            Some("confirmed") => {
                let ok = reply.get("receiptStatus").and_then(Value::as_u64) == Some(1);
                let number = reply
                    .get("blockNumber")
                    .and_then(Value::as_str)
                    .and_then(|n| n.parse::<i64>().ok());
                let block = reply
                    .get("blockHash")
                    .and_then(Value::as_str)
                    .and_then(crate::notifications::parse_hex::<32>);
                if let (Some(block_number), Some(block_hash)) = (number, block) {
                    let inclusion = Inclusion {
                        block_number,
                        block_hash,
                        receipt_status: u8::from(ok),
                    };
                    let _ = run(storage.update_tracked_transaction(
                        &c.chain_id,
                        c.tx_hash,
                        "included",
                        Some(inclusion),
                    ));
                }
                if ok && c.kind == TxKind::Swap {
                    record(ctx, event("swap.included"));
                }
                record(
                    ctx,
                    event(if ok { confirmed } else { failed })
                        .meta("status", if ok { "confirmed" } else { "reverted" }),
                );
                run(storage.settle_tx_context(&c.chain_id, c.tx_hash, now))?;
            }
            Some("conflict") => {
                let _ = run(storage.update_tracked_transaction(
                    &c.chain_id,
                    c.tx_hash,
                    "replaced",
                    None,
                ));
                record(ctx, event(failed).meta("status", "replaced"));
                run(storage.settle_tx_context(&c.chain_id, c.tx_hash, now))?;
            }
            Some("pending")
                if c.kind == TxKind::Swap
                    && reply
                        .get("confirmations")
                        .and_then(Value::as_u64)
                        .is_some_and(|n| n >= 1) =>
            {
                record(ctx, event("swap.included"));
            }
            _ => {}
        }
    }
    Ok(())
}

/// Records every occurrence of `plan` that came due by `now` (queued, missed or skipped, as
/// classified by the Node recurrence code) and advances the schedule to the next one.
pub fn advance(
    storage: &Storage,
    bridge: &dyn Bridge,
    plan: &SchedulePlan,
    now: i64,
) -> Result<(), AppError> {
    let mut plan = plan.clone();
    for _ in 0..20 {
        if plan.next_run_at.is_none_or(|t| t > now)
            || !matches!(plan.status.as_str(), "active" | "paused")
        {
            return Ok(());
        }
        let mut params = json!({
            "recurrence": plan.recurrence.as_str(),
            "startLocal": plan.start_local,
            "timezone": plan.timezone,
            "fromIndex": plan.next_index,
            "now": now,
            "graceMs": plan.grace_ms,
            "paused": plan.status == "paused",
            "notAfter": plan.valid_until,
            "limit": 200,
        });
        if plan.recurrence == Recurrence::Monthly {
            params["anchorDay"] = json!(plan.anchor_day);
        }
        let reply = bridge.call("internal.schedule.due", params)?;
        let (items, next) = parse_due(&reply, &plan, now)?;
        let end = if plan.recurrence == Recurrence::Once {
            "The one-time payment has come due."
        } else {
            "The authorization ends before the next payment."
        };
        if !run(storage.record_occurrences(&plan, &items, next, end, now))? {
            return Ok(()); // changed meanwhile (e.g. paused); the next pass continues
        }
        match next {
            Some((_, at)) if at <= now => {
                plan = run(storage.schedule_plan(&plan.id))?.ok_or(StorageError::Database)?;
            }
            _ => return Ok(()),
        }
    }
    Ok(())
}

fn bad_reply() -> AppError {
    AppError::Backend(
        "The backend returned an unexpected schedule calculation; nothing was recorded.".into(),
    )
}

type DueParse = (Vec<NewOccurrence>, Option<(i64, i64)>);

fn parse_due(reply: &Value, plan: &SchedulePlan, now: i64) -> Result<DueParse, AppError> {
    let items = reply
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(bad_reply)?;
    let paused = plan.status == "paused";
    let mut out = Vec::with_capacity(items.len());
    let mut last_at = i64::MIN;
    for (i, item) in items.iter().enumerate() {
        let index = item
            .get("index")
            .and_then(Value::as_i64)
            .ok_or_else(bad_reply)?;
        let at = item
            .get("at")
            .and_then(Value::as_i64)
            .ok_or_else(bad_reply)?;
        let arrival = match (item.get("arrival").and_then(Value::as_str), paused) {
            (Some("skipped"), true) => Arrival::Skipped,
            (Some("due"), false) => Arrival::Queued,
            (Some("missed"), false) => Arrival::Missed,
            _ => return Err(bad_reply()),
        };
        if index != plan.next_index + i as i64 || at > now || at <= last_at || at < 0 {
            return Err(bad_reply());
        }
        last_at = at;
        let reason = match arrival {
            Arrival::Queued => None,
            Arrival::Missed => Some("PAWS was not open and unlocked within the grace window. Approve it to send now, or dismiss it.".into()),
            Arrival::Skipped => Some("The schedule was paused at this time.".into()),
        };
        out.push(NewOccurrence {
            index,
            scheduled_for: at,
            arrival,
            reason,
        });
    }
    let next = match reply.get("next") {
        None | Some(Value::Null) => None,
        Some(n) => {
            let index = n
                .get("index")
                .and_then(Value::as_i64)
                .ok_or_else(bad_reply)?;
            let at = n.get("at").and_then(Value::as_i64).ok_or_else(bad_reply)?;
            if index != plan.next_index + out.len() as i64
                || at <= last_at
                || (out.is_empty() && at <= now)
            {
                return Err(bad_reply());
            }
            Some((index, at))
        }
    };
    Ok((out, next))
}

/// Scheduled tasks no worker holds (their lane is free): left by a crash, a quit or a panic.
fn resume_orphans<C: Context>(ctx: &C, now: i64) -> Result<(), AppError> {
    let storage = ctx.storage();
    for task in run(storage.tasks_in(&["preparing", "signed", "broadcasting"]))? {
        if task.kind != TaskKind::Scheduled {
            continue;
        }
        let key = LaneKey::new(&task.chain_id, task.account);
        let Some(guard) = ctx.lanes().try_acquire_scheduled(&key, &task.id, now) else {
            continue;
        };
        match task.state.as_str() {
            "preparing" => {
                run(storage.finish_task(
                    &task.id,
                    TaskOutcome::NotBroadcast {
                        reason: "Interrupted before signing finished; nothing was broadcast."
                            .into(),
                        retry_at: Some(now),
                        block_schedule: false,
                    },
                    now,
                ))?;
            }
            "broadcasting" => {
                run(storage.finish_task(
                    &task.id,
                    TaskOutcome::Ambiguous {
                        detail: "Interrupted during broadcast; checking the network.".into(),
                    },
                    now,
                ))?;
            }
            _ if task.deadline_at.is_some_and(|d| d > now) => {
                // Signed and saved, never broadcast: send exactly these bytes.
                let c = ctx.clone();
                ctx.spawn(Box::new(move || {
                    let _guard = guard;
                    if let Err(e) = broadcast(&c, &task) {
                        c.report(&e);
                    }
                }));
            }
            _ => {
                run(storage.finish_task(
                    &task.id,
                    TaskOutcome::NotBroadcast {
                        reason: "Signed but not broadcast before the grace window ended; the signed bytes were discarded.".into(),
                        retry_at: None,
                        block_schedule: false,
                    },
                    now,
                ))?;
            }
        }
    }
    Ok(())
}

/// Starts runnable occurrences in queue order: at most one per lane, none on a lane where a manual
/// send has priority.
fn start_runnable<C: Context>(ctx: &C, now: i64) -> Result<(), AppError> {
    for r in run(ctx.storage().runnable_occurrences(now, 100))? {
        let key = LaneKey::new(&r.chain_id, r.account);
        let Some(guard) = ctx
            .lanes()
            .try_acquire_scheduled(&key, &r.occurrence_id, now)
        else {
            continue;
        };
        match run(ctx.storage().claim_occurrence(&r.occurrence_id, now))? {
            ClaimResult::Claimed(claim) => {
                let c = ctx.clone();
                ctx.spawn(Box::new(move || execute_claim(&c, claim, guard)));
            }
            ClaimResult::NotRun(_) => drop(guard),
        }
    }
    Ok(())
}

/// Worker: delegated signing of one claimed payment, save, broadcast. Holds the lane throughout.
pub fn execute_claim<C: Context>(ctx: &C, claim: Claim, guard: LaneGuard) {
    if let Err(e) = execute_claim_inner(ctx, &claim) {
        ctx.report(&e);
    }
    drop(guard);
}

struct Signed {
    raw: Vec<u8>,
    hash: [u8; 32],
    nonce: String,
}

/// A scheduled payment the backend prepared (internal.schedule.prepare), for the wallet core to check
/// and sign.
struct Prepared {
    unsigned: Vec<u8>,
    digest: B256,
}

/// Validates internal.schedule.prepare's reply. Err((message, block)).
fn parse_prepared(v: &Value) -> Result<Prepared, (String, bool)> {
    if v.get("ok").and_then(Value::as_bool) != Some(true) {
        let message = v
            .get("message")
            .and_then(Value::as_str)
            .unwrap_or("Preparing the payment failed.");
        let block = v.get("disposition").and_then(Value::as_str) != Some("retry");
        return Err((short(message), block));
    }
    let bad = || {
        (
            "The backend prepared an unexpected transaction; nothing was signed.".to_owned(),
            true,
        )
    };
    let unsigned = v
        .get("unsigned")
        .and_then(Value::as_str)
        .and_then(|r| r.strip_prefix("0x02"))
        .and_then(|r| hex::decode(format!("02{r}")).ok())
        .filter(|r| (2..=4096).contains(&r.len()))
        .ok_or_else(bad)?;
    let digest = v
        .get("approvalId")
        .and_then(Value::as_str)
        .and_then(|h| h.parse::<B256>().ok())
        .ok_or_else(bad)?;
    Ok(Prepared { unsigned, digest })
}

fn execute_claim_inner<C: Context>(ctx: &C, claim: &Claim) -> Result<(), AppError> {
    let storage = ctx.storage();
    let not_broadcast = |reason: String, block: bool| TaskOutcome::NotBroadcast {
        reason,
        retry_at: (!block).then(|| ctx.now() + RETRY_MS),
        block_schedule: block,
    };
    let finish = |reason: String, block: bool| {
        run(storage.finish_task(&claim.task_id, not_broadcast(reason, block), ctx.now()))
    };
    // Lane B: the payment redeems the schedule's grant whose window contains now (one per payment,
    // or one period grant), signed by the wallet's session key.
    let Some(row) = run(storage.schedule_grant(&claim.authorization_id, ctx.now()))? else {
        finish(
            "No grant covers this payment now: it is outside its window, used, or revoked. Pay it manually if it is still due."
                .into(),
            true,
        )?;
        return Ok(());
    };
    let Ok(grant) = serde_json::from_str::<StoredDelegation>(&row.delegation) else {
        finish("The schedule's grant is damaged.".into(), true)?;
        return Ok(());
    };
    let Some((session_address, sealed)) = run(storage.session_key(&claim.wallet))? else {
        finish(
            "The wallet's session key is missing. Create this schedule again.".into(),
            true,
        )?;
        return Ok(());
    };
    let Ok(sealed) = serde_json::from_str::<SealedSessionKey>(&sealed) else {
        finish("The wallet's session key is damaged.".into(), true)?;
        return Ok(());
    };
    let Some(calldata) = grant.redemption_calldata() else {
        finish("The schedule's grant has no allowed payment.".into(), true)?;
        return Ok(());
    };
    let profile = match run(storage.wallet_key_secret()) {
        Ok(p) => p,
        // Locked meanwhile: nothing was prepared or signed; try again later.
        Err(_) => {
            finish("Local data is locked.".into(), false)?;
            return Ok(());
        }
    };
    // The wallet's spending policy as it is now, read as a send reads it: a payment above it is refused
    // (blocked) even when the schedule's own terms allow it, and a limit lowered later applies too.
    let wallet = claim.wallet.clone();
    let policy = match run(storage.wallet_files(false, move |dir, profile, _| {
        let profile = profile.ok_or(crate::storage::StorageError::Locked)?;
        signing::wallet_policy(dir, profile, &wallet)
    })) {
        Ok(p) => p,
        Err(e) => {
            finish(short(&e.to_string()), true)?;
            return Ok(());
        }
    };
    let from = hex0x(&claim.account);
    // The backend wraps the redemption in a transaction from the session key (nonce, gas, fees; the
    // fee cap, the pinned contracts and the DelegationManager's pause checked) and holds the account
    // lease until internal.tx.broadcast, or until internal.schedule.release below.
    let prepared = match ctx.bridge().call(
        "internal.schedule.prepareRedemption",
        json!({
            "taskId": claim.task_id,
            "from": from,
            "data": hex0x(&calldata),
            "feeCapWei": claim.fee_cap_wei.to_string(),
            "contracts": crate::signing::grant::pinned_addresses(),
        }),
    ) {
        // Nothing was signed, so nothing can have been broadcast: safe to retry.
        Err(e) => {
            finish(
                format!(
                    "The backend could not prepare the payment: {}",
                    short(&e.to_string())
                ),
                false,
            )?;
            return Ok(());
        }
        Ok(v) => {
            // The framework the grant relies on: the pinned code, not paused (a pause is retried
            // later). Checked whenever the backend read it, even if preparing then failed.
            let framework = match v.get("codeHashes") {
                Some(_) => crate::signing::grant::check_framework(&v),
                None => Ok(()),
            };
            if let Err(reason) = framework {
                let paused = v.get("paused").and_then(Value::as_bool) == Some(true);
                let _ = ctx.bridge().call(
                    "internal.schedule.release",
                    json!({ "taskId": claim.task_id, "from": from }),
                );
                finish(reason, !paused)?;
                return Ok(());
            }
            match parse_prepared(&v) {
                Ok(p) => p,
                Err((message, block)) => {
                    finish(message, block)?;
                    return Ok(());
                }
            }
        }
    };
    // The wallet core checks the redemption against the schedule's own terms and its grant, and signs
    // it with the wallet's session key (signing/schedule_check.rs).
    let session = match session_key::open(
        &profile,
        &claim.wallet,
        Address::from(session_address),
        &sealed,
    ) {
        Ok(k) => k,
        Err(_) => {
            let _ = ctx.bridge().call(
                "internal.schedule.release",
                json!({ "taskId": claim.task_id, "from": from }),
            );
            finish("The wallet's session key couldn't be opened.".into(), true)?;
            return Ok(());
        }
    };
    let terms = ScheduleTerms {
        authorization_id: claim.authorization_id.clone(),
        account: Address::from(claim.account),
        recipient: Address::from(claim.recipient),
        max_amount_wei: U256::from(claim.max_amount_wei),
        fee_cap_wei: U256::from(claim.fee_cap_wei),
    };
    let redeemed = sign_redemption(
        &terms,
        &policy,
        U256::from(claim.amount_wei),
        &grant,
        &prepared.unsigned,
        prepared.digest,
        &session,
    )
    .map_err(|e| AppError::Backend(e.to_string()));
    // Signed by the session key, with no PIN: anchored only if a PIN opened the ledger key since.
    let what = json!({
        "purpose": "schedule_redeem",
        "wallet": claim.wallet,
        "from": from,
        "digest": prepared.digest,
        "taskId": claim.task_id,
    });
    run(storage.ledger_signing(what, &redeemed, |s| json!({ "txHash": s.hash })));
    let signed = match redeemed {
        Ok(s) => Signed {
            raw: s.raw,
            hash: s.hash.0,
            nonce: s.nonce.to_string(),
        },
        Err(e) => {
            // Refused: give the account lease back; the schedule's rules said no, so it is blocked.
            let _ = ctx.bridge().call(
                "internal.schedule.release",
                json!({ "taskId": claim.task_id, "from": from }),
            );
            finish(short(&e.to_string()), true)?;
            return Ok(());
        }
    };
    // The exact bytes and hash are saved BEFORE anything is broadcast.
    if run(storage.record_signed(
        &claim.task_id,
        &signed.nonce,
        signed.hash,
        &signed.raw,
        ctx.now(),
    ))? == SignedRecord::Discarded
    {
        return Ok(());
    }
    let task = run(storage.task(&claim.task_id))?.ok_or(StorageError::Database)?;
    broadcast(ctx, &task)
}

/// Sends a scheduled task's saved bytes (first send, recovery, or re-send). Never signs.
fn broadcast<C: Context>(ctx: &C, task: &TaskRecord) -> Result<(), AppError> {
    let storage = ctx.storage();
    let (Some(raw), Some(hash)) = (task.raw_tx.as_ref(), task.tx_hash) else {
        return Err(StorageError::Database.into());
    };
    let first = task.state == "signed" && task.broadcast_attempts == 0;
    // Revoked or cancelled meanwhile: a payment that never left this machine is discarded; one
    // that may already be on the network is not pushed again (it is still reconciled).
    if !run(storage.scheduled_task_authorized(&task.id, ctx.now()))? {
        if first {
            run(storage.discard_unbroadcast(&task.id, ctx.now()))?;
        }
        return Ok(());
    }
    if !run(storage.mark_broadcasting(&task.id, ctx.now()))? {
        return Ok(()); // already moved on, or another payment is in flight on this lane
    }
    let reply = ctx.bridge().call(
        "internal.tx.broadcast",
        json!({ "taskId": task.id, "raw": hex0x(raw), "hash": hex0x(&hash), "from": hex0x(&task.account) }),
    );
    let outcome = match reply {
        Err(e) => TaskOutcome::Ambiguous {
            detail: format!(
                "Broadcast interrupted ({}); checking the network.",
                short(&e.to_string())
            ),
        },
        Ok(v) => {
            let status = v.get("status").and_then(Value::as_str).unwrap_or("");
            let detail = v
                .get("error")
                .or_else(|| v.get("detail"))
                .and_then(Value::as_str)
                .map(short)
                .unwrap_or_else(|| "No details.".into());
            match (status, first) {
                ("accepted" | "already-known", _) => TaskOutcome::Submitted {
                    detail: "Broadcast; waiting for confirmations.".into(),
                },
                // First send only: the node refused it or the final checks stopped it, so these bytes
                // never reached the network. After an earlier unclear attempt that is no longer known.
                ("rejected" | "not-sent", true) => TaskOutcome::NotBroadcast {
                    reason: detail,
                    retry_at: Some(ctx.now() + RETRY_MS),
                    block_schedule: false,
                },
                _ => TaskOutcome::Ambiguous { detail },
            }
        }
    };
    run(storage.finish_task(&task.id, outcome, ctx.now()))?;
    Ok(())
}

/// Checks submitted and unclear transactions (manual and scheduled) against the chain.
/// A scheduled one that is not visible is re-sent with the SAME bytes, unless another pending
/// transaction holds its nonce (a pending conflict is not proof of replacement: keep waiting).
fn reconcile<C: Context>(ctx: &C, now: i64) -> Result<(), AppError> {
    let storage = ctx.storage();
    for task in run(storage.tasks_in(&["submitted", "ambiguous"]))? {
        let (Some(hash), Some(nonce)) = (task.tx_hash, task.nonce.clone()) else {
            continue;
        };
        let key = LaneKey::new(&task.chain_id, task.account);
        if ctx.lanes().is_busy(&key) {
            continue;
        }
        let rpc = if task.kind == TaskKind::Manual {
            "selected"
        } else {
            "scheduled"
        };
        let reply = match ctx.bridge().call(
            "internal.tx.reconcile",
            json!({ "hash": hex0x(&hash), "from": hex0x(&task.account), "nonce": nonce, "rpc": rpc }),
        ) {
            Ok(reply) => reply,
            Err(e) => {
                // RPC trouble: try again next pass, and say why on the payment.
                let note = short(&format!(
                    "Broadcast; the confirmation check failed, retrying: {e}"
                ));
                run(storage.note_submitted(&task.id, &note))?;
                continue;
            }
        };
        let detail = reply
            .get("detail")
            .and_then(Value::as_str)
            .map(short)
            .unwrap_or_default();
        // A manual send in a block (not yet deep enough): "included", once. Confirmation follows.
        let included = reply
            .get("confirmations")
            .and_then(Value::as_u64)
            .is_some_and(|n| n >= 1);
        if task.kind == TaskKind::Manual
            && included
            && matches!(
                reply.get("state").and_then(Value::as_str),
                Some("pending" | "confirmed")
            )
        {
            record(
                ctx,
                tx_event("transaction.included", &task.chain_id, hash, now).wallet(task.account),
            );
        }
        let outcome = match reply.get("state").and_then(Value::as_str) {
            Some("confirmed") => {
                let number = reply
                    .get("blockNumber")
                    .and_then(Value::as_str)
                    .and_then(|n| n.parse::<i64>().ok());
                let block = reply
                    .get("blockHash")
                    .and_then(Value::as_str)
                    .and_then(|h| hex::decode(h.strip_prefix("0x")?).ok()?.try_into().ok());
                let status = reply.get("receiptStatus").and_then(Value::as_u64);
                match (number, block, status) {
                    (Some(block_number), Some(block_hash), Some(s @ 0..=1)) => {
                        Some(TaskOutcome::Confirmed {
                            block_number,
                            block_hash,
                            receipt_status: s as u8,
                        })
                    }
                    _ => None,
                }
            }
            Some("conflict") => Some(TaskOutcome::Conflict { reason: detail }),
            Some("pending") if task.state == "ambiguous" => Some(TaskOutcome::Submitted {
                detail: "Seen on the network; waiting for confirmations.".into(),
            }),
            Some("pending") => {
                run(storage.note_submitted(&task.id, &detail))?;
                None
            }
            Some("not-found")
                if task.kind == TaskKind::Scheduled
                    && task.raw_tx.is_some()
                    && reply.get("pendingConflict").and_then(Value::as_bool) != Some(true)
                    && task.broadcast_attempts < MAX_REBROADCASTS =>
            {
                let authorized =
                    run(storage.scheduled_task_authorized(&task.id, now)).unwrap_or(false);
                if let Some(guard) = authorized
                    .then(|| ctx.lanes().try_acquire_scheduled(&key, &task.id, now))
                    .flatten()
                {
                    let c = ctx.clone();
                    let t = task.clone();
                    ctx.spawn(Box::new(move || {
                        let _guard = guard;
                        if let Err(e) = broadcast(&c, &t) {
                            c.report(&e);
                        }
                    }));
                }
                None
            }
            _ => None,
        };
        if let Some(outcome) = outcome {
            run(storage.finish_task(&task.id, outcome, ctx.now()))?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::schedules::{CreateScheduleInput, MAX_FEE_CAP_WEI, create_with, validate};
    use std::collections::VecDeque;
    use std::sync::atomic::{AtomicI64, Ordering};
    use zeroize::Zeroizing;

    /// Anvil's account 0 for the test phrase: the account of the fixture wallet below.
    const ACCOUNT: &str = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
    const PHRASE: &str = "test test test test test test test test test test test junk";
    const PRIVATE_KEY: &str = "ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";

    /// What internal.grant.state and internal.schedule.prepareRedemption report about the delegation
    /// framework: not paused, every pinned contract running its pinned code.
    fn framework() -> Value {
        let mut hashes = serde_json::Map::new();
        for (_, address, hash) in crate::signing::grant::PINS {
            hashes.insert(address.to_checksum(None), json!(hash.to_string()));
        }
        json!({ "paused": false, "codeHashes": hashes })
    }

    /// A real unsigned EIP-1559 call to `to` carrying `data`, as internal.schedule.prepareRedemption
    /// returns it (1 gwei, 150,000 gas), with the framework report.
    fn prepared_call(to: &str, value_wei: &str, data: &str, nonce: u64) -> Value {
        use alloy_consensus::SignableTransaction;
        let tx = alloy_consensus::TxEip1559 {
            chain_id: 11_155_111,
            nonce,
            gas_limit: 150_000,
            max_fee_per_gas: 1_000_000_000,
            max_priority_fee_per_gas: 1_000_000,
            to: alloy_primitives::TxKind::Call(to.parse().unwrap()),
            value: value_wei.parse().unwrap(),
            access_list: Default::default(),
            input: hex::decode(data.trim_start_matches("0x")).unwrap().into(),
        };
        let mut v = framework();
        v["ok"] = json!(true);
        v["unsigned"] = json!(format!("0x{}", hex::encode(tx.encoded_for_signing())));
        v["approvalId"] = json!(format!("{:#x}", tx.signature_hash()));
        v["nonce"] = json!(nonce.to_string());
        v
    }
    /// The redemption exactly as the scheduler asked for it.
    fn prepared_redemption(p: &Value, nonce: u64) -> Value {
        prepared_call(
            &crate::signing::grant::DELEGATION_MANAGER.to_checksum(None),
            "0",
            p["data"].as_str().unwrap(),
            nonce,
        )
    }
    const RECIPIENT: &str = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const T0: i64 = 1_800_000_000_000; // the first occurrence, on a fake clock
    const DAY: i64 = 86_400_000;
    const HOUR: i64 = 3_600_000;
    const PIN: &str = "4821";
    const PASSWORD: &str = "test-only long password";

    /// Stands in for the Node bridge. Daily occurrences at T0 + k days (UTC), scripted results.
    struct FakeBridge {
        storage: Arc<Storage>,
        calls: Mutex<Vec<(String, Value)>>,
        prepare: Mutex<VecDeque<Value>>,
        broadcast: Mutex<VecDeque<Value>>,
        reconcile: Mutex<VecDeque<Value>>,
        nonce: AtomicI64,
        saved_before_broadcast: Mutex<Vec<bool>>,
    }

    impl FakeBridge {
        fn pop(q: &Mutex<VecDeque<Value>>, default: Value) -> Value {
            q.lock().unwrap().pop_front().unwrap_or(default)
        }
    }

    impl Bridge for FakeBridge {
        fn call(&self, method: &str, p: Value) -> Result<Value, AppError> {
            self.calls
                .lock()
                .unwrap()
                .push((method.to_owned(), p.clone()));
            let i = |k: &str| p[k].as_i64().unwrap();
            match method {
                "internal.schedule.next" => {
                    let (from, count) = (i("fromIndex"), i("count"));
                    let not_after = p["notAfter"].as_i64().unwrap_or(i64::MAX);
                    Ok(json!(
                        (from..from + count)
                            .map(|k| (k, T0 + k * DAY))
                            .take_while(|(_, at)| *at <= not_after)
                            .map(|(k, at)| json!({ "index": k, "at": at }))
                            .collect::<Vec<_>>()
                    ))
                }
                "internal.grant.state" => {
                    let mut v = framework();
                    v["nonce"] = json!("0");
                    Ok(v)
                }
                "internal.schedule.release" => Ok(Value::Null),
                "internal.schedule.due" => {
                    let (now, grace, limit) = (i("now"), i("graceMs"), i("limit") as usize);
                    let paused = p["paused"] == true;
                    let mut items = Vec::new();
                    let mut k = i("fromIndex");
                    loop {
                        let at = T0 + k * DAY;
                        if at > i("notAfter") {
                            return Ok(json!({ "items": items, "next": null }));
                        }
                        if at > now || items.len() >= limit {
                            return Ok(json!({ "items": items, "next": { "index": k, "at": at } }));
                        }
                        let arrival = if paused {
                            "skipped"
                        } else if now < at + grace {
                            "due"
                        } else {
                            "missed"
                        };
                        items.push(json!({ "index": k, "at": at, "arrival": arrival }));
                        k += 1;
                    }
                }
                "internal.schedule.prepareRedemption" => {
                    let n = self.nonce.fetch_add(1, Ordering::SeqCst);
                    Ok(Self::pop(
                        &self.prepare,
                        prepared_redemption(&p, n.unsigned_abs()),
                    ))
                }
                "internal.tx.broadcast" => {
                    // The bytes and the tracked hash must already be saved when broadcast starts.
                    let task = tauri::async_runtime::block_on(
                        self.storage.task(p["taskId"].as_str().unwrap()),
                    )
                    .unwrap()
                    .unwrap();
                    let tracked = tauri::async_runtime::block_on(
                        self.storage
                            .list_tracked_transactions(sch::SEPOLIA, task.account),
                    )
                    .unwrap();
                    let saved = task.state == "broadcasting"
                        && task.raw_tx.as_deref().map(hex0x).as_deref() == p["raw"].as_str()
                        && tracked
                            .iter()
                            .any(|t| Some(t.tx_hash.as_str()) == p["hash"].as_str());
                    self.saved_before_broadcast.lock().unwrap().push(saved);
                    Ok(Self::pop(
                        &self.broadcast,
                        json!({ "status": "accepted", "hash": p["hash"], "detail": "ok" }),
                    ))
                }
                "internal.tx.reconcile" => {
                    let reply = Self::pop(
                        &self.reconcile,
                        json!({ "state": "pending", "detail": "in mempool" }),
                    );
                    match reply.get("error").and_then(Value::as_str) {
                        Some(e) => Err(AppError::Backend(e.into())),
                        None => Ok(reply),
                    }
                }
                _ => Err(AppError::Backend(format!("unexpected {method}"))),
            }
        }
    }

    struct Inner {
        storage: Arc<Storage>,
        bridge: FakeBridge,
        lanes: Arc<Lanes>,
        now: AtomicI64,
        errors: Mutex<Vec<String>>,
        monitor: Monitor,
        changed: AtomicI64,
        _dir: tempfile::TempDir,
    }

    #[derive(Clone)]
    struct TestCtx(Arc<Inner>);

    impl Context for TestCtx {
        fn storage(&self) -> &Storage {
            &self.0.storage
        }
        fn bridge(&self) -> &dyn Bridge {
            &self.0.bridge
        }
        fn lanes(&self) -> &Arc<Lanes> {
            &self.0.lanes
        }
        fn now(&self) -> i64 {
            self.0.now.load(Ordering::SeqCst)
        }
        fn spawn(&self, job: Box<dyn FnOnce() + Send>) {
            job(); // deterministic: workers run inline
        }
        fn reconcile_due(&self, _: i64) -> bool {
            true
        }
        fn report(&self, error: &AppError) {
            self.0.errors.lock().unwrap().push(error.to_string());
        }
        fn monitor(&self) -> &Monitor {
            &self.0.monitor
        }
        fn notifications_changed(&self) {
            self.0.changed.fetch_add(1, Ordering::SeqCst);
        }
    }

    impl TestCtx {
        fn new() -> Self {
            let dir = tempfile::tempdir().unwrap();
            let storage = Arc::new(Storage::new(dir.path().join("profiles")));
            run(storage.create_profile("sched".into(), Zeroizing::new(PASSWORD.into()))).unwrap();
            run(crate::commands::wallet::manage(
                &storage,
                "wallet.import".into(),
                json!({"name": "throwaway", "passphrase": PIN, "mnemonic": PHRASE}),
            ))
            .unwrap();
            let bridge = FakeBridge {
                storage: storage.clone(),
                calls: Mutex::default(),
                prepare: Mutex::default(),
                broadcast: Mutex::default(),
                reconcile: Mutex::default(),
                nonce: AtomicI64::new(7),
                saved_before_broadcast: Mutex::default(),
            };
            Self(Arc::new(Inner {
                storage,
                bridge,
                lanes: Arc::default(),
                now: AtomicI64::new(T0 - DAY),
                errors: Mutex::default(),
                monitor: Monitor::default(),
                changed: AtomicI64::new(0),
                _dir: dir,
            }))
        }
        fn at(&self, t: i64) -> i64 {
            self.0.now.store(t, Ordering::SeqCst);
            t
        }
        fn tick(&self, t: i64) {
            let now = self.at(t);
            tick(self, now).unwrap();
        }
        fn calls(&self, method: &str) -> Vec<Value> {
            self.0
                .bridge
                .calls
                .lock()
                .unwrap()
                .iter()
                .filter(|(m, _)| m == method)
                .map(|(_, p)| p.clone())
                .collect()
        }
        fn script(&self, q: &str, v: Value) {
            let b = &self.0.bridge;
            let q = match q {
                "prepare" => &b.prepare,
                "broadcast" => &b.broadcast,
                "reconcile" => &b.reconcile,
                _ => panic!("Unknown bridge script queue: {q}"),
            };
            q.lock().unwrap().push_back(v);
        }
        fn input(&self) -> CreateScheduleInput {
            CreateScheduleInput {
                wallet: "throwaway".into(),
                account: ACCOUNT.into(),
                chain_id: sch::SEPOLIA.into(),
                recipient: RECIPIENT.into(),
                amount_wei: "1000000000000000".into(),
                recurrence: Recurrence::Daily,
                start_local: "2027-01-15T08:00".into(),
                timezone: "UTC".into(),
                grace_ms: HOUR as f64,
                max_amount_wei: "1000000000000000".into(),
                max_total_wei: None,
                max_payments: Some(10),
                fee_cap_wei: "1000000000000000".into(),
                valid_until: (T0 + 30 * DAY) as f64,
                label: Some("rent".into()),
            }
        }
        fn create(&self) -> String {
            let now = self.now();
            let v = validate(&self.input(), now).unwrap();
            create_with(self.storage(), self.bridge(), v, PIN, now)
                .unwrap()
                .id
        }
        fn occurrences(&self, id: &str) -> Vec<sch::OccurrenceView> {
            let mut v = run(self.storage().list_occurrences(id)).unwrap();
            v.sort_by_key(|o| o.index);
            v
        }
    }

    #[test]
    fn create_validates_and_authorizes_once_with_a_fresh_pin() {
        let ctx = TestCtx::new();
        let now = ctx.now();
        let mut bad = ctx.input();
        bad.chain_id = "eip155:1".into();
        assert!(validate(&bad, now).is_err(), "mainnet refused");
        let mut bad = ctx.input();
        bad.grace_ms = 23.0 * HOUR as f64;
        assert!(
            validate(&bad, now).is_err(),
            "grace must be shorter than a (DST) day"
        );
        let mut bad = ctx.input();
        bad.amount_wei = "2000000000000000".into();
        assert!(validate(&bad, now).is_err(), "amount above max");
        let mut bad = ctx.input();
        bad.fee_cap_wei = (MAX_FEE_CAP_WEI + 1).to_string();
        assert!(validate(&bad, now).is_err(), "fee cap above the ceiling");
        let mut ok = ctx.input();
        ok.fee_cap_wei = MAX_FEE_CAP_WEI.to_string();
        assert!(validate(&ok, now).is_ok(), "the ceiling itself is allowed");
        let mut bad = ctx.input();
        bad.amount_wei = "1e15".into();
        assert!(validate(&bad, now).is_err(), "no float amounts");
        let v = validate(&ctx.input(), now).unwrap();
        for pin in ["", "12345", "abcd"] {
            assert!(
                create_with(ctx.storage(), ctx.bridge(), v.clone(), pin, now).is_err(),
                "{pin:?} must be refused"
            );
        }
        assert!(
            ctx.calls("internal.schedule.next").is_empty(),
            "invalid PINs are refused before asking Node to plan a schedule"
        );
        assert!(
            create_with(ctx.storage(), ctx.bridge(), v.clone(), "0000", now).is_err(),
            "wrong PIN"
        );
        // allowed by the schedule's own fields, but above the wallet's spending limit (0.01 ETH default)
        let mut over = ctx.input();
        over.amount_wei = "20000000000000000".into();
        over.max_amount_wei = "20000000000000000".into();
        let over = validate(&over, now).unwrap();
        let err = create_with(ctx.storage(), ctx.bridge(), over, PIN, now).unwrap_err();
        assert!(
            err.to_string().contains("above your limit of 0.01 ETH"),
            "over the spending policy: {err}"
        );
        assert!(
            run(ctx.storage().list_schedules()).unwrap().is_empty(),
            "nothing saved after a failed authorization"
        );

        let id = ctx.create();
        let view = run(ctx.storage().get_schedule(&id)).unwrap().unwrap();
        assert_eq!(
            (view.status.as_str(), view.next_run_at),
            ("active", Some(T0 as f64))
        );
        let visible = serde_json::to_string(&view).unwrap();
        assert!(!visible.contains(PRIVATE_KEY) && !visible.contains(PHRASE));
    }

    #[test]
    fn scheduled_payment_is_signed_saved_before_broadcast_and_reconciled_to_confirmed() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        run(ctx.storage().lock()).unwrap();
        run(ctx
            .storage()
            .unlock("sched".into(), Zeroizing::new(PASSWORD.into())))
        .unwrap();
        ctx.tick(T0 - 1);
        assert!(
            ctx.calls("internal.schedule.prepareRedemption").is_empty(),
            "nothing before its time"
        );

        ctx.tick(T0 + 1_000);
        let o = &ctx.occurrences(&id)[0];
        assert_eq!(o.status, "submitted");
        assert_eq!(
            *ctx.0.bridge.saved_before_broadcast.lock().unwrap(),
            vec![true]
        );
        let signs = ctx.calls("internal.schedule.prepareRedemption");
        assert_eq!(signs.len(), 1);
        // Exactly the redemption of the payment's own grant, from the session key; the grant pays
        // this schedule's recipient this amount.
        let view = run(ctx.storage().get_schedule(&id)).unwrap().unwrap();
        let row = run(ctx
            .storage()
            .schedule_grant(&view.authorization.id, T0 + 1_000))
        .unwrap()
        .unwrap();
        let grant: StoredDelegation = serde_json::from_str(&row.delegation).unwrap();
        assert_eq!(
            signs[0]["data"].as_str(),
            Some(hex0x(&grant.redemption_calldata().unwrap()).as_str())
        );
        assert_eq!(signs[0]["from"].as_str(), Some(view.account.as_str()));
        assert_eq!(
            grant.execution(),
            Some((
                RECIPIENT.parse().unwrap(),
                U256::from(1_000_000_000_000_000u64),
                Default::default()
            ))
        );
        // The PIN and the keys never go to Node: the wallet core signs.
        for (method, p) in ctx.0.bridge.calls.lock().unwrap().iter() {
            assert!(p.get("pin").is_none(), "{method} must not carry the PIN");
            let request = p.to_string();
            assert!(!request.contains(PRIVATE_KEY) && !request.contains(PHRASE));
        }
        let view = run(ctx.storage().get_schedule(&id)).unwrap().unwrap();
        assert_eq!(view.authorization.payments_used, 1);
        assert_eq!(view.next_run_at, Some((T0 + DAY) as f64));
        assert_eq!(ctx.0.lanes.busy_count(), 0, "lane released");

        // A failed confirmation check is shown on the payment, then replaced by its progress.
        ctx.script(
            "reconcile",
            json!({ "error": "The wallet couldn't verify this against the Ethereum network right now" }),
        );
        ctx.tick(T0 + 30_000);
        let o = &ctx.occurrences(&id)[0];
        assert_eq!(o.status, "submitted");
        assert!(
            o.reason.as_deref().is_some_and(|r| r
                .starts_with("Broadcast; the confirmation check failed")
                && r.contains("couldn't verify")),
            "{:?}",
            o.reason
        );
        ctx.script("reconcile", json!({ "state": "pending", "confirmations": 1, "detail": "Included; 1 of 3 confirmations." }));
        ctx.tick(T0 + 45_000);
        assert_eq!(
            ctx.occurrences(&id)[0].reason.as_deref(),
            Some("Included; 1 of 3 confirmations.")
        );

        ctx.script("reconcile", json!({ "state": "confirmed", "blockNumber": "123", "blockHash": format!("0x{}", "cd".repeat(32)), "receiptStatus": 1, "detail": "Confirmed." }));
        ctx.tick(T0 + 60_000);
        assert_eq!(ctx.occurrences(&id)[0].status, "confirmed");
        // tracked under the transaction's sender, the session key
        let account = addr20(&view.account).unwrap();
        let tracked = run(ctx
            .storage()
            .list_tracked_transactions(sch::SEPOLIA, account))
        .unwrap();
        assert_eq!(
            (
                tracked[0].status.as_str(),
                tracked[0].block_number.as_deref()
            ),
            ("included", Some("123"))
        );
        assert!(
            ctx.0.errors.lock().unwrap().is_empty(),
            "{:?}",
            ctx.0.errors.lock().unwrap()
        );
    }

    #[test]
    fn unclear_broadcast_is_resent_with_the_same_bytes_and_never_resigned() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        ctx.script(
            "broadcast",
            json!({ "status": "unknown", "detail": "timed out" }),
        );
        ctx.tick(T0 + 1_000);
        let tasks = run(ctx.storage().tasks_in(&["ambiguous"])).unwrap();
        assert_eq!(tasks.len(), 1);
        assert_eq!(ctx.occurrences(&id)[0].status, "submitted");

        // A pending transaction holds the nonce: not proof of replacement, so no re-send.
        ctx.script(
            "reconcile",
            json!({ "state": "not-found", "pendingConflict": true }),
        );
        ctx.tick(T0 + 30_000);
        assert_eq!(ctx.calls("internal.tx.broadcast").len(), 1);

        // Not visible at all: re-send exactly the same bytes.
        ctx.script(
            "reconcile",
            json!({ "state": "not-found", "pendingConflict": false }),
        );
        ctx.tick(T0 + 60_000);
        let sends = ctx.calls("internal.tx.broadcast");
        assert_eq!(sends.len(), 2);
        assert_eq!(sends[0]["raw"], sends[1]["raw"]);
        assert_eq!(
            ctx.calls("internal.schedule.prepareRedemption").len(),
            1,
            "never signed again"
        );
        assert_eq!(
            run(ctx.storage().tasks_in(&["submitted"])).unwrap().len(),
            1
        );

        // Another transaction is confirmed at that nonce: recorded for review.
        ctx.script(
            "reconcile",
            json!({ "state": "conflict", "detail": "nonce 7 used by another transaction" }),
        );
        ctx.tick(T0 + 90_000);
        assert_eq!(ctx.occurrences(&id)[0].status, "needs_review");
    }

    #[test]
    fn failures_before_signing_retry_until_missed_and_policy_denials_block() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        let retry = || json!({ "ok": false, "disposition": "retry", "code": "INSUFFICIENT_ETH", "message": "Balance too low." });
        ctx.script("prepare", retry());
        ctx.tick(T0 + 1_000);
        let o = &ctx.occurrences(&id)[0];
        assert_eq!(
            (o.status.as_str(), o.next_attempt_at),
            ("queued", Some((T0 + 1_000 + RETRY_MS) as f64))
        );
        assert_eq!(
            run(ctx.storage().get_schedule(&id))
                .unwrap()
                .unwrap()
                .authorization
                .payments_used,
            0,
            "released"
        );
        ctx.tick(T0 + 2_000);
        assert_eq!(
            ctx.calls("internal.schedule.prepareRedemption").len(),
            1,
            "waits for the retry time"
        );
        ctx.script("prepare", retry());
        ctx.tick(T0 + 1_000 + RETRY_MS);
        assert_eq!(ctx.calls("internal.schedule.prepareRedemption").len(), 2);
        // Past the grace window: missed, needs review; never sent automatically.
        ctx.tick(T0 + HOUR + 1);
        let o = &ctx.occurrences(&id)[0];
        assert_eq!(o.status, "missed");
        assert_eq!(ctx.calls("internal.schedule.prepareRedemption").len(), 2);

        // The owner approves the missed payment, but its grant only covers its own window (the chain
        // would refuse it too): nothing is prepared, and the owner is told to pay it manually.
        assert!(run(ctx.storage().approve_missed(&o.id, T0 + HOUR + 2)).unwrap());
        ctx.tick(T0 + HOUR + 3);
        let view = run(ctx.storage().get_schedule(&id)).unwrap().unwrap();
        assert_eq!(view.status, "blocked");
        assert!(
            view.status_reason
                .unwrap()
                .contains("No grant covers this payment")
        );
        assert_eq!(ctx.calls("internal.schedule.prepareRedemption").len(), 2);
        assert_eq!(ctx.occurrences(&id)[0].status, "failed");
        assert_eq!(
            ctx.calls("internal.tx.broadcast").len(),
            0,
            "nothing was broadcast"
        );
    }

    #[test]
    fn after_a_crash_saved_bytes_are_broadcast_without_signing_again() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        let now = ctx.at(T0 + 1_000);
        // Simulate a worker that signed and saved, then PAWS quit before broadcast.
        let plan = run(ctx.storage().schedule_plan(&id)).unwrap().unwrap();
        advance(ctx.storage(), ctx.bridge(), &plan, now).unwrap();
        let occ = ctx.occurrences(&id)[0].id.clone();
        let ClaimResult::Claimed(claim) = run(ctx.storage().claim_occurrence(&occ, now)).unwrap()
        else {
            panic!()
        };
        run(ctx
            .storage()
            .record_signed(&claim.task_id, "7", [0x11; 32], &[0x02, 0x07, 0xc0], now))
        .unwrap();

        recover(&ctx, now).unwrap(); // the next unlock
        ctx.tick(now + 1);
        let sends = ctx.calls("internal.tx.broadcast");
        assert_eq!(sends.len(), 1);
        assert_eq!(sends[0]["raw"], "0x0207c0", "exactly the saved bytes");
        assert!(ctx.calls("internal.schedule.prepareRedemption").is_empty());
        assert_eq!(ctx.occurrences(&id)[0].status, "submitted");
    }

    #[test]
    fn downtime_becomes_missed_and_a_paused_schedule_skips() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        // PAWS was closed for three days.
        ctx.tick(T0 + 3 * DAY + 1_000);
        let statuses: Vec<_> = ctx
            .occurrences(&id)
            .iter()
            .map(|o| o.status.clone())
            .collect();
        assert_eq!(statuses, ["missed", "missed", "missed", "submitted"]);
        assert_eq!(
            ctx.calls("internal.schedule.prepareRedemption").len(),
            1,
            "only the one inside its grace window"
        );

        assert!(run(ctx.storage().pause_schedule(&id, T0 + 3 * DAY + 2_000)).unwrap());
        ctx.tick(T0 + 5 * DAY + 1_000);
        let statuses: Vec<_> = ctx
            .occurrences(&id)
            .iter()
            .map(|o| o.status.clone())
            .collect();
        assert_eq!(&statuses[4..], ["skipped", "skipped"]);
        assert!(run(ctx.storage().resume_schedule(&id, T0 + 5 * DAY + 2_000)).unwrap());
        ctx.tick(T0 + 5 * DAY + 3_000);
        assert_eq!(
            ctx.calls("internal.schedule.prepareRedemption").len(),
            1,
            "skipped payments are never paid after resuming"
        );
    }

    #[test]
    fn a_schedule_with_more_payments_than_one_revocation_carries_is_refused() {
        let ctx = TestCtx::new();
        let now = ctx.now();
        let mut i = ctx.input();
        i.valid_until = (T0 + 90 * DAY) as f64;
        i.max_payments = Some(56);
        let v = validate(&i, now).unwrap();
        let err = create_with(ctx.storage(), ctx.bridge(), v, PIN, now).unwrap_err();
        assert!(err.to_string().contains("at most 55 payments"), "{err}");
        i.max_payments = Some(55);
        let v = validate(&i, now).unwrap();
        assert!(create_with(ctx.storage(), ctx.bridge(), v, PIN, now).is_ok());
    }

    #[test]
    fn a_revocation_disables_the_cancelled_schedules_grants_only_once_confirmed() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        // live grants are not revocable: the scheduler must stop using them first (cancel)
        let (_, live) = run(ctx.storage().revocable_grants(&id, ctx.now()))
            .unwrap()
            .unwrap();
        assert!(live.is_empty());
        assert!(run(ctx.storage().cancel_schedule(&id, ctx.now())).unwrap());
        let (wallet, grants) = run(ctx.storage().revocable_grants(&id, ctx.now()))
            .unwrap()
            .unwrap();
        assert_eq!((wallet.as_str(), grants.len()), ("throwaway", 10));
        let hashes: Vec<[u8; 32]> = grants.iter().map(|g| g.delegation_hash).collect();
        let (confirmed, reverted) = ([0x42; 32], [0x43; 32]);
        run(ctx.storage().insert_revocation(
            reverted,
            &wallet,
            false,
            [0x11; 20],
            3,
            &hashes,
            ctx.now(),
        ))
        .unwrap();
        // pending: not offered for revoking a second time
        let (_, while_pending) = run(ctx.storage().revocable_grants(&id, ctx.now()))
            .unwrap()
            .unwrap();
        assert!(while_pending.is_empty());
        // then reverted: the grants stay unused here and can be revoked again
        ctx.tick(ctx.now());
        ctx.script(
            "reconcile",
            json!({ "state": "confirmed", "blockNumber": "9", "blockHash": format!("0x{}", "ab".repeat(32)), "receiptStatus": 0, "detail": "Reverted." }),
        );
        ctx.tick(ctx.now());
        assert!(run(ctx.storage().pending_revocations()).unwrap().is_empty());
        let (_, again) = run(ctx.storage().revocable_grants(&id, ctx.now()))
            .unwrap()
            .unwrap();
        assert_eq!(again.len(), 10, "still revocable after a failure");

        run(ctx.storage().insert_revocation(
            confirmed,
            &wallet,
            false,
            [0x11; 20],
            4,
            &hashes,
            ctx.now(),
        ))
        .unwrap();
        ctx.script(
            "reconcile",
            json!({ "state": "confirmed", "blockNumber": "10", "blockHash": format!("0x{}", "cd".repeat(32)), "receiptStatus": 1, "detail": "Confirmed." }),
        );
        ctx.tick(ctx.now());
        assert!(run(ctx.storage().pending_revocations()).unwrap().is_empty());
        let (_, left) = run(ctx.storage().revocable_grants(&id, ctx.now()))
            .unwrap()
            .unwrap();
        assert!(left.is_empty(), "disabled once confirmed");
    }

    #[test]
    fn a_freeze_stops_every_schedule_of_the_wallet_when_signed() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        run(ctx.storage().insert_revocation(
            [0x44; 32],
            "throwaway",
            true,
            [0x11; 20],
            5,
            &[],
            ctx.now(),
        ))
        .unwrap();
        let view = run(ctx.storage().get_schedule(&id)).unwrap().unwrap();
        assert_eq!(view.status, "blocked");
        assert!(view.status_reason.unwrap().contains("frozen"));
        assert!(
            run(ctx
                .storage()
                .schedule_grant(&view.authorization.id, T0 + 1_000))
            .unwrap()
            .is_none()
        );
        ctx.tick(T0 + 1_000);
        assert!(ctx.calls("internal.schedule.prepareRedemption").is_empty());
    }

    #[test]
    fn an_open_manual_send_goes_first_on_its_lane() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        // Scheduled payments are sent by the wallet's session key, so its lane is the one that waits.
        let sender = run(ctx.storage().get_schedule(&id))
            .unwrap()
            .unwrap()
            .account;
        let lane = LaneKey::new(sch::SEPOLIA, addr20(&sender).unwrap());
        ctx.0.lanes.open_manual("send-1", lane, T0 + 120_000);
        ctx.tick(T0 + 1_000);
        assert!(
            ctx.calls("internal.schedule.prepareRedemption").is_empty(),
            "waits for the manual send"
        );
        assert_eq!(ctx.occurrences(&id)[0].status, "queued");
        ctx.0.lanes.close_manual("send-1");
        ctx.tick(T0 + 2_000);
        assert_eq!(ctx.calls("internal.schedule.prepareRedemption").len(), 1);
    }

    #[test]
    fn malformed_or_unauthorized_preparations_are_never_broadcast() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        ctx.script(
            "prepare",
            json!({ "ok": true, "unsigned": "0x02c0", "approvalId": "0x1234", "nonce": "7" }),
        );
        ctx.tick(T0 + 1_000);
        assert!(ctx.calls("internal.tx.broadcast").is_empty());
        assert_eq!(
            run(ctx.storage().get_schedule(&id))
                .unwrap()
                .unwrap()
                .status,
            "blocked"
        );
        // A well-formed plain transfer instead of the grant's redemption: the wallet core refuses it,
        // gives the account lease back, and nothing is broadcast.
        let ctx = TestCtx::new();
        let id = ctx.create();
        ctx.script(
            "prepare",
            prepared_call(
                "0xbad0000000000000000000000000000000000bad",
                "1000000000000000",
                "0x",
                0,
            ),
        );
        ctx.tick(T0 + 1_000);
        assert!(ctx.calls("internal.tx.broadcast").is_empty());
        assert_eq!(ctx.calls("internal.schedule.release").len(), 1);
        let view = run(ctx.storage().get_schedule(&id)).unwrap().unwrap();
        assert_eq!(view.status, "blocked");
    }

    fn notes(ctx: &TestCtx) -> Vec<crate::storage::notifications::NotificationView> {
        let mut v = run(ctx.storage().list_notifications(
            &crate::storage::notifications::NotificationFilter {
                include_dismissed: true,
                limit: Some(200),
                ..Default::default()
            },
        ))
        .unwrap();
        v.reverse(); // oldest first
        v
    }

    fn types(ctx: &TestCtx) -> Vec<String> {
        notes(ctx).into_iter().map(|n| n.event_type).collect()
    }

    fn count(ctx: &TestCtx, t: &str) -> usize {
        types(ctx).iter().filter(|x| *x == t).count()
    }

    #[test]
    fn scheduled_lifecycle_notifications_are_recorded_once_each() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        let created = notes(&ctx);
        assert_eq!(
            created
                .iter()
                .map(|n| (n.event_type.as_str(), n.category.as_str()))
                .collect::<Vec<_>>(),
            [
                ("schedule.created", "schedule"),
                ("schedule.authorization.granted", "security")
            ]
        );
        assert_eq!(
            created[0].message,
            "Daily payment of 0.001 ETH scheduled for 8 AM."
        );
        assert!(
            !serde_json::to_string(&created)
                .unwrap()
                .contains("ows_key_"),
            "no secrets in notifications"
        );

        ctx.tick(T0 + 1_000);
        assert_eq!(count(&ctx, "schedule.payment.submitted"), 1);
        assert_eq!(
            count(&ctx, "schedule.payment.confirmed"),
            0,
            "submitted is not success"
        );
        for _ in 0..2 {
            ctx.script("reconcile", json!({ "state": "confirmed", "blockNumber": "123", "blockHash": format!("0x{}", "cd".repeat(32)), "receiptStatus": 1 }));
        }
        ctx.tick(T0 + 60_000);
        ctx.tick(T0 + 120_000); // receipt checked again
        assert_eq!(count(&ctx, "schedule.payment.confirmed"), 1);
        let confirmed = notes(&ctx)
            .into_iter()
            .find(|n| n.event_type == "schedule.payment.confirmed")
            .unwrap();
        assert_eq!(
            confirmed.resource_type.as_deref(),
            Some("occurrence"),
            "points at the scheduler's own occurrence id"
        );

        assert!(run(ctx.storage().pause_schedule(&id, T0 + 130_000)).unwrap());
        assert!(run(ctx.storage().resume_schedule(&id, T0 + 140_000)).unwrap());
        assert_eq!(
            (
                count(&ctx, "schedule.paused"),
                count(&ctx, "schedule.resumed")
            ),
            (1, 1)
        );

        // Revoke, then cancel: exactly one revocation notification, in the security category.
        assert!(run(ctx.storage().revoke_authorization(&id, T0 + 150_000)).unwrap());
        assert!(run(ctx.storage().cancel_schedule(&id, T0 + 160_000)).unwrap());
        let revoked: Vec<_> = notes(&ctx)
            .into_iter()
            .filter(|n| n.event_type == "schedule.authorization.revoked")
            .collect();
        assert_eq!(revoked.len(), 1);
        assert_eq!(
            (revoked[0].category.as_str(), revoked[0].message.as_str()),
            ("security", "Scheduled signing authorization revoked.")
        );
        assert!(
            notes(&ctx)
                .iter()
                .all(|n| n.event_type != "transaction.failed")
        );
    }

    #[test]
    fn missed_failed_and_spending_limit_notifications() {
        let ctx = TestCtx::new();
        let now = ctx.now();
        let mut input = ctx.input();
        input.max_payments = Some(4);
        let id = create_with(
            ctx.storage(),
            ctx.bridge(),
            validate(&input, now).unwrap(),
            PIN,
            now,
        )
        .unwrap()
        .id;
        // PAWS closed for three days: three missed (one notification each), one sent.
        ctx.tick(T0 + 3 * DAY + 1_000);
        let missed: Vec<_> = notes(&ctx)
            .into_iter()
            .filter(|n| n.event_type == "schedule.payment.missed")
            .collect();
        assert_eq!(missed.len(), 3);
        assert_eq!(
            missed[0].message,
            "Your scheduled payment was missed while PAWS was closed."
        );
        ctx.tick(T0 + 3 * DAY + 2_000);
        assert_eq!(count(&ctx, "schedule.payment.missed"), 3, "not repeated");
        assert!(
            ctx.occurrences(&id)[..3]
                .iter()
                .all(|o| o.status == "missed"),
            "missed stays missed until reviewed"
        );

        // A refusal (not the grant's redemption): failed (and the schedule blocked).
        ctx.script(
            "prepare",
            prepared_call(ACCOUNT, "1000000000000000", "0x", 7),
        );
        ctx.tick(T0 + 4 * DAY + 1_000);
        assert_eq!(count(&ctx, "schedule.payment.failed"), 1);

        // Spending limit: a fresh schedule allowed one payment.
        let ctx = TestCtx::new();
        let mut input = ctx.input();
        input.max_payments = Some(1);
        create_with(
            ctx.storage(),
            ctx.bridge(),
            validate(&input, ctx.now()).unwrap(),
            PIN,
            ctx.now(),
        )
        .unwrap();
        ctx.tick(T0 + 1_000);
        ctx.tick(T0 + DAY + 1_000);
        assert_eq!(count(&ctx, "schedule.spending_limit.reached"), 1);
        ctx.tick(T0 + DAY + 2_000);
        assert_eq!(count(&ctx, "schedule.spending_limit.reached"), 1);
    }

    #[test]
    fn cancelling_discards_a_payment_signed_but_never_sent_and_dismissing_changes_nothing() {
        let ctx = TestCtx::new();
        let id = ctx.create();
        let now = ctx.at(T0 + 1_000);
        let plan = run(ctx.storage().schedule_plan(&id)).unwrap().unwrap();
        advance(ctx.storage(), ctx.bridge(), &plan, now).unwrap();
        let occ = ctx.occurrences(&id)[0].id.clone();
        let ClaimResult::Claimed(claim) = run(ctx.storage().claim_occurrence(&occ, now)).unwrap()
        else {
            panic!()
        };
        run(ctx
            .storage()
            .record_signed(&claim.task_id, "7", [0x11; 32], &[0x02, 0x07, 0xc0], now))
        .unwrap();

        // Dismissing a notification never touches the schedule.
        let granted = notes(&ctx)
            .into_iter()
            .find(|n| n.event_type == "schedule.authorization.granted")
            .unwrap();
        assert!(run(ctx.storage().dismiss_notification(&granted.id, now)).unwrap());
        assert_eq!(
            run(ctx.storage().get_schedule(&id))
                .unwrap()
                .unwrap()
                .status,
            "active"
        );

        // Cancel while signed bytes wait: they are discarded, never broadcast; no new signing.
        assert!(run(ctx.storage().cancel_schedule(&id, now + 1)).unwrap());
        recover(&ctx, now + 2).unwrap();
        ctx.tick(now + 3);
        assert!(ctx.calls("internal.tx.broadcast").is_empty());
        assert!(ctx.calls("internal.schedule.prepareRedemption").is_empty());
        let task = run(ctx.storage().task(&claim.task_id)).unwrap().unwrap();
        assert_eq!(
            (task.state.as_str(), task.raw_tx.is_none()),
            ("failed", true)
        );
        assert_eq!(ctx.occurrences(&id)[0].status, "skipped");
        let view = run(ctx.storage().get_schedule(&id)).unwrap().unwrap();
        assert_eq!(
            (
                view.status.as_str(),
                view.authorization.status.as_str(),
                view.authorization.payments_used
            ),
            ("cancelled", "revoked", 0)
        );
        assert_eq!(count(&ctx, "schedule.authorization.revoked"), 1);
    }

    #[test]
    fn manual_sends_are_included_then_confirmed_with_the_saved_amount() {
        let ctx = TestCtx::new();
        let hash = [0x44; 32];
        let account = addr20(ACCOUNT).unwrap();
        let s = ctx.storage();
        run(s.upsert_tx_context(
            &crate::storage::notifications::TxContext {
                chain_id: sch::SEPOLIA.into(),
                tx_hash: hash,
                kind: TxKind::Send,
                account,
                recipient: Some([0xbb; 20]),
                nonce: "7".into(),
                amount: Some("0.01".into()),
                asset: Some("ETH".into()),
                resource_id: None,
            },
            T0,
        ))
        .unwrap();
        run(s.begin_manual_task("m1", sch::SEPOLIA, account, T0)).unwrap();
        run(s.manual_signed("m1", "7", hash, T0)).unwrap();
        run(s.mark_broadcasting("m1", T0)).unwrap();
        run(s.finish_task(
            "m1",
            TaskOutcome::Submitted {
                detail: "ok".into(),
            },
            T0,
        ))
        .unwrap();
        ctx.script("reconcile", json!({ "state": "pending", "confirmations": 1, "detail": "Included; 1 of 3 confirmations." }));
        ctx.tick(T0 + 1_000);
        assert_eq!(types(&ctx), ["transaction.included"]);
        ctx.script("reconcile", json!({ "state": "confirmed", "confirmations": 3, "blockNumber": "50", "blockHash": format!("0x{}", "ab".repeat(32)), "receiptStatus": 1 }));
        ctx.tick(T0 + 30_000);
        let confirmed = notes(&ctx)
            .into_iter()
            .find(|n| n.event_type == "transaction.confirmed")
            .unwrap();
        assert_eq!(confirmed.message, "You successfully sent 0.01 ETH.");
        assert_eq!(confirmed.tx_hash.as_deref(), Some(hex0x(&hash).as_str()));
        assert!(confirmed.metadata.contains("\"to\":\"0xbbbb"));
        ctx.tick(T0 + 60_000);
        assert_eq!(count(&ctx, "transaction.confirmed"), 1);
    }

    #[test]
    fn a_swap_approval_and_the_swap_are_confirmed_separately() {
        let ctx = TestCtx::new();
        let account = addr20(ACCOUNT).unwrap();
        for (hash, kind, nonce) in [
            ([0x51; 32], TxKind::SwapApprove, "1"),
            ([0x52; 32], TxKind::Swap, "2"),
        ] {
            run(ctx.storage().upsert_tx_context(
                &crate::storage::notifications::TxContext {
                    chain_id: sch::SEPOLIA.into(),
                    tx_hash: hash,
                    kind,
                    account,
                    recipient: None,
                    nonce: nonce.into(),
                    amount: None,
                    asset: None,
                    resource_id: Some("q1".into()),
                },
                T0,
            ))
            .unwrap();
        }
        let block = format!("0x{}", "ab".repeat(32));
        ctx.script("reconcile", json!({ "state": "confirmed", "blockNumber": "60", "blockHash": block, "receiptStatus": 1 }));
        ctx.script("reconcile", json!({ "state": "confirmed", "blockNumber": "61", "blockHash": block, "receiptStatus": 0 }));
        ctx.tick(T0 + 1_000);
        let t = types(&ctx);
        assert!(t.contains(&"swap.approval.confirmed".to_string()));
        assert!(t.contains(&"swap.failed".to_string()));
        assert!(
            !t.contains(&"swap.confirmed".to_string()),
            "approval success is never swap success"
        );
        assert!(
            run(ctx.storage().open_swap_contexts(10))
                .unwrap()
                .is_empty()
        );
        ctx.tick(T0 + 60_000);
        assert_eq!(types(&ctx).len(), t.len(), "settled: no repeats");
        let swap_note = notes(&ctx)
            .into_iter()
            .find(|n| n.event_type == "swap.failed")
            .unwrap();
        assert_eq!(
            (
                swap_note.resource_type.as_deref(),
                swap_note.resource_id.as_deref()
            ),
            (Some("swap"), Some("q1"))
        );
    }

    /// The loop the app and the terminal host share (start_loop / run_loop / stop), on the fake
    /// clock and bridge: nothing runs before the due time, the due payment runs exactly once after a
    /// wake, and stop ends the loop with no payment left in flight.
    #[test]
    fn the_shared_loop_runs_a_due_payment_once_and_stops_on_request() {
        #[derive(Clone)]
        struct Host(TestCtx, Arc<Scheduler>);
        impl Context for Host {
            fn storage(&self) -> &Storage {
                self.0.storage()
            }
            fn bridge(&self) -> &dyn Bridge {
                self.0.bridge()
            }
            fn lanes(&self) -> &Arc<Lanes> {
                &self.1.lanes // the loop host's lanes, as in the app and the terminal
            }
            fn now(&self) -> i64 {
                self.0.now()
            }
            fn spawn(&self, job: Box<dyn FnOnce() + Send>) {
                self.1.spawn_worker(job);
            }
            fn reconcile_due(&self, now: i64) -> bool {
                self.1.reconcile_due(now)
            }
            fn report(&self, error: &AppError) {
                self.1.report(error);
            }
            fn monitor(&self) -> &Monitor {
                self.0.monitor()
            }
            fn notifications_changed(&self) {}
        }
        impl LoopHost for Host {
            fn scheduler(&self) -> &Scheduler {
                &self.1
            }
        }
        let wait_for = |what: &str, done: &dyn Fn() -> bool| {
            let until = std::time::Instant::now() + Duration::from_secs(10);
            while !done() {
                assert!(
                    std::time::Instant::now() < until,
                    "timed out waiting for {what}"
                );
                std::thread::sleep(Duration::from_millis(20));
            }
        };

        let ctx = TestCtx::new();
        let id = ctx.create();
        let host = Host(ctx.clone(), Arc::default());
        assert!(start_loop(host.clone()));
        assert!(host.1.status(true).running);
        wait_for("the first pass", &|| {
            host.1.status(true).last_tick_at.is_some()
        });
        assert!(
            ctx.calls("internal.schedule.prepareRedemption").is_empty(),
            "nothing before its time"
        );

        ctx.at(T0 + 1_000);
        host.1.wake();
        // Occurrence rows exist only once due.
        wait_for("the payment", &|| {
            ctx.occurrences(&id)
                .first()
                .is_some_and(|o| o.status == "submitted")
        });
        wait_for("the lane", &|| host.1.lanes.busy_count() == 0);
        ctx.at(T0 + 2_000);
        host.1.wake();
        wait_for("a later pass", &|| {
            host.1.status(true).last_tick_at == Some((T0 + 2_000) as f64)
        });
        assert_eq!(
            ctx.calls("internal.schedule.prepareRedemption").len(),
            1,
            "signed once"
        );
        assert_eq!(ctx.calls("internal.tx.broadcast").len(), 1, "sent once");

        host.1.stop();
        wait_for("the loop to end", &|| host.1.is_idle());
        assert!(!host.1.status(true).running);
        host.1.wake(); // no loop left to wake: a no-op, not a panic
    }
}
