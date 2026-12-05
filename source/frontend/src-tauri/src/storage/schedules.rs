//! Scheduled payments (schema v2): authorizations, delegated credentials, schedules, occurrences
//! and the persistent execution queue. See schema/002_scheduled_transactions.sql and README.md.
//!
//! Every method runs on the one SQLCipher connection behind the session mutex, so each method's
//! transaction is atomic with respect to every other storage call, the scheduler's included.
//! Credentials leave this module only through `delegated_credentials`, which no command calls;
//! the views never contain tokens, key files, wallet files or raw transactions.
//! All times are passed in (`now`), so tests can drive a fake clock.
use serde::{Deserialize, Serialize};
use sqlx::{Connection, Row, SqliteConnection, sqlite::SqliteRow};
use zeroize::Zeroizing;

use super::notifications::insert_notification_conn;
use super::{Storage, StorageError, random};
use crate::notifications::{self as notes, NotificationEvent, Producer};

/// Inserts a lifecycle notification inside the caller's transaction, so the state change and its
/// notification commit together. Duplicate event ids are ignored. Templates are covered by tests;
/// a template problem never blocks the payment state change itself.
async fn notify(conn: &mut SqliteConnection, event: NotificationEvent) -> Result<(), StorageError> {
    if let Ok(n) = notes::normalize(&event, Producer::Rust) {
        insert_notification_conn(conn, &n).await?;
    }
    Ok(())
}

/// "9 AM", "9:30 AM", "12 PM" from "YYYY-MM-DDTHH:MM"; one-time schedules also name the date.
fn describe_when(recurrence: Recurrence, start_local: &str) -> String {
    let (date, time) = start_local
        .split_once('T')
        .unwrap_or((start_local, "00:00"));
    let (h, m) = time.split_once(':').unwrap_or((time, "00"));
    let h: u32 = h.parse().unwrap_or(0);
    let (h12, half) = match h {
        0 => (12, "AM"),
        1..=11 => (h, "AM"),
        12 => (12, "PM"),
        _ => (h - 12, "PM"),
    };
    let clock = if m == "00" {
        format!("{h12} {half}")
    } else {
        format!("{h12}:{m} {half}")
    };
    if recurrence == Recurrence::Once {
        format!("{date} at {clock}")
    } else {
        clock
    }
}

/// The only network scheduled payments support in this version.
pub const SEPOLIA: &str = "eip155:11155111";
const HOUR_MS: i64 = 3_600_000;
/// Task states between "started signing" and "broadcast finished" (one per lane, enforced by a
/// unique index), plus `ambiguous`, which also blocks new scheduled payments on its lane.
const LANE_BLOCKING: &str = "('preparing', 'signed', 'broadcasting', 'ambiguous')";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Recurrence {
    Once,
    Daily,
    Weekly,
    Monthly,
    Custom(u32),
}

impl Serialize for Recurrence {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(&self.as_str())
    }
}

impl<'de> Deserialize<'de> for Recurrence {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let s = String::deserialize(deserializer)?;
        Self::parse(&s).ok_or_else(|| {
            serde::de::Error::custom(
                "recurrence must be once, daily, weekly, monthly, or every:<N>m",
            )
        })
    }
}

impl specta::Type for Recurrence {
    fn definition(types: &mut specta::Types) -> specta::datatype::DataType {
        String::definition(types)
    }
}

impl Recurrence {
    /// "Daily" payment of ... (notification wording).
    pub fn label(self) -> String {
        match self {
            Self::Once => "One-time".to_string(),
            Self::Daily => "Daily".to_string(),
            Self::Weekly => "Weekly".to_string(),
            Self::Monthly => "Monthly".to_string(),
            Self::Custom(mins) => {
                let h = mins / 60;
                let m = mins % 60;
                if h > 0 && m > 0 {
                    format!("Every {h}h {m}m")
                } else if h > 0 {
                    format!("Every {h}h")
                } else {
                    format!("Every {m}m")
                }
            }
        }
    }

    pub fn as_str(self) -> std::borrow::Cow<'static, str> {
        match self {
            Self::Once => std::borrow::Cow::Borrowed("once"),
            Self::Daily => std::borrow::Cow::Borrowed("daily"),
            Self::Weekly => std::borrow::Cow::Borrowed("weekly"),
            Self::Monthly => std::borrow::Cow::Borrowed("monthly"),
            Self::Custom(mins) => std::borrow::Cow::Owned(format!("every:{mins}m")),
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "once" => Self::Once,
            "daily" => Self::Daily,
            "weekly" => Self::Weekly,
            "monthly" => Self::Monthly,
            other => {
                let rest = other.strip_prefix("every:")?.strip_suffix('m')?;
                if rest.is_empty() || !rest.bytes().all(|b| b.is_ascii_digit()) {
                    return None;
                }
                let mins: u32 = rest.parse().ok()?;
                if (1..=525_600).contains(&mins) {
                    Self::Custom(mins)
                } else {
                    return None;
                }
            }
        })
    }

    /// Shortest real gap between two occurrences (a DST day has 23 hours, February 28 days).
    /// The grace window must be shorter, so two occurrences can never be due at once.
    pub fn min_period_ms(self) -> Option<i64> {
        match self {
            Self::Once => None,
            Self::Daily => Some(23 * HOUR_MS),
            Self::Weekly => Some(7 * 24 * HOUR_MS - HOUR_MS),
            Self::Monthly => Some(28 * 24 * HOUR_MS - HOUR_MS),
            Self::Custom(mins) => {
                let raw = (mins as i64) * 60_000;
                Some(if mins >= 120 { raw - HOUR_MS } else { raw })
            }
        }
    }
}

/// Canonical decimal wei (no sign, no leading zeros, at most 39 digits) that fits u128.
pub fn parse_wei(s: &str) -> Option<u128> {
    let canonical = (1..=39).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_digit())
        && (s == "0" || !s.starts_with('0'));
    if canonical { s.parse().ok() } else { None }
}

pub fn new_id() -> Result<String, StorageError> {
    Ok(hex::encode(random::<16>()?))
}

fn hex0x(b: &[u8]) -> String {
    format!("0x{}", hex::encode(b))
}

fn db<T>(_: T) -> StorageError {
    StorageError::Database
}

fn get<'r, T>(row: &'r SqliteRow, column: &str) -> Result<T, StorageError>
where
    T: sqlx::Decode<'r, sqlx::Sqlite> + sqlx::Type<sqlx::Sqlite>,
{
    row.try_get(column).map_err(db)
}

fn wei_col(row: &SqliteRow, column: &str) -> Result<u128, StorageError> {
    parse_wei(&get::<String>(row, column)?).ok_or(StorageError::Database)
}

fn blob<const N: usize>(row: &SqliteRow, column: &str) -> Result<[u8; N], StorageError> {
    get::<Vec<u8>>(row, column)?.try_into().map_err(db)
}

fn short(text: &str) -> String {
    text.chars().take(300).collect()
}

fn session_db(guard: &mut Option<super::Session>) -> Result<&mut SqliteConnection, StorageError> {
    Ok(&mut guard.as_mut().ok_or(StorageError::Locked)?.db)
}

// ---- records -------------------------------------------------------------------------------

/// A validated schedule plus the authorization the owner just granted for it.
pub struct NewSchedule {
    pub schedule_id: String,
    pub authorization_id: String,
    pub wallet_name: String,
    pub account: [u8; 20],
    /// The user's account the schedule was created from (v15); only decides which account lists it.
    pub owner: [u8; 20],
    pub recipient: [u8; 20],
    pub label: Option<String>,
    pub amount_wei: u128,
    pub max_amount_wei: u128,
    pub max_total_wei: Option<u128>,
    pub max_payments: Option<u32>,
    pub fee_cap_wei: u128,
    pub valid_until: i64,
    pub recurrence: Recurrence,
    pub start_local: String,
    pub timezone: String,
    pub anchor_day: u8,
    pub grace_ms: i64,
    pub first_run_at: i64,
}

/// One signed grant of a schedule (signing/grant.rs): an ERC-7710 delegation from the agent to the
/// wallet's session key, usable inside [valid_after, valid_before).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewGrant {
    pub delegation_hash: [u8; 32],
    /// The payment it covers (daily, weekly, monthly, once), or None for one period grant.
    pub occurrence_index: Option<u32>,
    /// The signed delegation as JSON.
    pub delegation: String,
    pub valid_after: i64,
    pub valid_before: i64,
}

/// What pays a schedule: the agent (payer) and the signed grants that let the session key pay.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleGrants {
    pub payer: [u8; 20],
    pub grants: Vec<NewGrant>,
}

/// The grant the scheduler redeems for a payment.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantRow {
    pub delegation_hash: [u8; 32],
    pub delegation: String,
}

#[derive(Clone, Debug)]
pub struct SchedulePlan {
    pub id: String,
    pub recurrence: Recurrence,
    pub start_local: String,
    pub timezone: String,
    pub anchor_day: u8,
    pub grace_ms: i64,
    pub next_index: i64,
    pub next_run_at: Option<i64>,
    pub status: String,
    pub valid_until: i64,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Arrival {
    Queued,
    Missed,
    Skipped,
}

impl Arrival {
    fn as_str(self) -> &'static str {
        match self {
            Self::Queued => "queued",
            Self::Missed => "missed",
            Self::Skipped => "skipped",
        }
    }
}

#[derive(Clone, Debug)]
pub struct NewOccurrence {
    pub index: i64,
    pub scheduled_for: i64,
    pub arrival: Arrival,
    pub reason: Option<String>,
}

/// A queued occurrence the scheduler may try to run, in queue order.
#[derive(Clone, Debug, PartialEq)]
pub struct Runnable {
    pub occurrence_id: String,
    pub schedule_id: String,
    pub chain_id: String,
    pub account: [u8; 20],
    pub scheduled_for: i64,
    pub created_at: i64,
}

/// What the scheduler needs to prepare and sign one claimed payment. No secrets.
#[derive(Clone, Debug)]
pub struct Claim {
    pub task_id: String,
    pub authorization_id: String,
    /// The wallet whose spending policy every run is checked against.
    pub wallet: String,
    pub account: [u8; 20],
    pub recipient: [u8; 20],
    pub amount_wei: u128,
    pub max_amount_wei: u128,
    pub fee_cap_wei: u128,
}

#[derive(Debug)]
pub enum ClaimResult {
    Claimed(Claim),
    /// Not runnable right now (lane busy, state changed, limit reached...). The reason is fixed text.
    NotRun(#[cfg_attr(not(test), allow(dead_code))] String),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TaskKind {
    Manual,
    Scheduled,
}

/// One execution task. Not Debug: it can carry signed transaction bytes.
#[derive(Clone)]
pub struct TaskRecord {
    pub id: String,
    pub kind: TaskKind,
    pub state: String,
    pub occurrence_id: Option<String>,
    pub chain_id: String,
    pub account: [u8; 20],
    pub nonce: Option<String>,
    pub tx_hash: Option<[u8; 32]>,
    pub raw_tx: Option<Vec<u8>>,
    pub deadline_at: Option<i64>,
    pub broadcast_attempts: i64,
}

pub enum TaskOutcome {
    /// An RPC node accepted (or already had) these exact bytes.
    Submitted { detail: String },
    /// The broadcast result is unclear. Never re-signed; reconciled by hash and nonce.
    Ambiguous { detail: String },
    /// Definitely not broadcast, or refused by the node. The reservation is released and stored
    /// signed bytes are deleted. `retry_at` re-queues the occurrence (before its deadline);
    /// `block_schedule` stops the schedule until the owner acts.
    NotBroadcast {
        reason: String,
        retry_at: Option<i64>,
        block_schedule: bool,
    },
    Confirmed {
        block_number: i64,
        block_hash: [u8; 32],
        receipt_status: u8,
    },
    /// A different transaction was confirmed at this task's nonce.
    Conflict { reason: String },
    /// Manual tasks only: abandoned before broadcast.
    Cancelled { reason: String },
}

#[derive(Debug, PartialEq)]
pub enum SignedRecord {
    Saved,
    /// The authorization was revoked/expired while signing: the bytes were discarded unbroadcast.
    Discarded,
}

// ---- views (what commands return) ------------------------------------------------------------

#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizationView {
    pub id: String,
    pub status: String,
    pub max_amount_wei: String,
    pub max_total_wei: Option<String>,
    pub max_payments: Option<u32>,
    pub fee_cap_wei: String,
    pub valid_until: f64,
    pub payments_used: u32,
    pub amount_used_wei: String,
    /// Whether delegated credentials are still stored (false once revoked or cancelled).
    pub credentials_stored: bool,
}

