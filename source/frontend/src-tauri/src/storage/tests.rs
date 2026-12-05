use super::*;
use std::time::Instant;

const PASSWORD: &str = "test-only correct horse battery staple";
const NEW_PASSWORD: &str = "test-only another long password";
const PRIVATE: &str = "PRIVATE-CHAT-MARKER-9f8c3712";

fn password(value: &str) -> Zeroizing<String> {
    Zeroizing::new(value.to_owned())
}

fn fixture() -> (tempfile::TempDir, Storage) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::new(dir.path().join("profiles"));
    (dir, storage)
}

fn assert_not_present(path: &Path, needles: &[&[u8]]) {
    for entry in fs::read_dir(path).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            assert_not_present(&path, needles);
        } else if path.file_name() == Some(".lock".as_ref()) {
            // `profile_lock` holds an OS lock on this file while the profile is unlocked. On
            // Windows that lock also blocks reads (os error 33), so it can't be scanned here.
            // It is never written, so require it to be empty: no plaintext can be inside.
            assert_eq!(
                fs::metadata(&path).unwrap().len(),
                0,
                "{} must stay empty",
                path.display()
            );
        } else {
            let data = fs::read(&path).unwrap();
            for needle in needles {
                assert!(
                    !data.windows(needle.len()).any(|window| window == *needle),
                    "plaintext found in {}",
                    path.display()
                );
            }
        }
    }
}

#[test]
fn encrypted_storage_persists_without_plaintext_in_database_wal_or_metadata() {
    tauri::async_runtime::block_on(async {
        let (dir, storage) = fixture();
        assert!(matches!(
            storage.get("chat").await,
            Err(StorageError::Locked)
        ));
        let start = Instant::now();
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        println!(
            "Production Argon2id profile creation: {:?}",
            start.elapsed()
        );
        storage
            .set("chat", &serde_json::to_string(PRIVATE).unwrap())
            .await
            .unwrap();
        let db_path = storage.directory("alice").join("wallet.db");
        let wal = fs::read(storage.directory("alice").join("wallet.db-wal")).unwrap();
        assert!(
            !wal.is_empty(),
            "must inspect a populated WAL, not a missing file"
        );
        assert!(
            !fs::read(&db_path)
                .unwrap()
                .starts_with(b"SQLite format 3\0")
        );
        assert_not_present(dir.path(), &[PRIVATE.as_bytes(), PASSWORD.as_bytes()]);

        // SQLCipher in unkeyed SQLite mode cannot read the encrypted database.
        let options = SqliteConnectOptions::new()
            .filename(&db_path)
            .read_only(true)
            .disable_statement_logging();
        match SqliteConnection::connect_with(&options).await {
            Err(_) => {}
            Ok(mut plain) => {
                assert!(
                    sqlx::query("SELECT * FROM sqlite_master")
                        .fetch_all(&mut plain)
                        .await
                        .is_err()
                );
                plain.close().await.unwrap();
            }
        }
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            let version: String = sqlx::query_scalar("PRAGMA cipher_version")
                .fetch_one(&mut *db)
                .await
                .unwrap();
            println!("SQLCipher runtime: {version}");
            assert!(!version.is_empty());
            assert!(
                sqlx::query("PRAGMA cipher_integrity_check")
                    .fetch_all(&mut *db)
                    .await
                    .unwrap()
                    .is_empty()
            );
            assert_eq!(
                sqlx::query_scalar::<_, i64>("PRAGMA foreign_keys")
                    .fetch_one(&mut *db)
                    .await
                    .unwrap(),
                1
            );
            assert_eq!(
                sqlx::query_scalar::<_, i64>("PRAGMA user_version")
                    .fetch_one(&mut *db)
                    .await
                    .unwrap(),
                SCHEMA_VERSION
            );
        }
        storage.lock().await.unwrap();
        assert!(matches!(
            storage.set("chat", "null").await,
            Err(StorageError::Locked)
        ));
        let restarted = Storage::new(dir.path().join("profiles"));
        restarted
            .unlock("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            restarted.get("chat").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        restarted.lock().await.unwrap();
        assert_not_present(dir.path(), &[PRIVATE.as_bytes(), PASSWORD.as_bytes()]);
    });
}

#[test]
fn wrong_id_wrong_password_and_tampered_wrapper_fail_without_changing_data() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.set("saved", "42").await.unwrap();
        storage.lock().await.unwrap();
        let db_path = storage.directory("alice").join("wallet.db");
        let before = fs::read(&db_path).unwrap();
        let bad_id = storage
            .unlock("absent".into(), password(PASSWORD))
            .await
            .unwrap_err();
        let bad_password = storage
            .unlock("alice".into(), password("incorrect password"))
            .await
            .unwrap_err();
        assert_eq!(bad_id.to_string(), bad_password.to_string());
        assert_eq!(fs::read(&db_path).unwrap(), before);
        assert!(!storage.status().await.unlocked);

        let metadata_path = storage.directory("alice").join("account.json");
        let original = fs::read(&metadata_path).unwrap();
        let mut metadata: Metadata = serde_json::from_slice(&original).unwrap();
        metadata.wrapped_db_key[0] ^= 1;
        save_metadata(&storage.directory("alice"), &metadata).unwrap();
        assert!(
            storage
                .unlock("alice".into(), password(PASSWORD))
                .await
                .is_err()
        );
        assert_eq!(fs::read(&db_path).unwrap(), before);
        fs::write(&metadata_path, original).unwrap();
        storage
            .unlock("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(storage.get("saved").await.unwrap(), Some("42".into()));
        storage.lock().await.unwrap();
    });
}

#[test]
fn the_device_password_is_checked_against_the_open_profile() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        assert!(
            storage.check_password(password(PASSWORD)).await.is_err(),
            "locked"
        );
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.check_password(password(PASSWORD)).await.unwrap();
        assert!(
            storage
                .check_password(password("wrong password"))
                .await
                .is_err()
        );
        storage.lock().await.unwrap();
    });
}

#[test]
fn changing_password_rewraps_key_without_reencrypting_database() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.set("saved", "{\"a\":1}").await.unwrap();
        let directory = storage.directory("alice");
        let database_before = fs::read(directory.join("wallet.db")).unwrap();
        let wal_before = fs::read(directory.join("wallet.db-wal")).unwrap();
        let metadata_before = fs::read(directory.join("account.json")).unwrap();
        assert!(
            storage
                .change_password(password("wrong password"), password(NEW_PASSWORD))
                .await
                .is_err()
        );
        assert_eq!(
            fs::read(directory.join("account.json")).unwrap(),
            metadata_before
        );
        storage
            .change_password(password(PASSWORD), password(NEW_PASSWORD))
            .await
            .unwrap();
        assert_ne!(
            fs::read(directory.join("account.json")).unwrap(),
            metadata_before
        );
        assert_eq!(
            fs::read(directory.join("wallet.db")).unwrap(),
            database_before
        );
        assert_eq!(
            fs::read(directory.join("wallet.db-wal")).unwrap(),
            wal_before
        );
        storage.lock().await.unwrap();
        assert!(
            storage
                .unlock("alice".into(), password(PASSWORD))
                .await
                .is_err()
        );
        storage
            .unlock("alice".into(), password(NEW_PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("saved").await.unwrap(),
            Some("{\"a\":1}".into())
        );
        storage.lock().await.unwrap();
    });
}

