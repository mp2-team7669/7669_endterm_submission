// @pipeline reminders
//! The reminders database (SQLCipher, same open sequence as the app's storage.rs). It is the source of
//! truth: occurrences have stable ids (`<reminder>:<ms>`), a UNIQUE (reminder, time) pair, and move
//! through `pending → claimed → notified | failed` inside transactions, so a crash or a second process
//! can never deliver one occurrence twice from the database's point of view. (Exactly-once delivery to
//! the OS is not claimed: a crash between "handed to the OS" and "marked notified" can repeat one.)
use std::path::Path;
use std::time::Duration;

use serde::Serialize;
use serde_json::{Value, json};
use sqlx::sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous};
use sqlx::{ConnectOptions, Connection, Row, SqliteConnection};
use zeroize::Zeroizing;

use crate::model::{self, MissedPolicy};
use crate::recur::Schedule;

pub const SCHEMA_VERSION: i64 = 1;
/// An occurrence later than this after its time counts as missed (machine asleep, service stopped).
pub const GRACE_MS: i64 = 2 * 60_000;
pub const LEASE_MS: i64 = 60_000;
pub const MAX_ATTEMPTS: i64 = 5;
const MAX_BACKFILL: u16 = 500;

pub struct Store {
    db: SqliteConnection,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ReminderView {
    pub id: String,
    pub title: String,
    pub status: String,
    pub kind: String,
    pub timezone: String,
    pub start_local: String,
    pub rrule: Option<String>,
    pub missed_policy: String,
    pub next_due_ms: Option<i64>,
    pub created_ms: i64,
    pub updated_ms: i64,
}

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceView {
    pub id: String,
    pub reminder_id: String,
    pub scheduled_ms: i64,
    pub status: String,
    pub attempt_count: i64,
    pub next_attempt_ms: Option<i64>,
    pub note: Option<String>,
    pub last_error: Option<String>,
}

pub struct Claimed {
    pub occurrence_id: String,
    pub reminder_id: String,
    pub title: String,
    pub note: Option<String>,
}

pub struct NewReminder {
    pub title: String,
    pub timezone: String,
    pub start_local: String,
    pub rrule: Option<String>,
    pub missed_policy: MissedPolicy,
}

fn err(e: sqlx::Error) -> String {
    // Never include SQL text or values: only the error class.
    match e {
        sqlx::Error::RowNotFound => "not found".into(),
        sqlx::Error::Database(d) => format!("database error ({})", d.code().unwrap_or_default()),
        _ => "database error".into(),
    }
}

impl Store {
    /// Opens (creating if allowed) the database. `key` is the 64-hex key from the credential store, or
    /// None in explicitly allowed plaintext mode.
    pub async fn open(
        path: &Path,
        key: Option<&Zeroizing<String>>,
        create: bool,
    ) -> Result<Self, String> {
        let mut options = SqliteConnectOptions::new()
            .filename(path)
            .create_if_missing(create)
            .foreign_keys(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Full)
            .busy_timeout(Duration::from_secs(5))
            .disable_statement_logging();
        if let Some(k) = key {
            let key_sql = Zeroizing::new(format!("\"x'{}'\"", k.as_str()));
            options = options
                .pragma("key", key_sql.as_str().to_owned())
                .pragma("cipher_memory_security", "ON")
                .pragma("temp_store", "MEMORY");
        }
        let mut db = SqliteConnection::connect_with(&options)
            .await
            .map_err(|_| "cannot open the reminders database".to_string())?;
        if key.is_some() {
            let v: Option<String> = sqlx::query_scalar("PRAGMA cipher_version")
                .fetch_optional(&mut db)
                .await
                .map_err(err)?;
            if v.is_none_or(|v| v.is_empty()) {
                return Err("SQLCipher is not available in this build".into());
            }
        }
        // Fails here (not later) when the key is wrong.
        sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sqlite_master")
            .fetch_one(&mut db)
            .await
            .map_err(|_| {
                "cannot read the reminders database (wrong key or not a reminders file)".to_string()
            })?;
        let mut s = Self { db };
        s.migrate().await?;
        Ok(s)
    }

    async fn migrate(&mut self) -> Result<(), String> {
        let v: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut self.db)
            .await
            .map_err(err)?;
        if v > SCHEMA_VERSION {
            return Err(format!(
                "this reminders database is newer (schema {v}) than this program ({SCHEMA_VERSION})"
            ));
        }
        if v < 1 {
            let mut tx = self.db.begin().await.map_err(err)?;
            for stmt in MIGRATION_1 {
                sqlx::query(stmt).execute(&mut *tx).await.map_err(err)?;
            }
            sqlx::query("PRAGMA user_version = 1")
                .execute(&mut *tx)
                .await
                .map_err(err)?;
            tx.commit().await.map_err(err)?;
        }
        Ok(())
    }

