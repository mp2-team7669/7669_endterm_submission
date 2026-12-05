// @pipeline gift-links
//! `gifts` (the allocation ledger), `gift_attempts`, `gift_recovery` (schema v18) and `claimed_gifts` (v12)
//! (research/scopes/25-gift-links.md, goal 261202-gift-reliability). Never a key, a code or a link: the sender's key
//! is derived again from the wallet's root when needed.
//!
//! A `gifts` row is written when an index is reserved, before its key is derived, and never deleted. Its status only
//! moves forward ([`GiftStatus::may_follow`], enforced in the UPDATE itself), so no caller can downgrade a confirmed
//! outcome. Attempts are moved only by reconciliation against the chain (commands/gift/lifecycle.rs).
use alloy_primitives::Address;
use serde::Serialize;

use super::{Storage, StorageError};

/// How long before PAWS reminds the sender that a gift is unclaimed (the chain doesn't enforce it).
pub const GIFT_EXPIRY_MS: i64 = 7 * 24 * 3600 * 1000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GiftStatus {
    Reserved,
    FundingPending,
    Funded,
    FundingFailed,
    BroadcastUnknown,
    Claimed,
    TakenBack,
    Unknown,
}

impl GiftStatus {
    pub fn as_str(self) -> &'static str {
        match self {
            GiftStatus::Reserved => "reserved",
            GiftStatus::FundingPending => "funding_pending",
            GiftStatus::Funded => "funded",
            GiftStatus::FundingFailed => "funding_failed",
            GiftStatus::BroadcastUnknown => "broadcast_unknown",
            GiftStatus::Claimed => "claimed",
            GiftStatus::TakenBack => "taken_back",
            GiftStatus::Unknown => "unknown",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "reserved" => GiftStatus::Reserved,
            "funding_pending" => GiftStatus::FundingPending,
            "funded" => GiftStatus::Funded,
            "funding_failed" => GiftStatus::FundingFailed,
            "broadcast_unknown" => GiftStatus::BroadcastUnknown,
            "claimed" => GiftStatus::Claimed,
            "taken_back" => GiftStatus::TakenBack,
            "unknown" => GiftStatus::Unknown,
            _ => return None,
        })
    }

    /// A settled outcome: nothing moves it again.
    pub fn is_final(self) -> bool {
        matches!(
            self,
            GiftStatus::FundingFailed | GiftStatus::Claimed | GiftStatus::TakenBack
        )
    }

    /// The statuses a row may move to this status from (forward only; a status never "moves" to itself).
    fn predecessors(self) -> &'static [GiftStatus] {
        use GiftStatus::*;
        match self {
            Reserved => &[],
            FundingPending => &[Reserved],
            Funded | FundingFailed | BroadcastUnknown => {
                &[Reserved, FundingPending, BroadcastUnknown]
            }
            Unknown => &[Reserved, FundingPending, BroadcastUnknown, Funded],
            Claimed | TakenBack => &[Reserved, FundingPending, BroadcastUnknown, Funded, Unknown],
        }
    }

    /// True when a row at `from` may move to `self`.
    pub fn may_follow(self, from: GiftStatus) -> bool {
        self.predecessors().contains(&from)
    }
}

/// A gift attempt's kind (`gift_attempts.kind`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptKind {
    Fund,
    Claim,
    TakeBack,
}

impl AttemptKind {
    fn as_str(self) -> &'static str {
        match self {
            AttemptKind::Fund => "fund",
            AttemptKind::Claim => "claim",
            AttemptKind::TakeBack => "take_back",
        }
    }
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "fund" => AttemptKind::Fund,
            "claim" => AttemptKind::Claim,
            "take_back" => AttemptKind::TakeBack,
            _ => return None,
        })
    }
}

/// Where an attempt stands on chain. `Unknown` is never proof of failure (a transaction the chain doesn't know).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AttemptState {
    Pending,
    Confirmed,
    Failed,
    Unknown,
}

