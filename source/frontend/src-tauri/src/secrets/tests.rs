// @pipeline sign
use super::*;
use crate::storage::{Storage, StorageError};

const PHRASE: &str = "test test test test test test test test test test test junk";
const ADDRESS: &str = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const PROFILE: [u8; 32] = [7; 32];
const OTHER_PROFILE: [u8; 32] = [8; 32];

fn profile() -> crate::secrets::Profile {
    crate::secrets::Profile::standalone(PROFILE)
}

fn mnemonic() -> Secret {
    Secret::Mnemonic(Zeroizing::new(PHRASE.to_string()))
}

#[test]
fn seals_and_opens_a_phrase_and_a_private_key() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    match open(&file, &profile(), "4829").unwrap() {
        Secret::Mnemonic(p) => assert_eq!(p.as_str(), PHRASE),
        Secret::PrivateKey(_) => panic!("wrong kind"),
    }
    let key = Secret::PrivateKey(Zeroizing::new([0x11; 32]));
    let file = seal(&key, ADDRESS, &profile(), "0000").unwrap();
    assert_eq!(file.kind, Kind::PrivateKey);
    match open(&file, &profile(), "0000").unwrap() {
        Secret::PrivateKey(k) => assert_eq!(*k, [0x11; 32]),
        Secret::Mnemonic(_) => panic!("wrong kind"),
    }
}

#[test]
fn the_file_holds_no_plaintext() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    let json = serde_json::to_string(&file).unwrap();
    assert!(!json.contains("test test"));
    assert!(!json.contains("junk"));
}

#[test]
fn a_wrong_pin_is_refused() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    assert!(matches!(
        open(&file, &profile(), "4828"),
        Err(SecretError::WrongPin)
    ));
}

#[test]
fn the_right_pin_without_the_device_password_is_refused() {
    // A copied key file on another profile (or with no unlocked storage): the PIN alone is not enough.
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    assert!(matches!(
        open(
            &file,
            &crate::secrets::Profile::standalone(OTHER_PROFILE),
            "4829"
        ),
        Err(SecretError::WrongPin)
    ));
}

#[test]
fn pins_must_be_four_digits() {
    for bad in ["", "123", "12345", "12a4", "١٢٣٤", " 1234"] {
        assert_eq!(validate_pin(bad), Err(SecretError::InvalidPin), "{bad:?}");
        assert!(matches!(
            seal(&mnemonic(), ADDRESS, &profile(), bad),
            Err(SecretError::InvalidPin)
        ));
    }
}

#[test]
fn an_edited_header_is_refused() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    let mut other_address = file.clone();
    other_address.address = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8".into();
    assert!(matches!(
        open(&other_address, &profile(), "4829"),
        Err(SecretError::WrongPin)
    ));
    let mut other_kind = file.clone();
    other_kind.kind = Kind::PrivateKey;
    assert!(matches!(
        open(&other_kind, &profile(), "4829"),
        Err(SecretError::WrongPin)
    ));
}

#[test]
fn weaker_or_absurd_kdf_settings_are_refused() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    for f in [
        KeyFile {
            memory_kib: 8,
            ..file.clone()
        },
        KeyFile {
            iterations: 1,
            ..file.clone()
        },
        KeyFile {
            memory_kib: u32::MAX,
            ..file.clone()
        },
        KeyFile {
            version: 2,
            ..file.clone()
        },
    ] {
        assert!(matches!(
            open(&f, &profile(), "4829"),
            Err(SecretError::Corrupt)
        ));
    }
}

#[test]
fn writes_and_reads_the_file_owner_only() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("wallets").join("main.key.json");
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    write(&path, &file).unwrap();
    assert_eq!(read(&path).unwrap(), file);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
}

#[test]
fn unknown_fields_in_the_file_are_refused() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("k.json");
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    let mut value = serde_json::to_value(&file).unwrap();
    value["note"] = "x".into();
    fs::write(&path, serde_json::to_vec(&value).unwrap()).unwrap();
    assert_eq!(read(&path), Err(SecretError::Corrupt));
}

#[test]
fn errors_never_carry_the_secret_or_the_pin() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    let e = open(&file, &profile(), "1111").err().unwrap();
    let text = format!("{e} {e:?}");
    assert!(!text.contains("1111") && !text.contains("junk"));
}

#[test]
fn the_profile_secret_needs_unlocked_storage_and_survives_a_password_change() {
    tauri::async_runtime::block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().join("profiles"));
        assert!(matches!(
            storage.wallet_key_secret().await,
            Err(StorageError::Locked)
        ));

        let password = "test-only correct horse battery staple";
        storage
            .create_profile("alice".into(), Zeroizing::new(password.into()))
            .await
            .unwrap();
        let first = storage.wallet_key_secret().await.unwrap();

        storage
            .change_password(
                Zeroizing::new(password.into()),
                Zeroizing::new("test-only another long password".into()),
            )
            .await
            .unwrap();
        assert_eq!(
            *storage.wallet_key_secret().await.unwrap(),
            *first,
            "a password change keeps wallets openable"
        );

        storage.lock().await.unwrap();
        assert!(matches!(
            storage.wallet_key_secret().await,
            Err(StorageError::Locked)
        ));

        // a different profile gets a different secret
        storage
            .create_profile("bob".into(), Zeroizing::new(password.into()))
            .await
            .unwrap();
        assert_ne!(*storage.wallet_key_secret().await.unwrap(), *first);
    });
}

