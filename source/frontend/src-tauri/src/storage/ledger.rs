// @pipeline sign
//! `ledger` (schema v16, research/scopes/29-ledger-plan.md): the wallet core's append-only record
//! of reviews, signatures, refusals and setting changes. Chain, MAC and verification are in
//! signing/ledger.rs. Bodies hold public facts and refs only: never a PIN, key, phrase or chat text.
use alloy_signer_local::PrivateKeySigner;
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::{Row, SqliteConnection};

use super::{Storage, StorageError};
use crate::error::AppError;
use crate::signing::ledger::{self, Entry, Kind, Report};

/// The ledger as exported: every entry, and what verifying it found.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Export {
    pub entries: Vec<ExportEntry>,
    pub verify: Report,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportEntry {
    pub seq: u64,
    pub ts: i64,
    pub kind: String,
    pub body: Value,
    pub prev_hash: String,
    pub hash: String,
    pub mac: String,
}

fn hex32(b: &[u8; 32]) -> String {
    format!("0x{}", hex::encode(b))
}

fn blob32(row: &sqlx::sqlite::SqliteRow, col: &str) -> Result<[u8; 32], StorageError> {
    let v: Vec<u8> = row.try_get(col).map_err(|_| StorageError::Database)?;
    v.try_into().map_err(|_| StorageError::Database)
}

async fn head(db: &mut SqliteConnection) -> Result<(u64, [u8; 32]), StorageError> {
    let row = sqlx::query("SELECT seq, hash FROM ledger ORDER BY seq DESC LIMIT 1")
        .fetch_optional(&mut *db)
        .await
        .map_err(|_| StorageError::Database)?;
    match row {
        Some(r) => Ok((
            r.try_get::<i64, _>("seq")
                .map_err(|_| StorageError::Database)? as u64,
            blob32(&r, "hash")?,
        )),
        None => Ok((0, ledger::GENESIS)),
    }
}

async fn append(
    db: &mut SqliteConnection,
    mac_key: &[u8; 32],
    kind: Kind,
    body: &str,
) -> Result<(u64, [u8; 32]), StorageError> {
    let (last, prev) = head(db).await?;
    let seq = last + 1;
    let hash = ledger::entry_hash(seq, &prev, kind.as_str(), body);
    sqlx::query(
        "INSERT INTO ledger (seq, ts, kind, body, prev_hash, hash, mac) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(seq as i64)
    .bind(crate::scheduler::now_ms())
    .bind(kind.as_str())
    .bind(body)
    .bind(&prev[..])
    .bind(&hash[..])
    .bind(&ledger::mac(mac_key, &hash)[..])
    .execute(&mut *db)
    .await
    .map_err(|_| StorageError::Database)?;
    Ok((seq, hash))
}

impl Storage {
    /// Appends one entry and returns its seq.
    pub(crate) async fn ledger_append(
        &self,
        kind: Kind,
        body: &Value,
    ) -> Result<u64, StorageError> {
        let body = serde_json::to_string(body).map_err(|_| StorageError::Database)?;
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let key = ledger::mac_key(
            &*crate::secrets::profile_secret(&session.db_key).map_err(|_| StorageError::Files)?,
        );
        Ok(append(&mut session.db, &key, kind, &body).await?.0)
    }

    /// Signs the head with the ledger key the last right PIN opened, and appends the anchor.
    /// False when Rust holds no ledger key (no PIN since the last anchor).
    pub(crate) async fn ledger_anchor(&self) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let Some(bytes) = session.ledger_key.take() else {
            return Ok(false);
        };
        let signer =
            PrivateKeySigner::from_bytes(&(*bytes).into()).map_err(|_| StorageError::Files)?;
        let key = ledger::mac_key(
            &*crate::secrets::profile_secret(&session.db_key).map_err(|_| StorageError::Files)?,
        );
        let (seq, hash) = head(&mut session.db).await?;
        if seq == 0 {
            return Ok(false);
        }
        let body = ledger::anchor(&signer, seq, &hash).ok_or(StorageError::Files)?;
        let body = serde_json::to_string(&body).map_err(|_| StorageError::Database)?;
        append(&mut session.db, &key, Kind::Anchor, &body).await?;
        Ok(true)
    }

    pub(crate) async fn ledger_entries(&self) -> Result<Vec<Entry>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows = sqlx::query(
            "SELECT seq, ts, kind, body, prev_hash, hash, mac FROM ledger ORDER BY seq",
        )
        .fetch_all(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        rows.iter()
            .map(|r| {
                Ok(Entry {
                    seq: r
                        .try_get::<i64, _>("seq")
                        .map_err(|_| StorageError::Database)? as u64,
                    ts: r.try_get("ts").map_err(|_| StorageError::Database)?,
                    kind: r.try_get("kind").map_err(|_| StorageError::Database)?,
                    body: r.try_get("body").map_err(|_| StorageError::Database)?,
                    prev_hash: blob32(r, "prev_hash")?,
                    hash: blob32(r, "hash")?,
                    mac: blob32(r, "mac")?,
                })
            })
            .collect()
    }

    /// Every entry, verified with this profile's MAC key.
    pub(crate) async fn ledger_export(&self) -> Result<Export, StorageError> {
        let key = ledger::mac_key(&*self.wallet_key_secret().await?);
        let entries = self.ledger_entries().await?;
        let verify = ledger::verify(&entries, &key);
        Ok(Export {
            entries: entries
                .iter()
                .map(|e| ExportEntry {
                    seq: e.seq,
                    ts: e.ts,
                    kind: e.kind.clone(),
                    body: serde_json::from_str(&e.body).unwrap_or(Value::Null),
                    prev_hash: hex32(&e.prev_hash),
                    hash: hex32(&e.hash),
                    mac: hex32(&e.mac),
                })
                .collect(),
            verify,
        })
    }

    /// Records an entry without failing the caller: the signature or review already happened, and a
    /// missing entry shows up when the ledger is verified (a gap in what was recorded, never a
    /// broken chain).
    pub(crate) async fn ledger_note(&self, kind: Kind, body: Value) {
        if self.ledger_append(kind, &body).await.is_err() {
            eprintln!("[ledger] could not record a {} entry", kind.as_str());
        }
    }

    /// Records a signing attempt: `signed` (with `facts` of the result) then an anchor, or `refused`
    /// with the fixed reason. `what` names the purpose, wallet and reviewed digest.
    pub(crate) async fn ledger_signing<T>(
        &self,
        mut what: Value,
        outcome: &Result<T, AppError>,
        facts: impl FnOnce(&T) -> Value,
    ) {
        match outcome {
            Ok(result) => {
                if let (Some(w), Value::Object(f)) = (what.as_object_mut(), facts(result)) {
                    w.extend(f);
                }
                self.ledger_note(Kind::Signed, what).await;
                if self.ledger_anchor().await.is_err() {
                    eprintln!("[ledger] could not anchor a signature");
                }
            }
            Err(e) => {
                what["reason"] = json!(e.to_string());
                self.ledger_note(Kind::Refused, what).await;
            }
        }
    }
}

#[cfg(test)]
mod tests;