impl AttemptState {
    pub fn as_str(self) -> &'static str {
        match self {
            AttemptState::Pending => "pending",
            AttemptState::Confirmed => "confirmed",
            AttemptState::Failed => "failed",
            AttemptState::Unknown => "unknown",
        }
    }
    fn parse(s: &str) -> Option<Self> {
        Some(match s {
            "pending" => AttemptState::Pending,
            "confirmed" => AttemptState::Confirmed,
            "failed" => AttemptState::Failed,
            "unknown" => AttemptState::Unknown,
            _ => return None,
        })
    }
    /// Confirmed and failed are settled: reconciliation never moves them again.
    pub fn is_final(self) -> bool {
        matches!(self, AttemptState::Confirmed | AttemptState::Failed)
    }
}

/// One attempt, as reconciliation sees it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Attempt {
    pub kind: AttemptKind,
    pub tx_hash: [u8; 32],
    pub from: Option<Address>,
    pub nonce: Option<u64>,
    pub to: Option<Address>,
    pub amount_wei: Option<String>,
    pub protected: Option<bool>,
    pub state: AttemptState,
}

pub struct NewAttempt<'a> {
    pub wallet: &'a str,
    pub gift_address: Address,
    pub kind: AttemptKind,
    pub tx_hash: [u8; 32],
    pub from: Option<Address>,
    pub nonce: Option<u64>,
    pub to: Option<Address>,
    pub amount_wei: Option<String>,
    pub protected: Option<bool>,
    pub state: AttemptState,
    pub now_ms: i64,
}

/// A gift row written the way pre-v18 code did (status `funded`): for tests of upgraded data and of the paths that
/// read rows. Production code reserves (`gift_reserve`) and then marks funding (`gift_mark_funding`).
#[cfg(test)]
pub struct NewGift {
    pub wallet: String,
    pub index: u32,
    pub address: [u8; 20],
    pub amount_wei: String,
    pub protected: bool,
    pub fund_tx_hash: Option<[u8; 32]>,
    pub now_ms: i64,
}

pub struct NewClaimedGift {
    pub wallet: String,
    pub gift_address: [u8; 20],
    pub to_address: [u8; 20],
    pub amount_wei: String,
    pub protected: bool,
    pub claim_tx_hash: [u8; 32],
    pub claimed_at: i64,
}

/// One claimed gift, as the webview sees it (ms as f64).
#[derive(Debug, Serialize, specta::Type, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ClaimedGiftView {
    pub address: String,
    pub to_address: String,
    pub amount_wei: String,
    pub protected: bool,
    pub claim_tx_hash: String,
    pub claimed_at: f64,
}

#[derive(sqlx::FromRow)]
struct ClaimedRow {
    gift_address: Vec<u8>,
    to_address: Vec<u8>,
    amount_wei: String,
    protected: i64,
    claim_tx_hash: Vec<u8>,
    claimed_at: i64,
}

/// One gift, as the webview sees it (ms as f64). `amountWei`, `protected`, `fundTxHash` and `expiresAt` are null when
/// unknown (a reserved index, or a gift rebuilt by restore recovery).
#[derive(Debug, Serialize, specta::Type, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct GiftView {
    pub index: u32,
    pub address: String,
    pub amount_wei: Option<String>,
    pub protected: Option<bool>,
    pub fund_tx_hash: Option<String>,
    pub status: String,
    pub created_at: f64,
    pub expires_at: Option<f64>,
    /// True when restore recovery rebuilt the gift from the chain (its history before the restore is unknown).
    pub recovered: bool,
}

#[derive(sqlx::FromRow)]
struct Row {
    gift_index: i64,
    address: Vec<u8>,
    amount_wei: Option<String>,
    protected: Option<i64>,
    fund_tx_hash: Option<Vec<u8>>,
    status: String,
    created_at: i64,
    expires_at: Option<i64>,
    recovered: i64,
}

#[derive(sqlx::FromRow)]
struct AttemptRow {
    kind: String,
    tx_hash: Vec<u8>,
    from_address: Option<Vec<u8>>,
    nonce: Option<String>,
    to_address: Option<Vec<u8>>,
    amount_wei: Option<String>,
    protected: Option<i64>,
    state: String,
}

fn db(_: sqlx::Error) -> StorageError {
    StorageError::Database
}

