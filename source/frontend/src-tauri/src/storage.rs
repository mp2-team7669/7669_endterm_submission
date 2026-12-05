//! Password-unlocked, per-ID SQLCipher storage. No plaintext fallback or stored password.
use aes_gcm::{
    Aes256Gcm, KeyInit, Nonce,
    aead::{Aead, Payload},
};
use argon2::{Algorithm, Argon2, Params, Version};
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sqlx::{
    ConnectOptions, Connection, Executor, SqliteConnection,
    sqlite::{SqliteConnectOptions, SqliteJournalMode, SqliteSynchronous},
};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::Write,
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicU32},
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;
use tokio::sync::Mutex;
use zeroize::Zeroizing;

const SCHEMA: &str = include_str!("../schema/001_local_storage.sql");
const SCHEMA_V2: &str = include_str!("../schema/002_scheduled_transactions.sql");
const SCHEMA_V3: &str = include_str!("../schema/003_notifications.sql");
const SCHEMA_V4: &str = include_str!("../schema/004_chat_memory.sql");
const SCHEMA_V5: &str = include_str!("../schema/005_schedule_signing_keys.sql");
const SCHEMA_V6: &str = include_str!("../schema/006_custom_schedule_recurrence.sql");
const SCHEMA_V7: &str = include_str!("../schema/007_lane_b_grants.sql");
const SCHEMA_V8: &str = include_str!("../schema/008_light_client.sql");
const SCHEMA_V9: &str = include_str!("../schema/009_ens_payees.sql");
const SCHEMA_V10: &str = include_str!("../schema/010_price_alerts.sql");
const SCHEMA_V11: &str = include_str!("../schema/011_gifts.sql");
const SCHEMA_V12: &str = include_str!("../schema/012_claimed_gifts.sql");
const SCHEMA_V13: &str = include_str!("../schema/013_spending_buckets.sql");
const SCHEMA_V14: &str = include_str!("../schema/014_stealth_payments.sql");
const SCHEMA_V15: &str = include_str!("../schema/015_payment_links.sql");
const SCHEMA_V16: &str = include_str!("../schema/016_ledger.sql");
const SCHEMA_V17: &str = include_str!("../schema/017_schedule_owner.sql");
const SCHEMA_V18: &str = include_str!("../schema/018_gift_lifecycle.sql");
const SCHEMA_V19: &str = include_str!("../schema/019_only_contacts.sql");
const SCHEMA_V20: &str = include_str!("../schema/020_api_keys.sql");
const SCHEMA_V21: &str = include_str!("../schema/021_web_search_key.sql");
/// The active schema version. Unlock applies every missing migration in order to v1–v12 profiles.
pub(crate) const SCHEMA_VERSION: i64 = 21;
const MEMORY_KIB: u32 = 131_072;
const ITERATIONS: u32 = 3;

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("Local data is locked. Log in to unlock it.")]
    Locked,
    #[error("Unable to unlock local data with that ID and password.")]
    Unlock,
    #[error("Use an ID of 1–64 lowercase letters, digits, hyphens or underscores.")]
    InvalidId,
    #[error("Use a password of at least 8 characters and at most 1024 bytes.")]
    WeakPassword,
    #[error("That local ID already exists.")]
    Exists,
    #[error("Lock the current profile first, or close its other app instance.")]
    Busy,
    #[error("Local encrypted storage could not be opened. No plaintext fallback was used.")]
    Database,
    #[error("This build does not have SQLCipher encryption enabled.")]
    MissingCipher,
    #[error("Unable to save local storage files.")]
    Files,
    #[error(
        "This local profile uses a schema this version of PAWS does not support. It was not changed."
    )]
    UnsupportedVersion,
    #[error("Local data could not be upgraded to this version of PAWS. Nothing was changed.")]
    Migration,
    #[error(
        "Another payment from this account is being signed or broadcast. Try again in a moment."
    )]
    LaneBusy,
    #[error(
        "Maximum followed token limit reached (200). Remove an existing token before adding another."
    )]
    TokenLimit,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Kdf {
    algorithm: String,
    memory_kib: u32,
    iterations: u32,
    parallelism: u32,
    salt: [u8; 16],
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Metadata {
    format_version: u32,
    account_id: String,
    login_id: String,
    kdf: Kdf,
    nonce: [u8; 12],
    wrapped_db_key: Vec<u8>,
}

#[derive(Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct StorageStatus {
    pub unlocked: bool,
    pub login_id: Option<String>,
    pub device_profile_exists: bool,
}

