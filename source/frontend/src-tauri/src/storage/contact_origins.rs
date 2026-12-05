//! `contact_origins` (schema v4): which contacts were added from chat, and whether the user has
//! confirmed them since (docs/tasks/app-wiring-and-memory.md, Phase 2). `contacts` is unchanged;
//! deleting a contact deletes its origin row (ON DELETE CASCADE). Ids and times only: no names or
//! addresses are kept here.
use serde::Serialize;

use super::{Storage, StorageError};

/// One contact's origin, as the webview sees it (ms as f64).
#[derive(Debug, Serialize, specta::Type, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ContactOrigin {
    pub contact_id: String,
    /// Always "chat" today.
    pub source: String,
    pub added_at: f64,
    /// None until the user confirms the contact (PLACEHOLDER(contact-confirm)).
    pub confirmed_at: Option<f64>,
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

type Row = (String, String, i64, Option<i64>);

fn to_origin((contact_id, source, added, confirmed): Row) -> ContactOrigin {
    ContactOrigin {
        contact_id,
        source,
        added_at: added as f64,
        confirmed_at: confirmed.map(|c| c as f64),
    }
}

const COLUMNS: &str = "contact_id, source, added_at, confirmed_at";

impl Storage {
    /// Marks an existing contact as added from chat. Marking it again keeps the first row (its
    /// time and confirmation are never reset). `None` if there is no such contact.
    pub async fn mark_contact_origin(
        &self,
        contact_id: &str,
    ) -> Result<Option<ContactOrigin>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT INTO contact_origins (contact_id, source, added_at, confirmed_at) \
             SELECT id, 'chat', ?, NULL FROM contacts WHERE id = ? \
             ON CONFLICT(contact_id) DO NOTHING",
        )
        .bind(now_ms())
        .bind(contact_id)
        .execute(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        let row: Option<Row> = sqlx::query_as(&format!(
            "SELECT {COLUMNS} FROM contact_origins WHERE contact_id = ?"
        ))
        .bind(contact_id)
        .fetch_optional(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(row.map(to_origin))
    }

    /// Every contact added from chat, oldest first.
    pub async fn list_contact_origins(&self) -> Result<Vec<ContactOrigin>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<Row> = sqlx::query_as(&format!(
            "SELECT {COLUMNS} FROM contact_origins ORDER BY added_at, contact_id"
        ))
        .fetch_all(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(rows.into_iter().map(to_origin).collect())
    }

    /// Records that the user confirmed a contact added from chat (its approval card). Sets
    /// `confirmed_at` once: confirming again keeps the first time. `None` if the contact has no
    /// chat-origin row (an unknown contact, or one added in the Address book).
    pub async fn confirm_contact_origin(
        &self,
        contact_id: &str,
    ) -> Result<Option<ContactOrigin>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "UPDATE contact_origins SET confirmed_at = max(?, added_at) \
             WHERE contact_id = ? AND source = 'chat' AND confirmed_at IS NULL",
        )
        .bind(now_ms())
        .bind(contact_id)
        .execute(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        let row: Option<Row> = sqlx::query_as(&format!(
            "SELECT {COLUMNS} FROM contact_origins WHERE contact_id = ? AND source = 'chat'"
        ))
        .bind(contact_id)
        .fetch_optional(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(row.map(to_origin))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::storage::transactions::hex_bytes;
    use zeroize::Zeroizing;

    const ALICE: &str = "0x00000000000000000000000000000000000000aa";
    const SEPOLIA: &str = "eip155:11155111";

    #[test]
    fn marks_lists_and_follows_the_contact() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));

            // Locked storage refuses
            assert!(matches!(
                storage.list_contact_origins().await,
                Err(StorageError::Locked)
            ));
            assert!(matches!(
                storage.mark_contact_origin(&"a".repeat(32)).await,
                Err(StorageError::Locked)
            ));

            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();
            assert!(storage.list_contact_origins().await.unwrap().is_empty());

            // An unknown contact is not marked
            assert_eq!(
                storage.mark_contact_origin(&"a".repeat(32)).await.unwrap(),
                None
            );

            let alice = storage
                .add_contact("Alice", hex_bytes::<20>(ALICE).unwrap(), SEPOLIA)
                .await
                .unwrap();
            let first = storage
                .mark_contact_origin(&alice.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                (
                    first.contact_id.as_str(),
                    first.source.as_str(),
                    first.confirmed_at
                ),
                (alice.id.as_str(), "chat", None)
            );
            // Marking again keeps the first row
            let again = storage
                .mark_contact_origin(&alice.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(again, first);
            assert_eq!(storage.list_contact_origins().await.unwrap(), vec![first]);

            // Deleting the contact deletes its origin
            assert!(storage.delete_contact(&alice.id).await.unwrap());
            assert!(storage.list_contact_origins().await.unwrap().is_empty());
        });
    }

    #[test]
    fn confirms_a_chat_contact_once() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            assert!(matches!(
                storage.confirm_contact_origin(&"a".repeat(32)).await,
                Err(StorageError::Locked)
            ));
            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();

            // Unknown contact, and a contact with no chat-origin row (added in the Address book)
            assert_eq!(
                storage
                    .confirm_contact_origin(&"a".repeat(32))
                    .await
                    .unwrap(),
                None
            );
            let alice = storage
                .add_contact("Alice", hex_bytes::<20>(ALICE).unwrap(), SEPOLIA)
                .await
                .unwrap();
            assert_eq!(
                storage.confirm_contact_origin(&alice.id).await.unwrap(),
                None
            );

            // From chat: confirmed once; a second confirm keeps the first time
            let marked = storage
                .mark_contact_origin(&alice.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(marked.confirmed_at, None);
            let first = storage
                .confirm_contact_origin(&alice.id)
                .await
                .unwrap()
                .unwrap();
            assert!(first.confirmed_at.is_some_and(|t| t >= first.added_at));
            let again = storage
                .confirm_contact_origin(&alice.id)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(again, first);
            assert_eq!(storage.list_contact_origins().await.unwrap(), vec![first]);
        });
    }
}