#[test]
fn the_profile_secret_is_not_the_database_key() {
    let db_key = [3u8; 32];
    let (a, b) = (profile_secret(&db_key), profile_secret(&db_key));
    assert!(matches!((&a, &b), (Ok(x), Ok(y)) if **x == **y && **x != db_key));
}

#[test]
fn the_third_wrong_pin_ends_the_session_and_the_right_pin_is_then_refused() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    let session = profile();
    assert_eq!(
        open(&file, &session, "0001").err(),
        Some(SecretError::WrongPin)
    );
    assert_eq!(
        open(&file, &session, "0002").err(),
        Some(SecretError::WrongPin)
    );
    assert_eq!(
        open(&file, &session, "0003").err(),
        Some(SecretError::TooManyWrongPins)
    );
    assert!(session.exhausted());
    // the right PIN is not even tried any more
    assert_eq!(
        open(&file, &session, "4829").err(),
        Some(SecretError::TooManyWrongPins)
    );
}

#[test]
fn the_right_pin_gives_the_tries_back_and_a_badly_formed_pin_costs_none() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    let session = profile();
    for _ in 0..2 {
        assert_eq!(
            open(&file, &session, "0001").err(),
            Some(SecretError::WrongPin)
        );
    }
    assert!(open(&file, &session, "4829").is_ok());
    for _ in 0..2 {
        assert_eq!(
            open(&file, &session, "0001").err(),
            Some(SecretError::WrongPin)
        );
    }
    assert_eq!(
        open(&file, &session, "12").err(),
        Some(SecretError::InvalidPin)
    );
    assert!(!session.exhausted());
}

#[test]
fn parallel_wrong_pins_get_no_more_than_the_limit() {
    let file = seal(&mnemonic(), ADDRESS, &profile(), "4829").unwrap();
    let session = profile();
    let results: Vec<_> = std::thread::scope(|s| {
        let tries: Vec<_> = (0..8)
            .map(|_| s.spawn(|| open(&file, &session, "0001").err()))
            .collect();
        tries.into_iter().map(|t| t.join().unwrap()).collect()
    });
    let wrong = results
        .iter()
        .filter(|r| **r == Some(SecretError::WrongPin))
        .count();
    assert!(wrong < MAX_WRONG_PINS as usize, "{results:?}");
    assert!(results.iter().all(|r| matches!(
        r,
        Some(SecretError::WrongPin | SecretError::TooManyWrongPins)
    )));
    assert!(session.exhausted());
}

#[test]
fn three_wrong_pins_lock_local_data_until_the_device_password_unlocks_it() {
    use crate::error::AppError;
    use crate::wallet::store;
    tauri::async_runtime::block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().join("profiles"));
        let password = "test-only correct horse battery staple";
        storage
            .create_profile("alice".into(), Zeroizing::new(password.into()))
            .await
            .unwrap();
        let fail = |e: store::WalletError| AppError::Backend(e.to_string());
        storage
            .wallet_files(false, move |dir, profile, _| {
                let profile = profile.ok_or(StorageError::Locked)?;
                store::create(dir, profile, "w", "4829")
                    .map(|_| ())
                    .map_err(fail)
            })
            .await
            .unwrap();
        let try_pin = |pin: &'static str| {
            storage.wallet_files(false, move |dir, profile, _| {
                let profile = profile.ok_or(StorageError::Locked)?;
                store::unlock(dir, profile, "w", pin)
                    .map(|_| ())
                    .map_err(fail)
            })
        };
        let message = |r: Result<(), AppError>| r.err().map(|e| e.to_string()).unwrap_or_default();

        assert_eq!(message(try_pin("0001").await), "Wrong PIN for this wallet.");
        assert_eq!(message(try_pin("0002").await), "Wrong PIN for this wallet.");
        assert_eq!(
            message(try_pin("0003").await),
            "Too many wrong PINs. Unlock with your device password."
        );
        // local data is locked: the right PIN can't even reach the key file
        assert!(matches!(
            storage.wallet_key_secret().await,
            Err(StorageError::Locked)
        ));
        assert_eq!(
            message(try_pin("4829").await),
            StorageError::Locked.to_string()
        );

        // only the device password starts a new count
        storage
            .unlock("alice".into(), Zeroizing::new(password.into()))
            .await
            .unwrap();
        assert!(try_pin("4829").await.is_ok());
    });
}