struct Session {
    login_id: String,
    db_key: Zeroizing<[u8; 32]>,
    db: SqliteConnection,
    open_wallets: HashMap<String, Instant>,
    // Wrong PINs since the device password unlocked this session (`secrets::MAX_WRONG_PINS`).
    wrong_pins: Arc<AtomicU32>,
    // The ledger key the last right PIN opened, until the ledger anchors with it (storage/ledger.rs).
    ledger_key: Option<Zeroizing<[u8; 32]>>,
    // An OS lock prevents another app instance from changing this profile's key wrapper.
    _lock: File,
}

pub struct Storage {
    root: PathBuf,
    session: Arc<Mutex<Option<Session>>>,
    /// Incremented on every successful unlock/signup, so the scheduler can tell a new session
    /// (and run crash recovery) from one it has already seen.
    generation: std::sync::atomic::AtomicU64,
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-' || c == b'_')
}

fn validate_password(password: &str) -> Result<(), StorageError> {
    if password.chars().count() < 8 || password.len() > 1024 {
        return Err(StorageError::WeakPassword);
    }
    Ok(())
}

fn random<const N: usize>() -> Result<[u8; N], StorageError> {
    let mut bytes = [0; N];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(|_| StorageError::Files)?;
    Ok(bytes)
}

fn password_key(password: &str, kdf: &Kdf) -> Result<Zeroizing<[u8; 32]>, StorageError> {
    // Format v1 has fixed, bounded costs. Never honor attacker-selected work factors.
    if password.len() > 1024
        || kdf.algorithm != "argon2id-v19"
        || kdf.memory_kib != MEMORY_KIB
        || kdf.iterations != ITERATIONS
        || kdf.parallelism != 1
    {
        return Err(StorageError::Unlock);
    }
    let params = Params::new(kdf.memory_kib, kdf.iterations, kdf.parallelism, Some(32))
        .map_err(|_| StorageError::Unlock)?;
    let mut key = Zeroizing::new([0; 32]);
    Argon2::new(Algorithm::Argon2id, Version::V0x13, params)
        .hash_password_into(password.as_bytes(), &kdf.salt, key.as_mut())
        .map_err(|_| StorageError::Unlock)?;
    Ok(key)
}

fn associated_data(metadata: &Metadata) -> Result<Vec<u8>, StorageError> {
    // Bind the wrapper to the profile, purpose, version, and KDF settings.
    serde_json::to_vec(&(
        "paws/database-key",
        metadata.format_version,
        &metadata.account_id,
        &metadata.login_id,
        &metadata.kdf,
    ))
    .map_err(|_| StorageError::Files)
}

fn wrap_key(
    login_id: &str,
    account_id: String,
    password: &str,
    db_key: &[u8],
) -> Result<Metadata, StorageError> {
    let mut metadata = Metadata {
        format_version: 1,
        account_id,
        login_id: login_id.to_owned(),
        kdf: Kdf {
            algorithm: "argon2id-v19".into(),
            memory_kib: MEMORY_KIB,
            iterations: ITERATIONS,
            parallelism: 1,
            salt: random()?,
        },
        nonce: random()?,
        wrapped_db_key: Vec::new(),
    };
    let key = password_key(password, &metadata.kdf)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| StorageError::Files)?;
    metadata.wrapped_db_key = cipher
        .encrypt(
            Nonce::from_slice(&metadata.nonce),
            Payload {
                msg: db_key,
                aad: &associated_data(&metadata)?,
            },
        )
        .map_err(|_| StorageError::Files)?;
    Ok(metadata)
}

