// @pipeline reminders
#![cfg_attr(target_os = "windows", windows_subsystem = "windows")]
//! `paws-reminders`: PAWS personal reminders, driven by `pnpm harness remind …` (backend/cli/harness/remind.ts).
//!
//!   paws-reminders [--profile P] exec                 JSON lines in → JSON lines out (the CLI's protocol)
//!   paws-reminders [--profile P] daemon               the scheduler (started at login by the OS service)
//!   paws-reminders [--profile P] service <action>     install | uninstall | start | stop | restart | status | logs
//!   paws-reminders [--profile P] notify <test|status>
//!   paws-reminders [--profile P] doctor
//!   paws-reminders [--profile P] init [--allow-unencrypted]
//!   paws-reminders [--profile P] reset --yes          delete this profile's reminders and key (asked for by name)
//!
//! Separate from the wallet by construction: this package does not depend on the wallet crate, has no
//! network client, and stores text only. Personal reminders never create, sign or approve transactions.
mod keys;
mod model;
mod notify;
mod paths;
mod recur;
mod sched;
mod service;
mod store;

use std::io::{BufRead, Write};
use std::process::ExitCode;

use serde_json::{Value, json};

use keys::Mode;
use model::MissedPolicy;
use notify::{Notifier, SystemNotifier};
use paths::Paths;
use store::{NewReminder, Store};

const MAX_LINE: usize = 64 * 1024;

fn main() -> ExitCode {
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut profile = "default".to_string();
    if let Some(i) = args.iter().position(|a| a == "--profile") {
        if i + 1 >= args.len() {
            return fail("--profile needs a name");
        }
        profile = args.remove(i + 1);
        args.remove(i);
    }
    let profile = match model::validate_profile(&profile) {
        Ok(p) => p,
        Err(e) => return fail(&e),
    };
    let paths = match Paths::for_profile(&profile) {
        Ok(p) => p,
        Err(e) => return fail(&e),
    };
    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
    {
        Ok(rt) => rt,
        Err(e) => return fail(&format!("cannot start the runtime: {e}")),
    };
    let cmd = args.first().map(String::as_str).unwrap_or("help");
    let result: Result<Value, String> = match cmd {
        "exec" => return rt.block_on(exec_loop(&profile, &paths)),
        "daemon" => {
            let log = sched::Log::new(paths.log.clone());
            if let Err(e) = paths.ensure() {
                return fail(&e);
            }
            let r = rt.block_on(sched::run_daemon(&paths.lock, &log, &SystemNotifier, || open(&profile, &paths, false)));
            if let Err(e) = &r {
                log.line(&format!("exit: {e}"));
            }
            r.map(|()| json!({}))
        }
        "service" => service::action(args.get(1).map(String::as_str).unwrap_or(""), &profile, &paths),
        "notify" => match args.get(1).map(String::as_str) {
            Some("status") => Ok(json!(SystemNotifier.status())),
            Some("test") => SystemNotifier
                .show("This is a test reminder from PAWS. If you can read this, notifications work.")
                .map(|()| json!({ "handedToOs": true, "adapter": SystemNotifier.name(), "note": "handed to the OS; the OS decides whether it is shown" })),
            _ => Err("notify test | status".into()),
        },
        "doctor" => Ok(rt.block_on(doctor(&profile, &paths))),
        "init" => keys::init(&paths, &profile, args.iter().any(|a| a == "--allow-unencrypted"))
            .map(|m| json!({ "profile": profile, "storageMode": if m == Mode::Encrypted { "encrypted" } else { "plaintext" }, "dir": paths.dir.to_string_lossy() })),
        "reset" => reset(&profile, &paths, args.iter().any(|a| a == "--yes")),
        "version" => Ok(json!({ "name": "paws-reminders", "version": env!("CARGO_PKG_VERSION"), "schema": store::SCHEMA_VERSION })),
        _ => Err("usage: paws-reminders [--profile P] exec | daemon | service <action> | notify <test|status> | doctor | init | reset --yes | version".into()),
    };
    match result {
        Ok(v) => {
            println!("{}", json!({ "ok": true, "result": v }));
            ExitCode::SUCCESS
        }
        Err(e) => fail(&e),
    }
}

fn fail(msg: &str) -> ExitCode {
    println!("{}", json!({ "ok": false, "error": msg }));
    ExitCode::FAILURE
}

async fn open(profile: &str, paths: &Paths, create: bool) -> Result<Store, String> {
    let mode = match keys::mode(paths) {
        Some(m) => m,
        None if create => keys::init(paths, profile, false)?,
        None => {
            return Err("reminders are not set up for this profile yet (create one first)".into());
        }
    };
    match mode {
        Mode::Encrypted => {
            let key = keys::load(profile)?;
            Store::open(&paths.db, Some(&key), create).await
        }
        Mode::Plaintext => Store::open(&paths.db, None, create).await,
    }
}

