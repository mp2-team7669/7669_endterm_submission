//! `tracked_transactions` (schema v1): monitoring records for transactions this app sends.
//!
//! Integration contract (schema/README.md): the row is written as `pending` with the locally
//! computed hash BEFORE broadcast; a timeout stays an unknown outcome until reconciled. These rows
//! never authorize signing or a retry.
use serde::Serialize;

use super::{Storage, StorageError};

pub const STATUSES: [&str; 6] = [
    "unknown",
    "pending",
    "included",
    "finalized",
    "dropped",
    "replaced",
];

/// One tracked transaction, as the webview sees it (hex strings, decimal strings, ms as f64).
#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct TrackedTransaction {
    pub chain_id: String,
    pub tx_hash: String,
    pub account_address: String,
    pub nonce: String,
    pub status: String,
    pub block_number: Option<String>,
    pub block_hash: Option<String>,
    pub receipt_status: Option<u8>,
    pub created_at: f64,
    pub updated_at: f64,
    /// Who it paid, how much and of what, when the app recorded it (sends it prepared; none for older ones).
    pub recipient: Option<String>,
    pub amount: Option<String>,
    pub asset: Option<String>,
    /// The spending bucket it is filed under, if any.
    pub bucket_id: Option<String>,
}

/// What a confirmed receipt says (only for `included` / `finalized`).
pub struct Inclusion {
    pub block_number: i64,
    pub block_hash: [u8; 32],
    pub receipt_status: u8,
}

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum TxInputError {
    #[error("Chain ID must look like eip155:<number>.")]
    ChainId,
    #[error("Expected a 0x-prefixed {0}-byte hex value.")]
    Hex(usize),
    #[error("Nonce must be a canonical decimal number.")]
    Nonce,
    #[error("Unknown transaction status.")]
    Status,
    #[error(
        "Included or finalized transactions need block number, block hash and receipt status; other statuses must not have them."
    )]
    Inclusion,
}

pub fn chain_id(s: &str) -> Result<&str, TxInputError> {
    let n = s.strip_prefix("eip155:").ok_or(TxInputError::ChainId)?;
    let ok = !n.is_empty()
        && n.len() <= 20
        && !n.starts_with('0')
        && n.bytes().all(|b| b.is_ascii_digit());
    ok.then_some(s).ok_or(TxInputError::ChainId)
}

pub fn hex_bytes<const N: usize>(s: &str) -> Result<[u8; N], TxInputError> {
    let h = s.strip_prefix("0x").ok_or(TxInputError::Hex(N))?;
    let v = hex::decode(h).map_err(|_| TxInputError::Hex(N))?;
    v.try_into().map_err(|_| TxInputError::Hex(N))
}

pub fn nonce(s: &str) -> Result<&str, TxInputError> {
    let ok = (1..=78).contains(&s.len())
        && s.bytes().all(|b| b.is_ascii_digit())
        && (s == "0" || !s.starts_with('0'));
    ok.then_some(s).ok_or(TxInputError::Nonce)
}

