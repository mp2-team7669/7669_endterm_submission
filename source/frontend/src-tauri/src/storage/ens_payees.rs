//! `ens_payees` (schema v9, scope 24): the address each ENS name pointed to the last time this
//! wallet signed a payment to it. Only the wallet core writes it (commands/signing.rs, after a
//! signature on a review whose ENS recipient it resolved itself); reviews read it to warn when a name
//! now points elsewhere, and to compare new names against names already paid.
use alloy_primitives::Address;

use super::{Storage, StorageError};

/// One name and where it pointed when last paid.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsPayee {
    pub name: String,
    pub address: Address,
    pub paid_at: i64,
}

impl Storage {
    /// Every ENS name paid on `chain_id` (CAIP-2), newest first.
    pub async fn ens_payees(&self, chain_id: &str) -> Result<Vec<EnsPayee>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<(String, Vec<u8>, i64)> = sqlx::query_as(
            "SELECT name, address, paid_at FROM ens_payees WHERE chain_id = ? ORDER BY paid_at DESC",
        )
        .bind(chain_id)
        .fetch_all(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        rows.into_iter()
            .map(|(name, address, paid_at)| {
                let address =
                    Address::try_from(address.as_slice()).map_err(|_| StorageError::Database)?;
                Ok(EnsPayee {
                    name,
                    address,
                    paid_at,
                })
            })
            .collect()
    }

    /// Records that `name` pointed to `address` when a payment to it was signed at `paid_at` (ms).
    pub async fn record_ens_payee(
        &self,
        chain_id: &str,
        name: &str,
        address: Address,
        paid_at: i64,
    ) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query(
            "INSERT INTO ens_payees (chain_id, name, address, paid_at) VALUES (?, ?, ?, ?) \
             ON CONFLICT (chain_id, name) DO UPDATE SET address = excluded.address, paid_at = excluded.paid_at",
        )
        .bind(chain_id)
        .bind(name)
        .bind(address.as_slice())
        .bind(paid_at)
        .execute(&mut session.db)
        .await
        .map_err(|_| StorageError::Database)?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const SEPOLIA: &str = "eip155:11155111";

    #[test]
    fn keeps_the_last_address_per_name_and_refuses_what_isnt_an_eth_name() {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().to_owned());
        tauri::async_runtime::block_on(async {
            assert!(matches!(
                storage.ens_payees(SEPOLIA).await,
                Err(StorageError::Locked)
            ));
            storage
                .create_profile(
                    "alice".into(),
                    "test-only correct horse battery staple".to_owned().into(),
                )
                .await
                .unwrap();
            let (a, b) = (Address::repeat_byte(0xaa), Address::repeat_byte(0xbb));
            storage
                .record_ens_payee(SEPOLIA, "bob.eth", a, 1)
                .await
                .unwrap();
            storage
                .record_ens_payee(SEPOLIA, "bob.eth", b, 2)
                .await
                .unwrap();
            storage
                .record_ens_payee("eip155:1", "bob.eth", a, 3)
                .await
                .unwrap();
            assert_eq!(
                storage.ens_payees(SEPOLIA).await.unwrap(),
                vec![EnsPayee {
                    name: "bob.eth".into(),
                    address: b,
                    paid_at: 2
                }]
            );
            for bad in ["bob.com", ".eth", "eth"] {
                assert!(
                    storage.record_ens_payee(SEPOLIA, bad, a, 4).await.is_err(),
                    "{bad}"
                );
            }
        });
    }
}
