//! `spending_buckets` and `transaction_buckets` (schema v13): the user's own labels for outgoing
//! transactions this app tracked, and the spending figures computed from them. App metadata only:
//! nothing here is read by preparation, review or signing, and a bucket never changes a transaction.
//!
//! What counts as spending (computed when read, never stored):
//!   - a tracked transaction of this account and chain that has a bucket,
//!   - `included` or `finalized` with `receipt_status = 1` (a reverted, pending, unknown, dropped or
//!     replaced one never counts; nothing writes `finalized` for manual sends today),
//!   - its amount from `notification_tx_context` (kind `send`, asset `ETH`), which Rust records from the
//!     bridge's own `send.prepare` result for the same prepared id and sender. The webview's history
//!     JSON (`kv`) is never used for money. A confirmed transaction without that record (a batch, or a
//!     send whose prepare Rust didn't see) is counted as "amount unknown", never as zero.
//!
//! Amounts are summed as exact wei (u128) per token, never across tokens, never as floats.
use serde::Serialize;
use sqlx::Connection;

use super::{Storage, StorageError, random};

/// Longest bucket name, in characters.
pub const MAX_NAME: usize = 40;
/// Most rows one history page returns.
pub const MAX_PAGE: u32 = 200;
/// Furthest offset a history page may start at.
pub const MAX_OFFSET: u32 = 1_000_000;
/// Largest Unix ms a range may name (JavaScript's exact-integer limit).
const MAX_MS: f64 = 9_007_199_254_740_991.0;
const WEI_PER_ETH: u128 = 1_000_000_000_000_000_000;

#[derive(Debug, thiserror::Error)]
pub enum BucketError {
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error("Use a bucket name of 1–40 characters.")]
    Name,
    #[error("Use an icon name of 1–32 lowercase letters, digits or underscores.")]
    Icon,
    #[error("That bucket doesn't exist.")]
    NotFound,
    #[error("You already have a bucket with that name.")]
    Duplicate,
    #[error("The built-in buckets can't be renamed or archived.")]
    Default,
    #[error("That bucket is archived. Pick an active bucket.")]
    Archived,
    #[error("That transaction isn't in your history, so it can't be put in a bucket.")]
    Untracked,
    #[error("That transaction isn't in a bucket yet.")]
    NotAssigned,
    #[error("Use a date range whose start is not after its end.")]
    Range,
    #[error("Ask for 1–200 transactions at a time.")]
    Page,
}

/// One bucket as the webview sees it. Times are Unix ms.
#[derive(Debug, Clone, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BucketView {
    pub id: String,
    pub name: String,
    pub icon: String,
    pub is_default: bool,
    pub sort_order: u32,
    pub archived: bool,
    pub created_at: f64,
    pub updated_at: f64,
}

/// A checked date range over `tracked_transactions.created_at` (Unix ms, both ends included).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct DateRange {
    from: i64,
    to: i64,
}

impl DateRange {
    /// Either end may be open. Each must be a whole, non-negative ms within JavaScript's exact range.
    pub fn new(from_ms: Option<f64>, to_ms: Option<f64>) -> Result<Self, BucketError> {
        let ms = |v: f64| ((0.0..=MAX_MS).contains(&v) && v.fract() == 0.0).then_some(v as i64);
        let from = match from_ms {
            Some(v) => ms(v).ok_or(BucketError::Range)?,
            None => 0,
        };
        let to = match to_ms {
            Some(v) => ms(v).ok_or(BucketError::Range)?,
            None => i64::MAX,
        };
        if from > to {
            return Err(BucketError::Range);
        }
        Ok(Self { from, to })
    }

    #[cfg(test)]
    pub const ALL: Self = Self {
        from: 0,
        to: i64::MAX,
    };

    fn echo(self) -> (Option<f64>, Option<f64>) {
        (
            (self.from > 0).then_some(self.from as f64),
            (self.to < i64::MAX).then_some(self.to as f64),
        )
    }
}

/// A checked history page.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Page {
    limit: u32,
    offset: u32,
}