pub fn status(s: &str) -> Result<&str, TxInputError> {
    STATUSES
        .contains(&s)
        .then_some(s)
        .ok_or(TxInputError::Status)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn hex0x(b: &[u8]) -> String {
    format!("0x{}", hex::encode(b))
}

type Row = (
    String,
    Vec<u8>,
    Vec<u8>,
    String,
    String,
    Option<i64>,
    Option<Vec<u8>>,
    Option<i64>,
    i64,
    i64,
    Option<Vec<u8>>,
    Option<String>,
    Option<String>,
    Option<String>,
);

impl Storage {
    /// Records a signed, not-yet-broadcast transaction as `pending`. Re-tracking the same hash is a no-op.
    pub async fn track_transaction(
        &self,
        chain_id: &str,
        tx_hash: [u8; 32],
        account: [u8; 20],
        nonce: &str,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let now = now_ms();
        sqlx::query(
            "INSERT INTO tracked_transactions \
             (chain_id, tx_hash, account_address, nonce, status, created_at, updated_at) \
             VALUES (?, ?, ?, ?, 'pending', ?, ?) \
             ON CONFLICT(chain_id, tx_hash) DO NOTHING",
        )
        .bind(chain_id)
        .bind(&tx_hash[..])
        .bind(&account[..])
        .bind(nonce)
        .bind(now)
        .bind(now)
        .execute(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(())
    }

    /// Sets a tracked transaction's status. Returns false if it isn't tracked.
    pub async fn update_tracked_transaction(
        &self,
        chain_id: &str,
        tx_hash: [u8; 32],
        status: &str,
        inclusion: Option<Inclusion>,
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let (block_number, block_hash, receipt) = match &inclusion {
            Some(i) => (
                Some(i.block_number),
                Some(i.block_hash.to_vec()),
                Some(i.receipt_status as i64),
            ),
            None => (None, None, None),
        };
        let r = sqlx::query(
            "UPDATE tracked_transactions SET status = ?, block_number = ?, block_hash = ?, \
             receipt_status = ?, updated_at = max(?, created_at) WHERE chain_id = ? AND tx_hash = ?",
        )
        .bind(status)
        .bind(block_number)
        .bind(block_hash)
        .bind(receipt)
        .bind(now_ms())
        .bind(chain_id)
        .bind(&tx_hash[..])
        .execute(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(r.rows_affected() == 1)
    }

    /// An account's tracked transactions on one chain, newest first.
    pub async fn list_tracked_transactions(
        &self,
        chain_id: &str,
        account: [u8; 20],
    ) -> Result<Vec<TrackedTransaction>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT t.chain_id, t.tx_hash, t.account_address, t.nonce, t.status, t.block_number, t.block_hash, \
             t.receipt_status, t.created_at, t.updated_at, c.recipient, c.amount, c.asset, b.bucket_id \
             FROM tracked_transactions t \
             LEFT JOIN notification_tx_context c ON c.chain_id = t.chain_id AND c.tx_hash = t.tx_hash \
             LEFT JOIN transaction_buckets b ON b.chain_id = t.chain_id AND b.tx_hash = t.tx_hash \
             WHERE t.chain_id = ? AND t.account_address = ? ORDER BY t.created_at DESC, t.nonce DESC LIMIT 200",
        )
        .bind(chain_id)
        .bind(&account[..])
        .fetch_all(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(rows
            .into_iter()
            .map(
                |(c, h, a, n, s, bn, bh, rs, ca, ua, rcp, amt, ast, bkt)| TrackedTransaction {
                    chain_id: c,
                    tx_hash: hex0x(&h),
                    account_address: hex0x(&a),
                    nonce: n,
                    status: s,
                    block_number: bn.map(|b| b.to_string()),
                    block_hash: bh.map(|b| hex0x(&b)),
                    receipt_status: rs.map(|r| r as u8),
                    created_at: ca as f64,
                    updated_at: ua as f64,
                    recipient: rcp.map(|r| hex0x(&r)),
                    amount: amt,
                    asset: ast,
                    bucket_id: bkt,
                },
            )
            .collect())
    }

    pub(crate) async fn tracks_transaction(
        &self,
        chain_id: &str,
        account: [u8; 20],
        hash: [u8; 32],
    ) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let found: i64 = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM tracked_transactions WHERE chain_id = ? AND account_address = ? AND tx_hash = ?)",
        )
        .bind(chain_id)
        .bind(&account[..])
        .bind(&hash[..])
        .fetch_one(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(found != 0)
    }

    /// Count and newest timestamp (Unix ms) of non-dropped tracked sends involving `counterparty`.
    pub async fn counterparty_history(
        &self,
        chain_id: &str,
        counterparty: [u8; 20],
    ) -> Result<(u32, Option<i64>), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let (count, latest): (i64, Option<i64>) = sqlx::query_as(
            "SELECT COUNT(*), MAX(t.created_at) \
             FROM tracked_transactions t \
             INNER JOIN notification_tx_context c \
               ON t.chain_id = c.chain_id AND t.tx_hash = c.tx_hash \
             WHERE t.chain_id = ? AND c.recipient = ? AND t.status <> 'dropped'",
        )
        .bind(chain_id)
        .bind(&counterparty[..])
        .fetch_one(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok((u32::try_from(count).unwrap_or(u32::MAX), latest))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeroize::Zeroizing;

    const HASH: &str = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const BLOCK: &str = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const ACCOUNT: &str = "0x00000000000000000000000000000000000000aa";
    const SEPOLIA: &str = "eip155:11155111";

    #[test]
    fn validates_inputs_like_the_schema() {
        assert_eq!(chain_id(SEPOLIA), Ok(SEPOLIA));
        for bad in ["11155111", "eip155:", "eip155:0", "eip155:01", "eip155:1x"] {
            assert_eq!(chain_id(bad), Err(TxInputError::ChainId), "{bad}");
        }
        assert!(hex_bytes::<20>(ACCOUNT).is_ok());
        assert_eq!(hex_bytes::<20>(&ACCOUNT[2..]), Err(TxInputError::Hex(20)));
        assert_eq!(hex_bytes::<32>(ACCOUNT), Err(TxInputError::Hex(32)));
        assert_eq!(nonce("0"), Ok("0"));
        assert_eq!(nonce("42"), Ok("42"));
        for bad in ["", "042", "-1", "1.5"] {
            assert_eq!(nonce(bad), Err(TxInputError::Nonce), "{bad}");
        }
        assert_eq!(status("pending"), Ok("pending"));
        assert_eq!(status("success"), Err(TxInputError::Status));
    }

    #[test]
    fn tracks_pending_then_records_inclusion() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            let hash = hex_bytes::<32>(HASH).unwrap();
            let account = hex_bytes::<20>(ACCOUNT).unwrap();

            // Locked storage refuses, so nothing can be broadcast untracked
            assert!(matches!(
                storage.track_transaction(SEPOLIA, hash, account, "7").await,
                Err(StorageError::Locked)
            ));

            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();
            storage
                .track_transaction(SEPOLIA, hash, account, "7")
                .await
                .unwrap();
            storage
                .track_transaction(SEPOLIA, hash, account, "7")
                .await
                .unwrap(); // idempotent
            assert!(
                storage
                    .tracks_transaction(SEPOLIA, account, hash)
                    .await
                    .unwrap()
            );
            assert!(
                !storage
                    .tracks_transaction(SEPOLIA, [0; 20], hash)
                    .await
                    .unwrap()
            );
            assert!(
                !storage
                    .tracks_transaction("eip155:1", account, hash)
                    .await
                    .unwrap()
            );

            let rows = storage
                .list_tracked_transactions(SEPOLIA, account)
                .await
                .unwrap();
            assert_eq!(rows.len(), 1);
            assert_eq!(
                (
                    rows[0].tx_hash.as_str(),
                    rows[0].status.as_str(),
                    rows[0].nonce.as_str()
                ),
                (HASH, "pending", "7")
            );
            assert_eq!(rows[0].account_address, ACCOUNT);
            assert_eq!(rows[0].block_number, None);

            let inclusion = Inclusion {
                block_number: 9_000_000,
                block_hash: hex_bytes::<32>(BLOCK).unwrap(),
                receipt_status: 1,
            };
            assert!(
                storage
                    .update_tracked_transaction(SEPOLIA, hash, "included", Some(inclusion))
                    .await
                    .unwrap()
            );
            let row = &storage
                .list_tracked_transactions(SEPOLIA, account)
                .await
                .unwrap()[0];
            assert_eq!(row.status, "included");
            assert_eq!(row.block_number.as_deref(), Some("9000000"));
            assert_eq!(row.block_hash.as_deref(), Some(BLOCK));
            assert_eq!(row.receipt_status, Some(1));

            // The schema itself rejects "included" without a receipt
            assert!(
                storage
                    .update_tracked_transaction(SEPOLIA, hash, "included", None)
                    .await
                    .is_err()
            );
            // Unknown hash: nothing updated
            let other = hex_bytes::<32>(BLOCK).unwrap();
            assert!(
                !storage
                    .update_tracked_transaction(SEPOLIA, other, "unknown", None)
                    .await
                    .unwrap()
            );
            // Other chain / other account see nothing
            assert!(
                storage
                    .list_tracked_transactions("eip155:1", account)
                    .await
                    .unwrap()
                    .is_empty()
            );
            storage.lock().await.unwrap();
        });
    }
}