#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleView {
    pub id: String,
    pub label: Option<String>,
    pub wallet: String,
    /// The account that sends each payment transaction: the wallet's session key (Lane B).
    pub account: String,
    /// The account the payments come from: the wallet's agent account (null for schedules from
    /// before on-chain grants, which are blocked).
    pub payer: Option<String>,
    /// The user's account the schedule was created from; null for schedules from before v15, which
    /// belong to every account of their wallet.
    pub owner: Option<String>,
    pub chain_id: String,
    pub recipient: String,
    pub amount_wei: String,
    pub recurrence: Recurrence,
    pub start_local: String,
    pub timezone: String,
    pub grace_ms: f64,
    pub status: String,
    pub status_reason: Option<String>,
    pub last_result: Option<String>,
    pub next_run_at: Option<f64>,
    pub authorization: AuthorizationView,
    pub created_at: f64,
    pub updated_at: f64,
}

#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct OccurrenceView {
    pub id: String,
    pub schedule_id: String,
    pub index: u32,
    pub scheduled_for: f64,
    pub deadline_at: f64,
    pub status: String,
    pub reason: Option<String>,
    pub attempts: u32,
    pub next_attempt_at: Option<f64>,
    pub approved_at: Option<f64>,
    pub tx_hash: Option<String>,
    pub created_at: f64,
    pub updated_at: f64,
}

const SCHEDULE_SELECT: &str = "SELECT s.id, s.label, s.amount_wei, s.recurrence, s.start_local, \
    s.timezone, s.grace_ms, s.next_run_at, s.status, s.status_reason, s.last_result, \
    s.created_at, s.updated_at, a.id AS auth_id, a.wallet_name, a.account_address, a.payer_address, a.owner_address, a.chain_id, \
    a.recipient, a.max_amount_wei, a.max_total_wei, a.max_payments, a.fee_cap_wei, a.valid_until, \
    a.payments_used, a.amount_used_wei, a.status AS auth_status, \
    EXISTS (SELECT 1 FROM schedule_grants c WHERE c.authorization_id = a.id AND c.status = 'active') AS has_credentials \
    FROM scheduled_transactions s JOIN schedule_authorizations a ON a.id = s.authorization_id";

fn schedule_view(r: &SqliteRow) -> Result<ScheduleView, StorageError> {
    let recurrence =
        Recurrence::parse(&get::<String>(r, "recurrence")?).ok_or(StorageError::Database)?;
    Ok(ScheduleView {
        id: get(r, "id")?,
        label: get(r, "label")?,
        wallet: get(r, "wallet_name")?,
        account: hex0x(&blob::<20>(r, "account_address")?),
        payer: get::<Option<Vec<u8>>>(r, "payer_address")?
            .map(|p| <[u8; 20]>::try_from(p.as_slice()).map(|a| hex0x(&a)))
            .transpose()
            .map_err(|_| StorageError::Database)?,
        owner: get::<Option<Vec<u8>>>(r, "owner_address")?
            .map(|p| <[u8; 20]>::try_from(p.as_slice()).map(|a| hex0x(&a)))
            .transpose()
            .map_err(|_| StorageError::Database)?,
        chain_id: get(r, "chain_id")?,
        recipient: hex0x(&blob::<20>(r, "recipient")?),
        amount_wei: get(r, "amount_wei")?,
        recurrence,
        start_local: get(r, "start_local")?,
        timezone: get(r, "timezone")?,
        grace_ms: get::<i64>(r, "grace_ms")? as f64,
        status: get(r, "status")?,
        status_reason: get(r, "status_reason")?,
        last_result: get(r, "last_result")?,
        next_run_at: get::<Option<i64>>(r, "next_run_at")?.map(|t| t as f64),
        authorization: AuthorizationView {
            id: get(r, "auth_id")?,
            status: get(r, "auth_status")?,
            max_amount_wei: get(r, "max_amount_wei")?,
            max_total_wei: get(r, "max_total_wei")?,
            max_payments: get::<Option<i64>>(r, "max_payments")?.map(|n| n as u32),
            fee_cap_wei: get(r, "fee_cap_wei")?,
            valid_until: get::<i64>(r, "valid_until")? as f64,
            payments_used: get::<i64>(r, "payments_used")? as u32,
            amount_used_wei: get(r, "amount_used_wei")?,
            credentials_stored: get::<i64>(r, "has_credentials")? != 0,
        },
        created_at: get::<i64>(r, "created_at")? as f64,
        updated_at: get::<i64>(r, "updated_at")? as f64,
    })
}

fn occurrence_view(r: &SqliteRow) -> Result<OccurrenceView, StorageError> {
    Ok(OccurrenceView {
        id: get(r, "id")?,
        schedule_id: get(r, "schedule_id")?,
        index: get::<i64>(r, "occurrence_index")? as u32,
        scheduled_for: get::<i64>(r, "scheduled_for")? as f64,
        deadline_at: get::<i64>(r, "deadline_at")? as f64,
        status: get(r, "status")?,
        reason: get(r, "reason")?,
        attempts: get::<i64>(r, "attempts")? as u32,
        next_attempt_at: get::<Option<i64>>(r, "next_attempt_at")?.map(|t| t as f64),
        approved_at: get::<Option<i64>>(r, "approved_at")?.map(|t| t as f64),
        tx_hash: get::<Option<Vec<u8>>>(r, "tx_hash")?.map(|h| hex0x(&h)),
        created_at: get::<i64>(r, "created_at")? as f64,
        updated_at: get::<i64>(r, "updated_at")? as f64,
    })
}

const TASK_SELECT: &str = "SELECT t.id, t.kind, t.state, t.occurrence_id, t.chain_id, \
    t.account_address, t.nonce, t.tx_hash, t.raw_tx, t.broadcast_attempts, \
    o.deadline_at FROM execution_tasks t LEFT JOIN scheduled_occurrences o ON o.id = t.occurrence_id";

fn task_record(r: &SqliteRow) -> Result<TaskRecord, StorageError> {
    let kind = match get::<String>(r, "kind")?.as_str() {
        "manual" => TaskKind::Manual,
        "scheduled" => TaskKind::Scheduled,
        _ => return Err(StorageError::Database),
    };
    Ok(TaskRecord {
        id: get(r, "id")?,
        kind,
        state: get(r, "state")?,
        occurrence_id: get(r, "occurrence_id")?,
        chain_id: get(r, "chain_id")?,
        account: blob::<20>(r, "account_address")?,
        nonce: get(r, "nonce")?,
        tx_hash: get::<Option<Vec<u8>>>(r, "tx_hash")?
            .map(|h| h.try_into().map_err(db))
            .transpose()?,
        raw_tx: get(r, "raw_tx")?,
        deadline_at: get(r, "deadline_at")?,
        broadcast_attempts: get(r, "broadcast_attempts")?,
    })
}

