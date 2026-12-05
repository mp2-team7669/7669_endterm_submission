//! Notification persistence (schema v3): records, delivery queue, preferences, transaction
//! context, monitored accounts and incoming transfers. See schema/003_notifications.sql.
//!
//! Records are only built by `crate::notifications::normalize` (the manager); this module stores
//! them. `insert_notification_conn` is used inside other modules' transactions, so a state change
//! and its notification commit together (or not at all).
use serde::{Deserialize, Serialize};
use sqlx::{Connection, Row, SqliteConnection, sqlite::SqliteRow};

use super::{Session, Storage, StorageError};
use crate::notifications::{
    NewNotification, NotificationPreferences, PREFERENCES_KEY, sanitize_text,
};

pub const FOLLOWED_TOKENS_KEY: &str = "tokens.followed";
pub const UNLISTED_TOKENS_KEY: &str = "tokens.unlisted";
pub const MAX_FOLLOWED_TOKENS: usize = 200;
pub const MAX_UNLISTED_TOKENS: usize = 50;
pub const MAX_TOKEN_DECIMALS: i64 = 36;

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum TokenInputError {
    #[error("Unknown network.")]
    Network,
    #[error("Unknown token address.")]
    Address,
    #[error("Invalid token decimals.")]
    Decimals,
}

/// A followed-token request from the webview or the terminal, checked the same way for both:
/// an `eip155:<n>` network, a `0x` + 40-hex contract (returned lowercase), decimals 0..=36 if given.
pub fn token_input<'a>(
    chain_id: &'a str,
    address: &str,
    decimals: Option<i64>,
) -> Result<(&'a str, String, Option<u8>), TokenInputError> {
    let chain = super::transactions::chain_id(chain_id).map_err(|_| TokenInputError::Network)?;
    let bytes =
        super::transactions::hex_bytes::<20>(address).map_err(|_| TokenInputError::Address)?;
    let decimals = match decimals {
        None => None,
        Some(d) if (0..=MAX_TOKEN_DECIMALS).contains(&d) => {
            // In 0..=36, so it fits a u8.
            Some(d as u8)
        }
        Some(_) => return Err(TokenInputError::Decimals),
    };
    Ok((chain, format!("0x{}", hex::encode(bytes)), decimals))
}

/// How far the incoming-transfer scan got for an account: (address, block number, block hash).
pub type ScanCursor = ([u8; 20], i64, [u8; 32]);
/// An account's cursor as a scan found it before writing (`None`: never scanned).
pub type ExpectedCursor = ([u8; 20], Option<(i64, [u8; 32])>);
/// One `incoming_transfers` row, in the column order of `list_incoming_transfers`.
type IncomingRow = (
    String,
    Vec<u8>,
    i64,
    Vec<u8>,
    Vec<u8>,
    String,
    String,
    i64,
    Vec<u8>,
    String,
    i64,
    i64,
);

/// Notifications kept at most; only read or dismissed ones are removed, oldest first.
pub const MAX_NOTIFICATIONS: i64 = 2_000;
/// Block cursor stream for incoming-payment monitoring in the existing polling_progress table.
pub const INCOMING_STREAM: &str = "incoming-v1";

fn db<T>(_: T) -> StorageError {
    StorageError::Database
}

fn get<'r, T>(row: &'r SqliteRow, column: &str) -> Result<T, StorageError>
where
    T: sqlx::Decode<'r, sqlx::Sqlite> + sqlx::Type<sqlx::Sqlite>,
{
    row.try_get(column).map_err(db)
}

fn blob<const N: usize>(row: &SqliteRow, column: &str) -> Result<Option<[u8; N]>, StorageError> {
    get::<Option<Vec<u8>>>(row, column)?
        .map(|v| v.try_into().map_err(db))
        .transpose()
}

fn hex0x(b: &[u8]) -> String {
    format!("0x{}", hex::encode(b))
}

fn conn(guard: &mut Option<Session>) -> Result<&mut SqliteConnection, StorageError> {
    Ok(&mut guard.as_mut().ok_or(StorageError::Locked)?.db)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeliveryState {
    Pending,
    Delivered,
    Skipped,
    Failed,
}

impl DeliveryState {
    fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Delivered => "delivered",
            Self::Skipped => "skipped",
            Self::Failed => "failed",
        }
    }
}

/// What commands return. No event ids, no delivery internals beyond the state.
#[derive(Debug, Clone, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct NotificationView {
    pub id: String,
    #[serde(rename = "type")]
    pub event_type: String,
    pub category: String,
    pub priority: String,
    pub title: String,
    pub message: String,
    pub network_id: Option<String>,
    pub wallet_address: Option<String>,
    pub tx_hash: Option<String>,
    pub resource_type: Option<String>,
    pub resource_id: Option<String>,
    /// JSON object with allow-listed keys only (amount, asset, from, to, blockNumber, ...).
    pub metadata: String,
    pub created_at: f64,
    pub read_at: Option<f64>,
    pub dismissed_at: Option<f64>,
    pub delivery_state: String,
}

#[derive(Debug, Clone, Default, serde::Deserialize, specta::Type)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NotificationFilter {
    pub category: Option<String>,
    pub network_id: Option<String>,
    #[serde(default)]
    pub unread_only: bool,
    #[serde(default)]
    pub include_dismissed: bool,
    /// Page backwards: only notifications created before this time (ms).
    pub before: Option<f64>,
    /// At most 200 (default 50).
    pub limit: Option<u32>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct PendingDelivery {
    pub id: String,
    pub category: String,
    pub priority: String,
    pub title: String,
    pub message: String,
    pub created_at: i64,
    pub attempts: i64,
}

#[derive(Debug, Clone, Default, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeliveryCounts {
    pub pending: u32,
    pub delivered: u32,
    pub skipped: u32,
    pub failed: u32,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TxKind {
    Send,
    SwapApprove,
    Swap,
}

impl TxKind {
    fn as_str(self) -> &'static str {
        match self {
            Self::Send => "send",
            Self::SwapApprove => "swap_approve",
            Self::Swap => "swap",
        }
    }
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "send" => Self::Send,
            "swap_approve" => Self::SwapApprove,
            "swap" => Self::Swap,
            _ => return None,
        })
    }
}

