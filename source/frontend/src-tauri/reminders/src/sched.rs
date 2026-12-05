// @pipeline reminders
//! The reminder scheduler: one `tick` = recover expired claims → materialize due times (missed-reminder
//! policies) → claim → notify → record. The daemon runs ticks until killed, sleeping until the next due
//! time (at most 30 s, so edits made by the CLI are picked up quickly). It holds an OS file lock so only
//! one daemon runs per profile; the database's atomic claims keep even two processes from double-firing.
//!
//! The daemon never touches the wallet: it links no wallet code, opens no network connection, and a
//! reminder is only text. Its log holds ids, counts and statuses, never reminder text.
use std::io::Write;
use std::time::Duration;

use crate::notify::Notifier;
use crate::store::Store;

pub const MAX_SLEEP_MS: i64 = 30_000;
const LOG_LIMIT_BYTES: u64 = 1_000_000;

#[derive(Default, Debug, PartialEq, Eq)]
pub struct TickReport {
    pub recovered: u64,
    pub materialized: u64,
    pub delivered: u64,
    pub failed: u64,
}

pub async fn tick(
    store: &mut Store,
    notifier: &dyn Notifier,
    worker: &str,
    now: i64,
) -> Result<TickReport, String> {
    let mut rep = TickReport {
        recovered: store.recover_leases(now).await?,
        materialized: store.materialize(now).await?,
        ..Default::default()
    };
    for c in store.claim_due(worker, now, 50).await? {
        let body = crate::model::notification_text(&c.title, c.note.as_deref());
        let outcome = notifier.show(&body);
        if outcome.is_ok() {
            rep.delivered += 1
        } else {
            rep.failed += 1
        }
        store.finish(&c, notifier.name(), outcome, now).await?;
    }
    Ok(rep)
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

pub struct Log {
    path: std::path::PathBuf,
}

impl Log {
    pub fn new(path: std::path::PathBuf) -> Self {
        Self { path }
    }
    /// One line per event; rotates to `.1` past 1 MB. Callers pass ids/counts only.
    pub fn line(&self, msg: &str) {
        if std::fs::metadata(&self.path)
            .map(|m| m.len() > LOG_LIMIT_BYTES)
            .unwrap_or(false)
        {
            let _ = std::fs::rename(&self.path, self.path.with_extension("log.1"));
        }
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&self.path)
        {
            let _ = writeln!(
                f,
                "{} {}",
                chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true),
                msg
            );
        }
    }
}

/// Runs until the process is stopped. `open` opens the store (re-tried after errors, e.g. a credential
/// store that is still locked right after login).
pub async fn run_daemon<F, Fut>(
    lock_path: &std::path::Path,
    log: &Log,
    notifier: &dyn Notifier,
    open: F,
) -> Result<(), String>
where
    F: Fn() -> Fut,
    Fut: std::future::Future<Output = Result<Store, String>>,
{
    let lock = std::fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(lock_path)
        .map_err(|e| format!("cannot open the daemon lock: {e}"))?;
    match lock.try_lock() {
        Ok(()) => {}
        Err(std::fs::TryLockError::WouldBlock) => {
            return Err("another reminder daemon is already running for this profile".into());
        }
        Err(std::fs::TryLockError::Error(e)) => {
            return Err(format!("cannot lock the daemon lock: {e}"));
        }
    }
    let worker = format!("daemon-{}", std::process::id());
    log.line(&format!(
        "start worker={worker} adapter={}",
        notifier.name()
    ));
    let mut store: Option<Store> = None;
    loop {
        if store.is_none() {
            match open().await {
                Ok(s) => {
                    log.line("store opened");
                    store = Some(s);
                }
                Err(e) => {
                    log.line(&format!("store unavailable: {e}; retrying in 30s"));
                    tokio::time::sleep(Duration::from_secs(30)).await;
                    continue;
                }
            }
        }
        let Some(s) = store.as_mut() else { continue };
        let now = now_ms();
        let sleep_ms = match tick(s, notifier, &worker, now).await {
            Ok(rep) => {
                if rep != TickReport::default() {
                    log.line(&format!(
                        "tick recovered={} materialized={} delivered={} failed={}",
                        rep.recovered, rep.materialized, rep.delivered, rep.failed
                    ));
                }
                match s.next_wake().await {
                    Ok(Some(t)) => (t - now_ms()).clamp(250, MAX_SLEEP_MS),
                    _ => MAX_SLEEP_MS,
                }
            }
            Err(e) => {
                log.line(&format!("tick error: {e}; reopening the store"));
                store = None;
                MAX_SLEEP_MS
            }
        };
        tokio::time::sleep(Duration::from_millis(
            u64::try_from(sleep_ms).unwrap_or(30_000),
        ))
        .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::MissedPolicy;
    use crate::notify::FakeNotifier;
    use crate::store::NewReminder;

    #[tokio::test]
    async fn tick_delivers_once_and_retries_failures() {
        let dir = std::env::temp_dir().join(format!("paws-rem-sched-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut s = Store::open(&dir.join("r.db"), None, true).await.unwrap();
        let start = chrono::DateTime::parse_from_rfc3339("2026-12-01T09:00:00Z")
            .unwrap()
            .timestamp_millis();
        s.create(
            NewReminder {
                title: "drink water".into(),
                timezone: "UTC".into(),
                start_local: "2026-12-01T09:00".into(),
                rrule: None,
                missed_policy: MissedPolicy::AllMissed,
            },
            start - 1,
        )
        .await
        .unwrap();
        let down = FakeNotifier {
            shown: Default::default(),
            fail: true,
        };
        let r1 = tick(&mut s, &down, "w", start).await.unwrap();
        assert_eq!((r1.materialized, r1.delivered, r1.failed), (1, 0, 1));
        let up = FakeNotifier {
            shown: Default::default(),
            fail: false,
        };
        assert_eq!(
            tick(&mut s, &up, "w", start + 1_000)
                .await
                .unwrap()
                .delivered,
            0,
            "backoff: not yet"
        );
        assert_eq!(
            tick(&mut s, &up, "w", start + 31_000)
                .await
                .unwrap()
                .delivered,
            1
        );
        assert_eq!(
            tick(&mut s, &up, "w", start + 120_000)
                .await
                .unwrap()
                .delivered,
            0,
            "never twice"
        );
        assert_eq!(up.shown.borrow().as_slice(), ["drink water"]);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn second_daemon_is_refused_by_the_lock() {
        let dir = std::env::temp_dir().join(format!("paws-rem-lock-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let p = dir.join("daemon.lock");
        let a = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&p)
            .unwrap();
        a.try_lock().unwrap();
        let b = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&p)
            .unwrap();
        assert!(matches!(
            b.try_lock(),
            Err(std::fs::TryLockError::WouldBlock)
        ));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