/// Releases one payment's reservation (count and amount) on the task's authorization.
async fn release_reservation(
    conn: &mut SqliteConnection,
    task_id: &str,
    now: i64,
) -> Result<(), StorageError> {
    let row = sqlx::query(
        "SELECT a.id, a.payments_used, a.amount_used_wei, s.amount_wei FROM execution_tasks t \
         JOIN scheduled_occurrences o ON o.id = t.occurrence_id \
         JOIN scheduled_transactions s ON s.id = o.schedule_id \
         JOIN schedule_authorizations a ON a.id = s.authorization_id WHERE t.id = ?",
    )
    .bind(task_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(db)?;
    let used = wei_col(&row, "amount_used_wei")?;
    let amount = wei_col(&row, "amount_wei")?;
    let payments: i64 = get(&row, "payments_used")?;
    let (Some(left), true) = (used.checked_sub(amount), payments > 0) else {
        return Err(StorageError::Database);
    };
    sqlx::query(
        "UPDATE schedule_authorizations SET payments_used = payments_used - 1, amount_used_wei = ?, \
         updated_at = max(?, created_at) WHERE id = ?",
    )
    .bind(left.to_string())
    .bind(now)
    .bind(get::<String>(&row, "id")?)
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    Ok(())
}

fn is_unique_violation(e: &sqlx::Error) -> bool {
    matches!(e, sqlx::Error::Database(d) if d.is_unique_violation())
}

impl Storage {
    // ---- schedules ---------------------------------------------------------------------------

    /// Saves the authorization, its signed grants and the schedule in one transaction.
    pub async fn insert_schedule(
        &self,
        s: &NewSchedule,
        g: &ScheduleGrants,
        now: i64,
    ) -> Result<(), StorageError> {
        if g.grants.is_empty() {
            return Err(StorageError::Database);
        }
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        sqlx::query(
            "INSERT INTO schedule_authorizations (id, wallet_name, account_address, payer_address, owner_address, \
             chain_id, recipient, max_amount_wei, max_total_wei, max_payments, fee_cap_wei, valid_until, status, \
             created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)",
        )
        .bind(&s.authorization_id)
        .bind(&s.wallet_name)
        .bind(&s.account[..])
        .bind(&g.payer[..])
        .bind(&s.owner[..])
        .bind(SEPOLIA)
        .bind(&s.recipient[..])
        .bind(s.max_amount_wei.to_string())
        .bind(s.max_total_wei.map(|v| v.to_string()))
        .bind(s.max_payments.map(i64::from))
        .bind(s.fee_cap_wei.to_string())
        .bind(s.valid_until)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        for grant in &g.grants {
            sqlx::query(
                "INSERT INTO schedule_grants (delegation_hash, authorization_id, occurrence_index, delegation, \
                 valid_after, valid_before, status, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?)",
            )
            .bind(&grant.delegation_hash[..])
            .bind(&s.authorization_id)
            .bind(grant.occurrence_index.map(i64::from))
            .bind(&grant.delegation)
            .bind(grant.valid_after)
            .bind(grant.valid_before)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        sqlx::query(
            "INSERT INTO scheduled_transactions (id, authorization_id, label, amount_wei, recurrence, \
             start_local, timezone, anchor_day, grace_ms, next_index, next_run_at, status, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?)",
        )
        .bind(&s.schedule_id)
        .bind(&s.authorization_id)
        .bind(&s.label)
        .bind(s.amount_wei.to_string())
        .bind(s.recurrence.as_str().as_ref())
        .bind(&s.start_local)
        .bind(&s.timezone)
        .bind(i64::from(s.anchor_day))
        .bind(s.grace_ms)
        .bind(s.first_run_at)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        // Creating a schedule moves no money: this says what was scheduled, and that automatic
        // signing was authorized (a permission change, so it is a security notification).
        let amount = notes::format_wei(s.amount_wei, 18);
        notify(
            &mut tx,
            notes::schedule_event("schedule.created", &s.schedule_id, None, now)
                .param("schedule", s.recurrence.label())
                .param("amount", amount.clone())
                .param("asset", "ETH")
                .param("when", describe_when(s.recurrence, &s.start_local))
                .wallet(s.account)
                .meta("amount", amount)
                .meta("asset", "ETH")
                .meta("to", notes::hex0x(&s.recipient))
                .meta("recurrence", s.recurrence.as_str().as_ref())
                .meta("timezone", s.timezone.clone()),
        )
        .await?;
        notify(
            &mut tx,
            notes::authorization_event(
                "schedule.authorization.granted",
                &s.authorization_id,
                &s.schedule_id,
                now,
            )
            .param("amount", notes::format_wei(s.max_amount_wei, 18))
            .param("asset", "ETH")
            .wallet(s.account)
            .meta("to", notes::hex0x(&s.recipient)),
        )
        .await?;
        tx.commit().await.map_err(db)
    }

    pub async fn list_schedules(&self) -> Result<Vec<ScheduleView>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(&format!(
            "{SCHEDULE_SELECT} ORDER BY s.created_at DESC, s.id LIMIT 500"
        ))
        .fetch_all(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter().map(schedule_view).collect()
    }

    pub async fn get_schedule(&self, id: &str) -> Result<Option<ScheduleView>, StorageError> {
        let mut guard = self.session.lock().await;
        let row = sqlx::query(&format!("{SCHEDULE_SELECT} WHERE s.id = ?"))
            .bind(id)
            .fetch_optional(session_db(&mut guard)?)
            .await
            .map_err(db)?;
        row.as_ref().map(schedule_view).transpose()
    }

    async fn plans(
        &self,
        filter: &str,
        bind: Option<&str>,
        now: i64,
    ) -> Result<Vec<SchedulePlan>, StorageError> {
        let mut guard = self.session.lock().await;
        let sql = format!(
            "SELECT s.id, s.recurrence, s.start_local, s.timezone, s.anchor_day, s.grace_ms, s.next_index, \
             s.next_run_at, s.status, a.valid_until FROM scheduled_transactions s \
             JOIN schedule_authorizations a ON a.id = s.authorization_id WHERE {filter} ORDER BY s.next_run_at, s.id"
        );
        let mut q = sqlx::query(&sql);
        q = match bind {
            Some(id) => q.bind(id.to_owned()),
            None => q.bind(now),
        };
        let rows = q.fetch_all(session_db(&mut guard)?).await.map_err(db)?;
        rows.iter()
            .map(|r| {
                Ok(SchedulePlan {
                    id: get(r, "id")?,
                    recurrence: Recurrence::parse(&get::<String>(r, "recurrence")?)
                        .ok_or(StorageError::Database)?,
                    start_local: get(r, "start_local")?,
                    timezone: get(r, "timezone")?,
                    anchor_day: get::<i64>(r, "anchor_day")? as u8,
                    grace_ms: get(r, "grace_ms")?,
                    next_index: get(r, "next_index")?,
                    next_run_at: get(r, "next_run_at")?,
                    status: get(r, "status")?,
                    valid_until: get(r, "valid_until")?,
                })
            })
            .collect()
    }

    /// Active or paused schedules whose next occurrence is due at `now`.
    pub async fn due_schedules(&self, now: i64) -> Result<Vec<SchedulePlan>, StorageError> {
        self.plans(
            "s.status IN ('active', 'paused') AND s.next_run_at <= ?",
            None,
            now,
        )
        .await
    }

    pub async fn schedule_plan(&self, id: &str) -> Result<Option<SchedulePlan>, StorageError> {
        Ok(self.plans("s.id = ?", Some(id), 0).await?.pop())
    }

    /// The earliest future instant something needs attention (next occurrence or retry).
    pub async fn next_wake(&self) -> Result<Option<i64>, StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query_scalar(
            "SELECT min(t) FROM (SELECT next_run_at AS t FROM scheduled_transactions \
             WHERE status IN ('active', 'paused') UNION ALL SELECT coalesce(next_attempt_at, scheduled_for) \
             FROM scheduled_occurrences WHERE status = 'queued' UNION ALL SELECT deadline_at FROM scheduled_occurrences \
             WHERE status = 'queued')",
        )
        .fetch_one(session_db(&mut guard)?)
        .await
        .map_err(db)
    }

    /// Records occurrences that came due and advances the schedule, in one transaction. Only
    /// applies if the schedule is still at `plan.next_index` with `plan.status` (returns false
    /// otherwise, e.g. if it was paused meanwhile), so the same occurrence is never recorded twice.
    /// `next` is the following (index, instant); None ends the schedule as completed.
    pub async fn record_occurrences(
        &self,
        plan: &SchedulePlan,
        items: &[NewOccurrence],
        next: Option<(i64, i64)>,
        end_reason: &str,
        now: i64,
    ) -> Result<bool, StorageError> {
        let expected_next = plan.next_index + items.len() as i64;
        if items
            .iter()
            .enumerate()
            .any(|(i, o)| o.index != plan.next_index + i as i64)
            || next.is_some_and(|(index, _)| index != expected_next)
        {
            return Err(StorageError::Database);
        }
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        let updated = match next {
            Some((index, at)) => sqlx::query(
                "UPDATE scheduled_transactions SET next_index = ?, next_run_at = ?, \
                 updated_at = max(?, created_at) WHERE id = ? AND next_index = ? AND status = ?",
            )
            .bind(index)
            .bind(at),
            None => sqlx::query(
                "UPDATE scheduled_transactions SET next_index = ?, next_run_at = NULL, status = 'completed', \
                 status_reason = ?, updated_at = max(?, created_at) WHERE id = ? AND next_index = ? AND status = ?",
            )
            .bind(expected_next)
            .bind(short(end_reason)),
        }
        .bind(now)
        .bind(&plan.id)
        .bind(plan.next_index)
        .bind(&plan.status)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if updated.rows_affected() != 1 {
            return Ok(false);
        }
        for o in items {
            let occurrence_id = new_id()?;
            let inserted = sqlx::query(
                "INSERT INTO scheduled_occurrences (id, schedule_id, occurrence_index, scheduled_for, deadline_at, \
                 status, reason, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) \
                 ON CONFLICT DO NOTHING",
            )
            .bind(&occurrence_id)
            .bind(&plan.id)
            .bind(o.index)
            .bind(o.scheduled_for)
            .bind(o.scheduled_for.checked_add(plan.grace_ms).ok_or(StorageError::Database)?)
            .bind(o.arrival.as_str())
            .bind(o.reason.as_deref().map(short))
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            // Missed while PAWS was closed or locked: it waits for review, never runs by itself.
            if o.arrival == Arrival::Missed && inserted.rows_affected() == 1 {
                notify(
                    &mut tx,
                    notes::occurrence_event(
                        "schedule.payment.missed",
                        &plan.id,
                        &occurrence_id,
                        now,
                    ),
                )
                .await?;
            }
        }
        tx.commit().await.map_err(db)?;
        Ok(true)
    }

    /// active -> paused. Queued (not yet started) occurrences become skipped: a paused schedule
    /// never pays them later.
    pub async fn pause_schedule(&self, id: &str, now: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        let r = sqlx::query(
            "UPDATE scheduled_transactions SET status = 'paused', status_reason = NULL, \
             updated_at = max(?, created_at) WHERE id = ? AND status = 'active'",
        )
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if r.rows_affected() != 1 {
            return Ok(false);
        }
        sqlx::query(
            "UPDATE scheduled_occurrences SET status = 'skipped', next_attempt_at = NULL, \
             reason = 'The schedule was paused before this payment ran.', updated_at = max(?, created_at) \
             WHERE schedule_id = ? AND status = 'queued'",
        )
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        notify(
            &mut tx,
            notes::schedule_event("schedule.paused", id, Some(now), now),
        )
        .await?;
        tx.commit().await.map_err(db)?;
        Ok(true)
    }

    /// paused -> active, only while the authorization is still active and unexpired.
    /// The caller records the occurrences that passed while paused (as skipped) first.
    pub async fn resume_schedule(&self, id: &str, now: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        let r = sqlx::query(
            "UPDATE scheduled_transactions SET status = 'active', status_reason = NULL, \
             updated_at = max(?, created_at) WHERE id = ? AND status = 'paused' AND authorization_id IN \
             (SELECT a.id FROM schedule_authorizations a JOIN (SELECT DISTINCT authorization_id FROM schedule_grants WHERE status = 'active') c ON c.authorization_id = a.id \
              WHERE a.status = 'active' AND a.valid_until > ?)",
        )
        .bind(now)
        .bind(id)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if r.rows_affected() != 1 {
            return Ok(false);
        }
        notify(
            &mut tx,
            notes::schedule_event("schedule.resumed", id, Some(now), now),
        )
        .await?;
        tx.commit().await.map_err(db)?;
        Ok(true)
    }

    /// Deletes the sealed signing key, marks the
    /// authorization revoked and stops the schedule. `cancel` also cancels the schedule for good.
    /// Payments already signed are not affected: they were stored as bytes before broadcast.
    async fn revoke(
        &self,
        schedule_id: &str,
        cancel: bool,
        now: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let conn = session_db(&mut guard)?;
        // Overwrite deleted credential bytes in the database file instead of leaving free pages.
        sqlx::query("PRAGMA secure_delete = ON")
            .execute(&mut *conn)
            .await
            .map_err(db)?;
        let mut tx = conn.begin().await.map_err(db)?;
        let auth: Option<String> = sqlx::query_scalar(
            "SELECT authorization_id FROM scheduled_transactions WHERE id = ? AND status <> 'cancelled'",
        )
        .bind(schedule_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let Some(auth) = auth else { return Ok(false) };
        // The scheduler stops using the grants now; disabling them on chain (signing/grant.rs) is what
        // makes them unusable for anyone holding the session key.
        let deleted = sqlx::query(
            "UPDATE schedule_grants SET status = 'disabling' WHERE authorization_id = ? AND status = 'active'",
        )
        .bind(&auth)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        // Exactly one revocation notification per authorization (security category): the event id
        // is the authorization's, so revoking and then cancelling never produces a second one.
        if deleted.rows_affected() > 0 {
            notify(
                &mut tx,
                notes::authorization_event(
                    "schedule.authorization.revoked",
                    &auth,
                    schedule_id,
                    now,
                ),
            )
            .await?;
        }
        sqlx::query(
            "UPDATE schedule_authorizations SET status = 'revoked', updated_at = max(?, created_at) \
             WHERE id = ? AND status = 'active'",
        )
        .bind(now)
        .bind(&auth)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let (status, reason, skipped) = if cancel {
            (
                "cancelled",
                "Cancelled by the owner.",
                "The schedule was cancelled.",
            )
        } else {
            (
                "blocked",
                "Authorization revoked by the owner.",
                "The authorization was revoked.",
            )
        };
        sqlx::query(
            "UPDATE scheduled_transactions SET status = ?, status_reason = ?, next_run_at = CASE WHEN ? = 'cancelled' \
             THEN NULL ELSE next_run_at END, updated_at = max(?, created_at) WHERE id = ? AND status <> 'cancelled'",
        )
        .bind(status)
        .bind(reason)
        .bind(status)
        .bind(now)
        .bind(schedule_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        sqlx::query(
            "UPDATE scheduled_occurrences SET status = 'skipped', reason = ?, next_attempt_at = NULL, \
             updated_at = max(?, created_at) WHERE schedule_id = ? AND status = 'queued'",
        )
        .bind(skipped)
        .bind(now)
        .bind(schedule_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if cancel {
            sqlx::query(
                "UPDATE scheduled_occurrences SET status = 'dismissed', reason = 'The schedule was cancelled.', \
                 updated_at = max(?, created_at) WHERE schedule_id = ? AND status = 'missed'",
            )
            .bind(now)
            .bind(schedule_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        tx.commit().await.map_err(db)?;
        Ok(true)
    }

    pub async fn revoke_authorization(
        &self,
        schedule_id: &str,
        now: i64,
    ) -> Result<bool, StorageError> {
        self.revoke(schedule_id, false, now).await
    }

    pub async fn cancel_schedule(&self, schedule_id: &str, now: i64) -> Result<bool, StorageError> {
        self.revoke(schedule_id, true, now).await
    }

    // ---- occurrences -------------------------------------------------------------------------

    pub async fn list_occurrences(
        &self,
        schedule_id: &str,
    ) -> Result<Vec<OccurrenceView>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(
            "SELECT * FROM scheduled_occurrences WHERE schedule_id = ? ORDER BY scheduled_for DESC LIMIT 500",
        )
        .bind(schedule_id)
        .fetch_all(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter().map(occurrence_view).collect()
    }

    pub async fn get_occurrence(&self, id: &str) -> Result<Option<OccurrenceView>, StorageError> {
        let mut guard = self.session.lock().await;
        let row = sqlx::query("SELECT * FROM scheduled_occurrences WHERE id = ?")
            .bind(id)
            .fetch_optional(session_db(&mut guard)?)
            .await
            .map_err(db)?;
        row.as_ref().map(occurrence_view).transpose()
    }

    /// missed -> queued, runnable now, with a fresh grace window from the approval. Only while
    /// the schedule is active and its authorization active, unexpired and still stored.
    pub async fn approve_missed(
        &self,
        occurrence_id: &str,
        now: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "UPDATE scheduled_occurrences SET status = 'queued', approved_at = ?, next_attempt_at = ?, \
             deadline_at = ? + (SELECT st.grace_ms FROM scheduled_transactions st \
                                WHERE st.id = scheduled_occurrences.schedule_id), \
             reason = 'Approved by the owner after it was missed.', updated_at = max(?, created_at) \
             WHERE id = ? AND status = 'missed' AND schedule_id IN (SELECT s.id FROM scheduled_transactions s \
               JOIN schedule_authorizations a ON a.id = s.authorization_id \
               JOIN (SELECT DISTINCT authorization_id FROM schedule_grants WHERE status = 'active') c ON c.authorization_id = a.id \
               WHERE s.status IN ('active', 'completed') AND a.status = 'active' AND a.valid_until > ?)",
        )
        .bind(now)
        .bind(now)
        .bind(now)
        .bind(now)
        .bind(occurrence_id)
        .bind(now)
        .execute(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    pub async fn dismiss_missed(
        &self,
        occurrence_id: &str,
        now: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "UPDATE scheduled_occurrences SET status = 'dismissed', reason = 'Dismissed by the owner.', \
             updated_at = max(?, created_at) WHERE id = ? AND status = 'missed'",
        )
        .bind(now)
        .bind(occurrence_id)
        .execute(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    /// Expires authorizations past valid_until (blocking their schedules) and turns queued
    /// occurrences past their deadline into `missed`, which needs the owner's review.
    pub async fn expire_overdue(&self, now: i64) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        for (sql, binds) in [
            (
                "UPDATE schedule_authorizations SET status = 'expired', updated_at = max(?, created_at) \
                 WHERE status = 'active' AND valid_until <= ?",
                2,
            ),
            (
                "UPDATE scheduled_transactions SET status = 'blocked', status_reason = CASE \
                 (SELECT sa.status FROM schedule_authorizations sa WHERE sa.id = scheduled_transactions.authorization_id) \
                 WHEN 'expired' THEN 'The authorization expired. Create a new schedule to continue.' \
                 ELSE 'Authorization revoked by the owner.' END, updated_at = max(?, created_at) \
                 WHERE status IN ('active', 'paused') AND authorization_id IN \
                 (SELECT id FROM schedule_authorizations WHERE status <> 'active')",
                1,
            ),
            (
                "UPDATE scheduled_occurrences SET status = 'skipped', next_attempt_at = NULL, \
                 reason = 'The authorization ended before this payment ran.', updated_at = max(?, created_at) \
                 WHERE status = 'queued' AND schedule_id IN (SELECT s.id FROM scheduled_transactions s \
                 JOIN schedule_authorizations a ON a.id = s.authorization_id WHERE a.status <> 'active')",
                1,
            ),
        ] {
            let mut q = sqlx::query(sql).bind(now);
            if binds == 2 {
                q = q.bind(now);
            }
            q.execute(&mut *tx).await.map_err(db)?;
        }
        let late: Vec<(String, String)> = sqlx::query_as(
            "SELECT id, schedule_id FROM scheduled_occurrences WHERE status = 'queued' AND deadline_at <= ?",
        )
        .bind(now)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        sqlx::query(
            "UPDATE scheduled_occurrences SET status = 'missed', next_attempt_at = NULL, \
             reason = 'Not sent within the grace window. Approve it to send now, or dismiss it.', \
             updated_at = max(?, created_at) WHERE status = 'queued' AND deadline_at <= ?",
        )
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        for (occurrence_id, schedule_id) in late {
            let e = notes::occurrence_event(
                "schedule.payment.missed",
                &schedule_id,
                &occurrence_id,
                now,
            )
            .variant("not_sent_in_time");
            notify(&mut tx, e).await?;
        }
        tx.commit().await.map_err(db)
    }

    /// Queued occurrences that may start now, in queue order: priority (every scheduled payment
    /// is 1; manual sends, priority 0, are coordinated in scheduler/lanes.rs and take precedence
    /// on their lane), then scheduled time, creation time and id.
    pub async fn runnable_occurrences(
        &self,
        now: i64,
        limit: i64,
    ) -> Result<Vec<Runnable>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(
            "SELECT o.id, o.schedule_id, o.scheduled_for, o.created_at, a.chain_id, a.account_address \
             FROM scheduled_occurrences o JOIN scheduled_transactions s ON s.id = o.schedule_id \
             JOIN schedule_authorizations a ON a.id = s.authorization_id \
             WHERE o.status = 'queued' AND coalesce(o.next_attempt_at, o.scheduled_for) <= ? AND o.deadline_at > ? \
             AND s.status IN ('active', 'completed') AND a.status = 'active' AND a.valid_until > ? \
             ORDER BY o.scheduled_for, o.created_at, o.id LIMIT ?",
        )
        .bind(now)
        .bind(now)
        .bind(now)
        .bind(limit)
        .fetch_all(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter()
            .map(|r| {
                Ok(Runnable {
                    occurrence_id: get(r, "id")?,
                    schedule_id: get(r, "schedule_id")?,
                    chain_id: get(r, "chain_id")?,
                    account: blob::<20>(r, "account_address")?,
                    scheduled_for: get(r, "scheduled_for")?,
                    created_at: get(r, "created_at")?,
                })
            })
            .collect()
    }

    // ---- execution ---------------------------------------------------------------------------

    /// Atomically checks everything, reserves one payment against the authorization's count and
    /// total limits, and creates the task in `preparing`. Nothing is signed yet.
    pub async fn claim_occurrence(
        &self,
        occurrence_id: &str,
        now: i64,
    ) -> Result<ClaimResult, StorageError> {
        let task_id = new_id()?;
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        let row = sqlx::query(
            "SELECT o.status AS occ_status, o.deadline_at, o.scheduled_for, o.schedule_id, s.status AS sched_status, \
             s.amount_wei, a.id AS auth_id, a.status AS auth_status, a.valid_until, a.wallet_name, a.account_address, \
             a.chain_id, a.recipient, a.max_amount_wei, a.max_total_wei, a.max_payments, a.fee_cap_wei, \
             a.payments_used, a.amount_used_wei, \
             EXISTS (SELECT 1 FROM schedule_grants c WHERE c.authorization_id = a.id AND c.status = 'active') AS has_credentials \
             FROM scheduled_occurrences o JOIN scheduled_transactions s ON s.id = o.schedule_id \
             JOIN schedule_authorizations a ON a.id = s.authorization_id WHERE o.id = ?",
        )
        .bind(occurrence_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let Some(r) = row else {
            return Ok(ClaimResult::NotRun("unknown occurrence".into()));
        };
        let deadline_at: i64 = get(&r, "deadline_at")?;
        if get::<String>(&r, "occ_status")? != "queued"
            || deadline_at <= now
            || !matches!(
                get::<String>(&r, "sched_status")?.as_str(),
                "active" | "completed"
            )
            || get::<String>(&r, "auth_status")? != "active"
            || get::<i64>(&r, "valid_until")? <= now
            || get::<i64>(&r, "has_credentials")? == 0
        {
            return Ok(ClaimResult::NotRun("not runnable".into()));
        }
        let chain_id: String = get(&r, "chain_id")?;
        let account = blob::<20>(&r, "account_address")?;
        let blocked: i64 = sqlx::query_scalar(&format!(
            "SELECT count(*) FROM execution_tasks WHERE chain_id = ? AND account_address = ? AND state IN {LANE_BLOCKING}"
        ))
        .bind(&chain_id)
        .bind(&account[..])
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if blocked > 0 {
            return Ok(ClaimResult::NotRun("lane busy".into()));
        }

        let amount = wei_col(&r, "amount_wei")?;
        let max_amount = wei_col(&r, "max_amount_wei")?;
        let used = wei_col(&r, "amount_used_wei")?;
        let payments: i64 = get(&r, "payments_used")?;
        let max_payments: Option<i64> = get(&r, "max_payments")?;
        let max_total = get::<Option<String>>(&r, "max_total_wei")?
            .map(|v| parse_wei(&v).ok_or(StorageError::Database))
            .transpose()?;
        let new_used = used.checked_add(amount);
        let limit = if amount > max_amount {
            Some("The payment amount is above the authorized maximum.")
        } else if max_payments.is_some_and(|m| payments >= m) {
            Some("All authorized payments have been used.")
        } else if new_used.is_none() || max_total.zip(new_used).is_some_and(|(max, n)| n > max) {
            Some("The authorized spending total would be exceeded.")
        } else {
            None
        };
        let schedule_id: String = get(&r, "schedule_id")?;
        if let Some(reason) = limit {
            sqlx::query(
                "UPDATE scheduled_occurrences SET status = 'failed', reason = ?, next_attempt_at = NULL, \
                 updated_at = max(?, created_at) WHERE id = ?",
            )
            .bind(reason)
            .bind(now)
            .bind(occurrence_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            sqlx::query(
                "UPDATE scheduled_transactions SET status = 'completed', next_run_at = NULL, status_reason = ?, \
                 updated_at = max(?, created_at) WHERE id = ? AND status IN ('active', 'completed')",
            )
            .bind(reason)
            .bind(now)
            .bind(&schedule_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            notify(
                &mut tx,
                notes::schedule_event("schedule.spending_limit.reached", &schedule_id, None, now),
            )
            .await?;
            tx.commit().await.map_err(db)?;
            return Ok(ClaimResult::NotRun(reason.into()));
        }
        let auth_id: String = get(&r, "auth_id")?;
        let reserved = sqlx::query(
            "UPDATE schedule_authorizations SET payments_used = payments_used + 1, amount_used_wei = ?, \
             updated_at = max(?, created_at) WHERE id = ? AND payments_used = ? AND amount_used_wei = ?",
        )
        .bind(new_used.ok_or(StorageError::Database)?.to_string())
        .bind(now)
        .bind(&auth_id)
        .bind(payments)
        .bind(used.to_string())
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if reserved.rows_affected() != 1 {
            return Ok(ClaimResult::NotRun("reservation changed".into()));
        }
        let scheduled_for: i64 = get(&r, "scheduled_for")?;
        let inserted = sqlx::query(
            "INSERT INTO execution_tasks (id, kind, priority, signing_mode, occurrence_id, chain_id, \
             account_address, state, scheduled_for, created_at, updated_at) \
             VALUES (?, 'scheduled', 1, 'delegated', ?, ?, ?, 'preparing', ?, ?, ?)",
        )
        .bind(&task_id)
        .bind(occurrence_id)
        .bind(&chain_id)
        .bind(&account[..])
        .bind(scheduled_for)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await;
        match inserted {
            Ok(_) => {}
            Err(e) if is_unique_violation(&e) => {
                return Ok(ClaimResult::NotRun("lane busy".into()));
            }
            Err(_) => return Err(StorageError::Database),
        }
        sqlx::query(
            "UPDATE scheduled_occurrences SET status = 'executing', attempts = attempts + 1, \
             next_attempt_at = NULL, updated_at = max(?, created_at) WHERE id = ?",
        )
        .bind(now)
        .bind(occurrence_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(ClaimResult::Claimed(Claim {
            task_id,
            authorization_id: auth_id,
            wallet: get(&r, "wallet_name")?,
            account,
            recipient: blob::<20>(&r, "recipient")?,
            amount_wei: amount,
            max_amount_wei: max_amount,
            fee_cap_wei: wei_col(&r, "fee_cap_wei")?,
        }))
    }

    /// Rust-internal only (never a command): the active grant of an active, unexpired authorization
    /// whose window contains `now`.
    pub async fn schedule_grant(
        &self,
        authorization_id: &str,
        now: i64,
    ) -> Result<Option<GrantRow>, StorageError> {
        let mut guard = self.session.lock().await;
        let row = sqlx::query(
            "SELECT g.delegation_hash, g.delegation FROM schedule_grants g \
             JOIN schedule_authorizations a ON a.id = g.authorization_id \
             WHERE g.authorization_id = ? AND g.status = 'active' AND a.status = 'active' AND a.valid_until > ? \
             AND g.valid_after <= ? AND g.valid_before > ? ORDER BY g.valid_after DESC LIMIT 1",
        )
        .bind(authorization_id)
        .bind(now)
        .bind(now)
        .bind(now)
        .fetch_optional(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        row.map(|r| {
            let hash: Vec<u8> = get(&r, "delegation_hash")?;
            Ok(GrantRow {
                delegation_hash: hash.try_into().map_err(|_| StorageError::Database)?,
                delegation: get(&r, "delegation")?,
            })
        })
        .transpose()
    }

    /// What revoking a schedule on chain disables: its wallet, and the grants the scheduler already
    /// stopped using (`disabling`) that could still pay (window not over) and that no pending or
    /// confirmed revocation covers. Grants already disabled, frozen or expired need nothing.
    pub async fn revocable_grants(
        &self,
        schedule_id: &str,
        now: i64,
    ) -> Result<Option<(String, Vec<GrantRow>)>, StorageError> {
        let mut guard = self.session.lock().await;
        let conn = session_db(&mut guard)?;
        let wallet: Option<String> = sqlx::query_scalar(
            "SELECT a.wallet_name FROM scheduled_transactions s JOIN schedule_authorizations a ON a.id = s.authorization_id \
             WHERE s.id = ?",
        )
        .bind(schedule_id)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
        let Some(wallet) = wallet else {
            return Ok(None);
        };
        let rows = sqlx::query(
            "SELECT g.delegation_hash, g.delegation FROM schedule_grants g \
             JOIN scheduled_transactions s ON s.authorization_id = g.authorization_id \
             WHERE s.id = ? AND g.status = 'disabling' AND g.valid_before > ? \
             AND NOT EXISTS (SELECT 1 FROM grant_revocations r, json_each(r.grants) j \
                 WHERE r.status IN ('pending', 'confirmed') AND j.value = lower(hex(g.delegation_hash))) \
             ORDER BY g.valid_after",
        )
        .bind(schedule_id)
        .bind(now)
        .fetch_all(&mut *conn)
        .await
        .map_err(db)?;
        let grants = rows
            .iter()
            .map(|r| {
                Ok(GrantRow {
                    delegation_hash: blob::<32>(r, "delegation_hash")?,
                    delegation: get(r, "delegation")?,
                })
            })
            .collect::<Result<_, StorageError>>()?;
        Ok(Some((wallet, grants)))
    }

    /// Gas money the wallet's session key should hold: for each active or paused schedule, its fee
    /// cap times the next `per_schedule` payments it may still make.
    pub async fn session_gas_target(
        &self,
        wallet: &str,
        per_schedule: u32,
    ) -> Result<u128, StorageError> {
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(
            "SELECT a.fee_cap_wei, a.max_payments, a.payments_used FROM scheduled_transactions s \
             JOIN schedule_authorizations a ON a.id = s.authorization_id \
             WHERE a.wallet_name = ? AND s.status IN ('active', 'paused') AND a.status = 'active'",
        )
        .bind(wallet)
        .fetch_all(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter().try_fold(0u128, |total, r| {
            let left = match get::<Option<i64>>(r, "max_payments")? {
                Some(max) => u32::try_from((max - get::<i64>(r, "payments_used")?).max(0))
                    .map_err(|_| StorageError::Database)?,
                None => per_schedule,
            };
            let need = wei_col(r, "fee_cap_wei")?
                .checked_mul(u128::from(left.min(per_schedule)))
                .ok_or(StorageError::Database)?;
            total.checked_add(need).ok_or(StorageError::Database)
        })
    }

    /// Records the agent's signed revocation (`freeze`: the nonce bump; else disabling `grants`) for
    /// the scheduler to follow. A freeze stops everything locally at once, before it confirms: every
    /// grant of the wallet becomes `frozen` and its active or paused schedules are blocked.
    #[allow(clippy::too_many_arguments)]
    pub async fn insert_revocation(
        &self,
        tx_hash: [u8; 32],
        wallet: &str,
        freeze: bool,
        account: [u8; 20],
        nonce: u64,
        grants: &[[u8; 32]],
        now: i64,
    ) -> Result<(), StorageError> {
        let grants: Vec<String> = grants.iter().map(hex::encode).collect();
        let grants = serde_json::to_string(&grants).map_err(|_| StorageError::Database)?;
        let nonce = i64::try_from(nonce).map_err(|_| StorageError::Database)?;
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        sqlx::query(
            "INSERT INTO grant_revocations (tx_hash, wallet, kind, account, nonce, grants, status, created_at, updated_at) \
             VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)",
        )
        .bind(&tx_hash[..])
        .bind(wallet)
        .bind(if freeze { "freeze" } else { "disable" })
        .bind(&account[..])
        .bind(nonce)
        .bind(&grants)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if freeze {
            sqlx::query(
                "UPDATE schedule_grants SET status = 'frozen' WHERE status IN ('active', 'disabling') AND authorization_id IN \
                 (SELECT id FROM schedule_authorizations WHERE wallet_name = ?)",
            )
            .bind(wallet)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            sqlx::query(
                "UPDATE scheduled_transactions SET status = 'blocked', status_reason = ?, next_run_at = NULL, updated_at = ? \
                 WHERE status IN ('active', 'paused') AND authorization_id IN \
                 (SELECT id FROM schedule_authorizations WHERE wallet_name = ?)",
            )
            .bind("Every scheduled payment of this wallet was frozen. Create a schedule again to keep paying.")
            .bind(now)
            .bind(wallet)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        tx.commit().await.map_err(db)
    }

    /// Revocations still waiting for the chain: (tx hash, sending account, nonce).
    pub async fn pending_revocations(
        &self,
    ) -> Result<Vec<([u8; 32], [u8; 20], u64)>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(
            "SELECT tx_hash, account, nonce FROM grant_revocations WHERE status = 'pending' ORDER BY created_at LIMIT 25",
        )
        .fetch_all(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter()
            .map(|r| {
                Ok((
                    blob::<32>(r, "tx_hash")?,
                    blob::<20>(r, "account")?,
                    u64::try_from(get::<i64>(r, "nonce")?).map_err(|_| StorageError::Database)?,
                ))
            })
            .collect()
    }

    /// The chain's answer for a revocation: confirmed (its grants `disabling` -> `disabled`) or
    /// failed (they stay `disabling`: never used by the scheduler, and can be revoked again).
    pub async fn finish_revocation(
        &self,
        tx_hash: [u8; 32],
        confirmed: bool,
        now: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        sqlx::query(
            "UPDATE grant_revocations SET status = ?, updated_at = ? WHERE tx_hash = ? AND status = 'pending'",
        )
        .bind(if confirmed { "confirmed" } else { "failed" })
        .bind(now)
        .bind(&tx_hash[..])
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if confirmed {
            sqlx::query(
                "UPDATE schedule_grants SET status = 'disabled' WHERE status = 'disabling' AND lower(hex(delegation_hash)) IN \
                 (SELECT value FROM json_each((SELECT grants FROM grant_revocations WHERE tx_hash = ? AND kind = 'disable')))",
            )
            .bind(&tx_hash[..])
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        tx.commit().await.map_err(db)
    }

    // ---- the wallet's session key and kill-switch (Lane B) ------------------------------------

    /// Rust-internal only: the wallet's session key (address, sealed key as JSON).
    pub async fn session_key(
        &self,
        wallet: &str,
    ) -> Result<Option<([u8; 20], Zeroizing<String>)>, StorageError> {
        let mut guard = self.session.lock().await;
        let row = sqlx::query("SELECT address, sealed FROM wallet_session_keys WHERE wallet = ?")
            .bind(wallet)
            .fetch_optional(session_db(&mut guard)?)
            .await
            .map_err(db)?;
        row.map(|r| {
            let a: Vec<u8> = get(&r, "address")?;
            Ok((
                a.try_into().map_err(|_| StorageError::Database)?,
                Zeroizing::new(get(&r, "sealed")?),
            ))
        })
        .transpose()
    }

    /// Saves the wallet's session key once; a wallet that already has one keeps it.
    pub async fn insert_session_key(
        &self,
        wallet: &str,
        address: [u8; 20],
        sealed: &str,
        now: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query(
            "INSERT INTO wallet_session_keys (wallet, address, sealed, created_at) VALUES (?, ?, ?, ?) \
             ON CONFLICT(wallet) DO NOTHING",
        )
        .bind(wallet)
        .bind(&address[..])
        .bind(sealed)
        .bind(now)
        .execute(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// Saves the wallet's kill-switch delegation to `holder` once.
    pub async fn insert_kill_switch(
        &self,
        wallet: &str,
        holder: [u8; 20],
        delegation: &str,
        now: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query(
            "INSERT INTO kill_switches (wallet, holder, delegation, created_at) VALUES (?, ?, ?, ?) \
             ON CONFLICT(wallet, holder) DO NOTHING",
        )
        .bind(wallet)
        .bind(&holder[..])
        .bind(delegation)
        .bind(now)
        .execute(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// Saves the signed bytes and hash BEFORE broadcast (preparing -> signed) and tracks the
    /// transaction as pending. If the authorization stopped being active while signing, the
    /// bytes are discarded unbroadcast and the reservation released instead.
    pub async fn record_signed(
        &self,
        task_id: &str,
        nonce: &str,
        hash: [u8; 32],
        raw: &[u8],
        now: i64,
    ) -> Result<SignedRecord, StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        let row = sqlx::query(
            "SELECT t.state, t.chain_id, t.account_address, t.occurrence_id, a.status AS auth_status, a.valid_until, \
             EXISTS (SELECT 1 FROM schedule_grants c WHERE c.authorization_id = a.id AND c.status = 'active') AS has_credentials \
             FROM execution_tasks t JOIN scheduled_occurrences o ON o.id = t.occurrence_id \
             JOIN scheduled_transactions s ON s.id = o.schedule_id \
             JOIN schedule_authorizations a ON a.id = s.authorization_id WHERE t.id = ? AND t.kind = 'scheduled'",
        )
        .bind(task_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or(StorageError::Database)?;
        if get::<String>(&row, "state")? != "preparing" {
            return Err(StorageError::Database);
        }
        let occurrence_id: String = get(&row, "occurrence_id")?;
        let still_authorized = get::<String>(&row, "auth_status")? == "active"
            && get::<i64>(&row, "valid_until")? > now
            && get::<i64>(&row, "has_credentials")? != 0;
        if !still_authorized {
            release_reservation(&mut tx, task_id, now).await?;
            sqlx::query(
                "UPDATE execution_tasks SET state = 'failed', error = 'Authorization ended while signing; \
                 the signed payment was discarded and never broadcast.', updated_at = max(?, created_at) WHERE id = ?",
            )
            .bind(now)
            .bind(task_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            sqlx::query(
                "UPDATE scheduled_occurrences SET status = 'skipped', reason = 'The authorization ended before this \
                 payment was broadcast.', updated_at = max(?, created_at) WHERE id = ?",
            )
            .bind(now)
            .bind(&occurrence_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            tx.commit().await.map_err(db)?;
            return Ok(SignedRecord::Discarded);
        }
        let chain_id: String = get(&row, "chain_id")?;
        let account = blob::<20>(&row, "account_address")?;
        sqlx::query(
            "UPDATE execution_tasks SET state = 'signed', nonce = ?, tx_hash = ?, raw_tx = ?, \
             updated_at = max(?, created_at) WHERE id = ? AND state = 'preparing'",
        )
        .bind(nonce)
        .bind(&hash[..])
        .bind(raw)
        .bind(now)
        .bind(task_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        sqlx::query(
            "INSERT INTO tracked_transactions (chain_id, tx_hash, account_address, nonce, status, created_at, updated_at) \
             VALUES (?, ?, ?, ?, 'pending', ?, ?) ON CONFLICT(chain_id, tx_hash) DO NOTHING",
        )
        .bind(&chain_id)
        .bind(&hash[..])
        .bind(&account[..])
        .bind(nonce)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        sqlx::query("UPDATE scheduled_occurrences SET tx_hash = ?, updated_at = max(?, created_at) WHERE id = ?")
            .bind(&hash[..])
            .bind(now)
            .bind(&occurrence_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(SignedRecord::Saved)
    }

    /// signed/ambiguous/submitted -> broadcasting, persisted BEFORE the bytes go to the network.
    /// Returns false if the task moved on, or if another payment is already in flight on its lane.
    pub async fn mark_broadcasting(&self, task_id: &str, now: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "UPDATE execution_tasks SET state = 'broadcasting', broadcast_attempts = broadcast_attempts + 1, \
             updated_at = max(?, created_at) WHERE id = ? AND state IN ('signed', 'ambiguous', 'submitted')",
        )
        .bind(now)
        .bind(task_id)
        .execute(session_db(&mut guard)?)
        .await;
        match r {
            Ok(r) => Ok(r.rows_affected() == 1),
            Err(e) if is_unique_violation(&e) => Ok(false),
            Err(_) => Err(StorageError::Database),
        }
    }

    /// Manual only: the bridge refused to broadcast (nothing sent), so the send is back to signed.
    pub async fn manual_unbroadcast(&self, task_id: &str, now: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "UPDATE execution_tasks SET state = 'signed', broadcast_attempts = max(broadcast_attempts - 1, 0), \
             updated_at = max(?, created_at) WHERE id = ? AND kind = 'manual' AND state = 'broadcasting'",
        )
        .bind(now)
        .bind(task_id)
        .execute(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    pub async fn task(&self, task_id: &str) -> Result<Option<TaskRecord>, StorageError> {
        let mut guard = self.session.lock().await;
        let row = sqlx::query(&format!("{TASK_SELECT} WHERE t.id = ?"))
            .bind(task_id)
            .fetch_optional(session_db(&mut guard)?)
            .await
            .map_err(db)?;
        row.as_ref().map(task_record).transpose()
    }

    /// Tasks in any of `states`, oldest first.
    pub async fn tasks_in(&self, states: &[&str]) -> Result<Vec<TaskRecord>, StorageError> {
        if states.is_empty()
            || states
                .iter()
                .any(|s| !s.bytes().all(|b| b.is_ascii_lowercase()))
        {
            return Err(StorageError::Database);
        }
        let list = states
            .iter()
            .map(|s| format!("'{s}'"))
            .collect::<Vec<_>>()
            .join(", ");
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(&format!(
            "{TASK_SELECT} WHERE t.state IN ({list}) ORDER BY t.created_at, t.id"
        ))
        .fetch_all(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter().map(task_record).collect()
    }

    /// Moves a task to its outcome, with the matching occurrence, reservation, schedule and
    /// tracked_transactions changes, in one transaction. Returns false if the task had already
    /// reached a final state.
    /// The reason shown on a submitted scheduled payment (how its confirmation check is going, or
    /// why it couldn't run), without changing its state. False if nothing changed.
    pub async fn note_submitted(&self, task_id: &str, reason: &str) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let done = sqlx::query(
            "UPDATE scheduled_occurrences SET reason = ? WHERE status = 'submitted' AND reason IS NOT ? \
             AND id = (SELECT occurrence_id FROM execution_tasks WHERE id = ?)",
        )
        .bind(reason)
        .bind(reason)
        .bind(task_id)
        .execute(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(done.rows_affected() > 0)
    }

    pub async fn finish_task(
        &self,
        task_id: &str,
        outcome: TaskOutcome,
        now: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        let Some(row) = sqlx::query(&format!("{TASK_SELECT} WHERE t.id = ?"))
            .bind(task_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
        else {
            return Ok(false);
        };
        let task = task_record(&row)?;
        if !matches!(
            task.state.as_str(),
            "preparing" | "signed" | "broadcasting" | "submitted" | "ambiguous"
        ) {
            return Ok(false);
        }
        let scheduled = task.kind == TaskKind::Scheduled;
        let (state, error, raw_cleared) = match &outcome {
            TaskOutcome::Submitted { .. } => ("submitted", None, false),
            TaskOutcome::Ambiguous { detail } => ("ambiguous", Some(detail.as_str()), false),
            TaskOutcome::NotBroadcast { reason, .. } => ("failed", Some(reason.as_str()), true),
            TaskOutcome::Confirmed { .. } => ("confirmed", None, false),
            TaskOutcome::Conflict { reason } => ("conflict", Some(reason.as_str()), false),
            TaskOutcome::Cancelled { reason } => {
                if scheduled {
                    return Err(StorageError::Database);
                }
                ("cancelled", Some(reason.as_str()), true)
            }
        };
        if scheduled && matches!(outcome, TaskOutcome::NotBroadcast { .. }) {
            release_reservation(&mut tx, task_id, now).await?;
        }
        sqlx::query(
            "UPDATE execution_tasks SET state = ?, error = ?, raw_tx = CASE WHEN ? THEN NULL ELSE raw_tx END, \
             updated_at = max(?, created_at) WHERE id = ?",
        )
        .bind(state)
        .bind(error.map(short))
        .bind(raw_cleared)
        .bind(now)
        .bind(task_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;

        if let (true, Some(occurrence_id)) = (scheduled, task.occurrence_id.as_deref()) {
            let deadline = task.deadline_at.unwrap_or(0);
            let (occ_status, reason, retry): (&str, Option<String>, Option<i64>) = match &outcome {
                TaskOutcome::Submitted { detail } => ("submitted", Some(detail.clone()), None),
                TaskOutcome::Ambiguous { .. } => (
                    "submitted",
                    Some("Broadcast result unclear: PAWS is checking the network and will not sign again.".into()),
                    None,
                ),
                TaskOutcome::NotBroadcast { reason, retry_at, block_schedule } => {
                    if *block_schedule {
                        ("failed", Some(reason.clone()), None)
                    } else if let Some(at) = retry_at.filter(|at| *at < deadline) {
                        ("queued", Some(format!("Will retry: {reason}")), Some(at))
                    } else {
                        ("missed", Some(format!("Not sent within the grace window ({reason}). Approve it to send now, or dismiss it.")), None)
                    }
                }
                TaskOutcome::Confirmed { receipt_status: 1, .. } => ("confirmed", None, None),
                TaskOutcome::Confirmed { .. } => (
                    "failed",
                    Some("The transaction reverted on chain: the fee was spent and no ETH moved.".into()),
                    None,
                ),
                TaskOutcome::Conflict { reason } => ("needs_review", Some(reason.clone()), None),
                TaskOutcome::Cancelled { .. } => unreachable!(),
            };
            sqlx::query(
                "UPDATE scheduled_occurrences SET status = ?, reason = ?, next_attempt_at = ?, \
                 updated_at = max(?, created_at) WHERE id = ?",
            )
            .bind(occ_status)
            .bind(reason.as_deref().map(short))
            .bind(retry)
            .bind(now)
            .bind(occurrence_id)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            let schedule_update = match &outcome {
                TaskOutcome::NotBroadcast {
                    reason,
                    block_schedule: true,
                    ..
                } => Some(("blocked", reason.clone())),
                TaskOutcome::Confirmed {
                    receipt_status: 1, ..
                } => Some(("", "Last payment confirmed.".into())),
                TaskOutcome::Conflict { .. } => Some((
                    "",
                    "A different transaction used this payment's nonce: review it.".into(),
                )),
                TaskOutcome::Submitted { .. } => Some((
                    "",
                    "Last payment broadcast; waiting for confirmations.".into(),
                )),
                TaskOutcome::NotBroadcast { reason, .. } => {
                    Some(("", format!("Last attempt not sent: {reason}")))
                }
                _ => None,
            };
            if let Some((status, text)) = schedule_update {
                sqlx::query(
                    "UPDATE scheduled_transactions SET last_result = ?, \
                     status = CASE WHEN ? = 'blocked' AND status IN ('active', 'paused', 'completed') THEN 'blocked' ELSE status END, \
                     status_reason = CASE WHEN ? = 'blocked' AND status IN ('active', 'paused', 'completed') THEN ? ELSE status_reason END, \
                     updated_at = max(?, created_at) WHERE id = (SELECT schedule_id FROM scheduled_occurrences WHERE id = ?)",
                )
                .bind(short(&text))
                .bind(status)
                .bind(status)
                .bind(short(&text))
                .bind(now)
                .bind(occurrence_id)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
            }
            if let Some(hash) = task.tx_hash {
                let (tracked, inclusion) = match &outcome {
                    TaskOutcome::Ambiguous { .. } => ("unknown", None),
                    TaskOutcome::NotBroadcast { .. } => ("dropped", None),
                    TaskOutcome::Confirmed {
                        block_number,
                        block_hash,
                        receipt_status,
                    } => (
                        "included",
                        Some((
                            *block_number,
                            block_hash.to_vec(),
                            i64::from(*receipt_status),
                        )),
                    ),
                    TaskOutcome::Conflict { .. } => ("replaced", None),
                    _ => ("pending", None),
                };
                let (bn, bh, rs) = match inclusion {
                    Some((n, h, r)) => (Some(n), Some(h), Some(r)),
                    None => (None, None, None),
                };
                sqlx::query(
                    "UPDATE tracked_transactions SET status = ?, block_number = ?, block_hash = ?, receipt_status = ?, \
                     updated_at = max(?, created_at) WHERE chain_id = ? AND tx_hash = ?",
                )
                .bind(tracked)
                .bind(bn)
                .bind(bh)
                .bind(rs)
                .bind(now)
                .bind(&task.chain_id)
                .bind(&hash[..])
                .execute(&mut *tx)
                .await
                .map_err(db)?;
            }
        }
        self.finish_notifications(&mut tx, &task, &outcome, now)
            .await?;
        tx.commit().await.map_err(db)?;
        Ok(true)
    }

    /// Lifecycle notifications for a finished task, inside `finish_task`'s transaction.
    /// Scheduled: submitted / confirmed / failed / missed per occurrence (a retry produces none).
    /// Manual: confirmed (with the amount saved when it was signed) or failed; "submitted" comes
    /// from the broadcast result and "included" from reconciliation.
    async fn finish_notifications(
        &self,
        tx: &mut SqliteConnection,
        task: &TaskRecord,
        outcome: &TaskOutcome,
        now: i64,
    ) -> Result<(), StorageError> {
        if task.kind == TaskKind::Scheduled {
            let Some(occurrence_id) = task.occurrence_id.as_deref() else {
                return Ok(());
            };
            let deadline = task.deadline_at.unwrap_or(0);
            let event = match outcome {
                TaskOutcome::Submitted { .. } => Some(("schedule.payment.submitted", None)),
                TaskOutcome::Confirmed {
                    receipt_status: 1, ..
                } => Some(("schedule.payment.confirmed", None)),
                TaskOutcome::Confirmed { .. } | TaskOutcome::Conflict { .. } => {
                    Some(("schedule.payment.failed", None))
                }
                TaskOutcome::NotBroadcast {
                    block_schedule: true,
                    ..
                } => Some(("schedule.payment.failed", None)),
                TaskOutcome::NotBroadcast { retry_at, .. }
                    if retry_at.filter(|at| *at < deadline).is_none() =>
                {
                    Some(("schedule.payment.missed", Some("not_sent_in_time")))
                }
                _ => None, // will retry, or unclear: nothing to say yet
            };
            let Some((event_type, variant)) = event else {
                return Ok(());
            };
            let schedule_id: Option<String> =
                sqlx::query_scalar("SELECT schedule_id FROM scheduled_occurrences WHERE id = ?")
                    .bind(occurrence_id)
                    .fetch_optional(&mut *tx)
                    .await
                    .map_err(db)?;
            let Some(schedule_id) = schedule_id else {
                return Ok(());
            };
            let mut e = notes::occurrence_event(event_type, &schedule_id, occurrence_id, now)
                .wallet(task.account);
            if let Some(h) = task.tx_hash {
                e = e.tx(h);
            }
            if let Some(v) = variant {
                e = e.variant(v);
            }
            if let TaskOutcome::Confirmed { block_number, .. } = outcome {
                e = e.meta("blockNumber", block_number.to_string());
            }
            return notify(tx, e).await;
        }
        let Some(hash) = task.tx_hash else {
            return Ok(());
        }; // never signed: not a transaction
        // (amount, asset, recipient) recorded when the payment was built.
        type TxContext = (Option<String>, Option<String>, Option<Vec<u8>>);
        let context: Option<TxContext> = sqlx::query_as(
            "SELECT amount, asset, recipient FROM notification_tx_context WHERE chain_id = ? AND tx_hash = ?",
        )
        .bind(&task.chain_id)
        .bind(&hash[..])
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let base = |t: &str| {
            notes::tx_event(t, &task.chain_id, hash, now)
                .wallet(task.account)
                .meta("from", notes::hex0x(&task.account))
        };
        let event = match outcome {
            TaskOutcome::Confirmed {
                receipt_status: 1,
                block_number,
                ..
            } => match &context {
                Some((Some(amount), Some(asset), recipient)) => {
                    let mut e = base("transaction.confirmed")
                        .param("amount", amount.clone())
                        .param("asset", asset.clone())
                        .meta("amount", amount.clone())
                        .meta("asset", asset.clone())
                        .meta("blockNumber", block_number.to_string())
                        .meta("status", "confirmed");
                    if let Some(r) = recipient {
                        e = e.meta("to", notes::hex0x(r));
                    }
                    Some(e)
                }
                _ => None, // no saved amount (signed while locked): never guess one
            },
            TaskOutcome::Confirmed { .. }
            | TaskOutcome::Conflict { .. }
            | TaskOutcome::NotBroadcast { .. } => {
                Some(base("transaction.failed").meta("status", "failed"))
            }
            _ => None,
        };
        if matches!(
            outcome,
            TaskOutcome::Confirmed { .. }
                | TaskOutcome::Conflict { .. }
                | TaskOutcome::NotBroadcast { .. }
        ) {
            sqlx::query("UPDATE notification_tx_context SET state = 'settled', updated_at = max(?, created_at) WHERE chain_id = ? AND tx_hash = ?")
                .bind(now)
                .bind(&task.chain_id)
                .bind(&hash[..])
                .execute(&mut *tx)
                .await
                .map_err(db)?;
        }
        match event {
            Some(e) => notify(tx, e).await,
            None => Ok(()),
        }
    }

    /// Whether a scheduled task may still go to the network: its authorization is active,
    /// unexpired and still stored, and its schedule is not cancelled.
    pub async fn scheduled_task_authorized(
        &self,
        task_id: &str,
        now: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let ok: Option<i64> = sqlx::query_scalar(
            "SELECT 1 FROM execution_tasks t JOIN scheduled_occurrences o ON o.id = t.occurrence_id \
             JOIN scheduled_transactions s ON s.id = o.schedule_id \
             JOIN schedule_authorizations a ON a.id = s.authorization_id \
             JOIN (SELECT DISTINCT authorization_id FROM schedule_grants WHERE status = 'active') c ON c.authorization_id = a.id \
             WHERE t.id = ? AND t.kind = 'scheduled' AND a.status = 'active' AND a.valid_until > ? AND s.status <> 'cancelled'",
        )
        .bind(task_id)
        .bind(now)
        .fetch_optional(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(ok.is_some())
    }

    /// Signed but never broadcast, and the authorization ended (revoked, cancelled, expired):
    /// the bytes are deleted unsent and the reservation released. Only for first sends; a
    /// transaction that may already be on the network is never "discarded".
    pub async fn discard_unbroadcast(&self, task_id: &str, now: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = session_db(&mut guard)?.begin().await.map_err(db)?;
        let row: Option<(String, Option<Vec<u8>>, String)> = sqlx::query_as(
            "SELECT occurrence_id, tx_hash, chain_id FROM execution_tasks \
             WHERE id = ? AND kind = 'scheduled' AND state = 'signed' AND broadcast_attempts = 0",
        )
        .bind(task_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let Some((occurrence_id, hash, chain_id)) = row else {
            return Ok(false);
        };
        release_reservation(&mut tx, task_id, now).await?;
        sqlx::query(
            "UPDATE execution_tasks SET state = 'failed', raw_tx = NULL, error = 'Authorization ended before broadcast; \
             the signed payment was discarded and never sent.', updated_at = max(?, created_at) WHERE id = ?",
        )
        .bind(now)
        .bind(task_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        sqlx::query(
            "UPDATE scheduled_occurrences SET status = 'skipped', reason = 'The authorization ended before this \
             payment was broadcast.', updated_at = max(?, created_at) WHERE id = ?",
        )
        .bind(now)
        .bind(&occurrence_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        if let Some(hash) = hash {
            sqlx::query("UPDATE tracked_transactions SET status = 'dropped', updated_at = max(?, created_at) WHERE chain_id = ? AND tx_hash = ?")
                .bind(now)
                .bind(&chain_id)
                .bind(&hash)
                .execute(&mut *tx)
                .await
                .map_err(db)?;
        }
        tx.commit().await.map_err(db)?;
        Ok(true)
    }

    // ---- manual sends (owner mode; raw bytes stay in the Node process) ------------------------

    /// Starts a manual task on its lane. Fails with LaneBusy if another payment from the same
    /// account is between signing and broadcast (enforced by a unique index).
    pub async fn begin_manual_task(
        &self,
        task_id: &str,
        chain_id: &str,
        account: [u8; 20],
        now: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "INSERT INTO execution_tasks (id, kind, priority, signing_mode, occurrence_id, chain_id, account_address, \
             state, scheduled_for, created_at, updated_at) VALUES (?, 'manual', 0, 'owner', NULL, ?, ?, 'preparing', ?, ?, ?)",
        )
        .bind(task_id)
        .bind(chain_id)
        .bind(&account[..])
        .bind(now)
        .bind(now)
        .bind(now)
        .execute(session_db(&mut guard)?)
        .await;
        match r {
            Ok(_) => Ok(()),
            Err(e) if is_unique_violation(&e) => Err(StorageError::LaneBusy),
            Err(_) => Err(StorageError::Database),
        }
    }

    pub async fn manual_signed(
        &self,
        task_id: &str,
        nonce: &str,
        hash: [u8; 32],
        now: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "UPDATE execution_tasks SET state = 'signed', nonce = ?, tx_hash = ?, updated_at = max(?, created_at) \
             WHERE id = ? AND kind = 'manual' AND state = 'preparing'",
        )
        .bind(nonce)
        .bind(&hash[..])
        .bind(now)
        .bind(task_id)
        .execute(session_db(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    /// At unlock: settles tasks a crash interrupted. Returns how many were changed.
    /// - scheduled `preparing`: nothing was stored as signed, so nothing could be broadcast:
    ///   released and re-queued.
    /// - scheduled `broadcasting`: may have reached the network -> `ambiguous` (re-send same bytes).
    /// - scheduled `signed`: kept; the scheduler broadcasts the SAME bytes or discards them.
    /// - manual `preparing`/`signed`: the bytes lived only in the old Node process -> cancelled.
    /// - manual `broadcasting`: may have reached the network -> `ambiguous` (reconciled by hash).
    pub async fn recover_interrupted(&self, now: i64) -> Result<usize, StorageError> {
        let interrupted = self
            .tasks_in(&["preparing", "signed", "broadcasting"])
            .await?;
        let mut changed = 0;
        for t in interrupted {
            let outcome = match (t.kind, t.state.as_str()) {
                (TaskKind::Scheduled, "preparing") => TaskOutcome::NotBroadcast {
                    reason: "PAWS stopped before signing finished; nothing was broadcast.".into(),
                    retry_at: Some(now),
                    block_schedule: false,
                },
                (_, "broadcasting") => TaskOutcome::Ambiguous {
                    detail: "PAWS stopped during broadcast; checking the network.".into(),
                },
                (TaskKind::Manual, _) => TaskOutcome::Cancelled {
                    reason: "PAWS restarted before this manual send was broadcast by the app."
                        .into(),
                },
                _ => continue,
            };
            if self.finish_task(&t.id, outcome, now).await? {
                changed += 1;
            }
        }
        Ok(changed)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ACCOUNT: [u8; 20] = [0xaa; 20];
    const RECIPIENT: [u8; 20] = [0xbb; 20];
    const OWNER: [u8; 20] = [0xcc; 20];
    const T0: i64 = 1_800_000_000_000; // a fixed fake clock
    const DAY: i64 = 86_400_000;
    const HOUR: i64 = 3_600_000;
    const AMOUNT: u128 = 1_000_000_000_000_000; // 0.001 ETH

    async fn unlocked() -> (tempfile::TempDir, Storage) {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().join("profiles"));
        storage
            .create_profile(
                "sched".into(),
                Zeroizing::new("test-only long password".into()),
            )
            .await
            .unwrap();
        (dir, storage)
    }

    fn schedule(
        id: &str,
        max_payments: Option<u32>,
        max_total: Option<u128>,
    ) -> (NewSchedule, ScheduleGrants) {
        let s = NewSchedule {
            schedule_id: format!("{id:0>32}"),
            authorization_id: format!("a{id:0>31}"),
            wallet_name: "throwaway".into(),
            account: ACCOUNT,
            owner: OWNER,
            recipient: RECIPIENT,
            label: Some("rent".into()),
            amount_wei: AMOUNT,
            max_amount_wei: AMOUNT,
            max_total_wei: max_total,
            max_payments,
            fee_cap_wei: 1_000_000_000_000_000,
            valid_until: T0 + 30 * DAY,
            recurrence: Recurrence::Daily,
            start_local: "2027-01-15T08:00".into(),
            timezone: "UTC".into(),
            anchor_day: 15,
            grace_ms: HOUR,
            first_run_at: T0,
        };
        // Storage keeps the signed grant opaque; its content is the wallet core's (signing/grant.rs).
        let c = ScheduleGrants {
            payer: [0x77; 20],
            grants: vec![NewGrant {
                delegation_hash: [0x55; 32],
                occurrence_index: None,
                delegation: r#"{"delegate":"GRANT-MARKER"}"#.into(),
                valid_after: 0,
                valid_before: T0 + 30 * DAY,
            }],
        };
        (s, c)
    }

    /// Records occurrences 0..n of the schedule as queued, at T0 + k hours (all due by T0 + n hours).
    async fn queue(storage: &Storage, id: &str, n: i64, now: i64) {
        let plan = storage.schedule_plan(id).await.unwrap().unwrap();
        let items: Vec<_> = (0..n)
            .map(|k| NewOccurrence {
                index: plan.next_index + k,
                scheduled_for: T0 + k * 60_000,
                arrival: Arrival::Queued,
                reason: None,
            })
            .collect();
        let next = (plan.next_index + n, T0 + DAY);
        assert!(
            storage
                .record_occurrences(&plan, &items, Some(next), "end", now)
                .await
                .unwrap()
        );
    }

    async fn queued_ids(storage: &Storage, id: &str) -> Vec<String> {
        let mut v = storage.list_occurrences(id).await.unwrap();
        v.sort_by_key(|o| o.index);
        v.into_iter().map(|o| o.id).collect()
    }

    fn claimed(r: ClaimResult) -> Claim {
        match r {
            ClaimResult::Claimed(c) => c,
            ClaimResult::NotRun(why) => panic!("expected a claim, got NotRun({why})"),
        }
    }

    #[test]
    fn schedules_round_trip_without_exposing_credentials_and_occurrences_are_recorded_once() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = unlocked().await;
            let (s, c) = schedule("1", None, None);
            storage.insert_schedule(&s, &c, T0 - DAY).await.unwrap();
            let views = storage.list_schedules().await.unwrap();
            assert_eq!(views.len(), 1);
            let v = &views[0];
            assert_eq!(
                (v.status.as_str(), v.amount_wei.as_str(), v.recurrence),
                ("active", "1000000000000000", Recurrence::Daily)
            );
            assert_eq!(v.account, format!("0x{}", "aa".repeat(20)));
            // The creating account is kept apart from the sending key (v15): the lists filter by it.
            assert_eq!(
                v.owner.as_deref(),
                Some(format!("0x{}", "cc".repeat(20)).as_str())
            );
            assert!(v.authorization.credentials_stored);
            assert_eq!(v.next_run_at, Some(T0 as f64));
            let json = serde_json::to_string(&views).unwrap();
            for secret in ["SEALED-KEY-MARKER", "ciphertext"] {
                assert!(!json.contains(secret), "view leaks {secret}");
            }

            let plan = storage
                .schedule_plan(&s.schedule_id)
                .await
                .unwrap()
                .unwrap();
            let item = NewOccurrence {
                index: 0,
                scheduled_for: T0,
                arrival: Arrival::Queued,
                reason: None,
            };
            assert!(
                storage
                    .record_occurrences(
                        &plan,
                        std::slice::from_ref(&item),
                        Some((1, T0 + DAY)),
                        "end",
                        T0
                    )
                    .await
                    .unwrap()
            );
            // Replaying the same (now stale) step records nothing: an occurrence is never recorded twice.
            assert!(
                !storage
                    .record_occurrences(&plan, &[item], Some((1, T0 + DAY)), "end", T0)
                    .await
                    .unwrap()
            );
            let occ = storage.list_occurrences(&s.schedule_id).await.unwrap();
            assert_eq!(occ.len(), 1);
            assert_eq!(
                (occ[0].status.as_str(), occ[0].deadline_at),
                ("queued", (T0 + HOUR) as f64)
            );
            assert_eq!(
                storage
                    .schedule_plan(&s.schedule_id)
                    .await
                    .unwrap()
                    .unwrap()
                    .next_run_at,
                Some(T0 + DAY)
            );
            // Wrong indices are refused before touching the database.
            let plan = storage
                .schedule_plan(&s.schedule_id)
                .await
                .unwrap()
                .unwrap();
            let gap = NewOccurrence {
                index: 5,
                scheduled_for: T0 + DAY,
                arrival: Arrival::Queued,
                reason: None,
            };
            assert!(
                storage
                    .record_occurrences(&plan, &[gap], None, "end", T0)
                    .await
                    .is_err()
            );
            // The grant is only reachable through the internal accessor.
            let grant = storage
                .schedule_grant(&s.authorization_id, T0)
                .await
                .unwrap()
                .unwrap();
            assert!(grant.delegation.contains("GRANT-MARKER"));
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn claims_reserve_count_and_total_atomically_and_release_only_when_not_broadcast() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = unlocked().await;
            let (s, c) = schedule("2", Some(2), Some(2 * AMOUNT));
            storage.insert_schedule(&s, &c, T0 - DAY).await.unwrap();
            let now = T0 + 5 * 60_000;
            queue(&storage, &s.schedule_id, 3, now).await;
            let ids = queued_ids(&storage, &s.schedule_id).await;
            let runnable = storage.runnable_occurrences(now, 10).await.unwrap();
            assert_eq!(
                runnable
                    .iter()
                    .map(|r| r.occurrence_id.clone())
                    .collect::<Vec<_>>(),
                ids,
                "queue order: scheduled time"
            );

            let first = claimed(storage.claim_occurrence(&ids[0], now).await.unwrap());
            let view = storage.get_schedule(&s.schedule_id).await.unwrap().unwrap();
            assert_eq!(
                (
                    view.authorization.payments_used,
                    view.authorization.amount_used_wei.as_str()
                ),
                (1, "1000000000000000")
            );
            // Same lane: one payment between signing and broadcast at a time.
            assert!(
                matches!(storage.claim_occurrence(&ids[1], now).await.unwrap(), ClaimResult::NotRun(r) if r == "lane busy")
            );
            // Failed before broadcast: the reservation is released and the occurrence re-queued.
            let retry = TaskOutcome::NotBroadcast {
                reason: "insufficient funds".into(),
                retry_at: Some(now + 1_000),
                block_schedule: false,
            };
            assert!(
                storage
                    .finish_task(&first.task_id, retry, now)
                    .await
                    .unwrap()
            );
            let view = storage.get_schedule(&s.schedule_id).await.unwrap().unwrap();
            assert_eq!(
                (
                    view.authorization.payments_used,
                    view.authorization.amount_used_wei.as_str()
                ),
                (0, "0")
            );
            let o = storage.get_occurrence(&ids[0]).await.unwrap().unwrap();
            assert_eq!(
                (o.status.as_str(), o.next_attempt_at),
                ("queued", Some((now + 1_000) as f64))
            );
            assert!(
                !storage
                    .runnable_occurrences(now, 10)
                    .await
                    .unwrap()
                    .iter()
                    .any(|r| r.occurrence_id == ids[0]),
                "waits for its retry time"
            );

            // Two payments go through; their reservations stay.
            for (i, id) in ids[..2].iter().enumerate() {
                let claim = claimed(storage.claim_occurrence(id, now + 2_000).await.unwrap());
                let hash = [i as u8 + 1; 32];
                assert_eq!(
                    storage
                        .record_signed(
                            &claim.task_id,
                            &(7 + i).to_string(),
                            hash,
                            &[0x02, 0xc0],
                            now
                        )
                        .await
                        .unwrap(),
                    SignedRecord::Saved
                );
                assert!(
                    storage
                        .mark_broadcasting(&claim.task_id, now)
                        .await
                        .unwrap()
                );
                assert!(
                    storage
                        .finish_task(
                            &claim.task_id,
                            TaskOutcome::Submitted {
                                detail: "ok".into()
                            },
                            now
                        )
                        .await
                        .unwrap()
                );
            }
            let view = storage.get_schedule(&s.schedule_id).await.unwrap().unwrap();
            assert_eq!(
                (
                    view.authorization.payments_used,
                    view.authorization.amount_used_wei.as_str()
                ),
                (2, "2000000000000000")
            );
            let tracked = storage
                .list_tracked_transactions(SEPOLIA, ACCOUNT)
                .await
                .unwrap();
            assert_eq!(
                tracked.len(),
                2,
                "every signed payment is tracked before broadcast"
            );
            // The third would exceed both limits: refused, occurrence failed, schedule completed.
            match storage
                .claim_occurrence(&ids[2], now + 3_000)
                .await
                .unwrap()
            {
                ClaimResult::NotRun(reason) => {
                    assert!(reason.contains("authorized payments"), "{reason}")
                }
                ClaimResult::Claimed(_) => panic!("limit not enforced"),
            }
            assert_eq!(
                storage
                    .get_occurrence(&ids[2])
                    .await
                    .unwrap()
                    .unwrap()
                    .status,
                "failed"
            );
            assert_eq!(
                storage
                    .get_schedule(&s.schedule_id)
                    .await
                    .unwrap()
                    .unwrap()
                    .status,
                "completed"
            );
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn revocation_deletes_credentials_and_discards_a_payment_signed_meanwhile() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = unlocked().await;
            let (s, c) = schedule("3", None, None);
            storage.insert_schedule(&s, &c, T0 - DAY).await.unwrap();
            let now = T0 + 60_000;
            queue(&storage, &s.schedule_id, 2, now).await;
            let ids = queued_ids(&storage, &s.schedule_id).await;
            let claim = claimed(storage.claim_occurrence(&ids[0], now).await.unwrap());
            // The owner revokes while the payment is being signed.
            assert!(
                storage
                    .revoke_authorization(&s.schedule_id, now)
                    .await
                    .unwrap()
            );
            assert!(
                storage
                    .schedule_grant(&s.authorization_id, now)
                    .await
                    .unwrap()
                    .is_none()
            );
            assert_eq!(
                storage
                    .record_signed(&claim.task_id, "7", [9; 32], &[0x02, 0xc0], now)
                    .await
                    .unwrap(),
                SignedRecord::Discarded
            );
            let task = storage.task(&claim.task_id).await.unwrap().unwrap();
            assert_eq!(task.state, "failed");
            assert!(task.raw_tx.is_none(), "discarded bytes are not kept");
            let v = storage.get_schedule(&s.schedule_id).await.unwrap().unwrap();
            assert_eq!(
                (v.status.as_str(), v.authorization.status.as_str()),
                ("blocked", "revoked")
            );
            assert!(!v.authorization.credentials_stored);
            assert_eq!(v.authorization.payments_used, 0, "released");
            assert_eq!(
                storage
                    .get_occurrence(&ids[1])
                    .await
                    .unwrap()
                    .unwrap()
                    .status,
                "skipped"
            );
            assert!(
                storage
                    .list_tracked_transactions(SEPOLIA, ACCOUNT)
                    .await
                    .unwrap()
                    .is_empty()
            );
            assert!(
                !storage.resume_schedule(&s.schedule_id, now).await.unwrap(),
                "cannot resume without credentials"
            );
            // Cancelling also works on a blocked schedule, once.
            assert!(storage.cancel_schedule(&s.schedule_id, now).await.unwrap());
            assert!(!storage.cancel_schedule(&s.schedule_id, now).await.unwrap());
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn missed_payments_need_review_pauses_skip_and_expiry_blocks() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = unlocked().await;
            let (s, c) = schedule("4", None, None);
            storage.insert_schedule(&s, &c, T0 - DAY).await.unwrap();
            queue(&storage, &s.schedule_id, 2, T0).await;
            let ids = queued_ids(&storage, &s.schedule_id).await;
            // Nothing ran within the grace window (PAWS closed): both become missed.
            let late = T0 + 2 * HOUR;
            storage.expire_overdue(late).await.unwrap();
            let occ = storage.list_occurrences(&s.schedule_id).await.unwrap();
            assert!(occ.iter().all(|o| o.status == "missed"));
            assert!(
                storage
                    .runnable_occurrences(late, 10)
                    .await
                    .unwrap()
                    .is_empty(),
                "missed payments never run by themselves"
            );
            // Approve one (fresh grace window), dismiss the other.
            assert!(storage.approve_missed(&ids[0], late).await.unwrap());
            let o = storage.get_occurrence(&ids[0]).await.unwrap().unwrap();
            assert_eq!(
                (o.status.as_str(), o.deadline_at),
                ("queued", (late + HOUR) as f64)
            );
            assert!(storage.dismiss_missed(&ids[1], late).await.unwrap());
            assert!(
                !storage.approve_missed(&ids[1], late).await.unwrap(),
                "dismissed is final"
            );
            assert_eq!(
                storage.runnable_occurrences(late, 10).await.unwrap().len(),
                1
            );
            // Pausing skips what has not started; it is never paid after resuming.
            assert!(storage.pause_schedule(&s.schedule_id, late).await.unwrap());
            assert_eq!(
                storage
                    .get_occurrence(&ids[0])
                    .await
                    .unwrap()
                    .unwrap()
                    .status,
                "skipped"
            );
            assert!(storage.resume_schedule(&s.schedule_id, late).await.unwrap());
            assert!(
                storage
                    .runnable_occurrences(late, 10)
                    .await
                    .unwrap()
                    .is_empty()
            );
            // The authorization expires: blocked, and nothing can be approved any more.
            storage.expire_overdue(T0 + 31 * DAY).await.unwrap();
            let v = storage.get_schedule(&s.schedule_id).await.unwrap().unwrap();
            assert_eq!(
                (v.status.as_str(), v.authorization.status.as_str()),
                ("blocked", "expired")
            );
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn manual_and_scheduled_tasks_share_one_lane_and_interrupted_tasks_are_recovered() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = unlocked().await;
            let (s, c) = schedule("5", None, None);
            storage.insert_schedule(&s, &c, T0 - DAY).await.unwrap();
            let now = T0 + 60_000;
            queue(&storage, &s.schedule_id, 2, now).await;
            let ids = queued_ids(&storage, &s.schedule_id).await;

            storage
                .begin_manual_task("m1", SEPOLIA, ACCOUNT, now)
                .await
                .unwrap();
            assert!(matches!(
                storage.begin_manual_task("m2", SEPOLIA, ACCOUNT, now).await,
                Err(StorageError::LaneBusy)
            ));
            assert!(
                matches!(storage.claim_occurrence(&ids[0], now).await.unwrap(), ClaimResult::NotRun(r) if r == "lane busy")
            );
            storage
                .begin_manual_task("m3", SEPOLIA, [0xcc; 20], now)
                .await
                .unwrap(); // another lane is independent

            // Crash: manual m1 never broadcast (bytes lived in the old Node process) -> cancelled.
            assert_eq!(storage.recover_interrupted(now).await.unwrap(), 2);
            assert_eq!(
                storage.task("m1").await.unwrap().unwrap().state,
                "cancelled"
            );

            // Scheduled: one interrupted while preparing, one during broadcast.
            let a = claimed(storage.claim_occurrence(&ids[0], now).await.unwrap());
            assert!(
                storage
                    .finish_task(
                        &a.task_id,
                        TaskOutcome::NotBroadcast {
                            reason: "x".into(),
                            retry_at: Some(now),
                            block_schedule: false
                        },
                        now
                    )
                    .await
                    .unwrap()
            );
            let a = claimed(storage.claim_occurrence(&ids[0], now).await.unwrap());
            storage
                .record_signed(&a.task_id, "7", [7; 32], &[0x02, 0xc0], now)
                .await
                .unwrap();
            storage.mark_broadcasting(&a.task_id, now).await.unwrap();
            assert_eq!(storage.recover_interrupted(now).await.unwrap(), 1);
            let t = storage.task(&a.task_id).await.unwrap().unwrap();
            assert_eq!(
                t.state, "ambiguous",
                "may have reached the network: never re-signed"
            );
            assert_eq!(
                t.raw_tx.as_deref(),
                Some(&[0x02, 0xc0][..]),
                "the same bytes are kept for re-sending"
            );
            // An unclear payment blocks new scheduled payments on its lane.
            assert!(
                matches!(storage.claim_occurrence(&ids[1], now).await.unwrap(), ClaimResult::NotRun(r) if r == "lane busy")
            );
            // A different transaction was confirmed at its nonce: owner review, lane free again.
            let conflict = TaskOutcome::Conflict {
                reason: "nonce 7 used by another transaction".into(),
            };
            assert!(
                storage
                    .finish_task(&a.task_id, conflict, now)
                    .await
                    .unwrap()
            );
            assert_eq!(
                storage
                    .get_occurrence(&ids[0])
                    .await
                    .unwrap()
                    .unwrap()
                    .status,
                "needs_review"
            );
            let tracked = storage
                .list_tracked_transactions(SEPOLIA, ACCOUNT)
                .await
                .unwrap();
            assert_eq!(tracked[0].status, "replaced");
            claimed(storage.claim_occurrence(&ids[1], now).await.unwrap());
            storage.lock().await.unwrap();
        });
    }
}
