// @pipeline scheduler
//! The scheduler's host in a terminal process (`paws-storage`, driven by `pnpm harness schedule run`).
//!
//! Same engine as the desktop app: `run_loop` → `recover` / `tick` / `execute_claim`, on the same
//! encrypted database (`Storage`), the same Node bridge (`Backend`, internal.* methods: Tor-only RPC,
//! delegated signing under the schedule terms, the per-account file lease) and the same account lanes.
//! What differs is only what a window does: notifications are still recorded in local data, and the
//! app delivers them the next time it opens.
//!
//! One process per profile: the profile's OS lock (storage.rs) keeps the app and a terminal from
//! running a scheduler on the same database at once; `claim_occurrence` and the one-in-flight index
//! still make every claim atomic.
use std::sync::Arc;

use super::{Bridge, Context, Lanes, LoopHost, Scheduler, now_ms};
use crate::commands::backend::Backend;
use crate::error::AppError;
use crate::notifications::monitor::Monitor;
use crate::storage::Storage;

#[derive(Clone)]
pub struct TerminalContext {
    pub storage: Arc<Storage>,
    pub backend: Arc<Backend>,
    pub scheduler: Arc<Scheduler>,
    pub monitor: Arc<Monitor>,
}

impl LoopHost for TerminalContext {
    fn scheduler(&self) -> &Scheduler {
        &self.scheduler
    }
}

impl Context for TerminalContext {
    fn storage(&self) -> &Storage {
        &self.storage
    }
    fn bridge(&self) -> &dyn Bridge {
        self.backend.as_ref()
    }
    fn lanes(&self) -> &Arc<Lanes> {
        &self.scheduler.lanes
    }
    fn now(&self) -> i64 {
        now_ms()
    }
    fn spawn(&self, job: Box<dyn FnOnce() + Send>) {
        self.scheduler.spawn_worker(job);
    }
    fn reconcile_due(&self, now: i64) -> bool {
        self.scheduler.reconcile_due(now)
    }
    fn report(&self, error: &AppError) {
        self.scheduler.report(error);
    }
    fn monitor(&self) -> &Monitor {
        &self.monitor
    }
    /// No window to deliver to: the notifications stay in local data for the app.
    fn notifications_changed(&self) {}
    fn wake_scheduler(&self) {
        self.scheduler.wake();
    }
}