#[test]
fn local_ids_are_isolated_and_metadata_cannot_be_swapped_between_them() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.set("name", "\"Alice\"").await.unwrap();
        storage.lock().await.unwrap();
        storage
            .create_profile("bob".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(storage.get("name").await.unwrap(), None);
        storage.set("name", "\"Bob\"").await.unwrap();
        storage.lock().await.unwrap();
        let alice = storage.directory("alice");
        let original = fs::read(alice.join("account.json")).unwrap();
        fs::copy(
            storage.directory("bob").join("account.json"),
            alice.join("account.json"),
        )
        .unwrap();
        assert!(
            storage
                .unlock("alice".into(), password(PASSWORD))
                .await
                .is_err()
        );
        fs::write(alice.join("account.json"), original).unwrap();
        storage
            .unlock("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(storage.get("name").await.unwrap(), Some("\"Alice\"".into()));
        storage.lock().await.unwrap();
    });
}

#[test]
fn database_tampering_and_an_incorrect_raw_database_key_are_rejected() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage
            .set(
                "large",
                &serde_json::to_string(&PRIVATE.repeat(1000)).unwrap(),
            )
            .await
            .unwrap();
        storage.lock().await.unwrap();
        let path = storage.directory("alice").join("wallet.db");
        assert!(open_database(&path, &[0x55; 32], false).await.is_err());
        let original = fs::read(&path).unwrap();
        assert!(original.len() > 8192);
        let mut damaged = original.clone();
        damaged[4096 + 100] ^= 1;
        fs::write(&path, damaged).unwrap();
        assert!(
            storage
                .unlock("alice".into(), password(PASSWORD))
                .await
                .is_err()
        );
        assert!(!storage.status().await.unlocked);
        fs::write(&path, original).unwrap();
        storage
            .unlock("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.lock().await.unwrap();
    });
}

#[test]
fn malformed_metadata_is_bounded_and_never_becomes_a_plaintext_fallback() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.lock().await.unwrap();
        let directory = storage.directory("alice");
        let original = fs::read(directory.join("account.json")).unwrap();
        for field in ["memory_kib", "iterations", "parallelism"] {
            let mut metadata: serde_json::Value = serde_json::from_slice(&original).unwrap();
            metadata["kdf"][field] = serde_json::json!(4_000_000_000u32);
            fs::write(
                directory.join("account.json"),
                serde_json::to_vec(&metadata).unwrap(),
            )
            .unwrap();
            assert!(
                storage
                    .unlock("alice".into(), password(PASSWORD))
                    .await
                    .is_err()
            );
        }
        fs::write(directory.join("account.json"), vec![b' '; 4097]).unwrap();
        assert!(
            storage
                .unlock("alice".into(), password(PASSWORD))
                .await
                .is_err()
        );
        fs::write(directory.join("account.json"), original).unwrap();
        storage
            .unlock("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.lock().await.unwrap();
    });
}

#[test]
fn profiles_require_valid_credentials_and_exclusive_access() {
    tauri::async_runtime::block_on(async {
        let (dir, storage) = fixture();
        for id in ["", "../escape", "/absolute", "UPPERCASE", "has space"] {
            assert!(matches!(
                storage.create_profile(id.into(), password(PASSWORD)).await,
                Err(StorageError::InvalidId)
            ));
        }
        assert!(matches!(
            storage
                .create_profile("alice".into(), password("short"))
                .await,
            Err(StorageError::WeakPassword)
        ));
        assert!(!dir.path().join("profiles").exists());
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        let other = Storage::new(dir.path().join("profiles"));
        assert!(matches!(
            other.unlock("alice".into(), password(PASSWORD)).await,
            Err(StorageError::Busy)
        ));
        assert!(matches!(
            storage
                .create_profile("bob".into(), password(PASSWORD))
                .await,
            Err(StorageError::Busy)
        ));
        storage.lock().await.unwrap();
        assert!(matches!(
            storage
                .create_profile("alice".into(), password(PASSWORD))
                .await,
            Err(StorageError::Exists)
        ));
        other
            .unlock("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        other.lock().await.unwrap();
    });
}

// ---- schema v2 migration (scheduled payments) ---------------------------------------------------

const V3_TABLES: [&str; 4] = [
    "notifications",
    "notification_tx_context",
    "monitored_accounts",
    "incoming_transfers",
];

const V4_TABLES: [&str; 4] = [
    "contact_origins",
    "session_mentions",
    "session_turns",
    "safety_preferences",
];

const V5_TABLES: [&str; 1] = ["schedule_signing_keys"];

/// Takes a current database back to v6: drops what schemas v7 (Lane B grants), v9 (ENS payees),
/// v10 (price alerts) and v11 (gifts) added (v8 only rebuilt a table; v10's notifications rebuild
/// runs again unchanged), so a test can simulate an older profile and migrate it again.
async fn undo_v7(db: &mut SqliteConnection) {
    undo_v11(db).await;
    for sql in [
        "DROP TABLE price_alerts",
        "DROP TABLE ens_payees",
        "DROP TABLE grant_revocations",
        "DROP TABLE kill_switches",
        "DROP TABLE schedule_grants",
        "DROP TABLE wallet_session_keys",
        "ALTER TABLE schedule_authorizations DROP COLUMN payer_address",
    ] {
        db.execute(sql).await.unwrap();
    }
}

/// Takes a current database back to v16: drops the schedule owner column.
/// Takes a current database back to v17: drops the gift lifecycle tables and rebuilds `gifts` in its pre-v18 shape,
/// rows kept (goal 261202-gift-reliability).
async fn undo_v18(db: &mut SqliteConnection) {
    db.execute("DROP TABLE gift_attempts").await.unwrap();
    db.execute("DROP TABLE gift_recovery").await.unwrap();
    for sql in [
        "CREATE TABLE gifts_v17 (wallet TEXT NOT NULL CHECK (length(wallet) BETWEEN 1 AND 64), \
         gift_index INTEGER NOT NULL CHECK (gift_index >= 0 AND gift_index < 2147483648), \
         address BLOB NOT NULL UNIQUE CHECK (length(address) = 20), \
         amount_wei TEXT NOT NULL CHECK (length(amount_wei) BETWEEN 1 AND 78 AND amount_wei NOT GLOB '*[^0-9]*'), \
         protected INTEGER NOT NULL CHECK (protected IN (0, 1)), \
         fund_tx_hash BLOB CHECK (fund_tx_hash IS NULL OR length(fund_tx_hash) = 32), \
         status TEXT NOT NULL CHECK (status IN ('funded', 'claimed', 'taken_back')), \
         created_at INTEGER NOT NULL CHECK (created_at >= 0), \
         expires_at INTEGER NOT NULL CHECK (expires_at >= created_at), \
         PRIMARY KEY (wallet, gift_index)) STRICT",
        "INSERT INTO gifts_v17 SELECT wallet, gift_index, address, amount_wei, protected, fund_tx_hash, status, \
         created_at, expires_at FROM gifts",
        "DROP TABLE gifts",
        "ALTER TABLE gifts_v17 RENAME TO gifts",
    ] {
        db.execute(sql).await.unwrap();
    }
}

async fn undo_v17(db: &mut SqliteConnection) {
    undo_v18(db).await;
    db.execute("ALTER TABLE schedule_authorizations DROP COLUMN owner_address")
        .await
        .unwrap();
}

/// Drops what v16 added (the ledger and its triggers), and what v17 added.
async fn undo_v16(db: &mut SqliteConnection) {
    undo_v17(db).await;
    db.execute("DROP TABLE ledger").await.unwrap();
}

/// Takes a current database back to v14: drops the payment-link tables (and what v16 added).
async fn undo_v15(db: &mut SqliteConnection) {
    undo_v16(db).await;
    db.execute("DROP TABLE incoming_payment_links")
        .await
        .unwrap();
    db.execute("DROP TABLE payment_replay").await.unwrap();
    db.execute("DROP TABLE payment_requests").await.unwrap();
}

/// Takes a current database back to v12: drops the spending-bucket tables (and what v15 added).
async fn undo_v13(db: &mut SqliteConnection) {
    undo_v15(db).await;
    db.execute("DROP TABLE transaction_buckets").await.unwrap();
    db.execute("DROP TABLE spending_buckets").await.unwrap();
}

/// Takes a current database back to v10: drops the gift tables (and what v13 added).
async fn undo_v11(db: &mut SqliteConnection) {
    undo_v13(db).await;
    db.execute("DROP TABLE claimed_gifts").await.unwrap();
    db.execute("DROP TABLE gifts").await.unwrap();
}

const V2_TABLES: [&str; 5] = [
    "schedule_authorizations",
    "schedule_credentials",
    "scheduled_transactions",
    "scheduled_occurrences",
    "execution_tasks",
];

/// Opens the encrypted file directly with its raw key, with no migration (test inspection only).
async fn raw_connection(path: &Path, key: &[u8; 32]) -> SqliteConnection {
    let key_sql = format!("\"x'{}'\"", hex::encode(key));
    let options = SqliteConnectOptions::new()
        .filename(path)
        .pragma("key", key_sql)
        .foreign_keys(true)
        .journal_mode(SqliteJournalMode::Wal)
        .disable_statement_logging();
    SqliteConnection::connect_with(&options).await.unwrap()
}

async fn user_version(db: &mut SqliteConnection) -> i64 {
    sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(db)
        .await
        .unwrap()
}

async fn v2_table_count(db: &mut SqliteConnection) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('schedule_authorizations', \
         'schedule_credentials', 'scheduled_transactions', 'scheduled_occurrences', 'execution_tasks')",
    )
    .fetch_one(db)
    .await
    .unwrap()
}

