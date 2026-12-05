// @pipeline payment-links
//! Payment links v2 in the encrypted profile database (schema v15).
//!
//! Requester side: one row per request, each with its own receiving address. A request's status is
//! never stored; [`Storage::payment_request_status`] derives it from the confirmed incoming transfers
//! the notification monitor recorded for that address (which also follows reorgs), so it is the same
//! however often it is asked and a transfer to any other address can't count.
//!
//! Payer side: what this profile did with each request it opened ([`ReplayState`]), and the queue
//! of links the OS delivered ([`Storage::enqueue_payment_link`]): bounded, oldest first, duplicates
//! dropped, nothing ever overwritten.
use alloy_primitives::{Address, U256};
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::Connection;

use super::{Storage, StorageError};
use crate::payment_request::v2::FieldsV2;

pub const SEPOLIA: &str = "eip155:11155111";
/// The most links waiting at once; one more is refused and said, never swapped for an older one.
pub const MAX_PENDING_LINKS: i64 = 20;

/// An incoming transfer row: tx hash, sender, raw amount, block, status.
type TransferRow = (Vec<u8>, Vec<u8>, String, i64, String);
/// A replay row: state, first seen, updated, tx hash.
type ReplayRow = (String, i64, i64, Option<Vec<u8>>);
/// A queue row: id, link, received at, state.
type LinkRow = (i64, String, i64, String);

fn db<T>(_: T) -> StorageError {
    StorageError::Database
}

#[derive(Debug, thiserror::Error)]
pub enum PaymentLinkError {
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error("No payment request with that id.")]
    NotFound,
    #[error("Too many payment links are waiting ({MAX_PENDING_LINKS}). Open or dismiss one first.")]
    QueueFull,
    #[error("That payment request can't go from {from} to {to}.")]
    BadTransition {
        from: &'static str,
        to: &'static str,
    },
}

/// A request this profile made.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredRequest {
    pub fields: FieldsV2,
    pub wallet: String,
    pub address_index: u32,
    pub cancelled_at: Option<i64>,
}

/// Where a request stands, from the chain. `Paid` needs confirmed transfers adding up to the amount.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum RequestStatus {
    /// Nothing received yet and not expired.
    Open,
    /// Something arrived but isn't confirmed yet.
    Confirming,
    /// Confirmed, but less than the amount.
    Partial,
    /// Confirmed transfers add up to at least the amount.
    Paid,
    /// Nothing confirmed and the request ran out.
    Expired,
    Cancelled,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct RequestPayment {
    pub tx_hash: String,
    pub from: String,
    pub amount_wei: String,
    #[specta(type = f64)]
    pub block: u64,
    pub confirmed: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaymentRequestStatus {
    pub request_id: String,
    pub status: RequestStatus,
    pub amount_wei: String,
    /// Confirmed incoming wei to this request's address (reorged transfers excluded).
    pub received_wei: String,
    /// More than the amount arrived.
    pub overpaid: bool,
    pub receiving: String,
    #[specta(type = f64)]
    pub created_at: u64,
    #[specta(type = f64)]
    pub expires_at: u64,
    pub payments: Vec<RequestPayment>,
}

/// What the payer has done with a request, in the order it happens. `Failed` may go back to preparing
/// (a retry); `Confirmed` and `Dismissed` are final. Seeing a request again never moves it backwards.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, serde::Deserialize, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ReplayState {
    Seen,
    Verified,
    PaymentPrepared,
    Submitted,
    Confirmed,
    Expired,
    Failed,
    Dismissed,
}