fn unwrap_key(
    metadata: &Metadata,
    login_id: &str,
    password: &str,
) -> Result<Zeroizing<[u8; 32]>, StorageError> {
    if metadata.format_version != 1
        || metadata.login_id != login_id
        || metadata.account_id.len() != 32
        || !metadata.account_id.bytes().all(|c| c.is_ascii_hexdigit())
        || metadata.wrapped_db_key.len() != 48
    {
        return Err(StorageError::Unlock);
    }
    let key = password_key(password, &metadata.kdf)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| StorageError::Unlock)?;
    let plaintext = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&metadata.nonce),
                Payload {
                    msg: &metadata.wrapped_db_key,
                    aad: &associated_data(metadata)?,
                },
            )
            .map_err(|_| StorageError::Unlock)?,
    );
    let mut db_key = Zeroizing::new([0; 32]);
    if plaintext.len() != db_key.len() {
        return Err(StorageError::Unlock);
    }
    db_key.copy_from_slice(&plaintext);
    Ok(db_key)
}

fn private_directory(path: &Path) -> Result<(), StorageError> {
    fs::create_dir_all(path).map_err(|_| StorageError::Files)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))
            .map_err(|_| StorageError::Files)?;
    }
    Ok(())
}

fn read_metadata(directory: &Path) -> Result<Metadata, StorageError> {
    let path = directory.join("account.json");
    if fs::metadata(&path).map_err(|_| StorageError::Unlock)?.len() > 4096 {
        return Err(StorageError::Unlock);
    }
    serde_json::from_slice(&fs::read(path).map_err(|_| StorageError::Unlock)?)
        .map_err(|_| StorageError::Unlock)
}

fn save_metadata(directory: &Path, metadata: &Metadata) -> Result<(), StorageError> {
    // Sync a complete wrapper before atomically replacing the previous metadata.
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| StorageError::Files)?;
    serde_json::to_writer(file.as_file_mut(), metadata).map_err(|_| StorageError::Files)?;
    file.write_all(b"\n").map_err(|_| StorageError::Files)?;
    file.as_file().sync_all().map_err(|_| StorageError::Files)?;
    file.persist(directory.join("account.json"))
        .map_err(|_| StorageError::Files)?;
    #[cfg(unix)]
    File::open(directory)
        .and_then(|f| f.sync_all())
        .map_err(|_| StorageError::Files)?;
    Ok(())
}

fn profile_lock(directory: &Path) -> Result<File, StorageError> {
    let file = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(directory.join(".lock"))
        .map_err(|_| StorageError::Unlock)?;
    match file.try_lock() {
        Ok(()) => Ok(file),
        Err(std::fs::TryLockError::WouldBlock) => Err(StorageError::Busy),
        Err(std::fs::TryLockError::Error(err)) => {
            // Android's OS sandbox enforces single-instance per app, and SELinux / FUSE filesystems
            // can reject flock(2) with EACCES/EPERM/ENOSYS; don't misreport that as another instance.
            if cfg!(target_os = "android") {
                eprintln!(
                    "[storage] profile lock unsupported on Android ({err}); continuing with in-process session lock"
                );
                Ok(file)
            } else {
                Err(StorageError::Busy)
            }
        }
    }
}