    pub async fn integrity(&mut self) -> Result<String, String> {
        sqlx::query_scalar("PRAGMA quick_check")
            .fetch_one(&mut self.db)
            .await
            .map_err(err)
    }

    // ---------------------------------------------------------------- reminders

    pub async fn create(&mut self, r: NewReminder, now: i64) -> Result<ReminderView, String> {
        let title = model::validate_title(&r.title)?;
        let rrule = r.rrule.as_deref().map(model::validate_rrule).transpose()?;
        let sched = Schedule::new(&r.timezone, &r.start_local, rrule.as_deref())?;
        let next = sched.next_after(now - 1);
        if next.is_none() {
            return Err("that time is in the past and does not repeat".into());
        }
        let id = uuid::Uuid::new_v4().to_string();
        sqlx::query(
            "INSERT INTO reminders (id, title, status, kind, timezone, start_local, rrule, missed_policy, next_due_ms, created_ms, updated_ms)
             VALUES (?, ?, 'active', ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&id)
        .bind(&title)
        .bind(if sched.is_recurring() { "recurring" } else { "once" })
        .bind(&r.timezone)
        .bind(&r.start_local)
        .bind(&rrule)
        .bind(r.missed_policy.as_str())
        .bind(next)
        .bind(now)
        .bind(now)
        .execute(&mut self.db)
        .await
        .map_err(err)?;
        self.get(&id).await
    }

    pub async fn get(&mut self, id: &str) -> Result<ReminderView, String> {
        let id = model::validate_id(id)?;
        let row = sqlx::query("SELECT * FROM reminders WHERE id = ?")
            .bind(&id)
            .fetch_optional(&mut self.db)
            .await
            .map_err(err)?;
        row.map(|r| view(&r))
            .ok_or_else(|| format!("no reminder {id}"))
    }

    pub async fn list(&mut self, filter: &str, now: i64) -> Result<Value, String> {
        match filter {
            "all" | "upcoming" => {
                let sql = if filter == "all" {
                    "SELECT * FROM reminders WHERE ? IS NOT NULL ORDER BY next_due_ms IS NULL, next_due_ms, created_ms"
                } else {
                    "SELECT * FROM reminders WHERE status = 'active' AND next_due_ms IS NOT NULL AND next_due_ms >= ? ORDER BY next_due_ms"
                };
                let rows = sqlx::query(sql)
                    .bind(now)
                    .fetch_all(&mut self.db)
                    .await
                    .map_err(err)?;
                Ok(json!(rows.iter().map(view).collect::<Vec<_>>()))
            }
            "missed" | "failed" => {
                let rows = sqlx::query("SELECT o.*, r.title FROM occurrences o JOIN reminders r ON r.id = o.reminder_id WHERE o.status = ? ORDER BY o.scheduled_ms")
                    .bind(filter)
                    .fetch_all(&mut self.db)
                    .await
                    .map_err(err)?;
                Ok(json!(
                    rows.iter()
                        .map(|r| {
                            let mut v = json!(occ(r));
                            v["title"] = json!(r.get::<String, _>("title"));
                            v
                        })
                        .collect::<Vec<_>>()
                ))
            }
            _ => Err(format!("unknown list filter '{}'", model::short(filter))),
        }
    }

    pub async fn occurrences(
        &mut self,
        id: &str,
        limit: i64,
    ) -> Result<Vec<OccurrenceView>, String> {
        let id = model::validate_id(id)?;
        let rows = sqlx::query(
            "SELECT * FROM occurrences WHERE reminder_id = ? ORDER BY scheduled_ms DESC LIMIT ?",
        )
        .bind(&id)
        .bind(limit)
        .fetch_all(&mut self.db)
        .await
        .map_err(err)?;
        Ok(rows.iter().map(occ).collect())
    }

    /// Changes text, time, rule, zone or policy; the next due time is recomputed from now.
    pub async fn update(
        &mut self,
        id: &str,
        patch: &Value,
        now: i64,
    ) -> Result<ReminderView, String> {
        let cur = self.get(id).await?;
        let s = |k: &str| patch.get(k).and_then(Value::as_str).map(str::to_string);
        let title = match s("title") {
            Some(t) => model::validate_title(&t)?,
            None => cur.title.clone(),
        };
        let timezone = s("timezone").unwrap_or(cur.timezone.clone());
        let start_local = s("startLocal").unwrap_or(cur.start_local.clone());
        let rrule = match patch.get("rrule") {
            Some(Value::Null) => None,
            Some(Value::String(r)) => Some(model::validate_rrule(r)?),
            Some(_) => return Err("rrule must be a string or null".into()),
            None => cur.rrule.clone(),
        };
        let policy = match s("missedPolicy") {
            Some(p) => MissedPolicy::parse(&p)?,
            None => MissedPolicy::parse(&cur.missed_policy)?,
        };
        let sched = Schedule::new(&timezone, &start_local, rrule.as_deref())?;
        let next = sched.next_after(now - 1);
        if next.is_none() && cur.status == "active" {
            return Err("the new time is in the past and does not repeat".into());
        }
        sqlx::query(
            "UPDATE reminders SET title = ?, kind = ?, timezone = ?, start_local = ?, rrule = ?, missed_policy = ?, next_due_ms = ?, updated_ms = ? WHERE id = ?",
        )
        .bind(&title)
        .bind(if sched.is_recurring() { "recurring" } else { "once" })
        .bind(&timezone)
        .bind(&start_local)
        .bind(&rrule)
        .bind(policy.as_str())
        .bind(next)
        .bind(now)
        .bind(&cur.id)
        .execute(&mut self.db)
        .await
        .map_err(err)?;
        self.get(&cur.id).await
    }

    /// cancel | pause | resume | delete.
    pub async fn set_state(&mut self, id: &str, action: &str, now: i64) -> Result<Value, String> {
        let cur = self.get(id).await?;
        let mut tx = self.db.begin().await.map_err(err)?;
        match action {
            "cancel" | "pause" => {
                let status = if action == "cancel" {
                    "cancelled"
                } else {
                    "paused"
                };
                sqlx::query("UPDATE reminders SET status = ?, updated_ms = ? WHERE id = ?")
                    .bind(status)
                    .bind(now)
                    .bind(&cur.id)
                    .execute(&mut *tx)
                    .await
                    .map_err(err)?;
                if action == "cancel" {
                    sqlx::query("UPDATE occurrences SET status = 'skipped', last_error = 'cancelled' WHERE reminder_id = ? AND status IN ('pending', 'missed')")
                        .bind(&cur.id).execute(&mut *tx).await.map_err(err)?;
                }
            }
            "resume" => {
                if cur.status != "paused" {
                    return Err(format!("reminder {} is {}, not paused", cur.id, cur.status));
                }
                // No backfill for the paused period: the next occurrence counts from now.
                let sched = Schedule::new(&cur.timezone, &cur.start_local, cur.rrule.as_deref())?;
                let next = sched.next_after(now - 1);
                let status = if next.is_some() {
                    "active"
                } else {
                    "completed"
                };
                sqlx::query(
                    "UPDATE reminders SET status = ?, next_due_ms = ?, updated_ms = ? WHERE id = ?",
                )
                .bind(status)
                .bind(next)
                .bind(now)
                .bind(&cur.id)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
            }
            "delete" => {
                sqlx::query("DELETE FROM reminders WHERE id = ?")
                    .bind(&cur.id)
                    .execute(&mut *tx)
                    .await
                    .map_err(err)?;
            }
            _ => return Err(format!("unknown action '{}'", model::short(action))),
        }
        tx.commit().await.map_err(err)?;
        if action == "delete" {
            Ok(json!({ "id": cur.id, "deleted": true }))
        } else {
            Ok(json!(self.get(&cur.id).await?))
        }
    }

    /// One extra delivery `minutes` from now (stable id, so repeating the command at the same instant is idempotent).
    pub async fn snooze(
        &mut self,
        id: &str,
        minutes: i64,
        now: i64,
    ) -> Result<OccurrenceView, String> {
        if !(1..=model::MAX_SNOOZE_MINUTES).contains(&minutes) {
            return Err(format!(
                "snooze minutes must be 1-{}",
                model::MAX_SNOOZE_MINUTES
            ));
        }
        let cur = self.get(id).await?;
        if cur.status == "cancelled" {
            return Err("that reminder is cancelled".into());
        }
        let at = now + minutes * 60_000;
        let oid = format!("{}:snooze:{at}", cur.id);
        let mut tx = self.db.begin().await.map_err(err)?;
        let res = sqlx::query("INSERT INTO occurrences (id, reminder_id, scheduled_ms, status, note, created_ms) VALUES (?, ?, ?, 'pending', 'snoozed', ?) ON CONFLICT DO NOTHING")
            .bind(&oid).bind(&cur.id).bind(at).bind(now).execute(&mut *tx).await.map_err(err)?;
        if res.rows_affected() == 0 {
            return Err(
                "another delivery of this reminder is already planned for that exact time".into(),
            );
        }
        if cur.status == "completed" {
            sqlx::query("UPDATE reminders SET status = 'active', updated_ms = ? WHERE id = ?")
                .bind(now)
                .bind(&cur.id)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
        }
        tx.commit().await.map_err(err)?;
        self.occurrence(&oid).await
    }

    pub async fn occurrence(&mut self, oid: &str) -> Result<OccurrenceView, String> {
        let oid = model::validate_occurrence_id(oid)?;
        let row = sqlx::query("SELECT * FROM occurrences WHERE id = ?")
            .bind(&oid)
            .fetch_optional(&mut self.db)
            .await
            .map_err(err)?;
        row.map(|r| occ(&r))
            .ok_or_else(|| format!("no occurrence {oid}"))
    }

    /// failed | missed → pending, now.
    pub async fn retry(&mut self, oid: &str, now: i64) -> Result<OccurrenceView, String> {
        let o = self.occurrence(oid).await?;
        if o.status != "failed" && o.status != "missed" {
            return Err(format!(
                "occurrence {} is {}, not failed or missed",
                o.id, o.status
            ));
        }
        sqlx::query("UPDATE occurrences SET status = 'pending', attempt_count = 0, next_attempt_ms = NULL, last_error = NULL, scheduled_ms = MIN(scheduled_ms, ?) WHERE id = ?")
            .bind(now).bind(&o.id).execute(&mut self.db).await.map_err(err)?;
        self.occurrence(&o.id).await
    }

    // ---------------------------------------------------------------- scheduler

    /// Returns expired claims (a crashed or killed worker) to pending.
    pub async fn recover_leases(&mut self, now: i64) -> Result<u64, String> {
        let r = sqlx::query("UPDATE occurrences SET status = 'pending', claimed_by = NULL, lease_expires_ms = NULL WHERE status = 'claimed' AND lease_expires_ms < ?")
            .bind(now).execute(&mut self.db).await.map_err(err)?;
        Ok(r.rows_affected())
    }

    /// Turns every active reminder's due times up to `now` into occurrence rows, applying its
    /// missed-reminder policy, and moves its cursor to the next future time. Idempotent.
    pub async fn materialize(&mut self, now: i64) -> Result<u64, String> {
        let due = sqlx::query("SELECT * FROM reminders WHERE status = 'active' AND next_due_ms IS NOT NULL AND next_due_ms <= ?")
            .bind(now).fetch_all(&mut self.db).await.map_err(err)?;
        let mut made = 0;
        for r in due.iter().map(view) {
            let Ok(sched) = Schedule::new(&r.timezone, &r.start_local, r.rrule.as_deref()) else {
                // A row that no longer parses (e.g. a time zone removed from the database) is parked, not retried forever.
                sqlx::query("UPDATE reminders SET status = 'paused', updated_ms = ? WHERE id = ?")
                    .bind(now)
                    .bind(&r.id)
                    .execute(&mut self.db)
                    .await
                    .map_err(err)?;
                continue;
            };
            let cursor = r.next_due_ms.unwrap_or(now);
            let times = sched.between(cursor - 1, now, MAX_BACKFILL);
            let policy = MissedPolicy::parse(&r.missed_policy)?;
            let rows = plan_missed(&times, now, policy);
            let next = sched.next_after(now);
            let mut tx = self.db.begin().await.map_err(err)?;
            for (t, status, note) in &rows {
                let res = sqlx::query("INSERT INTO occurrences (id, reminder_id, scheduled_ms, status, note, created_ms) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
                    .bind(format!("{}:{t}", r.id)).bind(&r.id).bind(t).bind(status).bind(note).bind(now)
                    .execute(&mut *tx).await.map_err(err)?;
                made += res.rows_affected();
            }
            sqlx::query("UPDATE reminders SET next_due_ms = ?, updated_ms = ? WHERE id = ?")
                .bind(next)
                .bind(now)
                .bind(&r.id)
                .execute(&mut *tx)
                .await
                .map_err(err)?;
            tx.commit().await.map_err(err)?;
        }
        Ok(made)
    }

    /// Atomically claims up to `limit` due pending occurrences of active or completed (snoozed) reminders.
    pub async fn claim_due(
        &mut self,
        worker: &str,
        now: i64,
        limit: i64,
    ) -> Result<Vec<Claimed>, String> {
        let rows = sqlx::query(
            "SELECT o.id, o.reminder_id, o.note, r.title FROM occurrences o JOIN reminders r ON r.id = o.reminder_id
             WHERE o.status = 'pending' AND o.scheduled_ms <= ? AND (o.next_attempt_ms IS NULL OR o.next_attempt_ms <= ?)
               AND r.status IN ('active', 'completed') ORDER BY o.scheduled_ms LIMIT ?",
        )
        .bind(now).bind(now).bind(limit).fetch_all(&mut self.db).await.map_err(err)?;
        let mut out = vec![];
        for row in rows {
            let id: String = row.get("id");
            let res = sqlx::query("UPDATE occurrences SET status = 'claimed', claimed_by = ?, lease_expires_ms = ?, attempt_count = attempt_count + 1, triggered_ms = ? WHERE id = ? AND status = 'pending'")
                .bind(worker).bind(now + LEASE_MS).bind(now).bind(&id).execute(&mut self.db).await.map_err(err)?;
            if res.rows_affected() == 1 {
                out.push(Claimed {
                    occurrence_id: id,
                    reminder_id: row.get("reminder_id"),
                    title: row.get("title"),
                    note: row.get("note"),
                });
            }
        }
        Ok(out)
    }

    /// Records the outcome of one delivery: notified, or retry with backoff, or failed after MAX_ATTEMPTS.
    pub async fn finish(
        &mut self,
        c: &Claimed,
        adapter: &str,
        outcome: Result<(), String>,
        now: i64,
    ) -> Result<(), String> {
        let mut tx = self.db.begin().await.map_err(err)?;
        let attempts: i64 =
            sqlx::query_scalar("SELECT attempt_count FROM occurrences WHERE id = ?")
                .bind(&c.occurrence_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(err)?;
        let (log_status, error) = match &outcome {
            Ok(()) => {
                sqlx::query("UPDATE occurrences SET status = 'notified', completed_ms = ?, claimed_by = NULL, lease_expires_ms = NULL, last_error = NULL WHERE id = ?")
                    .bind(now).bind(&c.occurrence_id).execute(&mut *tx).await.map_err(err)?;
                // A one-off with nothing left is complete.
                sqlx::query("UPDATE reminders SET status = 'completed', updated_ms = ? WHERE id = ? AND next_due_ms IS NULL AND status = 'active'
                             AND NOT EXISTS (SELECT 1 FROM occurrences WHERE reminder_id = ? AND status IN ('pending', 'claimed'))")
                    .bind(now).bind(&c.reminder_id).bind(&c.reminder_id).execute(&mut *tx).await.map_err(err)?;
                ("accepted", None)
            }
            Err(e) => {
                let e: String = e.chars().filter(|c| !c.is_control()).take(200).collect();
                if attempts >= MAX_ATTEMPTS {
                    sqlx::query("UPDATE occurrences SET status = 'failed', claimed_by = NULL, lease_expires_ms = NULL, last_error = ? WHERE id = ?")
                        .bind(&e).bind(&c.occurrence_id).execute(&mut *tx).await.map_err(err)?;
                } else {
                    sqlx::query("UPDATE occurrences SET status = 'pending', claimed_by = NULL, lease_expires_ms = NULL, last_error = ?, next_attempt_ms = ? WHERE id = ?")
                        .bind(&e).bind(now + backoff_ms(attempts)).bind(&c.occurrence_id).execute(&mut *tx).await.map_err(err)?;
                }
                ("failed", Some(e))
            }
        };
        sqlx::query("INSERT INTO notification_log (occurrence_id, reminder_id, notification_id, status, adapter, error, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .bind(&c.occurrence_id).bind(&c.reminder_id).bind(notification_id(&c.occurrence_id)).bind(log_status).bind(adapter).bind(&error).bind(now)
            .execute(&mut *tx).await.map_err(err)?;
        tx.commit().await.map_err(err)
    }

    /// The soonest moment the scheduler has work: a reminder's next time, or a pending retry.
    pub async fn next_wake(&mut self) -> Result<Option<i64>, String> {
        let a: Option<i64> =
            sqlx::query_scalar("SELECT MIN(next_due_ms) FROM reminders WHERE status = 'active'")
                .fetch_one(&mut self.db)
                .await
                .map_err(err)?;
        let b: Option<i64> = sqlx::query_scalar("SELECT MIN(MAX(scheduled_ms, COALESCE(next_attempt_ms, 0))) FROM occurrences WHERE status = 'pending'")
            .fetch_one(&mut self.db).await.map_err(err)?;
        Ok(match (a, b) {
            (Some(x), Some(y)) => Some(x.min(y)),
            (x, y) => x.or(y),
        })
    }

    pub async fn counts(&mut self) -> Result<Value, String> {
        let rows = sqlx::query("SELECT status, count(*) AS n FROM reminders GROUP BY status")
            .fetch_all(&mut self.db)
            .await
            .map_err(err)?;
        let occ_rows = sqlx::query("SELECT status, count(*) AS n FROM occurrences GROUP BY status")
            .fetch_all(&mut self.db)
            .await
            .map_err(err)?;
        let m = |rows: &[sqlx::sqlite::SqliteRow]| {
            rows.iter()
                .map(|r| (r.get::<String, _>("status"), json!(r.get::<i64, _>("n"))))
                .collect::<serde_json::Map<_, _>>()
        };
        Ok(json!({ "reminders": m(&rows), "occurrences": m(&occ_rows) }))
    }
}

/// The policy decision for one reminder's due times (oldest first): which become pending, skipped or missed.
pub fn plan_missed(
    times: &[i64],
    now: i64,
    policy: MissedPolicy,
) -> Vec<(i64, &'static str, Option<String>)> {
    let (missed, on_time): (Vec<i64>, Vec<i64>) = times.iter().partition(|t| now - **t > GRACE_MS);
    let mut out: Vec<(i64, &'static str, Option<String>)> =
        on_time.iter().map(|t| (*t, "pending", None)).collect();
    if missed.is_empty() {
        return out;
    }
    let last = *missed.last().unwrap_or(&0); // non-empty, checked above
    match policy {
        MissedPolicy::AllMissed => out.extend(
            missed
                .iter()
                .map(|t| (*t, "pending", Some("missed".to_string()))),
        ),
        MissedPolicy::LatestOnly => {
            out.extend(
                missed
                    .iter()
                    .filter(|t| **t != last)
                    .map(|t| (*t, "skipped", None)),
            );
            if on_time.is_empty() {
                out.push((last, "pending", Some("missed".into())));
            } else {
                out.push((last, "skipped", None));
            }
        }
        MissedPolicy::NotifyOnce => {
            out.extend(
                missed
                    .iter()
                    .filter(|t| **t != last)
                    .map(|t| (*t, "skipped", None)),
            );
            let note = if missed.len() == 1 {
                "missed".to_string()
            } else {
                format!("missed {} times", missed.len())
            };
            out.push((last, "pending", Some(note)));
        }
        MissedPolicy::Skip => out.extend(missed.iter().map(|t| (*t, "skipped", None))),
        MissedPolicy::AskUser => out.extend(missed.iter().map(|t| (*t, "missed", None))),
    }
    out
}

pub fn backoff_ms(attempts: i64) -> i64 {
    (30_000i64 << (attempts.clamp(1, 7) - 1)).min(30 * 60_000)
}

/// Stable per occurrence: the same occurrence always maps to the same notification id.
pub fn notification_id(occurrence_id: &str) -> String {
    // FNV-1a 64-bit: deterministic, dependency-free; not a security hash.
    let mut h: u64 = 0xcbf29ce484222325;
    for b in occurrence_id.bytes() {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("paws-rem-{h:016x}")
}

fn view(r: &sqlx::sqlite::SqliteRow) -> ReminderView {
    ReminderView {
        id: r.get("id"),
        title: r.get("title"),
        status: r.get("status"),
        kind: r.get("kind"),
        timezone: r.get("timezone"),
        start_local: r.get("start_local"),
        rrule: r.get("rrule"),
        missed_policy: r.get("missed_policy"),
        next_due_ms: r.get("next_due_ms"),
        created_ms: r.get("created_ms"),
        updated_ms: r.get("updated_ms"),
    }
}

fn occ(r: &sqlx::sqlite::SqliteRow) -> OccurrenceView {
    OccurrenceView {
        id: r.get("id"),
        reminder_id: r.get("reminder_id"),
        scheduled_ms: r.get("scheduled_ms"),
        status: r.get("status"),
        attempt_count: r.get("attempt_count"),
        next_attempt_ms: r.get("next_attempt_ms"),
        note: r.get("note"),
        last_error: r.get("last_error"),
    }
}

const MIGRATION_1: &[&str] = &[
    "CREATE TABLE reminders (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 2000),
        status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'completed', 'cancelled')),
        kind TEXT NOT NULL CHECK (kind IN ('once', 'recurring')),
        timezone TEXT NOT NULL,
        start_local TEXT NOT NULL,
        rrule TEXT,
        missed_policy TEXT NOT NULL CHECK (missed_policy IN ('all_missed', 'latest_only', 'notify_once', 'skip', 'ask_user')),
        next_due_ms INTEGER,
        created_ms INTEGER NOT NULL,
        updated_ms INTEGER NOT NULL
    )",
    "CREATE INDEX reminders_due ON reminders (status, next_due_ms)",
    "CREATE TABLE occurrences (
        id TEXT PRIMARY KEY,
        reminder_id TEXT NOT NULL REFERENCES reminders (id) ON DELETE CASCADE,
        scheduled_ms INTEGER NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'claimed', 'notified', 'skipped', 'failed', 'missed')),
        note TEXT,
        claimed_by TEXT,
        lease_expires_ms INTEGER,
        attempt_count INTEGER NOT NULL DEFAULT 0,
        next_attempt_ms INTEGER,
        triggered_ms INTEGER,
        completed_ms INTEGER,
        last_error TEXT,
        created_ms INTEGER NOT NULL,
        UNIQUE (reminder_id, scheduled_ms)
    )",
    "CREATE INDEX occurrences_due ON occurrences (status, scheduled_ms)",
    "CREATE TABLE notification_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        occurrence_id TEXT NOT NULL,
        reminder_id TEXT NOT NULL,
        notification_id TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('accepted', 'failed')),
        adapter TEXT NOT NULL,
        error TEXT,
        created_ms INTEGER NOT NULL
    )",
    "CREATE INDEX notification_log_occurrence ON notification_log (occurrence_id)",
];

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::{TimeZone, Utc};

    fn t(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> i64 {
        Utc.with_ymd_and_hms(y, mo, d, h, mi, 0)
            .unwrap()
            .timestamp_millis()
    }

    async fn store(key: Option<&str>) -> (Store, tempdir::Dir) {
        let dir = tempdir::Dir::new();
        let k = key.map(|k| Zeroizing::new(k.to_string()));
        (
            Store::open(&dir.path.join("r.db"), k.as_ref(), true)
                .await
                .unwrap(),
            dir,
        )
    }

    fn new(title: &str, start: &str, rrule: Option<&str>, policy: MissedPolicy) -> NewReminder {
        NewReminder {
            title: title.into(),
            timezone: "UTC".into(),
            start_local: start.into(),
            rrule: rrule.map(Into::into),
            missed_policy: policy,
        }
    }

    // Minimal temp dir without another dependency.
    mod tempdir {
        pub struct Dir {
            pub path: std::path::PathBuf,
        }
        impl Dir {
            pub fn new() -> Self {
                let path =
                    std::env::temp_dir().join(format!("paws-rem-test-{}", uuid::Uuid::new_v4()));
                std::fs::create_dir_all(&path).unwrap();
                Self { path }
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.path);
            }
        }
    }

    #[tokio::test]
    async fn one_off_fires_once_and_completes() {
        let (mut s, _d) = store(None).await;
        let now = t(2026, 12, 1, 9, 0);
        let r = s
            .create(
                new(
                    "drink water",
                    "2026-12-01T09:10",
                    None,
                    MissedPolicy::AllMissed,
                ),
                now,
            )
            .await
            .unwrap();
        assert_eq!(r.next_due_ms, Some(t(2026, 12, 1, 9, 10)));
        assert_eq!(
            s.materialize(t(2026, 12, 1, 9, 5)).await.unwrap(),
            0,
            "not due yet"
        );
        let at = t(2026, 12, 1, 9, 10);
        assert_eq!(s.materialize(at).await.unwrap(), 1);
        assert_eq!(
            s.materialize(at).await.unwrap(),
            0,
            "materializing again inserts nothing (idempotent)"
        );
        let c = s.claim_due("w1", at, 10).await.unwrap();
        assert_eq!(c.len(), 1);
        assert!(
            s.claim_due("w2", at, 10).await.unwrap().is_empty(),
            "a claimed occurrence can't be claimed twice"
        );
        s.finish(&c[0], "fake", Ok(()), at).await.unwrap();
        assert_eq!(s.get(&r.id).await.unwrap().status, "completed");
    }

    #[tokio::test]
    async fn past_one_off_is_refused() {
        let (mut s, _d) = store(None).await;
        assert!(
            s.create(
                new("x", "2026-01-01T09:00", None, MissedPolicy::AllMissed),
                t(2026, 12, 1, 9, 0)
            )
            .await
            .is_err()
        );
    }

    #[tokio::test]
    async fn expired_lease_returns_to_pending() {
        let (mut s, _d) = store(None).await;
        let now = t(2026, 12, 1, 9, 0);
        s.create(
            new("x", "2026-12-01T09:00", None, MissedPolicy::AllMissed),
            now - 1,
        )
        .await
        .unwrap();
        s.materialize(now).await.unwrap();
        assert_eq!(s.claim_due("crashed", now, 10).await.unwrap().len(), 1);
        assert_eq!(s.recover_leases(now + LEASE_MS - 1).await.unwrap(), 0);
        assert_eq!(s.recover_leases(now + LEASE_MS + 1).await.unwrap(), 1);
        assert_eq!(
            s.claim_due("w2", now + LEASE_MS + 1, 10)
                .await
                .unwrap()
                .len(),
            1
        );
    }

    #[tokio::test]
    async fn failures_back_off_then_fail() {
        let (mut s, _d) = store(None).await;
        let mut now = t(2026, 12, 1, 9, 0);
        s.create(
            new("x", "2026-12-01T09:00", None, MissedPolicy::AllMissed),
            now - 1,
        )
        .await
        .unwrap();
        s.materialize(now).await.unwrap();
        for i in 1..=MAX_ATTEMPTS {
            let c = s.claim_due("w", now, 10).await.unwrap();
            assert_eq!(c.len(), 1, "attempt {i}");
            s.finish(&c[0], "fake", Err("no notification service".into()), now)
                .await
                .unwrap();
            assert!(
                s.claim_due("w", now, 10).await.unwrap().is_empty(),
                "backoff holds the retry"
            );
            now += backoff_ms(i) + 1;
        }
        let failed = s.list("failed", now).await.unwrap();
        assert_eq!(failed.as_array().unwrap().len(), 1);
        let oid = failed[0]["id"].as_str().unwrap().to_string();
        assert_eq!(s.retry(&oid, now).await.unwrap().status, "pending");
    }

    #[test]
    fn missed_policies() {
        let now = 10 * 3_600_000;
        let times = [
            now - 3 * 3_600_000,
            now - 2 * 3_600_000,
            now - 3_600_000,
            now - 30_000,
        ];
        let st = |p| {
            plan_missed(&times, now, p)
                .iter()
                .map(|x| x.1)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            st(MissedPolicy::AllMissed)
                .iter()
                .filter(|s| **s == "pending")
                .count(),
            4
        );
        assert_eq!(
            st(MissedPolicy::Skip)
                .iter()
                .filter(|s| **s == "pending")
                .count(),
            1,
            "only the on-time one"
        );
        assert_eq!(
            st(MissedPolicy::AskUser)
                .iter()
                .filter(|s| **s == "missed")
                .count(),
            3
        );
        assert_eq!(
            st(MissedPolicy::LatestOnly)
                .iter()
                .filter(|s| **s == "pending")
                .count(),
            1
        );
        let once = plan_missed(&times[..3], now, MissedPolicy::NotifyOnce);
        assert_eq!(once.iter().filter(|x| x.1 == "pending").count(), 1);
        assert!(
            once.iter()
                .any(|x| x.2.as_deref() == Some("missed 3 times"))
        );
    }

    #[tokio::test]
    async fn recurring_backfill_respects_policy_and_moves_the_cursor() {
        let (mut s, _d) = store(None).await;
        let start = t(2026, 12, 1, 8, 0);
        let r = s
            .create(
                new(
                    "stand up",
                    "2026-12-01T08:00",
                    Some("FREQ=HOURLY"),
                    MissedPolicy::LatestOnly,
                ),
                start - 1,
            )
            .await
            .unwrap();
        // The machine was asleep from 08:00 to 12:30.
        let wake = t(2026, 12, 1, 12, 30);
        s.materialize(wake).await.unwrap();
        let occ = s.occurrences(&r.id, 20).await.unwrap();
        assert_eq!(occ.iter().filter(|o| o.status == "pending").count(), 1);
        assert_eq!(occ.iter().filter(|o| o.status == "skipped").count(), 4);
        assert_eq!(
            s.get(&r.id).await.unwrap().next_due_ms,
            Some(t(2026, 12, 1, 13, 0))
        );
    }

    #[tokio::test]
    async fn pause_resume_cancel_snooze_delete() {
        let (mut s, _d) = store(None).await;
        let now = t(2026, 12, 1, 9, 0);
        let r = s
            .create(
                new(
                    "meeting",
                    "2026-12-07T09:00",
                    Some("FREQ=WEEKLY;BYDAY=MO"),
                    MissedPolicy::Skip,
                ),
                now,
            )
            .await
            .unwrap();
        assert_eq!(
            s.set_state(&r.id, "pause", now).await.unwrap()["status"],
            "paused"
        );
        assert_eq!(
            s.materialize(t(2026, 12, 8, 0, 0)).await.unwrap(),
            0,
            "paused reminders don't fire"
        );
        let resumed = s
            .set_state(&r.id, "resume", t(2026, 12, 8, 0, 0))
            .await
            .unwrap();
        assert_eq!(
            resumed["nextDueMs"],
            json!(t(2026, 12, 14, 9, 0)),
            "no backfill for the paused week"
        );
        let sn = s.snooze(&r.id, 10, now).await.unwrap();
        assert_eq!(sn.scheduled_ms, now + 600_000);
        assert!(s.snooze(&r.id, 0, now).await.is_err());
        assert_eq!(
            s.set_state(&r.id, "cancel", now).await.unwrap()["status"],
            "cancelled"
        );
        assert!(
            s.claim_due("w", now + 700_000, 10)
                .await
                .unwrap()
                .is_empty(),
            "cancel drops pending snoozes"
        );
        assert_eq!(
            s.set_state(&r.id, "delete", now).await.unwrap()["deleted"],
            true
        );
        assert!(s.get(&r.id).await.is_err());
    }

    #[tokio::test]
    async fn encrypted_file_needs_the_key() {
        let dir = tempdir::Dir::new();
        let path = dir.path.join("enc.db");
        let key = Zeroizing::new("11".repeat(32));
        let mut s = Store::open(&path, Some(&key), true).await.unwrap();
        s.create(
            new("secret plans", "2026-12-07T09:00", None, MissedPolicy::Skip),
            t(2026, 12, 1, 0, 0),
        )
        .await
        .unwrap();
        drop(s);
        let raw = std::fs::read(&path).unwrap();
        assert!(
            !raw.windows(12).any(|w| w == b"secret plans"),
            "title must not be readable in the file"
        );
        let wrong = Zeroizing::new("22".repeat(32));
        assert!(Store::open(&path, Some(&wrong), false).await.is_err());
        assert!(Store::open(&path, None, false).await.is_err());
        assert!(Store::open(&path, Some(&key), false).await.is_ok());
    }

    #[test]
    fn notification_ids_are_stable() {
        assert_eq!(notification_id("a:1"), notification_id("a:1"));
        assert_ne!(notification_id("a:1"), notification_id("a:2"));
        assert_eq!(backoff_ms(1), 30_000);
        assert_eq!(backoff_ms(9), 30 * 60_000);
    }
}