async fn v3_table_count(db: &mut SqliteConnection) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('notifications', \
         'notification_tx_context', 'monitored_accounts', 'incoming_transfers')",
    )
    .fetch_one(db)
    .await
    .unwrap()
}

#[test]
fn a_v2_profile_gets_notification_tables_and_keeps_its_schedules_and_history() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("v2".into(), password(PASSWORD))
            .await
            .unwrap();
        storage
            .set("chat", &serde_json::to_string(PRIVATE).unwrap())
            .await
            .unwrap();
        storage
            .track_transaction("eip155:11155111", [0x33; 32], [0x11; 20], "9")
            .await
            .unwrap();
        {
            let mut guard = storage.session.lock().await;
            let session = guard.as_mut().unwrap();
            undo_v7(&mut session.db).await;
            for table in V5_TABLES
                .iter()
                .chain(V4_TABLES.iter())
                .chain(V3_TABLES.iter())
            {
                session
                    .db
                    .execute(format!("DROP TABLE {table}").as_str())
                    .await
                    .unwrap();
            }
            session.db.execute("PRAGMA user_version = 2").await.unwrap();
        }
        storage.lock().await.unwrap();
        storage
            .unlock("v2".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("chat").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        assert_eq!(
            storage
                .list_tracked_transactions("eip155:11155111", [0x11; 20])
                .await
                .unwrap()
                .len(),
            1
        );
        assert!(storage.list_schedules().await.unwrap().is_empty());
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            assert_eq!(user_version(db).await, SCHEMA_VERSION);
            assert_eq!(v3_table_count(db).await, 4);
        }
        assert_eq!(storage.unread_count(None).await.unwrap(), 0);
        storage.lock().await.unwrap();
    });
}

/// A real encrypted profile turned back into an exact v1 database holding data and history.
/// Returns its raw key so tests can inspect the file after unlock attempts.
async fn v1_profile_with_history(storage: &Storage) -> [u8; 32] {
    storage
        .create_profile("legacy".into(), password(PASSWORD))
        .await
        .unwrap();
    storage
        .set("chat", &serde_json::to_string(PRIVATE).unwrap())
        .await
        .unwrap();
    storage
        .track_transaction("eip155:11155111", [0x22; 32], [0x11; 20], "7")
        .await
        .unwrap();
    let key = {
        let mut guard = storage.session.lock().await;
        let session = guard.as_mut().unwrap();
        undo_v7(&mut session.db).await;
        for table in V5_TABLES
            .iter()
            .chain(V4_TABLES.iter())
            .chain(V3_TABLES.iter())
            .chain(V2_TABLES.iter().rev())
        {
            session
                .db
                .execute(format!("DROP TABLE {table}").as_str())
                .await
                .unwrap();
        }
        session.db.execute("PRAGMA user_version = 1").await.unwrap();
        assert_eq!(user_version(&mut session.db).await, 1);
        *session.db_key
    };
    storage.lock().await.unwrap();
    key
}

#[test]
fn new_profiles_start_at_schema_v2() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("fresh".into(), password(PASSWORD))
            .await
            .unwrap();
        let mut guard = storage.session.lock().await;
        let db = &mut guard.as_mut().unwrap().db;
        assert_eq!(user_version(db).await, SCHEMA_VERSION);
        assert_eq!(v2_table_count(db).await, 5);
    });
}

#[test]
fn an_encrypted_v1_profile_is_upgraded_on_unlock_with_its_data_and_history_intact() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        v1_profile_with_history(&storage).await;
        storage
            .unlock("legacy".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("chat").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        let history = storage
            .list_tracked_transactions("eip155:11155111", [0x11; 20])
            .await
            .unwrap();
        assert_eq!(
            (
                history.len(),
                history[0].nonce.as_str(),
                history[0].status.as_str()
            ),
            (1, "7", "pending")
        );
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            assert_eq!(user_version(db).await, SCHEMA_VERSION);
            assert_eq!(v2_table_count(db).await, 5);
            assert_eq!(v3_table_count(db).await, 4);
        }
        assert!(storage.list_schedules().await.unwrap().is_empty());
        // Unlocking again opens v2 as is.
        storage.lock().await.unwrap();
        storage
            .unlock("legacy".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("chat").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        storage.lock().await.unwrap();
    });
}