async fn open_database(
    path: &Path,
    key: &[u8],
    create: bool,
) -> Result<SqliteConnection, StorageError> {
    // SQLx explicitly executes its SQLCipher key pragma before other pragmas.
    // Disable statement logging so setup SQL cannot disclose the raw database key.
    let key_sql = Zeroizing::new(format!("\"x'{}'\"", hex::encode(key)));
    let options = SqliteConnectOptions::new()
        .filename(path)
        .create_if_missing(create)
        .pragma("key", key_sql.as_str().to_owned())
        .pragma("cipher_memory_security", "ON")
        .pragma("temp_store", "MEMORY")
        .foreign_keys(true)
        .journal_mode(SqliteJournalMode::Wal)
        .synchronous(SqliteSynchronous::Full)
        .busy_timeout(Duration::from_secs(5))
        .disable_statement_logging();
    let mut db = SqliteConnection::connect_with(&options)
        .await
        .map_err(|_| StorageError::Database)?;
    let version: Option<String> = sqlx::query_scalar("PRAGMA cipher_version")
        .fetch_optional(&mut db)
        .await
        .map_err(|_| StorageError::MissingCipher)?;
    if version.is_none_or(|v| v.is_empty()) {
        return Err(StorageError::MissingCipher);
    }
    sqlx::query_scalar::<_, i64>("SELECT count(*) FROM sqlite_master")
        .fetch_one(&mut db)
        .await
        .map_err(|_| StorageError::Database)?;
    if create {
        let mut tx = db.begin().await.map_err(|_| StorageError::Database)?;
        tx.execute("CREATE TABLE kv (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL CHECK (json_valid(value))) STRICT")
            .await.map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V2)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V3)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V4)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V5)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V6)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V7)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V8)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V9)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V10)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V11)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V12)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V13)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V14)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V15)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V16)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V17)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V18)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V19)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V20)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.execute(SCHEMA_V21)
            .await
            .map_err(|_| StorageError::Database)?;
        tx.commit().await.map_err(|_| StorageError::Database)?;
    }
    // Check page integrity before any migration writes to the file.
    let integrity = sqlx::query("PRAGMA cipher_integrity_check")
        .fetch_all(&mut db)
        .await
        .map_err(|_| StorageError::Database)?;
    if !integrity.is_empty() {
        return Err(StorageError::Database);
    }
    match schema_version(&mut db).await? {
        SCHEMA_VERSION => {}
        // Every step up to the current version runs in ONE transaction.
        1 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V2, SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8,
                    SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_V14,
                    SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18, SCHEMA_V19, SCHEMA_V20,
                    SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        2 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V3, SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9,
                    SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_V14, SCHEMA_V15,
                    SCHEMA_V16, SCHEMA_V17, SCHEMA_V18, SCHEMA_V19, SCHEMA_V20, SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        3 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V4, SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10,
                    SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_V14, SCHEMA_V15, SCHEMA_V16,
                    SCHEMA_V17, SCHEMA_V18, SCHEMA_V19, SCHEMA_V20, SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        4 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V5, SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10, SCHEMA_V11,
                    SCHEMA_V12, SCHEMA_V13, SCHEMA_V14, SCHEMA_V15, SCHEMA_V16, SCHEMA_V17,
                    SCHEMA_V18, SCHEMA_V19, SCHEMA_V20, SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        5 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V6, SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12,
                    SCHEMA_V13, SCHEMA_V14, SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18,
                    SCHEMA_V19, SCHEMA_V20, SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        6 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V7, SCHEMA_V8, SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12,
                    SCHEMA_V13, SCHEMA_V14, SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18,
                    SCHEMA_V19, SCHEMA_V20, SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        7 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V8, SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13,
                    SCHEMA_V14, SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18, SCHEMA_V19,
                    SCHEMA_V20, SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        8 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V9, SCHEMA_V10, SCHEMA_V11, SCHEMA_V12, SCHEMA_V13, SCHEMA_V14,
                    SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18, SCHEMA_V19, SCHEMA_V20,
                    SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        // Profiles created on earlier `wallet/gift-links` commits may already carry `gifts` at
        // version 9/10/11 without `ens_payees` / `price_alerts` / `claimed_gifts`.
        9..=11 => {
            let has_ens = table_exists(&mut db, "ens_payees").await?;
            let has_alerts = table_exists(&mut db, "price_alerts").await?;
            let has_gifts = table_exists(&mut db, "gifts").await?;
            let has_claimed = table_exists(&mut db, "claimed_gifts").await?;
            let mut steps: Vec<&str> = Vec::new();
            if !has_ens {
                steps.push(SCHEMA_V9);
            }
            if !has_alerts {
                steps.push(SCHEMA_V10);
            }
            if !has_gifts {
                steps.push(SCHEMA_V11);
            }
            if !has_claimed {
                steps.push(SCHEMA_V12);
            } else {
                steps.push("PRAGMA user_version = 12;");
            }
            steps.push(SCHEMA_V13);
            steps.push(SCHEMA_V14);
            steps.push(SCHEMA_V15);
            steps.push(SCHEMA_V16);
            steps.push(SCHEMA_V17);
            steps.push(SCHEMA_V18);
            steps.push(SCHEMA_V19);
            steps.push(SCHEMA_V20);
            steps.push(SCHEMA_V21);
            migrate(&mut db, &steps, SCHEMA_VERSION).await?;
        }
        12 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V13, SCHEMA_V14, SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18,
                    SCHEMA_V19, SCHEMA_V20, SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        13 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V14, SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18, SCHEMA_V19,
                    SCHEMA_V20, SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        14 => {
            migrate(
                &mut db,
                &[
                    SCHEMA_V15, SCHEMA_V16, SCHEMA_V17, SCHEMA_V18, SCHEMA_V19, SCHEMA_V20,
                    SCHEMA_V21,
                ],
                SCHEMA_VERSION,
            )
            .await?
        }
        // Branches numbered their migrations before landing, so a v15 or v16 profile may lack any of
        // payment links (main's v15), the ledger (`wallet/ledger`, first v15) or the schedule owner
        // (a dev build of it, first v15 then v16). Add whatever is missing.
        15 | 16 => {
            let mut steps: Vec<&str> = Vec::new();
            if !table_exists(&mut db, "payment_requests").await? {
                steps.push(SCHEMA_V15);
            }
            if !table_exists(&mut db, "ledger").await? {
                steps.push(SCHEMA_V16);
            }
            if column_exists(&mut db, "schedule_authorizations", "owner_address").await? {
                steps.push("PRAGMA user_version = 17;");
            } else {
                steps.push(SCHEMA_V17);
            }
            steps.push(SCHEMA_V18);
            steps.push(SCHEMA_V19);
            steps.push(SCHEMA_V20);
            steps.push(SCHEMA_V21);
            migrate(&mut db, &steps, SCHEMA_VERSION).await?;
        }
        17 => {
            migrate(
                &mut db,
                &[SCHEMA_V18, SCHEMA_V19, SCHEMA_V20, SCHEMA_V21],
                SCHEMA_VERSION,
            )
            .await?
        }
        18 => {
            migrate(
                &mut db,
                &[SCHEMA_V19, SCHEMA_V20, SCHEMA_V21],
                SCHEMA_VERSION,
            )
            .await?
        }
        19 => migrate(&mut db, &[SCHEMA_V20, SCHEMA_V21], SCHEMA_VERSION).await?,
        20 => migrate(&mut db, &[SCHEMA_V21], SCHEMA_VERSION).await?,
        _ => return Err(StorageError::UnsupportedVersion),
    }
    if schema_version(&mut db).await? != SCHEMA_VERSION {
        return Err(StorageError::Database);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o600))
            .map_err(|_| StorageError::Files)?;
    }
    Ok(db)
}