/// The minimum public context a lifecycle notification needs.
#[derive(Debug, Clone, PartialEq)]
pub struct TxContext {
    pub chain_id: String,
    pub tx_hash: [u8; 32],
    pub kind: TxKind,
    pub account: [u8; 20],
    pub recipient: Option<[u8; 20]>,
    pub nonce: String,
    pub amount: Option<String>,
    pub asset: Option<String>,
    pub resource_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct MonitoredAccount {
    pub chain_id: String,
    pub address: [u8; 20],
    /// Last fully scanned block (number, hash), if monitoring has started.
    pub cursor: Option<(i64, [u8; 32])>,
}

/// One incoming payment as the scanner reported it.
#[derive(Debug, Clone, PartialEq)]
pub struct IncomingTransfer {
    pub tx_hash: [u8; 32],
    /// -1 for a native ETH transfer.
    pub log_index: i64,
    pub recipient: [u8; 20],
    pub sender: [u8; 20],
    /// "ETH" or the token contract (lowercase 0x address).
    pub asset: String,
    pub raw_amount: String,
    pub display_amount: String,
    pub display_asset: String,
    pub block_number: i64,
    pub block_hash: [u8; 32],
}

fn view(r: &SqliteRow) -> Result<NotificationView, StorageError> {
    Ok(NotificationView {
        id: get(r, "id")?,
        event_type: get(r, "type")?,
        category: get(r, "category")?,
        priority: get(r, "priority")?,
        title: get(r, "title")?,
        message: get(r, "message")?,
        network_id: get(r, "network_id")?,
        wallet_address: blob::<20>(r, "wallet_address")?.map(|a| hex0x(&a)),
        tx_hash: blob::<32>(r, "tx_hash")?.map(|h| hex0x(&h)),
        resource_type: get(r, "resource_type")?,
        resource_id: get(r, "resource_id")?,
        metadata: get(r, "metadata")?,
        created_at: get::<i64>(r, "created_at")? as f64,
        read_at: get::<Option<i64>>(r, "read_at")?.map(|t| t as f64),
        dismissed_at: get::<Option<i64>>(r, "dismissed_at")?.map(|t| t as f64),
        delivery_state: get(r, "delivery_state")?,
    })
}

async fn preferences_conn(
    conn: &mut SqliteConnection,
) -> Result<NotificationPreferences, StorageError> {
    let raw: Option<String> = sqlx::query_scalar("SELECT value FROM kv WHERE key = ?")
        .bind(PREFERENCES_KEY)
        .fetch_optional(&mut *conn)
        .await
        .map_err(db)?;
    // A missing or unreadable value means the defaults (everything on).
    Ok(raw
        .and_then(|r| serde_json::from_str(&r).ok())
        .unwrap_or_default())
}

/// Inserts one notification inside the caller's transaction. Returns false if its event id
/// already exists (duplicate events are ignored, never an error). A category the owner turned
/// off starts read; security notifications always start unread. Trims old read/dismissed rows.
pub(crate) async fn insert_notification_conn(
    conn: &mut SqliteConnection,
    n: &NewNotification,
) -> Result<bool, StorageError> {
    let prefs = preferences_conn(&mut *conn).await?;
    let quiet = n.category() != "security" && !prefs.category_enabled(n.category());
    let r = sqlx::query(
        "INSERT INTO notifications (id, event_id, type, category, priority, title, message, network_id, \
         wallet_address, tx_hash, resource_type, resource_id, metadata, created_at, read_at, delivery_state) \
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending') ON CONFLICT(event_id) DO NOTHING",
    )
    .bind(n.id())
    .bind(n.event_id())
    .bind(n.event_type())
    .bind(n.category())
    .bind(n.priority())
    .bind(n.title())
    .bind(n.message())
    .bind(n.network_id())
    .bind(n.wallet_address().map(|a| a.to_vec()))
    .bind(n.tx_hash().map(|h| h.to_vec()))
    .bind(n.resource_type())
    .bind(n.resource_id())
    .bind(n.metadata())
    .bind(n.created_at())
    .bind(quiet.then_some(n.created_at()))
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    if r.rows_affected() == 0 {
        return Ok(false);
    }
    sqlx::query(
        "DELETE FROM notifications WHERE id IN (SELECT id FROM notifications \
         WHERE read_at IS NOT NULL OR dismissed_at IS NOT NULL ORDER BY created_at, id \
         LIMIT max(0, (SELECT count(*) FROM notifications) - ?))",
    )
    .bind(MAX_NOTIFICATIONS)
    .execute(&mut *conn)
    .await
    .map_err(db)?;
    Ok(true)
}

impl Storage {
    /// Saves one notification on its own (duplicates are ignored). Locked -> StorageError::Locked.
    pub async fn insert_notification(&self, n: &NewNotification) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = conn(&mut guard)?.begin().await.map_err(db)?;
        let inserted = insert_notification_conn(&mut tx, n).await?;
        tx.commit().await.map_err(db)?;
        Ok(inserted)
    }

