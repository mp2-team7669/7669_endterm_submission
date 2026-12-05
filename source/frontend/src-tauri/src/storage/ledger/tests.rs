// @pipeline sign
use super::*;
use crate::secrets::Secret;
use crate::wallet::store;
use zeroize::Zeroizing;

const PASSWORD: &str = "test-only correct horse battery staple";
const PHRASE: &str = "test test test test test test test test test test test junk";
const PIN: &str = "4829";

async fn unlocked() -> (tempfile::TempDir, Storage) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::new(dir.path().join("profiles"));
    storage
        .create_profile("alice".into(), Zeroizing::new(PASSWORD.into()))
        .await
        .unwrap();
    let fail = |e: store::WalletError| AppError::Backend(e.to_string());
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let secret = store::ImportSecret::Phrase(Zeroizing::new(PHRASE.into()));
            store::import(dir, profile, "w", PIN, secret)
                .map(|_| ())
                .map_err(fail)
        })
        .await
        .unwrap();
    (dir, storage)
}

/// What a signature does to the session: the right PIN opens the key file.
async fn open_with_pin(storage: &Storage) {
    let fail = |e: store::WalletError| AppError::Backend(e.to_string());
    storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            store::unlock(dir, profile, "w", PIN)
                .map(|_| ())
                .map_err(fail)
        })
        .await
        .unwrap();
}

fn ledger_address() -> alloy_primitives::Address {
    let secret = Secret::Mnemonic(Zeroizing::new(PHRASE.into()));
    crate::signing::sign::ledger(&secret).unwrap().address()
}

#[test]
fn a_signature_is_recorded_anchored_by_the_phrase_s_ledger_key_and_verifies() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        storage
            .ledger_note(Kind::Review, json!({"digest": "0xaa", "to": "0x01"}))
            .await;
        open_with_pin(&storage).await;
        let ok: Result<Vec<u8>, AppError> = Ok(vec![1, 2, 3]);
        storage
            .ledger_signing(
                json!({"purpose": "send", "digest": "0xaa"}),
                &ok,
                |raw| json!({"bytes": raw.len()}),
            )
            .await;

        let export = storage.ledger_export().await.unwrap();
        let kinds: Vec<_> = export.entries.iter().map(|e| e.kind.as_str()).collect();
        assert_eq!(kinds, ["review", "signed", "anchor"]);
        assert_eq!(export.entries[1].body["bytes"], json!(3));
        assert!(export.verify.ok, "{:?}", export.verify);
        assert_eq!(export.verify.signers, vec![ledger_address()]);
        assert!(export.verify.unanchored.is_empty());
        // the key is used once: no PIN since, so no second anchor
        assert!(!storage.ledger_anchor().await.unwrap());
    });
}

#[test]
fn a_refusal_is_recorded_with_its_reason_and_needs_no_anchor() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        let refused: Result<Vec<u8>, AppError> =
            Err(AppError::Backend("Over the spending limit.".into()));
        storage
            .ledger_signing(
                json!({"purpose": "send", "digest": "0xaa"}),
                &refused,
                |_| json!({}),
            )
            .await;
        let export = storage.ledger_export().await.unwrap();
        assert_eq!(export.entries.len(), 1);
        assert_eq!(export.entries[0].kind, "refused");
        assert_eq!(
            export.entries[0].body["reason"],
            json!("Over the spending limit.")
        );
        assert!(export.verify.ok);
    });
}

#[test]
fn the_ledger_refuses_edits_and_deletes_and_survives_a_relock() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        storage
            .ledger_note(Kind::Review, json!({"digest": "0xaa"}))
            .await;
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            assert!(
                sqlx::query("UPDATE ledger SET body = '{}' WHERE seq = 1")
                    .execute(&mut *db)
                    .await
                    .is_err()
            );
            assert!(
                sqlx::query("DELETE FROM ledger")
                    .execute(&mut *db)
                    .await
                    .is_err()
            );
        }
        storage.lock().await.unwrap();
        storage
            .unlock("alice".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        let export = storage.ledger_export().await.unwrap();
        assert_eq!(export.entries.len(), 1);
        assert!(export.verify.ok);
    });
}

#[test]
fn no_entry_carries_the_pin_or_the_phrase() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        open_with_pin(&storage).await;
        let ok: Result<Vec<u8>, AppError> = Ok(vec![]);
        storage
            .ledger_signing(json!({"purpose": "send"}), &ok, |_| json!({}))
            .await;
        let text = serde_json::to_string(&storage.ledger_export().await.unwrap().entries).unwrap();
        assert!(!text.contains(PIN) && !text.contains("junk"));
    });
}