impl Page {
    pub fn new(limit: u32, offset: u32) -> Result<Self, BucketError> {
        if !(1..=MAX_PAGE).contains(&limit) || offset > MAX_OFFSET {
            return Err(BucketError::Page);
        }
        Ok(Self { limit, offset })
    }
}

/// One transaction filed under a bucket. `outcome` says what the chain did with it; only
/// `countsAsSpending` rows are in the totals. Amount fields are null when Rust has no record of them.
#[derive(Debug, Clone, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BucketTransaction {
    pub chain_id: String,
    /// "Sepolia" for eip155:11155111, otherwise the chain id.
    pub network: String,
    pub tx_hash: String,
    pub account: String,
    pub bucket_id: String,
    pub recipient: Option<String>,
    /// Exact decimal, in `token` units.
    pub amount: Option<String>,
    pub amount_wei: Option<String>,
    pub token: Option<String>,
    /// tracked_transactions.status: unknown | pending | included | finalized | dropped | replaced.
    pub status: String,
    /// confirmed | reverted | pending | unknown | dropped | replaced.
    pub outcome: String,
    pub counts_as_spending: bool,
    pub created_at: f64,
    pub assigned_at: f64,
}

/// Confirmed spending in one token.
#[derive(Debug, Clone, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TokenTotal {
    pub token: String,
    pub total_wei: String,
    /// `total_wei` as an exact decimal of the token.
    pub total: String,
    pub transaction_count: u32,
}

/// The dashboard header for one account and chain over a date range.
#[derive(Debug, Clone, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SpendingSummary {
    pub chain_id: String,
    pub account: String,
    /// The range used; null = open.
    pub from_ms: Option<f64>,
    pub to_ms: Option<f64>,
    /// One entry per token, never summed across tokens.
    pub totals: Vec<TokenTotal>,
    /// Confirmed, successful, categorised transactions (with or without a known amount).
    pub successful_transactions: u32,
    /// Of those, the ones whose amount Rust has no record of (not in `totals`).
    pub unknown_amount_transactions: u32,
    pub active_buckets: u32,
}

/// One bucket's confirmed spending in one token (bar chart, ranked cards).
#[derive(Debug, Clone, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CategoryTotal {
    pub bucket_id: String,
    pub name: String,
    pub icon: String,
    pub archived: bool,
    pub token: String,
    pub total_wei: String,
    pub total: String,
    pub transaction_count: u32,
}

/// A bucket's share of one token's categorised spending (pie chart).
#[derive(Debug, Clone, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DistributionSlice {
    pub bucket_id: String,
    pub name: String,
    pub icon: String,
    pub archived: bool,
    pub token: String,
    pub total_wei: String,
    pub total: String,
    pub transaction_count: u32,
    /// Share in basis points (1/100 of a percent), rounded to the nearest.
    pub percentage_bp: u32,
    /// `percentage_bp / 100`.
    pub percentage: f64,
}

/// Trims a bucket name and returns (name, name_key). The key is what duplicates are compared on.
pub fn clean_name(name: &str) -> Result<(String, String), BucketError> {
    let name = name.trim();
    let key = name.to_lowercase();
    let len = |s: &str| s.chars().count();
    if !(1..=MAX_NAME).contains(&len(name))
        || len(&key) > MAX_NAME
        || name.chars().any(char::is_control)
    {
        return Err(BucketError::Name);
    }
    Ok((name.to_owned(), key))
}