    /// Newest first, bounded. Dismissed ones are hidden unless asked for.
    pub async fn list_notifications(
        &self,
        f: &NotificationFilter,
    ) -> Result<Vec<NotificationView>, StorageError> {
        let limit = i64::from(f.limit.unwrap_or(50).clamp(1, 200));
        let before = f.before.map(|b| b as i64).unwrap_or(i64::MAX);
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(
            "SELECT * FROM notifications WHERE created_at < ? \
             AND (? IS NULL OR category = ?) AND (? IS NULL OR network_id = ?) \
             AND (? = 0 OR read_at IS NULL) AND (? = 1 OR dismissed_at IS NULL) \
             ORDER BY created_at DESC, rowid DESC LIMIT ?",
        )
        .bind(before)
        .bind(&f.category)
        .bind(&f.category)
        .bind(&f.network_id)
        .bind(&f.network_id)
        .bind(f.unread_only)
        .bind(f.include_dismissed)
        .bind(limit)
        .fetch_all(conn(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter().map(view).collect()
    }

    pub async fn get_notification(
        &self,
        id: &str,
    ) -> Result<Option<NotificationView>, StorageError> {
        let mut guard = self.session.lock().await;
        let row = sqlx::query("SELECT * FROM notifications WHERE id = ?")
            .bind(id)
            .fetch_optional(conn(&mut guard)?)
            .await
            .map_err(db)?;
        row.as_ref().map(view).transpose()
    }

    /// Unread and not dismissed.
    pub async fn unread_count(&self, category: Option<&str>) -> Result<u32, StorageError> {
        let mut guard = self.session.lock().await;
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM notifications WHERE read_at IS NULL AND dismissed_at IS NULL AND (? IS NULL OR category = ?)",
        )
        .bind(category)
        .bind(category)
        .fetch_one(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(n as u32)
    }

    pub async fn mark_notification_read(&self, id: &str, now: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "UPDATE notifications SET read_at = coalesce(read_at, max(?, created_at)) WHERE id = ?",
        )
        .bind(now)
        .bind(id)
        .execute(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    pub async fn mark_all_notifications_read(
        &self,
        category: Option<&str>,
        now: i64,
    ) -> Result<u32, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "UPDATE notifications SET read_at = max(?, created_at) WHERE read_at IS NULL AND (? IS NULL OR category = ?)",
        )
        .bind(now)
        .bind(category)
        .bind(category)
        .execute(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() as u32)
    }

    /// Hides one notification (and marks it read). Never touches what it refers to: dismissing a
    /// schedule notification does not cancel the schedule.
    pub async fn dismiss_notification(&self, id: &str, now: i64) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "UPDATE notifications SET dismissed_at = coalesce(dismissed_at, max(?, created_at)), \
             read_at = coalesce(read_at, max(?, created_at)) WHERE id = ?",
        )
        .bind(now)
        .bind(now)
        .bind(id)
        .execute(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    // ---- native delivery queue -------------------------------------------------------------

    pub async fn pending_deliveries(
        &self,
        limit: i64,
    ) -> Result<Vec<PendingDelivery>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(
            "SELECT id, category, priority, title, message, created_at, delivery_attempts FROM notifications \
             WHERE delivery_state = 'pending' ORDER BY created_at, id LIMIT ?",
        )
        .bind(limit)
        .fetch_all(conn(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter()
            .map(|r| {
                Ok(PendingDelivery {
                    id: get(r, "id")?,
                    category: get(r, "category")?,
                    priority: get(r, "priority")?,
                    title: get(r, "title")?,
                    message: get(r, "message")?,
                    created_at: get(r, "created_at")?,
                    attempts: get(r, "delivery_attempts")?,
                })
            })
            .collect()
    }

    pub async fn set_delivery_result(
        &self,
        id: &str,
        state: DeliveryState,
        error: Option<&str>,
        attempted: bool,
        now: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query(
            "UPDATE notifications SET delivery_state = ?, delivery_error = ?, \
             delivery_attempts = delivery_attempts + ?, last_delivery_at = ? WHERE id = ? AND delivery_state = 'pending'",
        )
        .bind(state.as_str())
        .bind(error.map(|e| e.chars().take(200).collect::<String>()))
        .bind(i64::from(attempted))
        .bind(now)
        .bind(id)
        .execute(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(())
    }

    pub async fn delivery_counts(&self) -> Result<DeliveryCounts, StorageError> {
        let mut guard = self.session.lock().await;
        let rows: Vec<(String, i64)> = sqlx::query_as(
            "SELECT delivery_state, count(*) FROM notifications GROUP BY delivery_state",
        )
        .fetch_all(conn(&mut guard)?)
        .await
        .map_err(db)?;
        let mut c = DeliveryCounts::default();
        for (state, n) in rows {
            let n = n as u32;
            match state.as_str() {
                "pending" => c.pending = n,
                "delivered" => c.delivered = n,
                "skipped" => c.skipped = n,
                "failed" => c.failed = n,
                _ => {}
            }
        }
        Ok(c)
    }

    // ---- preferences (kv) ------------------------------------------------------------------

    pub async fn notification_preferences(&self) -> Result<NotificationPreferences, StorageError> {
        let mut guard = self.session.lock().await;
        preferences_conn(conn(&mut guard)?).await
    }

    pub async fn set_notification_preferences(
        &self,
        p: &NotificationPreferences,
    ) -> Result<(), StorageError> {
        let value = serde_json::to_string(p).map_err(db)?;
        self.set(PREFERENCES_KEY, &value).await
    }

    // ---- followed & unlisted tokens (kv) ---------------------------------------------------
    // Callers check their input with `token_input` first (the Tauri commands and paws-storage alike).

    pub async fn followed_tokens(&self) -> Result<FollowedTokensConfig, StorageError> {
        let raw = self.get(FOLLOWED_TOKENS_KEY).await?;
        Ok(raw
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default())
    }

    pub async fn follow_token(
        &self,
        chain_id: &str,
        address: &str,
        symbol: Option<&str>,
        decimals: Option<u8>,
    ) -> Result<FollowedTokensConfig, StorageError> {
        let addr = address.to_ascii_lowercase();
        let clean_symbol = symbol
            .map(|s| sanitize_text(s, 16))
            .filter(|s| !s.is_empty());
        let mut cfg = self.followed_tokens().await?;
        cfg.removed
            .retain(|r| !(r.chain_id == chain_id && r.address == addr));
        if let Some(existing) = cfg
            .added
            .iter_mut()
            .find(|a| a.chain_id == chain_id && a.address == addr)
        {
            if clean_symbol.is_some() {
                existing.symbol = clean_symbol;
            }
            if decimals.is_some() {
                existing.decimals = decimals;
            }
        } else if cfg.added.len() >= MAX_FOLLOWED_TOKENS {
            // Refused before anything is written: the saved list and the muted list stay as they were.
            return Err(StorageError::TokenLimit);
        } else {
            cfg.added.push(FollowedTokenEntry {
                chain_id: chain_id.to_owned(),
                address: addr.clone(),
                symbol: clean_symbol,
                decimals,
            });
        }
        let encoded = serde_json::to_string(&cfg).map_err(db)?;
        self.set(FOLLOWED_TOKENS_KEY, &encoded).await?;
        self.dismiss_unlisted_token(chain_id, &addr).await?;
        Ok(cfg)
    }

    pub async fn unfollow_token(
        &self,
        chain_id: &str,
        address: &str,
    ) -> Result<FollowedTokensConfig, StorageError> {
        let addr = address.to_ascii_lowercase();
        let mut cfg = self.followed_tokens().await?;
        let before = cfg.added.len();
        cfg.added
            .retain(|a| !(a.chain_id == chain_id && a.address == addr));
        if cfg.added.len() == before
            && !cfg
                .removed
                .iter()
                .any(|r| r.chain_id == chain_id && r.address == addr)
        {
            if cfg.removed.len() >= MAX_FOLLOWED_TOKENS {
                return Err(StorageError::TokenLimit);
            }
            cfg.removed.push(FollowedTokenRef {
                chain_id: chain_id.to_owned(),
                address: addr,
            });
        }
        let encoded = serde_json::to_string(&cfg).map_err(db)?;
        self.set(FOLLOWED_TOKENS_KEY, &encoded).await?;
        Ok(cfg)
    }

    pub async fn unlisted_tokens(&self) -> Result<Vec<UnlistedTokenEntry>, StorageError> {
        let raw = self.get(UNLISTED_TOKENS_KEY).await?;
        Ok(raw
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default())
    }

    pub async fn record_unlisted_tokens(
        &self,
        items: &[UnlistedTokenEntry],
    ) -> Result<(), StorageError> {
        if items.is_empty() {
            return Ok(());
        }
        let mut list = self.unlisted_tokens().await?;
        for item in items {
            list.retain(|e| !(e.chain_id == item.chain_id && e.address == item.address));
            list.insert(0, item.clone());
        }
        list.truncate(MAX_UNLISTED_TOKENS);
        let encoded = serde_json::to_string(&list).map_err(db)?;
        self.set(UNLISTED_TOKENS_KEY, &encoded).await
    }

    pub async fn dismiss_unlisted_token(
        &self,
        chain_id: &str,
        address: &str,
    ) -> Result<Vec<UnlistedTokenEntry>, StorageError> {
        let addr = address.to_ascii_lowercase();
        let mut list = self.unlisted_tokens().await?;
        let before = list.len();
        list.retain(|e| !(e.chain_id == chain_id && e.address == addr));
        if list.len() != before {
            let encoded = serde_json::to_string(&list).map_err(db)?;
            self.set(UNLISTED_TOKENS_KEY, &encoded).await?;
        }
        Ok(list)
    }

    // ---- transaction context ---------------------------------------------------------------

    pub async fn upsert_tx_context(&self, c: &TxContext, now: i64) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query(
            "INSERT INTO notification_tx_context (chain_id, tx_hash, kind, account_address, recipient, nonce, amount, \
             asset, resource_id, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?) \
             ON CONFLICT(chain_id, tx_hash) DO NOTHING",
        )
        .bind(&c.chain_id)
        .bind(&c.tx_hash[..])
        .bind(c.kind.as_str())
        .bind(&c.account[..])
        .bind(c.recipient.map(|r| r.to_vec()))
        .bind(&c.nonce)
        .bind(&c.amount)
        .bind(&c.asset)
        .bind(&c.resource_id)
        .bind(now)
        .bind(now)
        .execute(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(())
    }

    fn context_row(r: &SqliteRow) -> Result<TxContext, StorageError> {
        Ok(TxContext {
            chain_id: get(r, "chain_id")?,
            tx_hash: blob::<32>(r, "tx_hash")?.ok_or(StorageError::Database)?,
            kind: TxKind::parse(&get::<String>(r, "kind")?).ok_or(StorageError::Database)?,
            account: blob::<20>(r, "account_address")?.ok_or(StorageError::Database)?,
            recipient: blob::<20>(r, "recipient")?,
            nonce: get(r, "nonce")?,
            amount: get(r, "amount")?,
            asset: get(r, "asset")?,
            resource_id: get(r, "resource_id")?,
        })
    }

    pub async fn tx_context(&self, hash: [u8; 32]) -> Result<Option<TxContext>, StorageError> {
        let mut guard = self.session.lock().await;
        let row = sqlx::query(
            "SELECT * FROM notification_tx_context WHERE tx_hash = ? ORDER BY created_at LIMIT 1",
        )
        .bind(&hash[..])
        .fetch_optional(conn(&mut guard)?)
        .await
        .map_err(db)?;
        row.as_ref().map(Self::context_row).transpose()
    }

    /// Swap transactions whose final notification is still outstanding.
    pub async fn open_swap_contexts(&self, limit: i64) -> Result<Vec<TxContext>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(
            "SELECT * FROM notification_tx_context WHERE state = 'open' AND kind IN ('swap', 'swap_approve') ORDER BY created_at, length(nonce), nonce LIMIT ?",
        )
        .bind(limit)
        .fetch_all(conn(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter().map(Self::context_row).collect()
    }

    pub async fn settle_tx_context(
        &self,
        chain_id: &str,
        hash: [u8; 32],
        now: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query("UPDATE notification_tx_context SET state = 'settled', updated_at = max(?, created_at) WHERE chain_id = ? AND tx_hash = ?")
            .bind(now)
            .bind(chain_id)
            .bind(&hash[..])
            .execute(conn(&mut guard)?)
            .await
            .map_err(db)?;
        Ok(())
    }

    // ---- monitored accounts ----------------------------------------------------------------

    /// Returns true when the address is newly monitored.
    pub async fn add_monitored_account(
        &self,
        chain_id: &str,
        address: [u8; 20],
        source: &str,
        label: Option<&str>,
        now: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let r = sqlx::query(
            "INSERT INTO monitored_accounts (chain_id, address, source, label, created_at) VALUES (?, ?, ?, ?, ?) \
             ON CONFLICT(chain_id, address) DO NOTHING",
        )
        .bind(chain_id)
        .bind(&address[..])
        .bind(source)
        .bind(label.map(|l| l.chars().take(64).collect::<String>()))
        .bind(now)
        .execute(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    /// When PAWS first saw this account on this network (Unix ms; the row is never rewritten), or
    /// None if it isn't monitored. One number for one account: no list, no labels.
    pub async fn monitored_since(
        &self,
        chain_id: &str,
        address: [u8; 20],
    ) -> Result<Option<i64>, StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query_scalar(
            "SELECT created_at FROM monitored_accounts WHERE chain_id = ? AND address = ?",
        )
        .bind(chain_id)
        .bind(&address[..])
        .fetch_optional(conn(&mut guard)?)
        .await
        .map_err(db)
    }

    /// Every monitored account with its incoming-scan cursor, per network.
    pub async fn monitored_accounts(&self) -> Result<Vec<MonitoredAccount>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows = sqlx::query(
            "SELECT m.chain_id, m.address, p.block_number, p.block_hash FROM monitored_accounts m \
             LEFT JOIN polling_progress p ON p.chain_id = m.chain_id AND p.account_address = m.address AND p.stream_id = ? \
             ORDER BY m.chain_id, m.address",
        )
        .bind(INCOMING_STREAM)
        .fetch_all(conn(&mut guard)?)
        .await
        .map_err(db)?;
        rows.iter()
            .map(|r| {
                let cursor = match (
                    get::<Option<i64>>(r, "block_number")?,
                    blob::<32>(r, "block_hash")?,
                ) {
                    (Some(n), Some(h)) => Some((n, h)),
                    _ => None,
                };
                Ok(MonitoredAccount {
                    chain_id: get(r, "chain_id")?,
                    address: blob::<20>(r, "address")?.ok_or(StorageError::Database)?,
                    cursor,
                })
            })
            .collect()
    }

    // ---- incoming transfers ----------------------------------------------------------------

    /// Saves one scanned batch in ONE transaction: the transfers, their notifications and the
    /// advanced cursors. Applies only if every account's cursor is still what the scan started
    /// from (`expected`); returns false otherwise (nothing written, scan again).
    pub async fn apply_incoming_batch(
        &self,
        chain_id: &str,
        expected: &[ExpectedCursor],
        cursors: &[ScanCursor],
        transfers: &[IncomingTransfer],
        notifications: &[NewNotification],
        now: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = conn(&mut guard)?.begin().await.map_err(db)?;
        for (address, cursor) in expected {
            let current: Option<(i64, Vec<u8>)> = sqlx::query_as(
                "SELECT block_number, block_hash FROM polling_progress WHERE chain_id = ? AND account_address = ? AND stream_id = ?",
            )
            .bind(chain_id)
            .bind(&address[..])
            .bind(INCOMING_STREAM)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?;
            if current != cursor.map(|(n, h)| (n, h.to_vec())) {
                return Ok(false);
            }
        }
        for t in transfers {
            sqlx::query(
                "INSERT INTO incoming_transfers (chain_id, tx_hash, log_index, recipient, sender, asset, raw_amount, \
                 display_amount, display_asset, block_number, block_hash, status, created_at, updated_at) \
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'included', ?, ?) \
                 ON CONFLICT(chain_id, tx_hash, log_index, recipient) DO UPDATE SET block_number = excluded.block_number, \
                 block_hash = excluded.block_hash, status = CASE WHEN incoming_transfers.status = 'confirmed' \
                 AND incoming_transfers.block_hash = excluded.block_hash THEN 'confirmed' ELSE 'included' END, \
                 updated_at = max(excluded.updated_at, incoming_transfers.created_at)",
            )
            .bind(chain_id)
            .bind(&t.tx_hash[..])
            .bind(t.log_index)
            .bind(&t.recipient[..])
            .bind(&t.sender[..])
            .bind(&t.asset)
            .bind(&t.raw_amount)
            .bind(&t.display_amount)
            .bind(&t.display_asset)
            .bind(t.block_number)
            .bind(&t.block_hash[..])
            .bind(now)
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        for n in notifications {
            insert_notification_conn(&mut tx, n).await?;
        }
        for (address, number, hash) in cursors {
            sqlx::query(
                "INSERT INTO polling_progress (chain_id, account_address, stream_id, block_number, block_hash, updated_at) \
                 VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(chain_id, account_address, stream_id) DO UPDATE SET \
                 block_number = excluded.block_number, block_hash = excluded.block_hash, updated_at = excluded.updated_at",
            )
            .bind(chain_id)
            .bind(&address[..])
            .bind(INCOMING_STREAM)
            .bind(number)
            .bind(&hash[..])
            .bind(now)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        tx.commit().await.map_err(db)?;
        Ok(true)
    }

    /// After a reorganization: moves each account's cursor back to a safe block and marks its
    /// unconfirmed transfers above that block as reorged (a re-scan re-includes them if they are
    /// still on chain; their notification already exists, so none is repeated).
    pub async fn rewind_incoming(
        &self,
        chain_id: &str,
        rewinds: &[([u8; 20], i64, [u8; 32])],
        now: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let mut tx = conn(&mut guard)?.begin().await.map_err(db)?;
        for (address, number, hash) in rewinds {
            sqlx::query(
                "UPDATE incoming_transfers SET status = 'reorged', updated_at = max(?, created_at) \
                 WHERE chain_id = ? AND recipient = ? AND block_number > ? AND status = 'included'",
            )
            .bind(now)
            .bind(chain_id)
            .bind(&address[..])
            .bind(number)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
            sqlx::query(
                "UPDATE polling_progress SET block_number = ?, block_hash = ?, updated_at = ? \
                 WHERE chain_id = ? AND account_address = ? AND stream_id = ?",
            )
            .bind(number)
            .bind(&hash[..])
            .bind(now)
            .bind(chain_id)
            .bind(&address[..])
            .bind(INCOMING_STREAM)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
        }
        tx.commit().await.map_err(db)
    }

    /// Distinct (block number, block hash) of unconfirmed incoming transfers, oldest first.
    pub async fn unconfirmed_incoming_blocks(
        &self,
        chain_id: &str,
        limit: i64,
    ) -> Result<Vec<(i64, [u8; 32])>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows: Vec<(i64, Vec<u8>)> = sqlx::query_as(
            "SELECT DISTINCT block_number, block_hash FROM incoming_transfers WHERE chain_id = ? AND status = 'included' \
             ORDER BY block_number LIMIT ?",
        )
        .bind(chain_id)
        .bind(limit)
        .fetch_all(conn(&mut guard)?)
        .await
        .map_err(db)?;
        rows.into_iter()
            .map(|(n, h)| Ok((n, h.try_into().map_err(db)?)))
            .collect()
    }

    /// Confirms (deep enough, same block) or marks reorged the unconfirmed transfers of one block.
    pub async fn settle_incoming_block(
        &self,
        chain_id: &str,
        number: i64,
        hash: [u8; 32],
        confirmed: bool,
        now: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query(
            "UPDATE incoming_transfers SET status = ?, updated_at = max(?, created_at) \
             WHERE chain_id = ? AND block_number = ? AND block_hash = ? AND status = 'included'",
        )
        .bind(if confirmed { "confirmed" } else { "reorged" })
        .bind(now)
        .bind(chain_id)
        .bind(number)
        .bind(&hash[..])
        .execute(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// (status, count) of incoming transfers.
    #[cfg(test)]
    pub async fn incoming_status_counts(
        &self,
        chain_id: &str,
    ) -> Result<Vec<(String, i64)>, StorageError> {
        let mut guard = self.session.lock().await;
        sqlx::query_as("SELECT status, count(*) FROM incoming_transfers WHERE chain_id = ? GROUP BY status ORDER BY status")
            .bind(chain_id)
            .fetch_all(conn(&mut guard)?)
            .await
            .map_err(db)
    }

    /// Received transfers for an account on one chain (excluding reorged), newest first.
    pub async fn list_incoming_transfers(
        &self,
        chain_id: &str,
        recipient: [u8; 20],
    ) -> Result<Vec<IncomingTransferView>, StorageError> {
        let mut guard = self.session.lock().await;
        let rows: Vec<IncomingRow> = sqlx::query_as(
            "SELECT chain_id, tx_hash, log_index, recipient, sender, display_amount, display_asset, \
             block_number, block_hash, status, created_at, updated_at FROM incoming_transfers \
             WHERE chain_id = ? AND recipient = ? AND status != 'reorged' \
             AND lower(asset) != '0xfffffffffffffffffffffffffffffffffffffffe' \
             ORDER BY created_at DESC, block_number DESC LIMIT 200",
        )
        .bind(chain_id)
        .bind(&recipient[..])
        .fetch_all(conn(&mut guard)?)
        .await
        .map_err(db)?;
        Ok(rows
            .into_iter()
            .map(
                |(c, h, li, rec, snd, amt, asset, bn, bh, st, ca, ua)| IncomingTransferView {
                    chain_id: c,
                    tx_hash: hex0x(&h),
                    log_index: li,
                    recipient: hex0x(&rec),
                    sender: hex0x(&snd),
                    display_amount: amt,
                    display_asset: asset,
                    block_number: bn.to_string(),
                    block_hash: hex0x(&bh),
                    status: st,
                    created_at: ca as f64,
                    updated_at: ua as f64,
                },
            )
            .collect())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FollowedTokenEntry {
    pub chain_id: String,
    pub address: String,
    pub symbol: Option<String>,
    pub decimals: Option<u8>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FollowedTokenRef {
    pub chain_id: String,
    pub address: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FollowedTokensConfig {
    pub added: Vec<FollowedTokenEntry>,
    pub removed: Vec<FollowedTokenRef>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UnlistedTokenEntry {
    pub chain_id: String,
    pub address: String,
    pub display_asset: String,
    pub last_amount: String,
    pub sender: String,
    pub tx_hash: String,
    pub seen_at: f64,
}

/// One received transfer row as the webview sees it.
#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct IncomingTransferView {
    pub chain_id: String,
    pub tx_hash: String,
    #[specta(type = f64)]
    pub log_index: i64,
    pub recipient: String,
    pub sender: String,
    pub display_amount: String,
    pub display_asset: String,
    pub block_number: String,
    pub block_hash: String,
    pub status: String,
    pub created_at: f64,
    pub updated_at: f64,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::notifications::{NotificationEvent, Producer, normalize, tx_event};
    use zeroize::Zeroizing;

    const SEPOLIA: &str = "eip155:11155111";
    const T0: i64 = 1_800_000_000_000;
    const A: [u8; 20] = [0xaa; 20];
    const PASSWORD: &str = "test-only long password";

    fn note(kind: &str, id: &str, at: i64) -> NewNotification {
        normalize(
            &NotificationEvent::new(kind, id, at).network(SEPOLIA),
            Producer::Rust,
        )
        .unwrap()
    }

    #[test]
    fn records_are_unique_by_event_and_read_dismiss_and_filters_work() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            storage
                .create_profile("n".into(), Zeroizing::new(PASSWORD.into()))
                .await
                .unwrap();
            assert!(
                storage
                    .insert_notification(&note("schedule.paused", "e1", T0))
                    .await
                    .unwrap()
            );
            assert!(
                !storage
                    .insert_notification(&note("schedule.paused", "e1", T0 + 1))
                    .await
                    .unwrap(),
                "same event id"
            );
            assert!(
                storage
                    .insert_notification(&note("swap.submitted", "e2", T0 + 2))
                    .await
                    .unwrap()
            );
            let other = normalize(
                &NotificationEvent::new("swap.failed", "e3", T0 + 3).network("eip155:1"),
                Producer::Rust,
            )
            .unwrap();
            storage.insert_notification(&other).await.unwrap();
            assert_eq!(storage.unread_count(None).await.unwrap(), 3);
            assert_eq!(storage.unread_count(Some("swap")).await.unwrap(), 2);

            let swaps = storage
                .list_notifications(&NotificationFilter {
                    category: Some("swap".into()),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(
                swaps
                    .iter()
                    .map(|n| n.event_type.as_str())
                    .collect::<Vec<_>>(),
                ["swap.failed", "swap.submitted"],
                "newest first"
            );
            let on_sepolia = storage
                .list_notifications(&NotificationFilter {
                    network_id: Some(SEPOLIA.into()),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(on_sepolia.len(), 2);
            let page = storage
                .list_notifications(&NotificationFilter {
                    before: Some((T0 + 3) as f64),
                    limit: Some(1),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(page[0].event_type, "swap.submitted");

            let id = swaps[0].id.clone();
            assert!(storage.mark_notification_read(&id, T0 + 10).await.unwrap());
            assert_eq!(storage.unread_count(None).await.unwrap(), 2);
            assert!(
                storage
                    .dismiss_notification(&on_sepolia[0].id, T0 + 11)
                    .await
                    .unwrap()
            );
            assert_eq!(
                storage
                    .list_notifications(&Default::default())
                    .await
                    .unwrap()
                    .len(),
                2,
                "dismissed hidden"
            );
            assert_eq!(
                storage
                    .list_notifications(&NotificationFilter {
                        include_dismissed: true,
                        ..Default::default()
                    })
                    .await
                    .unwrap()
                    .len(),
                3
            );
            assert_eq!(
                storage
                    .mark_all_notifications_read(None, T0 + 12)
                    .await
                    .unwrap(),
                1
            );
            assert_eq!(storage.unread_count(None).await.unwrap(), 0);
            assert!(
                !storage
                    .mark_notification_read("0".repeat(32).as_str(), T0)
                    .await
                    .unwrap()
            );

            // History survives a restart (lock + unlock).
            storage.lock().await.unwrap();
            assert!(matches!(
                storage.unread_count(None).await,
                Err(StorageError::Locked)
            ));
            storage
                .unlock("n".into(), Zeroizing::new(PASSWORD.into()))
                .await
                .unwrap();
            assert_eq!(
                storage
                    .list_notifications(&NotificationFilter {
                        include_dismissed: true,
                        ..Default::default()
                    })
                    .await
                    .unwrap()
                    .len(),
                3
            );
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn preferences_quiet_categories_but_never_security_and_the_cap_keeps_unread() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            storage
                .create_profile("n".into(), Zeroizing::new(PASSWORD.into()))
                .await
                .unwrap();
            assert_eq!(
                storage.notification_preferences().await.unwrap(),
                NotificationPreferences::default()
            );
            let prefs = NotificationPreferences {
                swap: false,
                security: false,
                ..Default::default()
            };
            storage.set_notification_preferences(&prefs).await.unwrap();
            assert_eq!(storage.notification_preferences().await.unwrap(), prefs);
            storage
                .insert_notification(&note("swap.submitted", "q", T0))
                .await
                .unwrap();
            storage
                .insert_notification(&note("schedule.authorization.revoked", "r", T0))
                .await
                .unwrap();
            let all = storage
                .list_notifications(&Default::default())
                .await
                .unwrap();
            assert_eq!(all.len(), 2, "a turned-off category is still recorded");
            assert_eq!(
                storage.unread_count(Some("swap")).await.unwrap(),
                0,
                "...but starts read"
            );
            assert_eq!(
                storage.unread_count(Some("security")).await.unwrap(),
                1,
                "security always starts unread"
            );

            // Cap: only read/dismissed rows are trimmed; unread ones are never deleted.
            storage
                .set_notification_preferences(&NotificationPreferences::default())
                .await
                .unwrap();
            for i in 0..(MAX_NOTIFICATIONS + 5) {
                storage
                    .insert_notification(&note("schedule.paused", &format!("cap{i}"), T0 + i))
                    .await
                    .unwrap();
            }
            let total = storage
                .list_notifications(&NotificationFilter {
                    include_dismissed: true,
                    limit: Some(200),
                    ..Default::default()
                })
                .await
                .unwrap();
            assert_eq!(total.len(), 200);
            assert_eq!(
                storage.unread_count(None).await.unwrap() as i64,
                MAX_NOTIFICATIONS + 5 + 1,
                "every unread kept"
            );
            storage
                .mark_all_notifications_read(None, T0 + 10_000)
                .await
                .unwrap();
            storage
                .insert_notification(&note("schedule.resumed", "trigger", T0 + 20_000))
                .await
                .unwrap();
            let mut guard = storage.session.lock().await;
            let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM notifications")
                .fetch_one(conn(&mut guard).unwrap())
                .await
                .unwrap();
            assert_eq!(rows, MAX_NOTIFICATIONS, "old read rows trimmed to the cap");
        });
    }

    #[test]
    fn monitored_since_is_the_first_time_and_never_moves() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            assert!(matches!(
                storage.monitored_since(SEPOLIA, A).await,
                Err(StorageError::Locked)
            ));
            storage
                .create_profile("n".into(), Zeroizing::new(PASSWORD.into()))
                .await
                .unwrap();
            assert_eq!(storage.monitored_since(SEPOLIA, A).await.unwrap(), None);
            storage
                .add_monitored_account(SEPOLIA, A, "wallet", Some("main"), T0)
                .await
                .unwrap();
            storage
                .add_monitored_account(SEPOLIA, A, "schedule", None, T0 + 5_000)
                .await
                .unwrap();
            assert_eq!(storage.monitored_since(SEPOLIA, A).await.unwrap(), Some(T0));
            assert_eq!(
                storage.monitored_since("eip155:1", A).await.unwrap(),
                None,
                "per network"
            );
            assert_eq!(
                storage.monitored_since(SEPOLIA, [0xbb; 20]).await.unwrap(),
                None
            );
        });
    }

    #[test]
    fn an_incoming_batch_saves_transfers_notifications_and_cursors_together() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            storage
                .create_profile("n".into(), Zeroizing::new(PASSWORD.into()))
                .await
                .unwrap();
            assert!(
                storage
                    .add_monitored_account(SEPOLIA, A, "wallet", Some("main"), T0)
                    .await
                    .unwrap()
            );
            assert!(
                !storage
                    .add_monitored_account(SEPOLIA, A, "schedule", None, T0)
                    .await
                    .unwrap()
            );
            let start = (100, [1u8; 32]);
            assert!(
                storage
                    .apply_incoming_batch(
                        SEPOLIA,
                        &[(A, None)],
                        &[(A, start.0, start.1)],
                        &[],
                        &[],
                        T0
                    )
                    .await
                    .unwrap()
            );
            let t = IncomingTransfer {
                tx_hash: [9; 32],
                log_index: -1,
                recipient: A,
                sender: [0xbb; 20],
                asset: "ETH".into(),
                raw_amount: "50000000000000000".into(),
                display_amount: "0.05".into(),
                display_asset: "ETH".into(),
                block_number: 105,
                block_hash: [5; 32],
            };
            let n = normalize(
                &crate::notifications::monitor::incoming_event(SEPOLIA, &t, T0),
                Producer::Rust,
            )
            .unwrap();
            assert_eq!(n.message(), "You received 0.05 ETH.");
            // A stale expectation (cursor moved meanwhile) writes nothing at all.
            assert!(
                !storage
                    .apply_incoming_batch(
                        SEPOLIA,
                        &[(A, None)],
                        &[(A, 110, [6; 32])],
                        std::slice::from_ref(&t),
                        std::slice::from_ref(&n),
                        T0
                    )
                    .await
                    .unwrap()
            );
            assert_eq!(storage.unread_count(None).await.unwrap(), 0);
            assert!(
                storage
                    .apply_incoming_batch(
                        SEPOLIA,
                        &[(A, Some(start))],
                        &[(A, 110, [6; 32])],
                        std::slice::from_ref(&t),
                        std::slice::from_ref(&n),
                        T0
                    )
                    .await
                    .unwrap()
            );
            assert_eq!(
                storage.monitored_accounts().await.unwrap()[0].cursor,
                Some((110, [6; 32]))
            );
            assert_eq!(storage.unread_count(None).await.unwrap(), 1);
            // The same payment seen again (re-scan after a rewind): no second record or notification.
            storage
                .rewind_incoming(SEPOLIA, &[(A, 98, [2; 32])], T0)
                .await
                .unwrap();
            assert_eq!(
                storage.incoming_status_counts(SEPOLIA).await.unwrap(),
                [("reorged".to_string(), 1)]
            );
            let again = normalize(
                &crate::notifications::monitor::incoming_event(SEPOLIA, &t, T0 + 1),
                Producer::Rust,
            )
            .unwrap();
            assert!(
                storage
                    .apply_incoming_batch(
                        SEPOLIA,
                        &[(A, Some((98, [2; 32])))],
                        &[(A, 110, [6; 32])],
                        std::slice::from_ref(&t),
                        &[again],
                        T0 + 1
                    )
                    .await
                    .unwrap()
            );
            assert_eq!(
                storage.incoming_status_counts(SEPOLIA).await.unwrap(),
                [("included".to_string(), 1)]
            );
            assert_eq!(
                storage
                    .list_notifications(&Default::default())
                    .await
                    .unwrap()
                    .len(),
                1,
                "one notification per payment"
            );
            // Confirmation updates the row only.
            assert_eq!(
                storage
                    .unconfirmed_incoming_blocks(SEPOLIA, 10)
                    .await
                    .unwrap(),
                [(105, [5; 32])]
            );
            storage
                .settle_incoming_block(SEPOLIA, 105, [5; 32], true, T0 + 2)
                .await
                .unwrap();
            assert_eq!(
                storage.incoming_status_counts(SEPOLIA).await.unwrap(),
                [("confirmed".to_string(), 1)]
            );
            assert_eq!(
                storage
                    .list_notifications(&Default::default())
                    .await
                    .unwrap()
                    .len(),
                1
            );
            let ctx = TxContext {
                chain_id: SEPOLIA.into(),
                tx_hash: [3; 32],
                kind: TxKind::Swap,
                account: A,
                recipient: None,
                nonce: "1".into(),
                amount: None,
                asset: None,
                resource_id: Some("q".into()),
            };
            storage.upsert_tx_context(&ctx, T0).await.unwrap();
            assert_eq!(storage.tx_context([3; 32]).await.unwrap(), Some(ctx));
            let _ = tx_event("swap.submitted", SEPOLIA, [3; 32], T0);
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn followed_and_unlisted_tokens_persist_dedup_and_bound() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            storage
                .create_profile("n".into(), Zeroizing::new(PASSWORD.into()))
                .await
                .unwrap();

            let empty = storage.followed_tokens().await.unwrap();
            assert_eq!(empty, FollowedTokensConfig::default());

            // Follow custom token + verify dedup/removal from unlisted.
            let custom = "0x1111111111111111111111111111111111111111";
            storage
                .record_unlisted_tokens(&[UnlistedTokenEntry {
                    chain_id: SEPOLIA.into(),
                    address: custom.into(),
                    display_asset: "0x1111…1111".into(),
                    last_amount: "42".into(),
                    sender: format!("0x{}", hex::encode([0xcc; 20])),
                    tx_hash: format!("0x{}", hex::encode([0xdd; 32])),
                    seen_at: T0 as f64,
                }])
                .await
                .unwrap();
            assert_eq!(storage.unlisted_tokens().await.unwrap().len(), 1);

            let cfg = storage
                .follow_token(SEPOLIA, custom, Some("LINK"), Some(18))
                .await
                .unwrap();
            assert_eq!(cfg.added.len(), 1);
            assert_eq!(cfg.added[0].symbol.as_deref(), Some("LINK"));
            assert!(
                storage.unlisted_tokens().await.unwrap().is_empty(),
                "following a muted token removes it from unlisted"
            );

            // Unfollowing a custom token drops it from added without polluting removed;
            // unfollowing a default token records it in removed.
            let cfg = storage.unfollow_token(SEPOLIA, custom).await.unwrap();
            assert!(cfg.added.is_empty());
            assert!(cfg.removed.is_empty());
            let default_usdc = "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238";
            let cfg = storage.unfollow_token(SEPOLIA, default_usdc).await.unwrap();
            assert_eq!(cfg.removed.len(), 1);
            assert_eq!(cfg.removed[0].address, default_usdc);

            // Unlisted cap: adding > MAX_UNLISTED_TOKENS keeps only the newest MAX_UNLISTED_TOKENS.
            let batch: Vec<_> = (0..(MAX_UNLISTED_TOKENS + 5))
                .map(|i| UnlistedTokenEntry {
                    chain_id: SEPOLIA.into(),
                    address: format!("0x{:040x}", i + 1),
                    display_asset: format!("TK{i}"),
                    last_amount: "1".into(),
                    sender: format!("0x{}", hex::encode([0xcc; 20])),
                    tx_hash: format!("0x{}", hex::encode([0xaa; 32])),
                    seen_at: (T0 + i as i64) as f64,
                })
                .collect();
            storage.record_unlisted_tokens(&batch).await.unwrap();
            let stored = storage.unlisted_tokens().await.unwrap();
            assert_eq!(stored.len(), MAX_UNLISTED_TOKENS);

            let remaining = storage
                .dismiss_unlisted_token(SEPOLIA, &stored[0].address)
                .await
                .unwrap();
            assert_eq!(remaining.len(), MAX_UNLISTED_TOKENS - 1);
            storage.lock().await.unwrap();
        });
    }

    fn token(i: usize) -> String {
        format!("0x{:040x}", i + 1)
    }

    async fn new_storage(dir: &tempfile::TempDir) -> Storage {
        let storage = Storage::new(dir.path().join("profiles"));
        storage
            .create_profile("n".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        storage
    }

    async fn raw_followed(storage: &Storage) -> Option<String> {
        storage.get(FOLLOWED_TOKENS_KEY).await.unwrap()
    }

    #[test]
    fn the_201st_followed_token_is_refused_and_nothing_changes() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = new_storage(&dir).await;
            for i in 0..MAX_FOLLOWED_TOKENS {
                let cfg = storage
                    .follow_token(SEPOLIA, &token(i), Some("TK"), Some(18))
                    .await
                    .unwrap();
                assert_eq!(cfg.added.len(), i + 1, "token {} is saved", i + 1);
            }
            // A muted token that the refused follow would otherwise dismiss.
            let extra = token(MAX_FOLLOWED_TOKENS);
            storage
                .record_unlisted_tokens(&[UnlistedTokenEntry {
                    chain_id: SEPOLIA.into(),
                    address: extra.clone(),
                    display_asset: "EXTRA".into(),
                    last_amount: "1".into(),
                    sender: format!("0x{}", hex::encode([0xcc; 20])),
                    tx_hash: format!("0x{}", hex::encode([0xdd; 32])),
                    seen_at: T0 as f64,
                }])
                .await
                .unwrap();
            let before = raw_followed(&storage).await;

            let refused = storage
                .follow_token(SEPOLIA, &extra, Some("EXTRA"), None)
                .await;
            assert!(matches!(refused, Err(StorageError::TokenLimit)));
            assert_eq!(
                refused.unwrap_err().to_string(),
                "Maximum followed token limit reached (200). Remove an existing token before adding another."
            );
            assert_eq!(raw_followed(&storage).await, before, "saved list unchanged");
            assert_eq!(
                storage.unlisted_tokens().await.unwrap().len(),
                1,
                "muted list unchanged"
            );

            // At the limit, an already-followed token can still be updated, and removing one frees a slot.
            let cfg = storage
                .follow_token(SEPOLIA, &token(0), Some("FIRST"), Some(6))
                .await
                .unwrap();
            assert_eq!(cfg.added.len(), MAX_FOLLOWED_TOKENS);
            assert_eq!(cfg.added[0].symbol.as_deref(), Some("FIRST"));
            storage.unfollow_token(SEPOLIA, &token(1)).await.unwrap();
            let cfg = storage
                .follow_token(SEPOLIA, &extra, Some("EXTRA"), None)
                .await
                .unwrap();
            assert_eq!(cfg.added.len(), MAX_FOLLOWED_TOKENS);
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn followed_tokens_survive_lock_and_unlock() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = new_storage(&dir).await;
            let custom = "0x2222222222222222222222222222222222222222";
            storage
                .follow_token(SEPOLIA, custom, Some("MYTK"), Some(8))
                .await
                .unwrap();
            storage.lock().await.unwrap();
            assert!(matches!(
                storage.followed_tokens().await,
                Err(StorageError::Locked)
            ));
            assert!(matches!(
                storage.follow_token(SEPOLIA, custom, None, None).await,
                Err(StorageError::Locked)
            ));

            storage
                .unlock("n".into(), Zeroizing::new(PASSWORD.into()))
                .await
                .unwrap();
            let cfg = storage.followed_tokens().await.unwrap();
            assert_eq!(
                cfg.added,
                vec![FollowedTokenEntry {
                    chain_id: SEPOLIA.into(),
                    address: custom.into(),
                    symbol: Some("MYTK".into()),
                    decimals: Some(8),
                }]
            );
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn token_input_accepts_only_a_network_an_address_and_0_to_36_decimals() {
        let ok = "0x1C7D4B196Cb0C7B01d743Fbc6116a902379C7238";
        assert_eq!(
            token_input(SEPOLIA, ok, Some(6)),
            Ok((
                SEPOLIA,
                "0x1c7d4b196cb0c7b01d743fbc6116a902379c7238".into(),
                Some(6)
            )),
            "checksummed input is stored lowercase"
        );
        for d in [0, 18, 36] {
            assert_eq!(
                token_input(SEPOLIA, ok, Some(d)).map(|t| t.2),
                Ok(Some(d as u8))
            );
        }
        assert_eq!(token_input(SEPOLIA, ok, None).map(|t| t.2), Ok(None));
        for d in [37, -1, 255, 256, i64::MAX, i64::MIN] {
            assert_eq!(
                token_input(SEPOLIA, ok, Some(d)),
                Err(TokenInputError::Decimals),
                "{d}"
            );
        }
        for bad in [
            "0x1c7d4b196cb0c7b01d743fbc6116a902379c723g", // not hex
            "0x1c7d4b196cb0c7b01d743fbc6116a902379c72",   // 19 bytes
            "0x1c7d4b196cb0c7b01d743fbc6116a902379c723800", // 21 bytes
            "1c7d4b196cb0c7b01d743fbc6116a902379c7238",   // no 0x
            "0X1c7d4b196cb0c7b01d743fbc6116a902379c7238", // 0X
            " 0x1c7d4b196cb0c7b01d743fbc6116a902379c7238", // padded
            "0x",
            "",
            "usdc.eth",
        ] {
            assert_eq!(
                token_input(SEPOLIA, bad, None),
                Err(TokenInputError::Address),
                "{bad:?}"
            );
        }
        for chain in ["11155111", "eip155:", "eip155:011155111", "eip155:abc", ""] {
            assert_eq!(
                token_input(chain, ok, None),
                Err(TokenInputError::Network),
                "{chain:?}"
            );
        }
    }
}