impl ReplayState {
    pub fn as_str(self) -> &'static str {
        match self {
            ReplayState::Seen => "seen",
            ReplayState::Verified => "verified",
            ReplayState::PaymentPrepared => "payment_prepared",
            ReplayState::Submitted => "submitted",
            ReplayState::Confirmed => "confirmed",
            ReplayState::Expired => "expired",
            ReplayState::Failed => "failed",
            ReplayState::Dismissed => "dismissed",
        }
    }

    fn parse(s: &str) -> Result<Self, StorageError> {
        Ok(match s {
            "seen" => ReplayState::Seen,
            "verified" => ReplayState::Verified,
            "payment_prepared" => ReplayState::PaymentPrepared,
            "submitted" => ReplayState::Submitted,
            "confirmed" => ReplayState::Confirmed,
            "expired" => ReplayState::Expired,
            "failed" => ReplayState::Failed,
            "dismissed" => ReplayState::Dismissed,
            _ => return Err(StorageError::Database),
        })
    }

    fn rank(self) -> u8 {
        match self {
            ReplayState::Seen => 0,
            ReplayState::Verified => 1,
            ReplayState::PaymentPrepared => 2,
            ReplayState::Submitted => 3,
            ReplayState::Failed => 3,
            ReplayState::Expired => 4,
            ReplayState::Confirmed => 5,
            ReplayState::Dismissed => 5,
        }
    }

    /// May a request in `self` move to `next`? Forward only, a failed payment may be retried, and the
    /// final states stay. Moving to the same state is allowed (idempotent).
    pub fn may_become(self, next: ReplayState) -> bool {
        use ReplayState::*;
        match (self, next) {
            (a, b) if a == b => true,
            (Confirmed | Dismissed, _) => false,
            (Failed, PaymentPrepared | Submitted) => true,
            (Submitted, Failed | Confirmed) => true,
            (_, Dismissed) => true,
            (a, b) => b.rank() > a.rank(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReplayRecord {
    pub state: ReplayState,
    #[specta(type = f64)]
    pub first_seen_at: i64,
    #[specta(type = f64)]
    pub updated_at: i64,
    pub tx_hash: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct QueuedLink {
    #[specta(type = f64)]
    pub id: i64,
    pub link: String,
    #[specta(type = f64)]
    pub received_at: i64,
    pub state: String,
}

#[derive(sqlx::FromRow)]
struct RequestRow {
    request_id: Vec<u8>,
    wallet: String,
    requester: Vec<u8>,
    amount_wei: String,
    receiving: Vec<u8>,
    address_index: i64,
    created_at: i64,
    expires_at: i64,
    cancelled_at: Option<i64>,
}

impl RequestRow {
    fn into_stored(self) -> Result<StoredRequest, StorageError> {
        let request_id: [u8; 16] = self.request_id.try_into().map_err(db)?;
        Ok(StoredRequest {
            fields: FieldsV2 {
                request_id,
                requester: Address::try_from(self.requester.as_slice()).map_err(db)?,
                receiving: Address::try_from(self.receiving.as_slice()).map_err(db)?,
                amount_wei: self.amount_wei.parse().map_err(db)?,
                created_at: u64::try_from(self.created_at).map_err(db)?,
                expires_at: u64::try_from(self.expires_at).map_err(db)?,
                payer: None,
            },
            wallet: self.wallet,
            address_index: u32::try_from(self.address_index).map_err(db)?,
            cancelled_at: self.cancelled_at,
        })
    }
}

const REQUEST_COLUMNS: &str = "request_id, wallet, requester, amount_wei, receiving, address_index, created_at, expires_at, cancelled_at";

/// A request's status from its own transfers and the clock (pure, so it is the same however often asked).
pub fn derive_status(
    req: &StoredRequest,
    payments: &[RequestPayment],
    now_secs: u64,
) -> (RequestStatus, U256) {
    let received = payments
        .iter()
        .filter(|p| p.confirmed)
        .filter_map(|p| p.amount_wei.parse::<U256>().ok())
        .fold(U256::ZERO, |a, b| a.saturating_add(b));
    let status = if received >= req.fields.amount_wei {
        RequestStatus::Paid
    } else if !received.is_zero() {
        RequestStatus::Partial
    } else if payments.iter().any(|p| !p.confirmed) {
        RequestStatus::Confirming
    } else if req.cancelled_at.is_some() {
        RequestStatus::Cancelled
    } else if now_secs >= req.fields.expires_at {
        RequestStatus::Expired
    } else {
        RequestStatus::Open
    };
    (status, received)
}

pub fn link_hash(link: &str) -> [u8; 32] {
    Sha256::digest(link.trim().as_bytes()).into()
}

impl Storage {
    /// The next unused receiving-address index for `wallet` (0 for its first request).
    pub async fn next_payment_request_index(&self, wallet: &str) -> Result<u32, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let next: i64 = sqlx::query_scalar(
            "SELECT COALESCE(MAX(address_index) + 1, 0) FROM payment_requests WHERE wallet = ?",
        )
        .bind(wallet)
        .fetch_one(&mut session.db)
        .await
        .map_err(db)?;
        u32::try_from(next).map_err(db)
    }

    /// Saves a signed request. The unique constraints refuse a reused id, address or index.
    pub async fn insert_payment_request(
        &self,
        wallet: &str,
        index: u32,
        fields: &FieldsV2,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT INTO payment_requests (request_id, wallet, requester, chain_id, asset, amount_wei, receiving, \
             address_index, created_at, expires_at) VALUES (?, ?, ?, ?, 'ETH', ?, ?, ?, ?, ?)",
        )
        .bind(&fields.request_id[..])
        .bind(wallet)
        .bind(fields.requester.as_slice())
        .bind(SEPOLIA)
        .bind(fields.amount_wei.to_string())
        .bind(fields.receiving.as_slice())
        .bind(i64::from(index))
        .bind(i64::try_from(fields.created_at).map_err(db)?)
        .bind(i64::try_from(fields.expires_at).map_err(db)?)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(())
    }

    pub async fn payment_request(
        &self,
        request_id: [u8; 16],
    ) -> Result<Option<StoredRequest>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let row: Option<RequestRow> = sqlx::query_as(&format!(
            "SELECT {REQUEST_COLUMNS} FROM payment_requests WHERE request_id = ?"
        ))
        .bind(&request_id[..])
        .fetch_optional(&mut session.db)
        .await
        .map_err(db)?;
        row.map(RequestRow::into_stored).transpose()
    }

    /// Every request, newest first.
    pub async fn payment_requests(&self) -> Result<Vec<StoredRequest>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<RequestRow> = sqlx::query_as(&format!("SELECT {REQUEST_COLUMNS} FROM payment_requests ORDER BY created_at DESC, address_index DESC"))
            .fetch_all(&mut session.db)
            .await
            .map_err(db)?;
        rows.into_iter().map(RequestRow::into_stored).collect()
    }

    /// Cancels an open request (the link stops being shown as payable; money that still arrives is still counted).
    pub async fn cancel_payment_request(
        &self,
        request_id: [u8; 16],
        now_secs: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let r = sqlx::query("UPDATE payment_requests SET cancelled_at = ? WHERE request_id = ? AND cancelled_at IS NULL")
            .bind(now_secs)
            .bind(&request_id[..])
            .execute(&mut session.db)
            .await
            .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    /// A request's status from the monitor's incoming transfers to its own address only.
    pub async fn payment_request_status(
        &self,
        request_id: [u8; 16],
        now_secs: u64,
    ) -> Result<PaymentRequestStatus, PaymentLinkError> {
        let req = self
            .payment_request(request_id)
            .await?
            .ok_or(PaymentLinkError::NotFound)?;
        let payments = {
            let mut guard = self.session.lock().await;
            let session = guard.as_mut().ok_or(StorageError::Locked)?;
            let rows: Vec<TransferRow> = sqlx::query_as(
                "SELECT tx_hash, sender, raw_amount, block_number, status FROM incoming_transfers \
                 WHERE chain_id = ? AND recipient = ? AND asset = 'ETH' AND status IN ('included', 'confirmed') \
                 ORDER BY block_number, tx_hash",
            )
            .bind(SEPOLIA)
            .bind(req.fields.receiving.as_slice())
            .fetch_all(&mut session.db)
            .await
            .map_err(db)?;
            rows.into_iter()
                .map(|(hash, from, amount, block, status)| {
                    Ok(RequestPayment {
                        tx_hash: format!("0x{}", hex::encode(hash)),
                        from: Address::try_from(from.as_slice())
                            .map_err(db)?
                            .to_checksum(None),
                        amount_wei: amount,
                        block: u64::try_from(block).map_err(db)?,
                        confirmed: status == "confirmed",
                    })
                })
                .collect::<Result<Vec<_>, StorageError>>()?
        };
        let (status, received) = derive_status(&req, &payments, now_secs);
        Ok(PaymentRequestStatus {
            request_id: hex::encode(request_id),
            status,
            amount_wei: req.fields.amount_wei.to_string(),
            received_wei: received.to_string(),
            overpaid: received > req.fields.amount_wei,
            receiving: req.fields.receiving.to_checksum(None),
            created_at: req.fields.created_at,
            expires_at: req.fields.expires_at,
            payments,
        })
    }

    pub async fn replay_record(
        &self,
        requester: Address,
        request_id: [u8; 16],
    ) -> Result<Option<ReplayRecord>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let row: Option<ReplayRow> =
            sqlx::query_as("SELECT state, first_seen_at, updated_at, tx_hash FROM payment_replay WHERE requester = ? AND request_id = ?")
                .bind(requester.as_slice())
                .bind(&request_id[..])
                .fetch_optional(&mut session.db)
                .await
                .map_err(db)?;
        row.map(|(state, first_seen_at, updated_at, tx)| {
            Ok(ReplayRecord {
                state: ReplayState::parse(&state)?,
                first_seen_at,
                updated_at,
                tx_hash: tx.map(|h| format!("0x{}", hex::encode(h))),
            })
        })
        .transpose()
    }

    /// Moves a request's payer-side state, in one transaction: refused unless [`ReplayState::may_become`].
    /// Returns the state before (None the first time this profile sees the request).
    pub async fn advance_replay(
        &self,
        requester: Address,
        request_id: [u8; 16],
        next: ReplayState,
        tx_hash: Option<[u8; 32]>,
        now_ms: i64,
    ) -> Result<Option<ReplayRecord>, PaymentLinkError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let before: Option<ReplayRow> =
            sqlx::query_as("SELECT state, first_seen_at, updated_at, tx_hash FROM payment_replay WHERE requester = ? AND request_id = ?")
                .bind(requester.as_slice())
                .bind(&request_id[..])
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?;
        let before = before
            .map(|(state, first_seen_at, updated_at, tx_hash)| {
                Ok::<_, StorageError>(ReplayRecord {
                    state: ReplayState::parse(&state)?,
                    first_seen_at,
                    updated_at,
                    tx_hash: tx_hash.map(|h| format!("0x{}", hex::encode(h))),
                })
            })
            .transpose()?;
        if let Some(b) = before.as_ref().filter(|b| !b.state.may_become(next)) {
            return Err(PaymentLinkError::BadTransition {
                from: b.state.as_str(),
                to: next.as_str(),
            });
        }
        sqlx::query(
            "INSERT INTO payment_replay (requester, request_id, state, first_seen_at, updated_at, tx_hash) VALUES (?, ?, ?, ?, ?, ?) \
             ON CONFLICT(requester, request_id) DO UPDATE SET state = excluded.state, updated_at = excluded.updated_at, \
             tx_hash = COALESCE(excluded.tx_hash, payment_replay.tx_hash)",
        )
        .bind(requester.as_slice())
        .bind(&request_id[..])
        .bind(next.as_str())
        .bind(now_ms)
        .bind(now_ms)
        .bind(tx_hash.as_ref().map(|h| &h[..]))
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(before)
    }

    /// Queues a link the OS delivered. Ok(None) for a duplicate of one already queued (any state);
    /// QueueFull when MAX_PENDING_LINKS are waiting. The caller checks the link's shape first.
    pub async fn enqueue_payment_link(
        &self,
        link: &str,
        now_ms: i64,
    ) -> Result<Option<i64>, PaymentLinkError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let mut tx = session.db.begin().await.map_err(db)?;
        let hash = link_hash(link);
        let known: Option<i64> =
            sqlx::query_scalar("SELECT id FROM incoming_payment_links WHERE link_hash = ?")
                .bind(&hash[..])
                .fetch_optional(&mut *tx)
                .await
                .map_err(db)?;
        if known.is_some() {
            return Ok(None);
        }
        let pending: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM incoming_payment_links WHERE state = 'pending'",
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if pending >= MAX_PENDING_LINKS {
            return Err(PaymentLinkError::QueueFull);
        }
        let id: i64 = sqlx::query_scalar(
            "INSERT INTO incoming_payment_links (link_hash, link, received_at, state, updated_at) VALUES (?, ?, ?, 'pending', ?) RETURNING id",
        )
        .bind(&hash[..])
        .bind(link.trim())
        .bind(now_ms)
        .bind(now_ms)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        tx.commit().await.map_err(db)?;
        Ok(Some(id))
    }

    /// Waiting links, oldest first.
    pub async fn pending_payment_links(&self) -> Result<Vec<QueuedLink>, StorageError> {
        self.payment_links_where("state = 'pending'").await
    }

    pub async fn payment_link(&self, id: i64) -> Result<Option<QueuedLink>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let row: Option<LinkRow> = sqlx::query_as(
            "SELECT id, link, received_at, state FROM incoming_payment_links WHERE id = ?",
        )
        .bind(id)
        .fetch_optional(&mut session.db)
        .await
        .map_err(db)?;
        Ok(row.map(|(id, link, received_at, state)| QueuedLink {
            id,
            link,
            received_at,
            state,
        }))
    }

    async fn payment_links_where(&self, condition: &str) -> Result<Vec<QueuedLink>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<LinkRow> =
            sqlx::query_as(&format!("SELECT id, link, received_at, state FROM incoming_payment_links WHERE {condition} ORDER BY id"))
                .fetch_all(&mut session.db)
                .await
                .map_err(db)?;
        Ok(rows
            .into_iter()
            .map(|(id, link, received_at, state)| QueuedLink {
                id,
                link,
                received_at,
                state,
            })
            .collect())
    }

    /// Marks a waiting link processed or dismissed. Idempotent: true only when it was still pending.
    pub async fn settle_payment_link(
        &self,
        id: i64,
        dismissed: bool,
        now_ms: i64,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let r = sqlx::query("UPDATE incoming_payment_links SET state = ?, updated_at = max(updated_at, ?) WHERE id = ? AND state = 'pending'")
            .bind(if dismissed { "dismissed" } else { "processed" })
            .bind(now_ms)
            .bind(id)
            .execute(&mut session.db)
            .await
            .map_err(db)?;
        Ok(r.rows_affected() == 1)
    }

    /// The oldest waiting link, marked processed in the same step (the app's `take_incoming`).
    pub async fn take_payment_link(&self, now_ms: i64) -> Result<Option<String>, StorageError> {
        let Some(first) = self.pending_payment_links().await?.into_iter().next() else {
            return Ok(None);
        };
        Ok(self
            .settle_payment_link(first.id, false, now_ms)
            .await?
            .then_some(first.link))
    }
}

#[cfg(test)]
mod tests;