pub fn valid_icon(icon: &str) -> bool {
    (1..=32).contains(&icon.len())
        && icon
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

fn valid_bucket_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// An exact decimal ETH amount ("0.0015") as wei. None if it isn't one (at most 18 decimals).
pub fn eth_to_wei(amount: &str) -> Option<u128> {
    let (int, frac) = amount.split_once('.').unwrap_or((amount, ""));
    let digits = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
    if int.is_empty() || !digits(int) || !digits(frac) || frac.len() > 18 || amount.ends_with('.') {
        return None;
    }
    let whole: u128 = int.parse().ok()?;
    let part: u128 = if frac.is_empty() {
        0
    } else {
        format!("{frac:0<18}").parse().ok()?
    };
    whole.checked_mul(WEI_PER_ETH)?.checked_add(part)
}

/// Wei as an exact decimal ETH string, without trailing zeros ("1500000000000000" → "0.0015").
pub fn wei_to_eth(wei: u128) -> String {
    let (whole, part) = (wei / WEI_PER_ETH, wei % WEI_PER_ETH);
    if part == 0 {
        return whole.to_string();
    }
    let frac = format!("{part:018}");
    format!("{whole}.{}", frac.trim_end_matches('0'))
}

/// `part / total` in basis points, rounded to the nearest. 0 when the total is 0.
pub fn share_bp(part: u128, total: u128) -> u32 {
    if total == 0 {
        return 0;
    }
    let (mut p, mut t) = (part, total);
    // Keep 20_000 · p + t and 2 · t within u128 (scaling both keeps the ratio).
    let fits = |p: u128, t: u128| {
        p.checked_mul(20_000)
            .and_then(|x| x.checked_add(t))
            .is_some()
            && t.checked_mul(2).is_some()
    };
    while !fits(p, t) {
        p /= 10;
        t /= 10;
    }
    let bp = (p * 20_000 + t) / (2 * t.max(1));
    u32::try_from(bp).unwrap_or(u32::MAX).min(10_000)
}

/// What the chain did with a tracked transaction, from its stored status and receipt.
pub fn outcome(status: &str, receipt_status: Option<i64>) -> &'static str {
    match (status, receipt_status) {
        ("included" | "finalized", Some(1)) => "confirmed",
        ("included" | "finalized", _) => "reverted",
        ("pending", _) => "pending",
        ("dropped", _) => "dropped",
        ("replaced", _) => "replaced",
        _ => "unknown",
    }
}

fn network(chain_id: &str) -> String {
    match chain_id {
        "eip155:11155111" => "Sepolia".to_owned(),
        other => other.to_owned(),
    }
}

fn hex0x(b: &[u8]) -> String {
    format!("0x{}", hex::encode(b))
}

fn db<T>(_: T) -> StorageError {
    StorageError::Database
}

type BucketRow = (String, String, String, i64, i64, Option<i64>, i64, i64);
const BUCKET_COLUMNS: &str =
    "id, name, icon, is_default, sort_order, archived_at, created_at, updated_at";

fn bucket_view(r: BucketRow) -> BucketView {
    let (id, name, icon, is_default, sort_order, archived_at, created_at, updated_at) = r;
    BucketView {
        id,
        name,
        icon,
        is_default: is_default == 1,
        sort_order: u32::try_from(sort_order).unwrap_or(u32::MAX),
        archived: archived_at.is_some(),
        created_at: created_at as f64,
        updated_at: updated_at as f64,
    }
}

/// A categorised, confirmed, successful transaction with what Rust recorded about its amount.
struct Spent {
    bucket_id: String,
    name: String,
    icon: String,
    archived: bool,
    /// (token, wei) when known.
    amount: Option<(String, u128)>,
}

/// Per (token, bucket) totals, in bucket order of first appearance.
struct Totals {
    rows: Vec<CategoryTotal>,
    successful: u32,
    unknown: u32,
}

fn totals(spent: Vec<Spent>) -> Totals {
    let mut sums: Vec<(String, String, String, bool, String, u128, u32)> = Vec::new();
    let (mut successful, mut unknown) = (0u32, 0u32);
    for s in spent {
        successful = successful.saturating_add(1);
        let Some((token, wei)) = s.amount else {
            unknown = unknown.saturating_add(1);
            continue;
        };
        match sums.iter_mut().find(|r| r.0 == s.bucket_id && r.4 == token) {
            Some(r) => {
                r.5 = r.5.saturating_add(wei);
                r.6 = r.6.saturating_add(1);
            }
            None => sums.push((s.bucket_id, s.name, s.icon, s.archived, token, wei, 1)),
        }
    }
    sums.sort_by(|a, b| a.4.cmp(&b.4).then(b.5.cmp(&a.5)).then(a.1.cmp(&b.1)));
    let rows = sums
        .into_iter()
        .map(
            |(bucket_id, name, icon, archived, token, wei, count)| CategoryTotal {
                bucket_id,
                name,
                icon,
                archived,
                token,
                total_wei: wei.to_string(),
                total: wei_to_eth(wei),
                transaction_count: count,
            },
        )
        .collect();
    Totals {
        rows,
        successful,
        unknown,
    }
}