async fn table_exists(db: &mut SqliteConnection, name: &str) -> Result<bool, StorageError> {
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name = ?")
            .bind(name)
            .fetch_one(db)
            .await
            .map_err(|_| StorageError::Database)?;
    Ok(count > 0)
}

async fn column_exists(
    db: &mut SqliteConnection,
    table: &str,
    column: &str,
) -> Result<bool, StorageError> {
    let count: i64 = sqlx::query_scalar("SELECT count(*) FROM pragma_table_info(?) WHERE name = ?")
        .bind(table)
        .bind(column)
        .fetch_one(db)
        .await
        .map_err(|_| StorageError::Database)?;
    Ok(count > 0)
}

async fn schema_version(db: &mut SqliteConnection) -> Result<i64, StorageError> {
    sqlx::query_scalar("PRAGMA user_version")
        .fetch_one(db)
        .await
        .map_err(|_| StorageError::Database)
}

/// Applies numbered migrations in a single transaction. Any failure (SQL error, wrong
/// resulting version, foreign-key violation, failed integrity check) rolls everything back,
/// leaving the previous version and its data untouched.
async fn migrate(db: &mut SqliteConnection, steps: &[&str], to: i64) -> Result<(), StorageError> {
    // SQLite ignores PRAGMA foreign_keys inside a transaction; disable around table-rebuild
    // migrations and verify everything via PRAGMA foreign_key_check before committing.
    db.execute("PRAGMA foreign_keys = OFF")
        .await
        .map_err(|_| StorageError::Migration)?;
    let mut tx = db.begin().await.map_err(|_| StorageError::Migration)?;
    let result = async {
        for sql in steps {
            tx.execute(*sql)
                .await
                .map_err(|_| StorageError::Migration)?;
        }
        let version: i64 = sqlx::query_scalar("PRAGMA user_version")
            .fetch_one(&mut *tx)
            .await
            .map_err(|_| StorageError::Migration)?;
        let foreign_keys = sqlx::query("PRAGMA foreign_key_check")
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| StorageError::Migration)?;
        let integrity: Vec<String> = sqlx::query_scalar("PRAGMA integrity_check")
            .fetch_all(&mut *tx)
            .await
            .map_err(|_| StorageError::Migration)?;
        if version != to || !foreign_keys.is_empty() || integrity != ["ok"] {
            return Err(StorageError::Migration);
        }
        Ok(())
    }
    .await;
    let outcome = match result {
        Ok(()) => tx.commit().await.map_err(|_| StorageError::Migration),
        Err(error) => {
            let _ = tx.rollback().await;
            Err(error)
        }
    };
    let fk_restore = db
        .execute("PRAGMA foreign_keys = ON")
        .await
        .map_err(|_| StorageError::Migration);
    outcome?;
    fk_restore?;
    Ok(())
}