#[test]
fn a_failed_migration_rolls_back_to_v1_and_keeps_the_data() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        let key = v1_profile_with_history(&storage).await;
        let path = storage.directory("legacy").join("wallet.db");
        {
            // A conflicting table makes 002 fail midway (after its first CREATE TABLE).
            let mut db = raw_connection(&path, &key).await;
            db.execute("CREATE TABLE scheduled_occurrences (conflict INTEGER)")
                .await
                .unwrap();
            db.close().await.unwrap();
        }
        assert!(matches!(
            storage.unlock("legacy".into(), password(PASSWORD)).await,
            Err(StorageError::Migration)
        ));
        assert!(!storage.status().await.unlocked);
        let mut db = raw_connection(&path, &key).await;
        assert_eq!(user_version(&mut db).await, 1, "still v1");
        let first_table: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_master WHERE name = 'schedule_authorizations'",
        )
        .fetch_one(&mut db)
        .await
        .unwrap();
        assert_eq!(first_table, 0, "the partial migration was rolled back");
        let kept: i64 = sqlx::query_scalar("SELECT count(*) FROM kv WHERE key = 'chat'")
            .fetch_one(&mut db)
            .await
            .unwrap();
        let history: i64 = sqlx::query_scalar("SELECT count(*) FROM tracked_transactions")
            .fetch_one(&mut db)
            .await
            .unwrap();
        assert_eq!((kept, history), (1, 1));
        // Once the conflict is gone, the next unlock upgrades normally.
        db.execute("DROP TABLE scheduled_occurrences")
            .await
            .unwrap();
        db.close().await.unwrap();
        storage
            .unlock("legacy".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage
                .list_tracked_transactions("eip155:11155111", [0x11; 20])
                .await
                .unwrap()
                .len(),
            1
        );
        storage.lock().await.unwrap();
    });
}

#[test]
fn unknown_or_newer_schema_versions_are_refused_and_never_downgraded() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        let key = v1_profile_with_history(&storage).await;
        let path = storage.directory("legacy").join("wallet.db");
        for version in [SCHEMA_VERSION + 1, 0, 99] {
            {
                let mut db = raw_connection(&path, &key).await;
                db.execute(format!("PRAGMA user_version = {version}").as_str())
                    .await
                    .unwrap();
                db.close().await.unwrap();
            }
            assert!(
                matches!(
                    storage.unlock("legacy".into(), password(PASSWORD)).await,
                    Err(StorageError::UnsupportedVersion)
                ),
                "version {version}"
            );
            let mut db = raw_connection(&path, &key).await;
            assert_eq!(user_version(&mut db).await, version, "left unchanged");
            db.close().await.unwrap();
        }
    });
}

// ---- schema v4: chat memory expiry on unlock (Phase 3) --------------------------------------------

async fn recovery_rows(storage: &Storage) -> i64 {
    let mut guard = storage.session.lock().await;
    let db = &mut guard.as_mut().unwrap().db;
    sqlx::query_scalar("SELECT count(*) FROM recovery_session")
        .fetch_one(db)
        .await
        .unwrap()
}

#[test]
fn unlock_keeps_a_live_chat_session_and_clears_an_expired_one() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("chat".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.session_start("live", 86_400_000).await.unwrap();
        storage.lock().await.unwrap();
        // Nothing expired: unlock changes nothing
        storage
            .unlock("chat".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(recovery_rows(&storage).await, 1);
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            sqlx::query(
                "UPDATE recovery_session SET created_at = 0, updated_at = 0, expires_at = 1",
            )
            .execute(&mut *db)
            .await
            .unwrap();
        }
        storage.lock().await.unwrap();
        storage
            .unlock("chat".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(recovery_rows(&storage).await, 0);
        storage.lock().await.unwrap();
    });
}

#[test]
fn a_failing_chat_memory_cleanup_never_fails_the_unlock() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("chat".into(), password(PASSWORD))
            .await
            .unwrap();
        storage
            .set("chat", &serde_json::to_string(PRIVATE).unwrap())
            .await
            .unwrap();
        let key = {
            let guard = storage.session.lock().await;
            *guard.as_ref().unwrap().db_key
        };
        storage.lock().await.unwrap();
        let path = storage.directory("chat").join("wallet.db");
        {
            // Without recovery_session the cleanup's DELETE fails.
            let mut db = raw_connection(&path, &key).await;
            for table in [
                "session_mentions",
                "session_turns",
                "recovery_messages",
                "recovery_session",
            ] {
                db.execute(format!("DROP TABLE {table}").as_str())
                    .await
                    .unwrap();
            }
            db.close().await.unwrap();
        }
        storage
            .unlock("chat".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("chat").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        storage.lock().await.unwrap();
    });
}

// ---- schema v5 migration (scheduled payments signed by the wallet core) ------------------------

#[test]
fn a_v4_schedule_with_ows_credentials_is_blocked_and_its_credentials_deleted() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("v4".into(), password(PASSWORD))
            .await
            .unwrap();
        let key = {
            let mut guard = storage.session.lock().await;
            let session = guard.as_mut().unwrap();
            let db = &mut session.db;
            // An OWS-era schedule: its authorization, the OWS token + key file, the schedule itself.
            db.execute(
                "INSERT INTO schedule_authorizations (id, wallet_name, account_address, chain_id, recipient, \
                 max_amount_wei, fee_cap_wei, valid_until, status, created_at, updated_at) \
                 VALUES ('auth-old', 'w', zeroblob(20), 'eip155:11155111', zeroblob(20), '1000', '1000', 9999999999999, 'active', 1, 1); \
                 INSERT INTO schedule_credentials (authorization_id, ows_wallet_id, ows_key_id, ows_policy_id, account_index, \
                 token, key_file, wallet_file, policy_file, created_at) \
                 VALUES ('auth-old', 'w-1', 'k-1', 'p-1', 0, 'ows_key_OLD-TOKEN-MARKER', '{\"secret\":\"OLD-KEYFILE-MARKER\"}', '{}', '{}', 1); \
                 INSERT INTO scheduled_transactions (id, authorization_id, amount_wei, recurrence, start_local, timezone, \
                 anchor_day, grace_ms, next_index, next_run_at, status, created_at, updated_at) \
                 VALUES ('sched-old', 'auth-old', '1000', 'daily', '2027-01-15T08:00', 'UTC', 15, 3600000, 0, 9999999999, 'active', 1, 1);",
            )
            .await
            .unwrap();
            undo_v7(db).await;
            for table in V5_TABLES {
                db.execute(format!("DROP TABLE {table}").as_str())
                    .await
                    .unwrap();
            }
            db.execute("PRAGMA user_version = 4").await.unwrap();
            *session.db_key
        };
        storage.lock().await.unwrap();
        storage
            .unlock("v4".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.lock().await.unwrap();

        let path = storage.directory("v4").join("wallet.db");
        let mut db = raw_connection(&path, &key).await;
        assert_eq!(user_version(&mut db).await, SCHEMA_VERSION);
        let (status, reason): (String, String) = sqlx::query_as(
            "SELECT status, status_reason FROM scheduled_transactions WHERE id = 'sched-old'",
        )
        .fetch_one(&mut db)
        .await
        .unwrap();
        assert_eq!(status, "blocked");
        assert!(reason.contains("Create this schedule again"), "{reason}");
        let auth: String =
            sqlx::query_scalar("SELECT status FROM schedule_authorizations WHERE id = 'auth-old'")
                .fetch_one(&mut db)
                .await
                .unwrap();
        assert_eq!(auth, "revoked");
        let creds: i64 = sqlx::query_scalar("SELECT count(*) FROM schedule_credentials")
            .fetch_one(&mut db)
            .await
            .unwrap();
        assert_eq!(
            creds, 0,
            "the OWS token and the copy of the wallet secret are deleted"
        );
        db.close().await.unwrap();
    });
}