impl Storage {
    /// Buckets in display order (defaults first). Archived ones only when asked for.
    pub async fn list_buckets(
        &self,
        include_archived: bool,
    ) -> Result<Vec<BucketView>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<BucketRow> = sqlx::query_as(&format!(
            "SELECT {BUCKET_COLUMNS} FROM spending_buckets \
             WHERE ? OR archived_at IS NULL ORDER BY sort_order, created_at, id"
        ))
        .bind(include_archived)
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        Ok(rows.into_iter().map(bucket_view).collect())
    }

    /// A new custom bucket, after the last one. Its name must not match an active bucket's.
    pub async fn create_bucket(
        &self,
        name: &str,
        icon: &str,
        now: i64,
    ) -> Result<BucketView, BucketError> {
        let (name, key) = clean_name(name)?;
        if !valid_icon(icon) {
            return Err(BucketError::Icon);
        }
        let id = format!("c_{}", hex::encode(random::<8>()?));
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let taken: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM spending_buckets WHERE name_key = ? AND archived_at IS NULL",
        )
        .bind(&key)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if taken > 0 {
            return Err(BucketError::Duplicate);
        }
        sqlx::query(
            "INSERT INTO spending_buckets \
             (id, name, name_key, icon, is_default, sort_order, archived_at, created_at, updated_at) \
             VALUES (?, ?, ?, ?, 0, (SELECT coalesce(max(sort_order), 0) + 1 FROM spending_buckets), NULL, ?, ?)",
        )
        .bind(&id)
        .bind(&name)
        .bind(&key)
        .bind(icon)
        .bind(now)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let row: BucketRow = sqlx::query_as(&format!(
            "SELECT {BUCKET_COLUMNS} FROM spending_buckets WHERE id = ?"
        ))
        .bind(&id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(bucket_view(row))
    }

    /// Renames an active custom bucket. The defaults can't be renamed.
    pub async fn rename_bucket(
        &self,
        id: &str,
        name: &str,
        now: i64,
    ) -> Result<BucketView, BucketError> {
        let (name, key) = clean_name(name)?;
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let (is_default, archived) = bucket_state(&mut tx, id).await?;
        if is_default {
            return Err(BucketError::Default);
        }
        if archived {
            return Err(BucketError::Archived);
        }
        let taken: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM spending_buckets WHERE name_key = ? AND archived_at IS NULL AND id <> ?",
        )
        .bind(&key)
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if taken > 0 {
            return Err(BucketError::Duplicate);
        }
        sqlx::query(
            "UPDATE spending_buckets SET name = ?, name_key = ?, updated_at = max(?, created_at) WHERE id = ?",
        )
        .bind(&name)
        .bind(&key)
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let row: BucketRow = sqlx::query_as(&format!(
            "SELECT {BUCKET_COLUMNS} FROM spending_buckets WHERE id = ?"
        ))
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(bucket_view(row))
    }

    /// Archives a custom bucket: it leaves the picker, and the transactions filed under it keep their
    /// label. Archiving an archived bucket changes nothing. The defaults can't be archived.
    pub async fn archive_bucket(&self, id: &str, now: i64) -> Result<BucketView, BucketError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let (is_default, _) = bucket_state(&mut tx, id).await?;
        if is_default {
            return Err(BucketError::Default);
        }
        sqlx::query(
            "UPDATE spending_buckets SET archived_at = max(?, created_at), updated_at = max(?, created_at) \
             WHERE id = ? AND archived_at IS NULL",
        )
        .bind(now)
        .bind(now)
        .bind(id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        let row: BucketRow = sqlx::query_as(&format!(
            "SELECT {BUCKET_COLUMNS} FROM spending_buckets WHERE id = ?"
        ))
        .bind(id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(bucket_view(row))
    }

    /// Files a tracked transaction under an active bucket, replacing any earlier bucket.
    pub async fn assign_transaction_bucket(
        &self,
        chain_id: &str,
        tx_hash: [u8; 32],
        bucket_id: &str,
        now: i64,
    ) -> Result<(), BucketError> {
        self.write_assignment(chain_id, tx_hash, bucket_id, now, false)
            .await
    }

    /// Moves a transaction that already has a bucket to another active bucket.
    pub async fn reassign_transaction_bucket(
        &self,
        chain_id: &str,
        tx_hash: [u8; 32],
        bucket_id: &str,
        now: i64,
    ) -> Result<(), BucketError> {
        self.write_assignment(chain_id, tx_hash, bucket_id, now, true)
            .await
    }

    async fn write_assignment(
        &self,
        chain_id: &str,
        tx_hash: [u8; 32],
        bucket_id: &str,
        now: i64,
        must_exist: bool,
    ) -> Result<(), BucketError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let tracked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM tracked_transactions WHERE chain_id = ? AND tx_hash = ?",
        )
        .bind(chain_id)
        .bind(&tx_hash[..])
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if tracked == 0 {
            return Err(BucketError::Untracked);
        }
        if bucket_state(&mut tx, bucket_id).await?.1 {
            return Err(BucketError::Archived);
        }
        if must_exist {
            let assigned: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM transaction_buckets WHERE chain_id = ? AND tx_hash = ?",
            )
            .bind(chain_id)
            .bind(&tx_hash[..])
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
            if assigned == 0 {
                return Err(BucketError::NotAssigned);
            }
        }
        sqlx::query(
            "INSERT INTO transaction_buckets (chain_id, tx_hash, bucket_id, assigned_at) VALUES (?, ?, ?, ?) \
             ON CONFLICT(chain_id, tx_hash) DO UPDATE SET bucket_id = excluded.bucket_id, assigned_at = excluded.assigned_at",
        )
        .bind(chain_id)
        .bind(&tx_hash[..])
        .bind(bucket_id)
        .bind(now)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(())
    }

    /// Makes a transaction uncategorised again. False if it had no bucket.
    pub async fn remove_transaction_bucket(
        &self,
        chain_id: &str,
        tx_hash: [u8; 32],
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let n = sqlx::query("DELETE FROM transaction_buckets WHERE chain_id = ? AND tx_hash = ?")
            .bind(chain_id)
            .bind(&tx_hash[..])
            .execute(&mut session.db)
            .await
            .map_err(db)?
            .rows_affected();
        Ok(n > 0)
    }

    /// The bucket a transaction is filed under, or None if it is uncategorised.
    pub async fn get_transaction_bucket(
        &self,
        chain_id: &str,
        tx_hash: [u8; 32],
    ) -> Result<Option<String>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query_scalar(
            "SELECT bucket_id FROM transaction_buckets WHERE chain_id = ? AND tx_hash = ?",
        )
        .bind(chain_id)
        .bind(&tx_hash[..])
        .fetch_optional(&mut session.db)
        .await
        .map_err(db)
    }

    /// An account's transactions in one bucket (any status, each with its outcome), newest first.
    pub async fn list_bucket_transactions(
        &self,
        chain_id: &str,
        account: [u8; 20],
        bucket_id: &str,
        range: DateRange,
        page: Page,
    ) -> Result<Vec<BucketTransaction>, BucketError> {
        type Row = (
            String,
            Vec<u8>,
            Vec<u8>,
            String,
            Option<i64>,
            i64,
            String,
            i64,
            Option<Vec<u8>>,
            Option<String>,
            Option<String>,
        );
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        bucket_state(&mut tx, bucket_id).await?;
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT t.chain_id, t.tx_hash, t.account_address, t.status, t.receipt_status, t.created_at, \
                    tb.bucket_id, tb.assigned_at, c.recipient, c.amount, c.asset \
             FROM transaction_buckets tb \
             JOIN tracked_transactions t ON t.chain_id = tb.chain_id AND t.tx_hash = tb.tx_hash \
             LEFT JOIN notification_tx_context c \
                    ON c.chain_id = tb.chain_id AND c.tx_hash = tb.tx_hash AND c.kind = 'send' \
             WHERE tb.chain_id = ? AND t.account_address = ? AND tb.bucket_id = ? \
               AND t.created_at BETWEEN ? AND ? \
             ORDER BY t.created_at DESC, t.tx_hash DESC LIMIT ? OFFSET ?",
        )
        .bind(chain_id)
        .bind(&account[..])
        .bind(bucket_id)
        .bind(range.from)
        .bind(range.to)
        .bind(i64::from(page.limit))
        .bind(i64::from(page.offset))
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(rows
            .into_iter()
            .map(
                |(
                    chain,
                    hash,
                    acct,
                    status,
                    receipt,
                    created,
                    bucket,
                    assigned,
                    to,
                    amount,
                    asset,
                )| {
                    let wei = match (asset.as_deref(), amount.as_deref()) {
                        (Some("ETH"), Some(a)) => eth_to_wei(a),
                        _ => None,
                    };
                    let outcome = outcome(&status, receipt);
                    BucketTransaction {
                        network: network(&chain),
                        chain_id: chain,
                        tx_hash: hex0x(&hash),
                        account: hex0x(&acct),
                        bucket_id: bucket,
                        recipient: to.map(|r| hex0x(&r)),
                        amount: wei.map(wei_to_eth),
                        amount_wei: wei.map(|w| w.to_string()),
                        token: wei.map(|_| "ETH".to_owned()),
                        status,
                        outcome: outcome.to_owned(),
                        counts_as_spending: outcome == "confirmed",
                        created_at: created as f64,
                        assigned_at: assigned as f64,
                    }
                },
            )
            .collect())
    }

    /// How many of an account's transactions (any status) one bucket holds in the range.
    pub async fn get_bucket_transaction_count(
        &self,
        chain_id: &str,
        account: [u8; 20],
        bucket_id: &str,
        range: DateRange,
    ) -> Result<u32, BucketError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        bucket_state(&mut tx, bucket_id).await?;
        let n: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM transaction_buckets tb \
             JOIN tracked_transactions t ON t.chain_id = tb.chain_id AND t.tx_hash = tb.tx_hash \
             WHERE tb.chain_id = ? AND t.account_address = ? AND tb.bucket_id = ? \
               AND t.created_at BETWEEN ? AND ?",
        )
        .bind(chain_id)
        .bind(&account[..])
        .bind(bucket_id)
        .bind(range.from)
        .bind(range.to)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(u32::try_from(n).unwrap_or(u32::MAX))
    }

    /// Totals, transaction counts and active buckets for the dashboard header.
    pub async fn get_bucket_spending_summary(
        &self,
        chain_id: &str,
        account: [u8; 20],
        range: DateRange,
    ) -> Result<SpendingSummary, StorageError> {
        let (spent, active) = self.spent(chain_id, account, range).await?;
        let t = totals(spent);
        let mut per_token: Vec<TokenTotal> = Vec::new();
        for row in &t.rows {
            let wei: u128 = row.total_wei.parse().unwrap_or(0);
            match per_token.iter_mut().find(|p| p.token == row.token) {
                Some(p) => {
                    let sum = p.total_wei.parse::<u128>().unwrap_or(0).saturating_add(wei);
                    p.total_wei = sum.to_string();
                    p.total = wei_to_eth(sum);
                    p.transaction_count = p.transaction_count.saturating_add(row.transaction_count);
                }
                None => per_token.push(TokenTotal {
                    token: row.token.clone(),
                    total_wei: row.total_wei.clone(),
                    total: row.total.clone(),
                    transaction_count: row.transaction_count,
                }),
            }
        }
        let (from_ms, to_ms) = range.echo();
        Ok(SpendingSummary {
            chain_id: chain_id.to_owned(),
            account: hex0x(&account),
            from_ms,
            to_ms,
            totals: per_token,
            successful_transactions: t.successful,
            unknown_amount_transactions: t.unknown,
            active_buckets: active,
        })
    }

    /// Each bucket's confirmed spending per token, highest first within each token. Buckets with no
    /// confirmed spending in the range are left out (the caller has `list_buckets` for those).
    pub async fn get_bucket_spending_by_category(
        &self,
        chain_id: &str,
        account: [u8; 20],
        range: DateRange,
    ) -> Result<Vec<CategoryTotal>, StorageError> {
        let (spent, _) = self.spent(chain_id, account, range).await?;
        Ok(totals(spent).rows)
    }

    /// Each bucket's share of its token's categorised spending. Uncategorised transactions are not in
    /// it. Empty when nothing was spent.
    pub async fn get_bucket_spending_distribution(
        &self,
        chain_id: &str,
        account: [u8; 20],
        range: DateRange,
    ) -> Result<Vec<DistributionSlice>, StorageError> {
        let rows = self
            .get_bucket_spending_by_category(chain_id, account, range)
            .await?;
        let token_total = |token: &str| -> u128 {
            rows.iter()
                .filter(|r| r.token == token)
                .map(|r| r.total_wei.parse::<u128>().unwrap_or(0))
                .fold(0u128, u128::saturating_add)
        };
        Ok(rows
            .iter()
            .map(|r| {
                let bp = share_bp(r.total_wei.parse().unwrap_or(0), token_total(&r.token));
                DistributionSlice {
                    bucket_id: r.bucket_id.clone(),
                    name: r.name.clone(),
                    icon: r.icon.clone(),
                    archived: r.archived,
                    token: r.token.clone(),
                    total_wei: r.total_wei.clone(),
                    total: r.total.clone(),
                    transaction_count: r.transaction_count,
                    percentage_bp: bp,
                    percentage: f64::from(bp) / 100.0,
                }
            })
            .collect())
    }

    /// The categorised, confirmed, successful transactions of an account in a range, and the number of
    /// active buckets.
    async fn spent(
        &self,
        chain_id: &str,
        account: [u8; 20],
        range: DateRange,
    ) -> Result<(Vec<Spent>, u32), StorageError> {
        type Row = (
            String,
            String,
            String,
            Option<i64>,
            Option<String>,
            Option<String>,
        );
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT b.id, b.name, b.icon, b.archived_at, c.amount, c.asset \
             FROM transaction_buckets tb \
             JOIN tracked_transactions t ON t.chain_id = tb.chain_id AND t.tx_hash = tb.tx_hash \
             JOIN spending_buckets b ON b.id = tb.bucket_id \
             LEFT JOIN notification_tx_context c \
                    ON c.chain_id = tb.chain_id AND c.tx_hash = tb.tx_hash AND c.kind = 'send' \
             WHERE tb.chain_id = ? AND t.account_address = ? AND t.created_at BETWEEN ? AND ? \
               AND t.status IN ('included', 'finalized') AND t.receipt_status = 1",
        )
        .bind(chain_id)
        .bind(&account[..])
        .bind(range.from)
        .bind(range.to)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
        let active: i64 =
            sqlx::query_scalar("SELECT count(*) FROM spending_buckets WHERE archived_at IS NULL")
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?;
        tx.commit().await.map_err(db)?;
        let spent = rows
            .into_iter()
            .map(
                |(bucket_id, name, icon, archived_at, amount, asset)| Spent {
                    amount: match (asset, amount.as_deref().and_then(eth_to_wei)) {
                        (Some(token), Some(wei)) if token == "ETH" => Some((token, wei)),
                        _ => None,
                    },
                    bucket_id,
                    name,
                    icon,
                    archived: archived_at.is_some(),
                },
            )
            .collect();
        Ok((spent, u32::try_from(active).unwrap_or(u32::MAX)))
    }
}

/// (is_default, archived) of a bucket, or NotFound.
async fn bucket_state(
    tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    id: &str,
) -> Result<(bool, bool), BucketError> {
    if !valid_bucket_id(id) {
        return Err(BucketError::NotFound);
    }
    let row: Option<(i64, Option<i64>)> =
        sqlx::query_as("SELECT is_default, archived_at FROM spending_buckets WHERE id = ?")
            .bind(id)
            .fetch_optional(&mut **tx)
            .await
            .map_err(db)?;
    let (is_default, archived_at) = row.ok_or(BucketError::NotFound)?;
    Ok((is_default == 1, archived_at.is_some()))
}

#[cfg(test)]
mod tests;