async fn exec_loop(profile: &str, paths: &Paths) -> ExitCode {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout();
    let mut store: Option<Store> = None;
    let mut status = ExitCode::SUCCESS;
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let reply = if line.len() > MAX_LINE {
            json!({ "ok": false, "error": "request too large" })
        } else {
            match serde_json::from_str::<Value>(&line) {
                Err(_) => json!({ "ok": false, "error": "request is not JSON" }),
                Ok(req) => {
                    let id = req.get("id").cloned().unwrap_or(Value::Null);
                    let r = handle(&req, profile, paths, &mut store).await;
                    match r {
                        Ok(v) => json!({ "id": id, "ok": true, "result": v }),
                        Err(e) => {
                            status = ExitCode::FAILURE;
                            json!({ "id": id, "ok": false, "error": e })
                        }
                    }
                }
            }
        };
        if writeln!(out, "{reply}").and_then(|()| out.flush()).is_err() {
            break;
        }
    }
    status
}

async fn handle(
    req: &Value,
    profile: &str,
    paths: &Paths,
    store: &mut Option<Store>,
) -> Result<Value, String> {
    let op = req.get("op").and_then(Value::as_str).ok_or("missing op")?;
    let s = |k: &str| req.get(k).and_then(Value::as_str).map(str::to_string);
    let need = |k: &str| s(k).ok_or_else(|| format!("missing {k}"));
    let now = req
        .get("nowMs")
        .and_then(Value::as_i64)
        .filter(|_| cfg!(debug_assertions))
        .unwrap_or_else(sched::now_ms);
    if store.is_none() {
        *store = Some(open(profile, paths, op == "create").await?);
    }
    let st = store.as_mut().ok_or("no store")?;
    match op {
        "create" => {
            let policy = match s("missedPolicy") {
                Some(p) => MissedPolicy::parse(&p)?,
                None => MissedPolicy::NotifyOnce,
            };
            let r = NewReminder {
                title: need("title")?,
                timezone: need("timezone")?,
                start_local: need("startLocal")?,
                rrule: s("rrule"),
                missed_policy: policy,
            };
            Ok(json!(st.create(r, now).await?))
        }
        "list" => {
            st.list(&s("filter").unwrap_or_else(|| "all".into()), now)
                .await
        }
        "show" => {
            let id = need("id")?;
            Ok(
                json!({ "reminder": st.get(&id).await?, "occurrences": st.occurrences(&id, 20).await? }),
            )
        }
        "update" => st
            .update(&need("id")?, req.get("patch").ok_or("missing patch")?, now)
            .await
            .map(|r| json!(r)),
        "cancel" | "pause" | "resume" | "delete" => st.set_state(&need("id")?, op, now).await,
        "snooze" => {
            let minutes = req
                .get("minutes")
                .and_then(Value::as_i64)
                .ok_or("missing minutes")?;
            Ok(json!(st.snooze(&need("id")?, minutes, now).await?))
        }
        "retry" => Ok(json!(st.retry(&need("occurrenceId")?, now).await?)),
        "recover" => {
            let recovered = st.recover_leases(now).await?;
            let materialized = st.materialize(now).await?;
            Ok(
                json!({ "recoveredClaims": recovered, "newOccurrences": materialized, "note": "the daemon delivers pending occurrences; start it with `remind service start`" }),
            )
        }
        "counts" => st.counts().await,
        _ => Err(format!("unknown op '{}'", model::short(op))),
    }
}

async fn doctor(profile: &str, paths: &Paths) -> Value {
    let mode = keys::mode(paths);
    let credential: String = match mode {
        Some(Mode::Encrypted) => keys::load(profile).map_or_else(|e| e, |_| "key present".into()),
        Some(Mode::Plaintext) => "not used (plaintext mode)".into(),
        None => "not set up yet".into(),
    };
    let (db, counts) = match open(profile, paths, false).await {
        Ok(mut s) => (
            s.integrity().await.unwrap_or_else(|e| e),
            s.counts().await.unwrap_or(Value::Null),
        ),
        Err(e) => (e, Value::Null),
    };
    let daemon_running = std::fs::OpenOptions::new()
        .write(true)
        .open(&paths.lock)
        .map(|f| matches!(f.try_lock(), Err(std::fs::TryLockError::WouldBlock)))
        .unwrap_or(false);
    json!({
        "profile": profile,
        "dir": paths.dir.to_string_lossy(),
        "storageMode": match mode { Some(Mode::Encrypted) => "encrypted", Some(Mode::Plaintext) => "plaintext", None => "not set up" },
        "credentialStore": credential,
        "database": db,
        "counts": counts,
        "daemonRunning": daemon_running,
        "service": service::action("status", profile, paths).unwrap_or_else(|e| json!({ "error": e })),
        "notifications": SystemNotifier.status(),
        "os": std::env::consts::OS,
        "version": env!("CARGO_PKG_VERSION"),
    })
}

/// Deletes this profile's reminder files and key. Destructive, so it needs `--yes`, and it refuses while
/// the daemon holds the lock (stop or uninstall the service first).
fn reset(profile: &str, paths: &Paths, yes: bool) -> Result<Value, String> {
    if !yes {
        return Err("reset deletes every reminder of this profile and its key; re-run with --yes to confirm".into());
    }
    if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&paths.lock)
        && matches!(f.try_lock(), Err(std::fs::TryLockError::WouldBlock))
    {
        return Err("the reminder daemon is running; stop or uninstall the service first".into());
    }
    if keys::mode(paths) == Some(Mode::Encrypted) {
        keys::forget(profile)?;
    }
    if paths.dir.exists() {
        std::fs::remove_dir_all(&paths.dir)
            .map_err(|e| format!("cannot remove {}: {e}", paths.dir.display()))?;
    }
    Ok(json!({ "reset": true, "profile": profile }))
}