impl Storage {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            session: Arc::new(Mutex::new(None)),
            generation: std::sync::atomic::AtomicU64::new(0),
        }
    }

    /// The current session's number, or None while locked. Changes on every unlock.
    pub async fn session_generation(&self) -> Option<u64> {
        let guard = self.session.lock().await;
        guard
            .as_ref()
            .map(|_| self.generation.load(std::sync::atomic::Ordering::SeqCst))
    }

    fn directory(&self, id: &str) -> PathBuf {
        self.root.join(format!("profile-{id}"))
    }

    /// Whether a profile with this ID was created on this computer (its directory exists).
    pub(crate) fn profile_exists(&self, id: &str) -> bool {
        valid_id(id) && self.directory(id).is_dir()
    }

    pub async fn status(&self) -> StorageStatus {
        let guard = self.session.lock().await;
        StorageStatus {
            unlocked: guard.is_some(),
            login_id: guard.as_ref().map(|s| s.login_id.clone()),
            device_profile_exists: self.profile_exists("device"),
        }
    }

    pub async fn create_profile(
        &self,
        id: String,
        password: Zeroizing<String>,
    ) -> Result<(), StorageError> {
        if !valid_id(&id) {
            return Err(StorageError::InvalidId);
        }
        validate_password(&password)?;
        let mut guard = self.session.lock().await;
        if guard.is_some() {
            return Err(StorageError::Busy);
        }
        private_directory(&self.root)?;
        let directory = self.directory(&id);
        fs::create_dir(&directory).map_err(|e| {
            if e.kind() == std::io::ErrorKind::AlreadyExists {
                StorageError::Exists
            } else {
                StorageError::Files
            }
        })?;
        private_directory(&directory)?;
        let result = async {
            let lock = profile_lock(&directory)?;
            let login_id = id.clone();
            let (key, metadata) = tauri::async_runtime::spawn_blocking(move || {
                let key = Zeroizing::new(random::<32>()?);
                let metadata = wrap_key(
                    &login_id,
                    hex::encode(random::<16>()?),
                    &password,
                    key.as_ref(),
                )?;
                Ok::<_, StorageError>((key, metadata))
            })
            .await
            .map_err(|_| StorageError::Files)??;
            let db = open_database(&directory.join("wallet.db"), key.as_ref(), true).await?;
            if let Err(error) = save_metadata(&directory, &metadata) {
                let _ = db.close().await;
                return Err(error);
            }
            Ok(Session {
                login_id: id,
                db_key: key,
                db,
                _lock: lock,
                open_wallets: HashMap::new(),
                wrong_pins: Arc::default(),
                ledger_key: None,
            })
        }
        .await;
        match result {
            Ok(session) => {
                self.generation
                    .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                *guard = Some(session);
                Ok(())
            }
            Err(error) => {
                // Only this call's newly created profile is eligible for cleanup.
                let _ = fs::remove_dir_all(directory);
                Err(error)
            }
        }
    }

    pub async fn unlock(
        &self,
        id: String,
        password: Zeroizing<String>,
    ) -> Result<(), StorageError> {
        if !valid_id(&id) {
            return Err(StorageError::Unlock);
        }
        let mut guard = self.session.lock().await;
        if guard.is_some() {
            return Err(StorageError::Busy);
        }
        let directory = self.directory(&id);
        let metadata = read_metadata(&directory)?;
        let lock = profile_lock(&directory)?;
        let login_id = id.clone();
        let key = tauri::async_runtime::spawn_blocking(move || {
            unwrap_key(&metadata, &login_id, &password)
        })
        .await
        .map_err(|_| StorageError::Unlock)??;
        let db = open_database(&directory.join("wallet.db"), key.as_ref(), false)
            .await
            .map_err(|error| match error {
                // The key already authenticated: these are about the schema, not the password.
                StorageError::Migration | StorageError::UnsupportedVersion => error,
                _ => StorageError::Unlock,
            })?;
        self.generation
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        *guard = Some(Session {
            login_id: id,
            db_key: key,
            db,
            _lock: lock,
            open_wallets: HashMap::new(),
            wrong_pins: Arc::default(),
            ledger_key: None,
        });
        // Chat memory past its expiry goes on unlock. Never fails the unlock: the next
        // session_start / session_recent also ignore and replace an expired session.
        if let Some(session) = guard.as_mut()
            && session_memory::clear_expired(&mut session.db)
                .await
                .is_err()
        {
            eprintln!("[storage] expired chat memory could not be cleared on unlock");
        }
        Ok(())
    }

    /// Forgot-password reset: deletes the whole profile (database, key wrapper, wallet-key records) so a
    /// new device password can be set. Locks first. Refused while another app instance has the profile
    /// open. Wallet files in the OWS vault are not touched; they open with their PINs.
    pub async fn erase_profile(&self, id: &str) -> Result<(), StorageError> {
        if !valid_id(id) {
            return Err(StorageError::InvalidId);
        }
        let mut guard = self.session.lock().await;
        if let Some(session) = guard.take() {
            session
                .db
                .close()
                .await
                .map_err(|_| StorageError::Database)?;
        }
        let directory = self.directory(id);
        if !directory.is_dir() {
            return Ok(());
        }
        tauri::async_runtime::spawn_blocking(move || {
            // Holding the lock proves no other instance has this profile open; it must be released to delete the file.
            drop(profile_lock(&directory)?);
            fs::remove_dir_all(&directory).map_err(|_| StorageError::Files)
        })
        .await
        .map_err(|_| StorageError::Files)?
    }

    pub async fn lock(&self) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        if let Some(session) = guard.take() {
            session
                .db
                .close()
                .await
                .map_err(|_| StorageError::Database)?;
            // The session's Zeroizing key and OS lock are dropped here.
        }
        Ok(())
    }

    /// Runs a wallet operation while holding the local storage session lock. Once the session's
    /// wrong PINs run out, local data locks: only the device password opens it again.
    pub(crate) async fn wallet_files<T: Send + 'static>(
        &self,
        discover: bool,
        operation: impl FnOnce(
            &Path,
            Option<&crate::secrets::Profile>,
            &mut HashMap<String, Instant>,
        ) -> Result<T, crate::error::AppError>
        + Send
        + 'static,
    ) -> Result<T, crate::error::AppError> {
        let mut guard = self.session.clone().lock_owned().await;
        let id = guard
            .as_ref()
            .map_or("device", |session| session.login_id.as_str());
        let dir = self.directory(id).join("wallet-keys");
        let (result, exhausted) =
            tauri::async_runtime::spawn_blocking(move || match guard.as_mut() {
                Some(session) => {
                    let Ok(key) = crate::secrets::profile_secret(&session.db_key) else {
                        return (Err(StorageError::Files.into()), false);
                    };
                    let profile = crate::secrets::Profile::new(key, session.wrong_pins.clone());
                    session
                        .open_wallets
                        .retain(|_, last| last.elapsed() < Duration::from_secs(600));
                    let result = operation(&dir, Some(&profile), &mut session.open_wallets);
                    if let Some(key) = profile.take_ledger_key() {
                        session.ledger_key = Some(key);
                    }
                    (result, profile.exhausted())
                }
                None if discover => (operation(&dir, None, &mut HashMap::new()), false),
                None => (Err(StorageError::Locked.into()), false),
            })
            .await
            .map_err(|_| StorageError::Files)?;
        if exhausted {
            self.lock().await?;
        }
        result
    }

    #[cfg(test)]
    pub(crate) async fn wallet_key_dir(&self) -> Result<PathBuf, StorageError> {
        let guard = self.session.lock().await;
        let session = guard.as_ref().ok_or(StorageError::Locked)?;
        Ok(self.directory(&session.login_id).join("wallet-keys"))
    }

    /// The unlocked profile's zkAPI journal (src/zkapi/journal.rs): its path, the login id it's bound to, and the
    /// profile secret it's sealed under.
    pub(crate) async fn zkapi_journal(
        &self,
        deployment_id: &str,
    ) -> Result<(PathBuf, String, Zeroizing<[u8; 32]>), StorageError> {
        if deployment_id.is_empty()
            || !deployment_id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(StorageError::Files);
        }
        let guard = self.session.lock().await;
        let session = guard.as_ref().ok_or(StorageError::Locked)?;
        let secret =
            crate::secrets::profile_secret(&session.db_key).map_err(|_| StorageError::Files)?;
        let path = self
            .directory(&session.login_id)
            .join("zkapi")
            .join(format!("{deployment_id}.journal"));
        Ok((path, session.login_id.clone(), secret))
    }

    /// The key-file secret derived from the unlocked profile database key.
    pub(crate) async fn wallet_key_secret(&self) -> Result<Zeroizing<[u8; 32]>, StorageError> {
        let guard = self.session.lock().await;
        let session = guard.as_ref().ok_or(StorageError::Locked)?;
        crate::secrets::profile_secret(&session.db_key).map_err(|_| StorageError::Files)
    }

    /// Whether `password` is the open profile's device password (Argon2id, like unlock). For actions the
    /// PIN alone must not authorise, such as raising the spending limit.
    pub async fn check_password(&self, password: Zeroizing<String>) -> Result<(), StorageError> {
        let (metadata, login_id, key) = {
            let guard = self.session.lock().await;
            let session = guard.as_ref().ok_or(StorageError::Locked)?;
            let metadata = read_metadata(&self.directory(&session.login_id))?;
            (
                metadata,
                session.login_id.clone(),
                Zeroizing::new(*session.db_key),
            )
        };
        tauri::async_runtime::spawn_blocking(move || {
            let unwrapped = unwrap_key(&metadata, &login_id, &password)?;
            if bool::from(unwrapped[..].ct_eq(&key[..])) {
                Ok(())
            } else {
                Err(StorageError::Unlock)
            }
        })
        .await
        .map_err(|_| StorageError::Files)?
    }

    pub async fn change_password(
        &self,
        old: Zeroizing<String>,
        new: Zeroizing<String>,
    ) -> Result<(), StorageError> {
        validate_password(&new)?;
        let guard = self.session.lock().await;
        let session = guard.as_ref().ok_or(StorageError::Locked)?;
        let directory = self.directory(&session.login_id);
        let metadata = read_metadata(&directory)?;
        let login_id = session.login_id.clone();
        let key = Zeroizing::new(*session.db_key);
        let replacement = tauri::async_runtime::spawn_blocking(move || {
            let previous = unwrap_key(&metadata, &login_id, &old)?;
            if !bool::from(previous[..].ct_eq(&key[..])) {
                return Err(StorageError::Unlock);
            }
            wrap_key(&login_id, metadata.account_id, &new, key.as_ref())
        })
        .await
        .map_err(|_| StorageError::Files)??;
        save_metadata(&directory, &replacement)
    }

    pub async fn get(&self, key: &str) -> Result<Option<String>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query_scalar("SELECT value FROM kv WHERE key = ?")
            .bind(key)
            .fetch_optional(&mut session.db)
            .await
            .map_err(|_| StorageError::Database)
    }

    pub async fn set(&self, key: &str, value: &str) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        sqlx::query("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
            .bind(key).bind(value).execute(&mut session.db).await.map_err(|_| StorageError::Database)?;
        Ok(())
    }
}

pub mod api_keys;
pub mod buckets;
pub mod contact_origins;
pub mod contacts;
pub mod ens_payees;
pub mod gifts;
pub mod ledger;
pub mod notifications;
pub mod payment_links;
pub mod preferences;
pub mod price_alerts;
pub mod safety_preferences;
pub mod schedules;
pub mod session_memory;
pub mod transactions;

#[cfg(test)]
mod tests;
