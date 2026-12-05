//! `contacts` (schema v1): the user's address book. Names and addresses are personal data: they stay
//! in the encrypted database and are never logged.
use rand_core::{OsRng, RngCore};
use serde::Serialize;

use super::{Storage, StorageError};

/// One saved contact, as the webview sees it (0x hex address, ms as f64).
#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Contact {
    pub id: String,
    pub name: String,
    pub address: String,
    pub chain_id: String,
    pub created_at: f64,
    pub updated_at: f64,
}

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum ContactInputError {
    #[error("Use a name of 1 to 128 characters.")]
    Name,
    #[error("Unknown contact.")]
    Id,
}

/// Trimmed name, 1–128 characters (the schema's CHECK, checked here for a clear message).
pub fn name(s: &str) -> Result<&str, ContactInputError> {
    let t = s.trim();
    (1..=128)
        .contains(&t.chars().count())
        .then_some(t)
        .ok_or(ContactInputError::Name)
}

/// Contact ids are 32 lowercase hex characters, made here.
pub fn id(s: &str) -> Result<&str, ContactInputError> {
    let ok = s.len() == 32 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
    ok.then_some(s).ok_or(ContactInputError::Id)
}

fn new_id() -> String {
    let mut b = [0u8; 16];
    OsRng.fill_bytes(&mut b);
    hex::encode(b)
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

type Row = (String, String, Vec<u8>, String, i64, i64);

fn to_contact((id, name, address, chain_id, created, updated): Row) -> Contact {
    Contact {
        id,
        name,
        address: format!("0x{}", hex::encode(address)),
        chain_id,
        created_at: created as f64,
        updated_at: updated as f64,
    }
}

const COLUMNS: &str = "id, name, address, chain_id, created_at, updated_at";

impl Storage {
    /// Every contact, by name.
    pub async fn list_contacts(&self) -> Result<Vec<Contact>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<Row> = sqlx::query_as(&format!(
            "SELECT {COLUMNS} FROM contacts ORDER BY name COLLATE NOCASE, created_at"
        ))
        .fetch_all(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(rows.into_iter().map(to_contact).collect())
    }

    /// Saves a new contact and returns it.
    pub async fn add_contact(
        &self,
        name: &str,
        address: [u8; 20],
        chain_id: &str,
    ) -> Result<Contact, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let now = now_ms();
        let row: Row = sqlx::query_as(&format!(
            "INSERT INTO contacts ({COLUMNS}) VALUES (?, ?, ?, ?, ?, ?) RETURNING {COLUMNS}"
        ))
        .bind(new_id())
        .bind(name)
        .bind(&address[..])
        .bind(chain_id)
        .bind(now)
        .bind(now)
        .fetch_one(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(to_contact(row))
    }

    /// Replaces a contact's name, address and chain. `None` if there is no such contact.
    pub async fn update_contact(
        &self,
        id: &str,
        name: &str,
        address: [u8; 20],
        chain_id: &str,
    ) -> Result<Option<Contact>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let row: Option<Row> = sqlx::query_as(&format!(
            "UPDATE contacts SET name = ?, address = ?, chain_id = ?, updated_at = max(?, created_at) \
             WHERE id = ? RETURNING {COLUMNS}"
        ))
        .bind(name)
        .bind(&address[..])
        .bind(chain_id)
        .bind(now_ms())
        .bind(id)
        .fetch_optional(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(row.map(to_contact))
    }

    /// Deletes a contact. Returns false if there was none.
    pub async fn delete_contact(&self, id: &str) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let r = sqlx::query("DELETE FROM contacts WHERE id = ?")
            .bind(id)
            .execute(&mut session.db)
            .await
            .map_err(|_| StorageError::Database)?;
        Ok(r.rows_affected() == 1)
    }

    /// Addresses the user has dealt with, for the contacts-from-chat look-alike check: recipients of
    /// sends (notification_tx_context), recipients of schedules (schedule_authorizations) and senders
    /// of incoming payments (incoming_transfers). The newest `per_source` of each, without duplicates,
    /// as lowercase 0x hex. Public chain data only; never logged.
    pub async fn contact_counterparties(
        &self,
        per_source: i64,
    ) -> Result<Vec<String>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<(Vec<u8>,)> = sqlx::query_as(
            "SELECT DISTINCT a FROM ( \
               SELECT a FROM (SELECT recipient AS a FROM notification_tx_context \
                              WHERE recipient IS NOT NULL ORDER BY created_at DESC LIMIT ?1) \
               UNION ALL \
               SELECT a FROM (SELECT recipient AS a FROM schedule_authorizations \
                              ORDER BY created_at DESC LIMIT ?1) \
               UNION ALL \
               SELECT a FROM (SELECT sender AS a FROM incoming_transfers \
                              ORDER BY created_at DESC LIMIT ?1))",
        )
        .bind(per_source)
        .fetch_all(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(rows
            .into_iter()
            .filter(|(a,)| a.len() == 20)
            .map(|(a,)| format!("0x{}", hex::encode(a)))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::transactions::hex_bytes;
    use zeroize::Zeroizing;

    const ALICE: &str = "0x00000000000000000000000000000000000000aa";
    const BOB: &str = "0x00000000000000000000000000000000000000bb";
    const SEPOLIA: &str = "eip155:11155111";

    #[test]
    fn validates_inputs() {
        assert_eq!(name("  Priya  "), Ok("Priya"));
        assert_eq!(name("   "), Err(ContactInputError::Name));
        assert_eq!(name(&"é".repeat(128)).map(|n| n.chars().count()), Ok(128));
        assert_eq!(name(&"a".repeat(129)), Err(ContactInputError::Name));
        assert_eq!(id(&"a1".repeat(16)), Ok("a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1"));
        for bad in ["", "A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1A1", "x' OR 1=1 --"] {
            assert_eq!(id(bad), Err(ContactInputError::Id), "{bad}");
        }
        assert_eq!(id(&new_id()).map(str::len), Ok(32));
    }

    #[test]
    fn adds_lists_updates_and_deletes() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            let alice = hex_bytes::<20>(ALICE).unwrap();
            let bob = hex_bytes::<20>(BOB).unwrap();

            // Locked storage refuses
            assert!(matches!(
                storage.list_contacts().await,
                Err(StorageError::Locked)
            ));

            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();
            assert!(storage.list_contacts().await.unwrap().is_empty());

            let zed = storage.add_contact("zed", alice, SEPOLIA).await.unwrap();
            let amy = storage.add_contact("Amy", bob, SEPOLIA).await.unwrap();
            assert_eq!(
                (zed.address.as_str(), zed.chain_id.as_str()),
                (ALICE, SEPOLIA)
            );
            let names: Vec<_> = storage
                .list_contacts()
                .await
                .unwrap()
                .into_iter()
                .map(|c| c.name)
                .collect();
            assert_eq!(names, ["Amy", "zed"]); // by name, case-insensitive

            let moved = storage
                .update_contact(&amy.id, "Amy B", alice, "eip155:1")
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                (
                    moved.name.as_str(),
                    moved.address.as_str(),
                    moved.chain_id.as_str()
                ),
                ("Amy B", ALICE, "eip155:1")
            );
            assert_eq!(moved.created_at, amy.created_at);
            assert!(
                storage
                    .update_contact(&new_id(), "x", bob, SEPOLIA)
                    .await
                    .unwrap()
                    .is_none()
            );

            // The schema itself rejects a malformed chain id
            assert!(storage.add_contact("x", bob, "11155111").await.is_err());

            assert!(storage.delete_contact(&zed.id).await.unwrap());
            assert!(!storage.delete_contact(&zed.id).await.unwrap());
            assert_eq!(storage.list_contacts().await.unwrap().len(), 1);
            storage.lock().await.unwrap();
        });
    }

    #[test]
    fn counterparties_come_from_sends_schedules_and_incoming_payments() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            assert!(matches!(
                storage.contact_counterparties(200).await,
                Err(StorageError::Locked)
            ));
            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();
            assert!(
                storage
                    .contact_counterparties(200)
                    .await
                    .unwrap()
                    .is_empty()
            );

            let me = [0x11u8; 20];
            let paid = [0xaau8; 20]; // a send's recipient, and also a schedule's (one entry)
            let scheduled = [0xbbu8; 20];
            let sender = [0xccu8; 20];
            {
                let mut guard = storage.session.lock().await;
                let db = &mut guard.as_mut().unwrap().db;
                for (hash, to, t) in [([1u8; 32], Some(paid), 10), ([2u8; 32], None, 20)] {
                    sqlx::query(
                        "INSERT INTO notification_tx_context (chain_id, tx_hash, kind, account_address, recipient, \
                         nonce, state, created_at, updated_at) VALUES (?, ?, 'send', ?, ?, '1', 'open', ?, ?)",
                    )
                    .bind(SEPOLIA)
                    .bind(&hash[..])
                    .bind(&me[..])
                    .bind(to.map(|a| a.to_vec()))
                    .bind(t)
                    .bind(t)
                    .execute(&mut *db)
                    .await
                    .unwrap();
                }
                // auth-2 is the newest, so a limit of 1 reads `scheduled`
                for (id, to, t) in [("auth-1", paid, 1), ("auth-2", scheduled, 2)] {
                    sqlx::query(
                        "INSERT INTO schedule_authorizations (id, wallet_name, account_address, chain_id, recipient, \
                         max_amount_wei, fee_cap_wei, valid_until, status, created_at, updated_at) \
                         VALUES (?, 'main', ?, ?, ?, '1', '1', 100, 'active', ?, ?)",
                    )
                    .bind(id)
                    .bind(&me[..])
                    .bind(SEPOLIA)
                    .bind(&to[..])
                    .bind(t)
                    .bind(t)
                    .execute(&mut *db)
                    .await
                    .unwrap();
                }
                sqlx::query(
                    "INSERT INTO incoming_transfers (chain_id, tx_hash, log_index, recipient, sender, asset, \
                     raw_amount, display_amount, display_asset, block_number, block_hash, status, created_at, \
                     updated_at) VALUES (?, ?, -1, ?, ?, 'ETH', '1', '0.000000000000000001', 'ETH', 1, ?, \
                     'included', 5, 5)",
                )
                .bind(SEPOLIA)
                .bind(&[3u8; 32][..])
                .bind(&me[..])
                .bind(&sender[..])
                .bind(&[4u8; 32][..])
                .execute(&mut *db)
                .await
                .unwrap();
            }

            let mut got = storage.contact_counterparties(200).await.unwrap();
            got.sort();
            let hex = |a: [u8; 20]| format!("0x{}", hex::encode(a));
            assert_eq!(got, [hex(paid), hex(scheduled), hex(sender)]); // no duplicate, no NULL, not `me`

            // The limit applies per source: the newest of each (paid, scheduled, sender)
            let mut newest = storage.contact_counterparties(1).await.unwrap();
            newest.sort();
            assert_eq!(newest, [hex(paid), hex(scheduled), hex(sender)]);
            storage.lock().await.unwrap();
        });
    }
}