// ---- schema v6 migration (custom interval schedule recurrences) -------------------------------

#[test]
fn a_v5_database_with_legacy_recurrence_check_upgrades_to_accept_custom_intervals() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("v5".into(), password(PASSWORD))
            .await
            .unwrap();
        let key = {
            let mut guard = storage.session.lock().await;
            let session = guard.as_mut().unwrap();
            let db = &mut session.db;
            // Simulate a v5 database whose scheduled_transactions table still has the pre-v6
            // recurrence CHECK constraint (without `every:[0-9]*m`), plus existing child rows.
            undo_v7(db).await;
            db.execute("PRAGMA foreign_keys = OFF").await.unwrap();
            db.execute("DROP TABLE scheduled_transactions")
                .await
                .unwrap();
            db.execute(
                "CREATE TABLE scheduled_transactions (
                    id TEXT PRIMARY KEY NOT NULL CHECK (length(id) BETWEEN 1 AND 64),
                    authorization_id TEXT NOT NULL UNIQUE REFERENCES schedule_authorizations(id),
                    label TEXT CHECK (label IS NULL OR length(trim(label)) BETWEEN 1 AND 64),
                    amount_wei TEXT NOT NULL CHECK (
                        length(amount_wei) BETWEEN 1 AND 39 AND amount_wei NOT GLOB '*[^0-9]*'
                        AND substr(amount_wei, 1, 1) <> '0'
                    ),
                    recurrence TEXT NOT NULL CHECK (recurrence IN ('once', 'daily', 'weekly', 'monthly')),
                    start_local TEXT NOT NULL CHECK (
                        length(start_local) = 16
                        AND start_local GLOB '[0-9][0-9][0-9][0-9]-[0-1][0-9]-[0-3][0-9]T[0-2][0-9]:[0-5][0-9]'
                    ),
                    timezone TEXT NOT NULL CHECK (length(timezone) BETWEEN 1 AND 64),
                    anchor_day INTEGER NOT NULL CHECK (anchor_day BETWEEN 1 AND 31),
                    grace_ms INTEGER NOT NULL CHECK (grace_ms > 0),
                    next_index INTEGER NOT NULL DEFAULT 0 CHECK (next_index >= 0),
                    next_run_at INTEGER CHECK (next_run_at IS NULL OR next_run_at >= 0),
                    status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'blocked', 'completed', 'cancelled')),
                    status_reason TEXT CHECK (status_reason IS NULL OR length(status_reason) <= 300),
                    last_result TEXT CHECK (last_result IS NULL OR length(last_result) <= 300),
                    created_at INTEGER NOT NULL CHECK (created_at >= 0),
                    updated_at INTEGER NOT NULL CHECK (updated_at >= created_at),
                    CHECK (status <> 'blocked' OR status_reason IS NOT NULL),
                    CHECK (status NOT IN ('active', 'paused') OR next_run_at IS NOT NULL)
                ) STRICT;",
            )
            .await
            .unwrap();
            db.execute(
                "INSERT INTO schedule_authorizations (id, wallet_name, account_address, chain_id, recipient, \
                 max_amount_wei, fee_cap_wei, valid_until, status, created_at, updated_at) \
                 VALUES ('auth-v5', 'w', zeroblob(20), 'eip155:11155111', zeroblob(20), '1000', '1000', 9999999999999, 'active', 1, 1); \
                 INSERT INTO scheduled_transactions (id, authorization_id, amount_wei, recurrence, start_local, timezone, \
                 anchor_day, grace_ms, next_index, next_run_at, status, created_at, updated_at) \
                 VALUES ('sched-v5', 'auth-v5', '1000', 'daily', '2027-01-15T08:00', 'UTC', 15, 3600000, 0, 9999999999, 'active', 1, 1); \
                 INSERT INTO scheduled_occurrences (id, schedule_id, occurrence_index, scheduled_for, deadline_at, status, created_at, updated_at) \
                 VALUES ('occ-v5', 'sched-v5', 0, 9999999999, 10003599999, 'queued', 1, 1);",
            )
            .await
            .unwrap();
            db.execute("PRAGMA foreign_keys = ON").await.unwrap();
            db.execute("PRAGMA user_version = 5").await.unwrap();
            *session.db_key
        };
        storage.lock().await.unwrap();
        storage
            .unlock("v5".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.lock().await.unwrap();

        let path = storage.directory("v5").join("wallet.db");
        let mut db = raw_connection(&path, &key).await;
        assert_eq!(user_version(&mut db).await, SCHEMA_VERSION);

        let existing_rec: String = sqlx::query_scalar(
            "SELECT recurrence FROM scheduled_transactions WHERE id = 'sched-v5'",
        )
        .fetch_one(&mut db)
        .await
        .unwrap();
        assert_eq!(existing_rec, "daily");

        // Inserting a custom-interval recurrence now succeeds and foreign keys remain intact.
        db.execute(
            "INSERT INTO schedule_authorizations (id, wallet_name, account_address, chain_id, recipient, \
             max_amount_wei, fee_cap_wei, valid_until, status, created_at, updated_at) \
             VALUES ('auth-custom', 'w', zeroblob(20), 'eip155:11155111', zeroblob(20), '1000', '1000', 9999999999999, 'active', 1, 1); \
             INSERT INTO scheduled_transactions (id, authorization_id, amount_wei, recurrence, start_local, timezone, \
             anchor_day, grace_ms, next_index, next_run_at, status, created_at, updated_at) \
             VALUES ('sched-custom', 'auth-custom', '1000', 'every:10m', '2027-01-15T08:00', 'UTC', 15, 300000, 0, 9999999999, 'active', 1, 1);",
        )
        .await
        .unwrap();

        let custom_rec: String = sqlx::query_scalar(
            "SELECT recurrence FROM scheduled_transactions WHERE id = 'sched-custom'",
        )
        .fetch_one(&mut db)
        .await
        .unwrap();
        assert_eq!(custom_rec, "every:10m");
        db.close().await.unwrap();
    });
}