fn address_of(bytes: Option<Vec<u8>>) -> Result<Option<Address>, StorageError> {
    bytes
        .map(|b| {
            let a: [u8; 20] = b.try_into().map_err(|_| StorageError::Database)?;
            Ok(Address::from(a))
        })
        .transpose()
}

impl Row {
    fn view(self) -> Result<GiftView, StorageError> {
        let address: [u8; 20] = self
            .address
            .try_into()
            .map_err(|_| StorageError::Database)?;
        Ok(GiftView {
            index: u32::try_from(self.gift_index).map_err(|_| StorageError::Database)?,
            address: Address::from(address).to_checksum(None),
            amount_wei: self.amount_wei,
            protected: self.protected.map(|p| p == 1),
            fund_tx_hash: self.fund_tx_hash.map(|h| format!("0x{}", hex::encode(h))),
            status: self.status,
            created_at: self.created_at as f64,
            expires_at: self.expires_at.map(|e| e as f64),
            recovered: self.recovered == 1,
        })
    }
}

const ROW_COLUMNS: &str = "gift_index, address, amount_wei, protected, fund_tx_hash, status, created_at, expires_at, recovered";

impl Storage {
    // ---- the allocation ledger ---------------------------------------------------------------------

    /// What schema v18 makes of a pre-v18 `funded` row with a funding hash: `broadcast_unknown`, with a `fund` attempt
    /// that knows only the hash. For tests of reconciling upgraded data.
    #[cfg(test)]
    pub async fn gift_insert_upgraded(
        &self,
        wallet: &str,
        index: u32,
        address: Address,
        fund_tx_hash: [u8; 32],
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT INTO gifts (wallet, gift_index, address, amount_wei, protected, fund_tx_hash, status, created_at, \
             expires_at) VALUES (?, ?, ?, '1000', 0, ?, 'broadcast_unknown', 1000, 2000)",
        )
        .bind(wallet)
        .bind(i64::from(index))
        .bind(&address.0.0[..])
        .bind(&fund_tx_hash[..])
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        sqlx::query(
            "INSERT INTO gift_attempts (wallet, gift_address, kind, tx_hash, amount_wei, state, created_at, updated_at) \
             VALUES (?, ?, 'fund', ?, '1000', 'unknown', 1000, 1000)",
        )
        .bind(wallet)
        .bind(&address.0.0[..])
        .bind(&fund_tx_hash[..])
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    #[cfg(test)]
    pub async fn gift_insert(&self, gift: &NewGift) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT INTO gifts (wallet, gift_index, address, amount_wei, protected, fund_tx_hash, \
             status, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, 'funded', ?, ?)",
        )
        .bind(&gift.wallet)
        .bind(i64::from(gift.index))
        .bind(&gift.address[..])
        .bind(&gift.amount_wei)
        .bind(i64::from(gift.protected))
        .bind(gift.fund_tx_hash.as_ref().map(|h| h.to_vec()))
        .bind(gift.now_ms)
        .bind(gift.now_ms + GIFT_EXPIRY_MS)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// The lowest index `wallet`'s ledger allows next: one past its highest row of any status (0 with no rows).
    pub async fn gift_ledger_next(&self, wallet: &str) -> Result<u32, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let max: Option<i64> =
            sqlx::query_scalar("SELECT max(gift_index) FROM gifts WHERE wallet = ?")
                .bind(wallet)
                .fetch_one(&mut session.db)
                .await
                .map_err(db)?;
        match max {
            None => Ok(0),
            Some(m) => u32::try_from(m + 1).map_err(|_| StorageError::Database),
        }
    }

    /// True when `address` is any wallet's gift in this profile (two wallet names can share a seed).
    pub async fn gift_address_known(&self, address: Address) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM gifts WHERE address = ?")
            .bind(&address.0.0[..])
            .fetch_one(&mut session.db)
            .await
            .map_err(db)?;
        Ok(count > 0)
    }

    /// Reserves gift `index` at `address` for `wallet` (status `reserved`), in one statement under the session lock:
    /// a second reservation of the same index or address fails. The row is never deleted afterwards.
    pub async fn gift_reserve(
        &self,
        wallet: &str,
        index: u32,
        address: Address,
        now_ms: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT INTO gifts (wallet, gift_index, address, status, created_at) VALUES (?, ?, ?, 'reserved', ?)",
        )
        .bind(wallet)
        .bind(i64::from(index))
        .bind(&address.0.0[..])
        .bind(now_ms)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// A reserved gift's funding was signed: `funding_pending`, with what it sends and whether it has a code.
    pub async fn gift_mark_funding(
        &self,
        wallet: &str,
        index: u32,
        amount_wei: &str,
        protected: bool,
        fund_tx_hash: [u8; 32],
        now_ms: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let done = sqlx::query(
            "UPDATE gifts SET status = 'funding_pending', amount_wei = ?, protected = ?, fund_tx_hash = ?, \
             expires_at = ? WHERE wallet = ? AND gift_index = ? AND status = 'reserved'",
        )
        .bind(amount_wei)
        .bind(i64::from(protected))
        .bind(&fund_tx_hash[..])
        .bind(now_ms + GIFT_EXPIRY_MS)
        .bind(wallet)
        .bind(i64::from(index))
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        if done.rows_affected() == 1 {
            Ok(())
        } else {
            Err(StorageError::Database)
        }
    }

    /// A gift rebuilt by restore recovery: inserted only when neither its index nor its address is known yet, so
    /// recovery never duplicates a row or overwrites what the ledger already says. True when a row was added.
    pub async fn gift_recovered_insert(
        &self,
        wallet: &str,
        index: u32,
        address: Address,
        status: GiftStatus,
        amount_wei: Option<&str>,
        now_ms: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let done = sqlx::query(
            "INSERT OR IGNORE INTO gifts (wallet, gift_index, address, amount_wei, status, created_at, recovered) \
             VALUES (?, ?, ?, ?, ?, ?, 1)",
        )
        .bind(wallet)
        .bind(i64::from(index))
        .bind(&address.0.0[..])
        .bind(amount_wei)
        .bind(status.as_str())
        .bind(now_ms)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(done.rows_affected() == 1)
    }

    /// The wallet's gifts, newest first.
    pub async fn gifts_list(&self, wallet: &str) -> Result<Vec<GiftView>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<Row> = sqlx::query_as(&format!(
            "SELECT {ROW_COLUMNS} FROM gifts WHERE wallet = ? ORDER BY gift_index DESC"
        ))
        .bind(wallet)
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        rows.into_iter().map(Row::view).collect()
    }

    /// The gift index and status when `address` is a gift funded by `wallet`.
    pub async fn gift_by_address(
        &self,
        wallet: &str,
        address: [u8; 20],
    ) -> Result<Option<(u32, String)>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let row: Option<(i64, String)> = sqlx::query_as(
            "SELECT gift_index, status FROM gifts WHERE wallet = ? AND address = ? LIMIT 1",
        )
        .bind(wallet)
        .bind(&address[..])
        .fetch_optional(&mut session.db)
        .await
        .map_err(db)?;
        match row {
            Some((index, status)) => {
                let index = u32::try_from(index).map_err(|_| StorageError::Database)?;
                Ok(Some((index, status)))
            }
            None => Ok(None),
        }
    }

    /// True when `address` is a gift recorded as funded by `wallet`.
    pub async fn wallet_owns_gift(
        &self,
        wallet: &str,
        address: [u8; 20],
    ) -> Result<bool, StorageError> {
        Ok(self.gift_by_address(wallet, address).await?.is_some())
    }

    /// True when `wallet` has already claimed the gift at `gift_address` (a confirmed claim).
    pub async fn wallet_claimed_gift(
        &self,
        wallet: &str,
        gift_address: [u8; 20],
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let count: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM claimed_gifts WHERE wallet = ? AND gift_address = ?",
        )
        .bind(wallet)
        .bind(&gift_address[..])
        .fetch_one(&mut session.db)
        .await
        .map_err(db)?;
        Ok(count > 0)
    }

    /// Moves gift `index` to `status` when that is a step forward from where it is ([`GiftStatus::may_follow`]).
    /// False when the wallet has no such gift or the move isn't allowed (it never downgrades a settled outcome).
    pub async fn gift_set_status(
        &self,
        wallet: &str,
        index: u32,
        status: GiftStatus,
    ) -> Result<bool, StorageError> {
        let from: Vec<&str> = status.predecessors().iter().map(|s| s.as_str()).collect();
        if from.is_empty() {
            return Ok(false);
        }
        let placeholders = vec!["?"; from.len()].join(", ");
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let sql = format!(
            "UPDATE gifts SET status = ? WHERE wallet = ? AND gift_index = ? AND status IN ({placeholders})"
        );
        let mut q = sqlx::query(&sql)
            .bind(status.as_str())
            .bind(wallet)
            .bind(i64::from(index));
        for f in from {
            q = q.bind(f);
        }
        let done = q.execute(&mut session.db).await.map_err(db)?;
        Ok(done.rows_affected() == 1)
    }

    // ---- attempts ------------------------------------------------------------------------------------

    /// Records an attempt before its signed bytes leave Rust. The same signed bytes sent again (a retry of a sweep the
    /// chain lost, at the same nonce and fees) are the same attempt: it goes back to `pending`, unless already settled.
    pub async fn gift_attempt_insert(&self, a: &NewAttempt<'_>) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT INTO gift_attempts (wallet, gift_address, kind, tx_hash, from_address, nonce, to_address, \
             amount_wei, protected, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT (tx_hash) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at \
             WHERE gift_attempts.state IN ('pending', 'unknown')",
        )
        .bind(a.wallet)
        .bind(&a.gift_address.0.0[..])
        .bind(a.kind.as_str())
        .bind(&a.tx_hash[..])
        .bind(a.from.map(|f| f.0.0.to_vec()))
        .bind(a.nonce.map(|n| n.to_string()))
        .bind(a.to.map(|t| t.0.0.to_vec()))
        .bind(a.amount_wei.as_deref())
        .bind(a.protected.map(i64::from))
        .bind(a.state.as_str())
        .bind(a.now_ms)
        .bind(a.now_ms)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// The attempts on one gift account in `wallet`, oldest first.
    pub async fn gift_attempts(
        &self,
        wallet: &str,
        gift_address: Address,
    ) -> Result<Vec<Attempt>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<AttemptRow> = sqlx::query_as(
            "SELECT kind, tx_hash, from_address, nonce, to_address, amount_wei, protected, state FROM gift_attempts \
             WHERE wallet = ? AND gift_address = ? ORDER BY id",
        )
        .bind(wallet)
        .bind(&gift_address.0.0[..])
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        rows.into_iter()
            .map(|r| {
                Ok(Attempt {
                    kind: AttemptKind::parse(&r.kind).ok_or(StorageError::Database)?,
                    tx_hash: r.tx_hash.try_into().map_err(|_| StorageError::Database)?,
                    from: address_of(r.from_address)?,
                    nonce: r
                        .nonce
                        .map(|n| n.parse::<u64>().map_err(|_| StorageError::Database))
                        .transpose()?,
                    to: address_of(r.to_address)?,
                    amount_wei: r.amount_wei,
                    protected: r.protected.map(|p| p == 1),
                    state: AttemptState::parse(&r.state).ok_or(StorageError::Database)?,
                })
            })
            .collect()
    }

    /// The gift accounts in `wallet` with an attempt not settled yet (pending or unknown).
    pub async fn gift_open_attempt_accounts(
        &self,
        wallet: &str,
        kind: AttemptKind,
    ) -> Result<Vec<Address>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<Vec<u8>> = sqlx::query_scalar(
            "SELECT DISTINCT gift_address FROM gift_attempts WHERE wallet = ? AND kind = ? \
             AND state IN ('pending', 'unknown')",
        )
        .bind(wallet)
        .bind(kind.as_str())
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        rows.into_iter()
            .map(|b| {
                let a: [u8; 20] = b.try_into().map_err(|_| StorageError::Database)?;
                Ok(Address::from(a))
            })
            .collect()
    }

    /// Moves an attempt to `state`; a settled attempt (confirmed or failed) is never moved again. Fills a legacy
    /// funding's sender and nonce once known.
    pub async fn gift_attempt_update(
        &self,
        tx_hash: [u8; 32],
        state: AttemptState,
        facts: Option<(Address, u64)>,
        now_ms: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let done = sqlx::query(
            "UPDATE gift_attempts SET state = ?, updated_at = max(updated_at, ?), \
             from_address = coalesce(from_address, ?), nonce = coalesce(nonce, ?) \
             WHERE tx_hash = ? AND state IN ('pending', 'unknown')",
        )
        .bind(state.as_str())
        .bind(now_ms)
        .bind(facts.map(|(f, _)| f.0.0.to_vec()))
        .bind(facts.map(|(_, n)| n.to_string()))
        .bind(&tx_hash[..])
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(done.rows_affected() == 1)
    }

    // ---- restore recovery ------------------------------------------------------------------------------

    /// Where new gifts of `wallet` (with first account `main`) may start, once its restore recovery ran; None while
    /// it is pending (creating a gift is then refused).
    pub async fn gift_recovery_high_water(
        &self,
        wallet: &str,
        main: Address,
    ) -> Result<Option<u32>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let high: Option<i64> = sqlx::query_scalar(
            "SELECT high_water FROM gift_recovery WHERE wallet = ? AND main_address = ?",
        )
        .bind(wallet)
        .bind(&main.0.0[..])
        .fetch_optional(&mut session.db)
        .await
        .map_err(db)?;
        high.map(|h| u32::try_from(h).map_err(|_| StorageError::Database))
            .transpose()
    }

    /// Records a finished recovery scan. A later scan only ever raises the high-water mark.
    pub async fn gift_recovery_done(
        &self,
        wallet: &str,
        main: Address,
        high_water: u32,
        now_ms: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT INTO gift_recovery (wallet, main_address, high_water, scanned_at) VALUES (?, ?, ?, ?) \
             ON CONFLICT (wallet, main_address) DO UPDATE SET \
             high_water = max(high_water, excluded.high_water), scanned_at = excluded.scanned_at",
        )
        .bind(wallet)
        .bind(&main.0.0[..])
        .bind(i64::from(high_water))
        .bind(now_ms)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    // ---- claimed gifts (the recipient's side) -----------------------------------------------------------

    pub async fn claimed_gift_insert(&self, gift: &NewClaimedGift) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT OR IGNORE INTO claimed_gifts (wallet, gift_address, to_address, amount_wei, \
             protected, claim_tx_hash, claimed_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&gift.wallet)
        .bind(&gift.gift_address[..])
        .bind(&gift.to_address[..])
        .bind(&gift.amount_wei)
        .bind(i64::from(gift.protected))
        .bind(&gift.claim_tx_hash[..])
        .bind(gift.claimed_at)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    /// Gifts claimed by `wallet`, newest first.
    pub async fn claimed_gifts_list(
        &self,
        wallet: &str,
    ) -> Result<Vec<ClaimedGiftView>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<ClaimedRow> = sqlx::query_as(
            "SELECT gift_address, to_address, amount_wei, protected, claim_tx_hash, claimed_at \
             FROM claimed_gifts WHERE wallet = ? ORDER BY claimed_at DESC",
        )
        .bind(wallet)
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        rows.into_iter()
            .map(|r| {
                let addr: [u8; 20] = r
                    .gift_address
                    .try_into()
                    .map_err(|_| StorageError::Database)?;
                let to: [u8; 20] = r
                    .to_address
                    .try_into()
                    .map_err(|_| StorageError::Database)?;
                let hash: [u8; 32] = r
                    .claim_tx_hash
                    .try_into()
                    .map_err(|_| StorageError::Database)?;
                Ok(ClaimedGiftView {
                    address: Address::from(addr).to_checksum(None),
                    to_address: Address::from(to).to_checksum(None),
                    amount_wei: r.amount_wei,
                    protected: r.protected == 1,
                    claim_tx_hash: format!("0x{}", hex::encode(hash)),
                    claimed_at: r.claimed_at as f64,
                })
            })
            .collect()
    }
}
