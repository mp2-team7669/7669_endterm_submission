//! In-memory execution lanes: one payment in flight per (chain, account), and manual-send priority.
//!
//! A lane is held from "start signing" until "broadcast finished". Different lanes run
//! independently. The database enforces the same rule with a unique index
//! (execution_tasks_one_in_flight_per_lane); these locks make callers wait or skip instead of
//! hitting that index.
//!
//! Manual sends (priority 0) come first on their lane. From `send.prepare` until broadcast (or
//! until the hold expires), an open manual send keeps the scheduler from STARTING a scheduled
//! payment (priority 1) on that lane. A manual send only ever waits for a scheduled payment that is
//! already in flight, never for queued ones.
use std::collections::HashMap;
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant};

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
pub struct LaneKey {
    pub chain_id: String,
    pub account: [u8; 20],
}

impl LaneKey {
    pub fn new(chain_id: &str, account: [u8; 20]) -> Self {
        Self {
            chain_id: chain_id.to_owned(),
            account,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Holder {
    /// A manual send, by the bridge's send id.
    Manual(String),
    /// A scheduled payment (or its recovery), by task id.
    Scheduled(String),
}

#[derive(Clone, Debug, PartialEq)]
pub struct ManualSend {
    pub lane: LaneKey,
    /// Until when this send has priority on its lane (Unix ms).
    pub hold_until: i64,
    /// Its execution_tasks row, once signing started (None while storage is locked).
    pub task_id: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum LaneError {
    /// Waited too long for a payment already in flight on this lane.
    Timeout,
}

#[derive(Default)]
struct State {
    busy: HashMap<LaneKey, Holder>,
    manual: HashMap<String, ManualSend>,
}

#[derive(Default)]
pub struct Lanes {
    state: Mutex<State>,
    changed: Condvar,
}

/// Releases its lane when dropped (also if the holder panics).
pub struct LaneGuard {
    lanes: Arc<Lanes>,
    key: LaneKey,
}

impl Drop for LaneGuard {
    fn drop(&mut self) {
        let mut s = self.lanes.lock();
        s.busy.remove(&self.key);
        drop(s);
        self.lanes.changed.notify_all();
    }
}

impl Lanes {
    fn lock(&self) -> MutexGuard<'_, State> {
        // A panic while holding this lock leaves plain maps behind; keep going with them.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// Manual path: waits up to `timeout` for a payment in flight on the lane, then holds it.
    /// Blocking: call from a blocking thread, not an async task.
    pub fn acquire_manual(
        self: &Arc<Self>,
        key: &LaneKey,
        send_id: &str,
        timeout: Duration,
    ) -> Result<LaneGuard, LaneError> {
        let deadline = Instant::now() + timeout;
        let mut s = self.lock();
        while s.busy.contains_key(key) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(LaneError::Timeout);
            }
            s = self
                .changed
                .wait_timeout(s, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        s.busy
            .insert(key.clone(), Holder::Manual(send_id.to_owned()));
        Ok(LaneGuard {
            lanes: self.clone(),
            key: key.clone(),
        })
    }

    /// Manual path: waits (up to `timeout`) until nothing is in flight on the lane, without holding it.
    pub fn wait_idle(&self, key: &LaneKey, timeout: Duration) -> Result<(), LaneError> {
        let deadline = Instant::now() + timeout;
        let mut s = self.lock();
        while s.busy.contains_key(key) {
            let left = deadline.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(LaneError::Timeout);
            }
            s = self
                .changed
                .wait_timeout(s, left)
                .unwrap_or_else(|e| e.into_inner())
                .0;
        }
        Ok(())
    }

    /// Scheduler path: takes the lane only if it is free AND no manual send has priority on it.
    pub fn try_acquire_scheduled(
        self: &Arc<Self>,
        key: &LaneKey,
        task: &str,
        now: i64,
    ) -> Option<LaneGuard> {
        let mut s = self.lock();
        if s.busy.contains_key(key) || Self::manual_priority(&s, key, now) {
            return None;
        }
        s.busy
            .insert(key.clone(), Holder::Scheduled(task.to_owned()));
        Some(LaneGuard {
            lanes: self.clone(),
            key: key.clone(),
        })
    }

    fn manual_priority(s: &State, key: &LaneKey, now: i64) -> bool {
        s.manual
            .values()
            .any(|m| &m.lane == key && m.hold_until > now)
    }

    #[cfg(test)]
    pub fn has_manual_priority(&self, key: &LaneKey, now: i64) -> bool {
        Self::manual_priority(&self.lock(), key, now)
    }

    pub fn is_busy(&self, key: &LaneKey) -> bool {
        self.lock().busy.contains_key(key)
    }

    pub fn busy_count(&self) -> usize {
        self.lock().busy.len()
    }

    /// A manual send was prepared: it has priority on its lane until `hold_until`.
    pub fn open_manual(&self, send_id: &str, lane: LaneKey, hold_until: i64) {
        self.lock().manual.insert(
            send_id.to_owned(),
            ManualSend {
                lane,
                hold_until,
                task_id: None,
            },
        );
    }

    pub fn manual(&self, send_id: &str) -> Option<ManualSend> {
        self.lock().manual.get(send_id).cloned()
    }

    /// After signing: remember its task and extend its priority until broadcast.
    pub fn update_manual(&self, send_id: &str, task_id: Option<String>, hold_until: i64) {
        if let Some(m) = self.lock().manual.get_mut(send_id) {
            m.task_id = task_id.or(m.task_id.take());
            m.hold_until = m.hold_until.max(hold_until);
        }
    }

    /// The manual send is finished (broadcast with a clear result, or failed).
    pub fn close_manual(&self, send_id: &str) {
        self.lock().manual.remove(send_id);
        self.changed.notify_all();
    }

    /// Ends the priority of manual sends whose hold passed. Returns them so their tasks can be
    /// settled. They stay known for `keep_ms` more, so a late broadcast still uses its lane.
    pub fn expire_manual(&self, now: i64, keep_ms: i64) -> Vec<(String, ManualSend)> {
        let mut s = self.lock();
        let mut expired = Vec::new();
        s.manual.retain(|id, m| {
            if m.hold_until <= now && m.hold_until > now - keep_ms {
                if m.task_id.is_some() {
                    expired.push((id.clone(), m.clone()));
                    m.task_id = None; // settle each task once
                }
                true
            } else {
                m.hold_until > now
            }
        });
        expired
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: [u8; 20] = [0xaa; 20];
    const B: [u8; 20] = [0xbb; 20];
    const SEPOLIA: &str = "eip155:11155111";

    #[test]
    fn one_payment_in_flight_per_lane_and_lanes_are_independent() {
        let lanes = Arc::new(Lanes::default());
        let a = LaneKey::new(SEPOLIA, A);
        let b = LaneKey::new(SEPOLIA, B);
        let first = lanes.try_acquire_scheduled(&a, "t1", 0).expect("free lane");
        assert!(
            lanes.try_acquire_scheduled(&a, "t2", 0).is_none(),
            "same lane must wait"
        );
        let other = lanes
            .try_acquire_scheduled(&b, "t3", 0)
            .expect("other lane runs independently");
        assert_eq!(lanes.busy_count(), 2);
        drop(first);
        assert!(
            lanes.try_acquire_scheduled(&a, "t2", 0).is_some(),
            "released on drop"
        );
        drop(other);
    }

    #[test]
    fn an_open_manual_send_has_priority_over_new_scheduled_payments() {
        let lanes = Arc::new(Lanes::default());
        let a = LaneKey::new(SEPOLIA, A);
        lanes.open_manual("send-1", a.clone(), 1_000);
        assert!(lanes.has_manual_priority(&a, 999));
        assert!(
            lanes.try_acquire_scheduled(&a, "t1", 999).is_none(),
            "scheduled must not start"
        );
        assert!(
            lanes
                .try_acquire_scheduled(&LaneKey::new(SEPOLIA, B), "t2", 999)
                .is_some(),
            "other lanes unaffected"
        );
        // The manual send itself is not blocked by its own hold
        let g = lanes
            .acquire_manual(&a, "send-1", Duration::from_millis(10))
            .expect("manual acquires");
        drop(g);
        // After broadcast, the scheduler may start again
        lanes.close_manual("send-1");
        assert!(lanes.try_acquire_scheduled(&a, "t1", 999).is_some());
    }

    #[test]
    fn manual_waits_only_for_a_payment_in_flight_and_times_out() {
        let lanes = Arc::new(Lanes::default());
        let a = LaneKey::new(SEPOLIA, A);
        let held = lanes.try_acquire_scheduled(&a, "t1", 0).unwrap();
        assert_eq!(
            lanes
                .acquire_manual(&a, "send-1", Duration::from_millis(20))
                .err(),
            Some(LaneError::Timeout)
        );
        let l2 = lanes.clone();
        let k2 = a.clone();
        let waiter = std::thread::spawn(move || {
            l2.acquire_manual(&k2, "send-1", Duration::from_secs(5))
                .map(|_| ())
        });
        std::thread::sleep(Duration::from_millis(30));
        drop(held); // the scheduled payment finishes
        assert_eq!(waiter.join().unwrap(), Ok(()));
    }

    #[test]
    fn expired_manual_holds_are_settled_once_and_stop_blocking() {
        let lanes = Arc::new(Lanes::default());
        let a = LaneKey::new(SEPOLIA, A);
        lanes.open_manual("send-1", a.clone(), 100);
        lanes.update_manual("send-1", Some("task-1".into()), 200);
        assert!(lanes.expire_manual(150, 1_000).is_empty(), "still held");
        let expired = lanes.expire_manual(250, 1_000);
        assert_eq!(expired.len(), 1);
        assert_eq!(expired[0].1.task_id.as_deref(), Some("task-1"));
        assert!(
            lanes.expire_manual(260, 1_000).is_empty(),
            "settled only once"
        );
        assert!(!lanes.has_manual_priority(&a, 260));
        assert!(
            lanes.manual("send-1").is_some(),
            "kept so a late broadcast still uses its lane"
        );
        lanes.expire_manual(2_000, 1_000);
        assert!(lanes.manual("send-1").is_none(), "forgotten after keep_ms");
    }
}