#[test]
fn a_v9_profile_gets_price_alerts_and_keeps_its_notifications() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("v9".into(), password(PASSWORD))
            .await
            .unwrap();
        let before = crate::notifications::normalize(
            &crate::notifications::NotificationEvent::new(
                "transaction.received",
                "receive:keep-me",
                1_000,
            )
            .param("amount", "0.5")
            .param("asset", "ETH"),
            crate::notifications::Producer::Rust,
        )
        .unwrap();
        assert!(storage.insert_notification(&before).await.unwrap());
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            undo_v11(db).await;
            db.execute("DROP TABLE price_alerts").await.unwrap();
            db.execute("PRAGMA user_version = 9").await.unwrap();
        }
        storage.lock().await.unwrap();
        storage
            .unlock("v9".into(), password(PASSWORD))
            .await
            .unwrap();
        let kept = storage
            .list_notifications(&Default::default())
            .await
            .unwrap();
        assert_eq!(kept.len(), 1, "the notification survives the rebuild");
        assert_eq!(kept[0].message, "You received 0.5 ETH.");
        let alert = storage
            .create_price_alert("ETH", "below", "1500", "USD", 2_000)
            .await
            .unwrap();
        let fired = crate::notifications::normalize(
            &crate::notifications::NotificationEvent::new(
                "price.alert.triggered",
                format!("price-alert:{}", alert.id),
                3_000,
            )
            .param("asset", "ETH")
            .param("level", "$1,500")
            .param("price", "$1,490.00")
            .variant("below")
            .resource("price_alert", alert.id.clone()),
            crate::notifications::Producer::Rust,
        )
        .unwrap();
        assert!(
            storage
                .fire_price_alert(&alert.id, "1490.00", 3_000, &fired)
                .await
                .unwrap(),
            "category price is accepted"
        );
        assert_eq!(
            storage
                .list_notifications(&Default::default())
                .await
                .unwrap()
                .len(),
            2
        );
    });
}

#[test]
fn a_v10_profile_gains_the_gift_ledger_on_unlock_with_its_data_intact() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("v10".into(), password(PASSWORD))
            .await
            .unwrap();
        storage
            .set("chat", &serde_json::to_string(PRIVATE).unwrap())
            .await
            .unwrap();
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            undo_v11(db).await;
            db.execute("PRAGMA user_version = 10").await.unwrap();
        }
        storage.lock().await.unwrap();
        storage
            .unlock("v10".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("chat").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        let mut guard = storage.session.lock().await;
        let db = &mut guard.as_mut().unwrap().db;
        assert_eq!(user_version(db).await, SCHEMA_VERSION);
        let gifts: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('gifts', 'claimed_gifts')",
        )
        .fetch_one(&mut *db)
        .await
        .unwrap();
        assert_eq!(gifts, 2);
    });
}

#[test]
fn earlier_gift_branch_profiles_at_v9_to_v11_upgrade_to_v12_keeping_gifts() {
    tauri::async_runtime::block_on(async {
        for (version, drop_alerts, drop_ens) in [
            (9_i64, true, true),
            (10_i64, true, false),
            (11_i64, false, false),
        ] {
            let (_dir, storage) = fixture();
            storage
                .create_profile("dev".into(), password(PASSWORD))
                .await
                .unwrap();
            storage.gift_insert(&gifts::gift(0, 0x44)).await.unwrap();
            {
                let mut guard = storage.session.lock().await;
                let db = &mut guard.as_mut().unwrap().db;
                undo_v13(db).await;
                db.execute("DROP TABLE claimed_gifts").await.unwrap();
                if drop_alerts {
                    db.execute("DROP TABLE price_alerts").await.unwrap();
                }
                if drop_ens {
                    db.execute("DROP TABLE ens_payees").await.unwrap();
                }
                db.execute(format!("PRAGMA user_version = {version}").as_str())
                    .await
                    .unwrap();
            }
            storage.lock().await.unwrap();
            storage
                .unlock("dev".into(), password(PASSWORD))
                .await
                .unwrap();
            let list = storage.gifts_list("phrase").await.unwrap();
            assert_eq!(list.len(), 1, "v{version} gifts preserved");
            storage
                .create_price_alert("ETH", "below", "1500", "USD", 2_000)
                .await
                .unwrap();
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            assert_eq!(user_version(db).await, SCHEMA_VERSION);
        }
    });
}

/// A real encrypted profile taken back to v12, holding a confirmed transaction and history details.
/// Returns its tracked rows and its raw key.
async fn v12_profile_with_history(
    storage: &Storage,
) -> (Vec<transactions::TrackedTransaction>, [u8; 32]) {
    storage
        .create_profile("v12".into(), password(PASSWORD))
        .await
        .unwrap();
    storage
        .set("history.tx:x", &serde_json::to_string(PRIVATE).unwrap())
        .await
        .unwrap();
    storage
        .track_transaction("eip155:11155111", [0x22; 32], [0x11; 20], "7")
        .await
        .unwrap();
    let inclusion = transactions::Inclusion {
        block_number: 5,
        block_hash: [0x33; 32],
        receipt_status: 1,
    };
    storage
        .update_tracked_transaction("eip155:11155111", [0x22; 32], "included", Some(inclusion))
        .await
        .unwrap();
    let rows = storage
        .list_tracked_transactions("eip155:11155111", [0x11; 20])
        .await
        .unwrap();
    let key = {
        let mut guard = storage.session.lock().await;
        let session = guard.as_mut().unwrap();
        undo_v13(&mut session.db).await;
        session
            .db
            .execute("PRAGMA user_version = 12")
            .await
            .unwrap();
        *session.db_key
    };
    storage.lock().await.unwrap();
    (rows, key)
}

#[test]
fn a_v12_profile_gains_spending_buckets_with_its_history_unchanged() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        let (before, _) = v12_profile_with_history(&storage).await;
        storage
            .unlock("v12".into(), password(PASSWORD))
            .await
            .unwrap();
        let after = storage
            .list_tracked_transactions("eip155:11155111", [0x11; 20])
            .await
            .unwrap();
        assert_eq!(after, before);
        assert_eq!(
            storage.get("history.tx:x").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        assert_eq!(storage.list_buckets(true).await.unwrap().len(), 8);
        storage
            .assign_transaction_bucket("eip155:11155111", [0x22; 32], "food", 1)
            .await
            .unwrap();
        let mut guard = storage.session.lock().await;
        let db = &mut guard.as_mut().unwrap().db;
        assert_eq!(user_version(db).await, SCHEMA_VERSION);
    });
}

#[test]
fn a_failed_v13_upgrade_rolls_back_to_v12_and_keeps_the_history() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        let (before, key) = v12_profile_with_history(&storage).await;
        let path = storage.directory("v12").join("wallet.db");
        {
            // A conflicting table makes 013 fail midway (after it created spending_buckets).
            let mut db = raw_connection(&path, &key).await;
            db.execute("CREATE TABLE transaction_buckets (conflict INTEGER)")
                .await
                .unwrap();
            db.close().await.unwrap();
        }
        assert!(matches!(
            storage.unlock("v12".into(), password(PASSWORD)).await,
            Err(StorageError::Migration)
        ));
        let mut db = raw_connection(&path, &key).await;
        assert_eq!(user_version(&mut db).await, 12, "still v12");
        let partial: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM sqlite_master WHERE name = 'spending_buckets'",
        )
        .fetch_one(&mut db)
        .await
        .unwrap();
        assert_eq!(partial, 0, "the partial migration was rolled back");
        db.execute("DROP TABLE transaction_buckets").await.unwrap();
        db.close().await.unwrap();
        storage
            .unlock("v12".into(), password(PASSWORD))
            .await
            .unwrap();
        let after = storage
            .list_tracked_transactions("eip155:11155111", [0x11; 20])
            .await
            .unwrap();
        assert_eq!(after, before);
    });
}

mod gifts {
    use super::*;
    use crate::storage::gifts::{GiftStatus, NewClaimedGift, NewGift};

    pub(super) fn gift(index: u32, byte: u8) -> NewGift {
        NewGift {
            wallet: "phrase".into(),
            index,
            address: [byte; 20],
            amount_wei: "10000000000000000".into(),
            protected: index == 1,
            fund_tx_hash: Some([0xab; 32]),
            now_ms: 1_000,
        }
    }

    #[test]
    fn records_lists_and_updates_gifts_per_wallet() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = fixture();
            storage
                .create_profile("p".into(), password(PASSWORD))
                .await
                .unwrap();
            storage.gift_insert(&gift(0, 0x11)).await.unwrap();
            storage.gift_insert(&gift(1, 0x22)).await.unwrap();
            storage
                .gift_insert(&NewGift {
                    wallet: "other".into(),
                    ..gift(0, 0x33)
                })
                .await
                .unwrap();
            let list = storage.gifts_list("phrase").await.unwrap();
            assert_eq!(list.len(), 2);
            assert_eq!(list[0].index, 1, "newest first");
            assert_eq!(list[0].protected, Some(true));
            assert_eq!(
                list[1].address,
                format!("{}", alloy_primitives::Address::from([0x11; 20]))
            );
            assert_eq!(list[1].status, "funded");
            assert_eq!(
                list[1].expires_at.unwrap() - list[1].created_at,
                7.0 * 24.0 * 3600.0 * 1000.0
            );
            assert!(
                storage
                    .gift_set_status("phrase", 0, GiftStatus::TakenBack)
                    .await
                    .unwrap()
            );
            assert!(
                !storage
                    .gift_set_status("phrase", 9, GiftStatus::TakenBack)
                    .await
                    .unwrap()
            );
            let list = storage.gifts_list("phrase").await.unwrap();
            assert_eq!(list[1].status, "taken_back");
            assert!(
                storage
                    .wallet_owns_gift("phrase", [0x11; 20])
                    .await
                    .unwrap()
            );
            assert!(!storage.wallet_owns_gift("other", [0x11; 20]).await.unwrap());
            assert!(
                !storage
                    .wallet_owns_gift("phrase", [0x99; 20])
                    .await
                    .unwrap()
            );
            // The same gift twice is refused.
            assert!(storage.gift_insert(&gift(0, 0x11)).await.is_err());
        });
    }

    #[test]
    fn gifts_need_unlocked_data() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = fixture();
            assert!(matches!(
                storage.gifts_list("phrase").await,
                Err(StorageError::Locked)
            ));
            assert!(matches!(
                storage.wallet_owns_gift("phrase", [0x11; 20]).await,
                Err(StorageError::Locked)
            ));
            assert!(matches!(
                storage.claimed_gifts_list("phrase").await,
                Err(StorageError::Locked)
            ));
        });
    }

    #[test]
    fn records_and_lists_claimed_gifts_per_wallet() {
        tauri::async_runtime::block_on(async {
            let (_dir, storage) = fixture();
            storage
                .create_profile("c".into(), password(PASSWORD))
                .await
                .unwrap();
            storage
                .claimed_gift_insert(&NewClaimedGift {
                    wallet: "bob".into(),
                    gift_address: [0x11; 20],
                    to_address: [0x22; 20],
                    amount_wei: "4950000000000000".into(),
                    protected: true,
                    claim_tx_hash: [0xcd; 32],
                    claimed_at: 2_000,
                })
                .await
                .unwrap();
            let rows = storage.claimed_gifts_list("bob").await.unwrap();
            assert_eq!(rows.len(), 1);
            assert!(rows[0].protected);
            assert_eq!(rows[0].amount_wei, "4950000000000000");
            assert!(
                storage
                    .wallet_claimed_gift("bob", [0x11; 20])
                    .await
                    .unwrap()
            );
            assert!(
                !storage
                    .wallet_claimed_gift("alice", [0x11; 20])
                    .await
                    .unwrap()
            );
            assert!(
                storage
                    .claimed_gifts_list("alice")
                    .await
                    .unwrap()
                    .is_empty()
            );
        });
    }
}

#[test]
fn a_v14_profile_gains_the_payment_link_tables_with_its_data_unchanged() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("v14".into(), password(PASSWORD))
            .await
            .unwrap();
        storage
            .set("history.tx:x", &serde_json::to_string(PRIVATE).unwrap())
            .await
            .unwrap();
        assert_eq!(storage.list_buckets(true).await.unwrap().len(), 8);
        {
            let mut guard = storage.session.lock().await;
            let session = guard.as_mut().unwrap();
            undo_v15(&mut session.db).await;
            session
                .db
                .execute("PRAGMA user_version = 14")
                .await
                .unwrap();
        }
        storage.lock().await.unwrap();
        storage
            .unlock("v14".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("history.tx:x").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        assert_eq!(
            storage.list_buckets(true).await.unwrap().len(),
            8,
            "earlier data untouched"
        );
        assert!(storage.payment_requests().await.unwrap().is_empty());
        assert!(storage.pending_payment_links().await.unwrap().is_empty());
        let mut guard = storage.session.lock().await;
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut guard.as_mut().unwrap().db)
            .await
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    });
}

async fn has_owner_column(db: &mut SqliteConnection) -> bool {
    sqlx::query_scalar::<_, i64>(
        "SELECT count(*) FROM pragma_table_info('schedule_authorizations') WHERE name = 'owner_address'",
    )
    .fetch_one(db)
    .await
    .unwrap()
        == 1
}

#[test]
fn a_v16_profile_gains_the_schedule_owner_column_with_its_data_unchanged() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("v16".into(), password(PASSWORD))
            .await
            .unwrap();
        storage
            .set("history.tx:x", &serde_json::to_string(PRIVATE).unwrap())
            .await
            .unwrap();
        {
            let mut guard = storage.session.lock().await;
            let session = guard.as_mut().unwrap();
            undo_v17(&mut session.db).await;
            assert!(!has_owner_column(&mut session.db).await);
            session
                .db
                .execute("PRAGMA user_version = 16")
                .await
                .unwrap();
        }
        storage.lock().await.unwrap();
        storage
            .unlock("v16".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("history.tx:x").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        assert!(storage.payment_requests().await.unwrap().is_empty());
        let mut guard = storage.session.lock().await;
        let db = &mut guard.as_mut().unwrap().db;
        assert!(has_owner_column(db).await);
        assert_eq!(user_version(db).await, SCHEMA_VERSION);
    });
}

/// Dev builds shipped the schedule owner as v15 (before payment links and the ledger took v15 and v16)
/// and then as v16 (before the ledger took v16): such a profile has the column but lacks those tables.
/// Unlock adds them and ends at the current version.
#[test]
fn interim_profiles_with_the_owner_column_gain_the_tables_they_lack() {
    tauri::async_runtime::block_on(async {
        let interim_v15: &[&str] = &[
            "DROP TABLE ledger",
            "DROP TABLE incoming_payment_links",
            "DROP TABLE payment_replay",
            "DROP TABLE payment_requests",
            "PRAGMA user_version = 15",
        ];
        let interim_v16: &[&str] = &["DROP TABLE ledger", "PRAGMA user_version = 16"];
        for (id, undo) in [("interim15", interim_v15), ("interim16", interim_v16)] {
            let (_dir, storage) = fixture();
            storage
                .create_profile(id.into(), password(PASSWORD))
                .await
                .unwrap();
            storage
                .set("history.tx:x", &serde_json::to_string(PRIVATE).unwrap())
                .await
                .unwrap();
            {
                let mut guard = storage.session.lock().await;
                let session = guard.as_mut().unwrap();
                undo_v18(&mut session.db).await;
                for sql in undo {
                    session.db.execute(*sql).await.unwrap();
                }
                assert!(has_owner_column(&mut session.db).await);
            }
            storage.lock().await.unwrap();
            storage.unlock(id.into(), password(PASSWORD)).await.unwrap();
            assert_eq!(
                storage.get("history.tx:x").await.unwrap(),
                Some(serde_json::to_string(PRIVATE).unwrap())
            );
            assert!(storage.payment_requests().await.unwrap().is_empty());
            assert!(storage.pending_payment_links().await.unwrap().is_empty());
            storage
                .ledger_note(crate::signing::ledger::Kind::Review, serde_json::json!({}))
                .await;
            assert_eq!(
                storage.ledger_export().await.unwrap().entries.len(),
                1,
                "{id}"
            );
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            assert!(has_owner_column(db).await);
            assert_eq!(user_version(db).await, SCHEMA_VERSION);
        }
    });
}

#[test]
fn erasing_the_profile_deletes_it_and_a_new_password_can_be_set() {
    tauri::async_runtime::block_on(async {
        let (dir, storage) = fixture();
        let database = dir.path().join("profiles/profile-device/wallet.db");
        storage
            .create_profile("device".into(), password(PASSWORD))
            .await
            .unwrap();
        assert!(database.is_file());

        storage.erase_profile("device").await.unwrap();
        assert!(!storage.profile_exists("device"));
        assert!(!database.exists());
        assert!(!storage.status().await.unlocked);
        assert!(matches!(
            storage.unlock("device".into(), password(PASSWORD)).await,
            Err(StorageError::Unlock)
        ));

        storage
            .create_profile("device".into(), password(NEW_PASSWORD))
            .await
            .unwrap();
        assert!(database.is_file());
        storage.erase_profile("device").await.unwrap();
        storage.erase_profile("device").await.unwrap();
        assert!(matches!(
            storage.erase_profile("../x").await,
            Err(StorageError::InvalidId)
        ));
    });
}

#[test]
fn a_v15_profile_gains_the_ledger_on_unlock_with_its_data_intact() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("v15".into(), password(PASSWORD))
            .await
            .unwrap();
        storage
            .set("chat", &serde_json::to_string(PRIVATE).unwrap())
            .await
            .unwrap();
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            undo_v16(db).await;
            db.execute("PRAGMA user_version = 15").await.unwrap();
        }
        storage.lock().await.unwrap();
        storage
            .unlock("v15".into(), password(PASSWORD))
            .await
            .unwrap();
        assert_eq!(
            storage.get("chat").await.unwrap(),
            Some(serde_json::to_string(PRIVATE).unwrap())
        );
        storage
            .ledger_note(crate::signing::ledger::Kind::Review, serde_json::json!({}))
            .await;
        assert_eq!(storage.ledger_export().await.unwrap().entries.len(), 1);
    });
}

#[test]
fn a_v15_profile_from_the_ledger_branch_gains_payment_links_and_keeps_its_ledger() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = fixture();
        storage
            .create_profile("early".into(), password(PASSWORD))
            .await
            .unwrap();
        storage
            .ledger_note(crate::signing::ledger::Kind::Review, serde_json::json!({}))
            .await;
        {
            // What wallet/ledger wrote before the renumbering: the ledger at v15, no payment links.
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            undo_v18(db).await;
            db.execute("DROP TABLE incoming_payment_links")
                .await
                .unwrap();
            db.execute("DROP TABLE payment_replay").await.unwrap();
            db.execute("DROP TABLE payment_requests").await.unwrap();
            db.execute("PRAGMA user_version = 15").await.unwrap();
        }
        storage.lock().await.unwrap();
        storage
            .unlock("early".into(), password(PASSWORD))
            .await
            .unwrap();
        let export = storage.ledger_export().await.unwrap();
        assert_eq!(export.entries.len(), 1, "the ledger's entries are kept");
        assert!(export.verify.ok);
        let mut guard = storage.session.lock().await;
        let db = &mut guard.as_mut().unwrap().db;
        for table in [
            "payment_requests",
            "payment_replay",
            "incoming_payment_links",
        ] {
            assert!(super::table_exists(db, table).await.unwrap(), "{table}");
        }
    });
}

#[test]
fn api_keys_survive_a_relock_stay_encrypted_and_clear_when_empty() {
    tauri::async_runtime::block_on(async {
        let (dir, storage) = fixture();
        const KEY: &str = "sk-test-only-API-KEY-MARKER-51e0";
        assert!(storage.api_key_set("nearai", KEY).await.is_err(), "locked");
        storage
            .create_profile("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        storage.api_key_set("nearai", KEY).await.unwrap();
        storage
            .api_key_set("openrouter", "sk-or-test")
            .await
            .unwrap();
        storage.lock().await.unwrap();
        assert_not_present(dir.path(), &[KEY.as_bytes()]);

        storage
            .unlock("alice".into(), password(PASSWORD))
            .await
            .unwrap();
        let keys = storage.api_keys().await.unwrap();
        assert_eq!(keys.len(), 2);
        assert!(keys.iter().any(|(k, v)| k == "nearai" && v.as_str() == KEY));
        storage.api_key_set("nearai", "").await.unwrap();
        let keys = storage.api_keys().await.unwrap();
        assert_eq!(
            keys.iter().map(|(k, _)| k.as_str()).collect::<Vec<_>>(),
            ["openrouter"]
        );
        assert!(
            storage.api_key_set("tavily", "x").await.is_err(),
            "only the listed kinds"
        );
        storage
            .api_key_set("websearch", "exa:exa-test-key")
            .await
            .unwrap();
        assert!(
            storage
                .api_keys()
                .await
                .unwrap()
                .iter()
                .any(|(k, v)| k == "websearch" && v.as_str() == "exa:exa-test-key")
        );
        storage.lock().await.unwrap();
    });
}
