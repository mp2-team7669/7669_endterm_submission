// @pipeline sign
//! The wallet core's wallets. Each lives in the profile's own folder (`wallet-keys/`), so it exists
//! only for this device profile and opens only after its device password:
//!   <name>.json         the key file (secrets/): the recovery phrase or private key; also needs the PIN
//!   <name>.record.json  the record: kind, the accounts' extended PUBLIC key, and the accounts (index,
//!                       name, address); AES-256-GCM under a key derived from the profile secret,
//!                       bound to the wallet's name
//!   <name>.policy.json  the signed spending policy (commands/signing.rs), when one was set
//! Listing, adding and renaming accounts need unlocked local data but no PIN (addresses come from the
//! public key). Creating, importing, unlocking, showing the phrase and signing need the PIN, each
//! time. File I/O, Argon2id, and derivation run off the async runtime.
use std::fs;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use alloy_primitives::{Address, B256};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

use crate::secrets::{self, KeyFile, Kind, Secret, SecretError};
use crate::signing::pool_pending::{PendingError, PoolPending, RelayPending};
use crate::signing::sign::{self, KeyError};

const RECORD_VERSION: u8 = 1;

#[derive(Debug, thiserror::Error)]
pub enum WalletError {
    #[error("Wallet name must be 1-64 letters, digits, '-', '_' or '.'.")]
    InvalidName,
    #[error("Account name must be 1-32 letters, digits, spaces, '-', '_' or '.'.")]
    InvalidLabel,
    #[error("A wallet named '{0}' already exists.")]
    Exists(String),
    #[error("No wallet named '{0}'.")]
    NotFound(String),
    /// The frontend matches "is locked" (isLockedError) to ask for the PIN.
    #[error("Wallet '{0}' is locked. Unlock it first.")]
    Locked(String),
    #[error("That account name is already in use.")]
    DuplicateLabel,
    #[error("A wallet imported from a private key has only one account.")]
    OneAccountOnly,
    #[error("This wallet already has the most accounts it can have.")]
    TooManyAccounts,
    #[error("There is no account #{0}. The first account keeps its name.")]
    NoSuchAccount(u32),
    #[error("Unlock this wallet with its PIN once to set up stealth addresses.")]
    NoStealth,
    #[error(transparent)]
    Secret(#[from] SecretError),
    #[error(transparent)]
    Key(#[from] KeyError),
    #[error(transparent)]
    Pool(#[from] PendingError),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct AccountEntry {
    pub index: u32,
    pub name: String,
    /// EIP-55 checksummed.
    pub address: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct Record {
    pub kind: Kind,
    /// m/44'/60'/0'/0 as an extended public key (mnemonic wallets). None until the first PIN for a
    /// wallet key written before records existed.
    pub xpub: Option<String>,
    /// Sorted by index; account 0 is always first.
    pub accounts: Vec<AccountEntry>,
    /// The agent account's address (EIP-55; sign::AGENT_PATH under the wallet's root). Its path is
    /// hardened, so it needs the secret: written at create, import and unlock. None for a record
    /// written before agents existed, until the next PIN.
    #[serde(default)]
    pub agent: Option<String>,
    /// The gift account the next gift funds (sign::GIFT_BRANCH; hardened, so written whenever the
    /// secret is open). None for a record written before gifts existed, until the next PIN.
    #[serde(default)]
    pub next_gift: Option<NextGift>,
    /// Stealth addresses (signing/stealth.rs): the meta-address, the viewing key, and what scanning
    /// found. Written whenever the secret is open; None for a record written before stealth existed.
    #[serde(default)]
    pub stealth: Option<StealthRecord>,
    /// The sequence number of the last spending policy set for this wallet (signing/policy_check.rs v3), 0 before
    /// any. Kept here, sealed with the device password, so an older signed policy file put back on its own is
    /// refused (SG-03).
    #[serde(default)]
    pub policy_seq: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pool_pending: Option<PoolPending>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) pool_relay_pending: Option<RelayPending>,
    /// Pool notes this wallet created or recovered, by the transaction that holds each (public data:
    /// a hash and a commitment). The note itself is decrypted from the chain each time.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) pool_notes: Vec<PoolNoteRef>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PoolNoteRef {
    pub tx: B256,
    /// None for a withdrawal's change, whose receipt holds exactly one note of this wallet.
    pub commitment: Option<B256>,
}

/// The wallet's stealth state. The viewing key only recognises payments (it can't spend), so it is
/// kept here, under the device password, and scanning needs no PIN. The spending key is never stored.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct StealthRecord {
    /// `st:eth:0x…`
    pub meta: String,
    /// 32 bytes, hex.
    pub viewing_key: String,
    /// The first block not scanned yet; None before the first scan.
    #[serde(default)]
    pub next_block: Option<u64>,
    /// Payments found, oldest first.
    #[serde(default)]
    pub found: Vec<FoundStealth>,
}

/// One stealth address that derives from this wallet's keys, as announced on chain.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct FoundStealth {
    /// EIP-55.
    pub address: String,
    /// The announcement's 33-byte compressed ephemeral key, hex.
    pub ephemeral: String,
    pub block: u64,
    pub tx_hash: String,
}

/// The most stealth payments one record keeps.
pub const MAX_FOUND_STEALTH: usize = 1_000;

fn stealth_of(secret: &Secret) -> Result<StealthRecord, WalletError> {
    let keys = crate::signing::stealth::Keys::derive(secret)?;
    Ok(StealthRecord {
        meta: keys.meta().uri(),
        viewing_key: hex::encode(*keys.viewing_bytes()),
        next_block: None,
        found: Vec::new(),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct NextGift {
    pub index: u32,
    /// EIP-55.
    pub address: String,
}

fn gift_at(secret: &Secret, index: u32) -> Result<NextGift, WalletError> {
    Ok(NextGift {
        index,
        address: checksummed(sign::gift(secret, index)?.address()),
    })
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct SealedRecord {
    version: u8,
    nonce: String,
    ciphertext: String,
}

/// What a new wallet is made from.
pub enum ImportSecret {
    Phrase(Zeroizing<String>),
    PrivateKey(Zeroizing<String>),
}

/// The wallet name is also a file name.
pub fn validate_name(name: &str) -> Result<(), WalletError> {
    let ok = (1..=64).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && name != "."
        && name != "..";
    ok.then_some(()).ok_or(WalletError::InvalidName)
}

/// Normalizes and validates a displayed account label.
fn validate_label(label: &str) -> Result<String, WalletError> {
    let label = label.trim();
    let n = label.chars().count();
    let ok = (1..=32).contains(&n)
        && label
            .chars()
            .all(|c| c.is_alphanumeric() || " _.-".contains(c));
    ok.then(|| label.to_owned())
        .ok_or(WalletError::InvalidLabel)
}

fn has_metadata_suffix(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.ends_with(".record") || name.ends_with(".policy")
}

fn file_stem(name: &str) -> std::borrow::Cow<'_, str> {
    // Earlier Rust wallet keys allowed these names. Escape them to avoid collisions with metadata files.
    if has_metadata_suffix(name) {
        format!("~{name}").into()
    } else {
        name.into()
    }
}

pub fn key_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{}.json", file_stem(name)))
}

fn record_path(dir: &Path, name: &str) -> PathBuf {
    dir.join(format!("{name}.record.json"))
}

/// A pre-record Rust key can still occupy a path now used for wallet metadata.
pub(crate) fn prior_key_at(path: &Path) -> bool {
    secrets::read(path).is_ok()
}

pub(crate) fn existing_key_path(dir: &Path, name: &str) -> Option<PathBuf> {
    let path = key_path(dir, name);
    if path.is_file() {
        return Some(path);
    }
    if has_metadata_suffix(name) {
        let old = dir.join(format!("{name}.json"));
        return prior_key_at(&old).then_some(old);
    }
    None
}

/// Move a colliding prior key into its escaped path before writing metadata. The caller holds
/// the profile lock. A failed move or an occupied destination leaves the prior key in place.
pub(crate) fn make_room_for_metadata(path: &Path) -> Result<(), WalletError> {
    let bytes = match fs::read(path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(_) => return Err(SecretError::Io.into()),
    };
    if serde_json::from_slice::<KeyFile>(&bytes).is_err() {
        return Ok(());
    }
    let dir = path.parent().ok_or(SecretError::Io)?;
    // On case-insensitive filesystems the caller's spelling can differ from the original name.
    // Keep the original spelling so name-bound records and spending policies still verify.
    let filename = path
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or(SecretError::Io)?;
    let mut matching = fs::read_dir(dir)
        .map_err(|_| SecretError::Io)?
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .filter(|entry| entry.eq_ignore_ascii_case(filename));
    let first = matching.next().ok_or(SecretError::Io)?;
    let original = if first == filename {
        first
    } else {
        matching.find(|entry| entry == filename).unwrap_or(first)
    };
    let name = original.strip_suffix(".json").ok_or(SecretError::Io)?;
    let target = key_path(dir, name);
    match fs::symlink_metadata(&target) {
        Ok(_) => Err(WalletError::Exists(name.to_owned())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            fs::rename(path, target).map_err(|_| SecretError::Io.into())
        }
        Err(_) => Err(SecretError::Io.into()),
    }
}

/// Whether this profile has the wallet core's copy of `name`.
pub fn exists(dir: &Path, name: &str) -> bool {
    existing_key_path(dir, name).is_some()
}

/// Deletes `name`'s key and metadata files from `dir` on this device.
pub fn delete(dir: &Path, name: &str) -> Result<(), WalletError> {
    validate_name(name)?;
    let key = existing_key_path(dir, name).ok_or_else(|| WalletError::NotFound(name.to_owned()))?;
    fs::remove_file(&key).map_err(|_| SecretError::Io)?;
    let rec = record_path(dir, name);
    if rec != key {
        match fs::remove_file(&rec) {
            Ok(()) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => return Err(SecretError::Io.into()),
        }
    }
    Ok(())
}

/// The wallet names in `dir`, including encrypted keys whose old names look like metadata.
pub fn names(dir: &Path) -> Vec<String> {
    let Ok(entries) = fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut out: Vec<String> = entries
        .filter_map(|e| {
            let entry = e.ok()?;
            entry
                .file_type()
                .ok()?
                .is_file()
                .then(|| entry.file_name().into_string().ok())?
        })
        .filter_map(|file| {
            let stem = file.strip_suffix(".json")?;
            match stem.strip_prefix('~') {
                Some(name) if has_metadata_suffix(name) => Some(name.to_owned()),
                None if !has_metadata_suffix(stem) || prior_key_at(&dir.join(&file)) => {
                    Some(stem.to_owned())
                }
                _ => None,
            }
        })
        .filter(|n| validate_name(n).is_ok())
        .collect();
    out.sort();
    out.dedup();
    out
}

fn record_key(profile: &[u8; 32], name: &str) -> Result<Zeroizing<[u8; 32]>, SecretError> {
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(b"paws/wallet-record"), profile)
        .expand(name.as_bytes(), out.as_mut())
        .map_err(|_| SecretError::Corrupt)?;
    Ok(out)
}

fn record_aad(name: &str) -> Vec<u8> {
    format!("paws-wallet-record|v{RECORD_VERSION}|{name}").into_bytes()
}

fn read_record(dir: &Path, profile: &[u8; 32], name: &str) -> Result<Record, WalletError> {
    let bytes = fs::read(record_path(dir, name)).map_err(|_| SecretError::Io)?;
    let sealed: SealedRecord = serde_json::from_slice(&bytes).map_err(|_| SecretError::Corrupt)?;
    let nonce = hex::decode(&sealed.nonce).map_err(|_| SecretError::Corrupt)?;
    let ct = hex::decode(&sealed.ciphertext).map_err(|_| SecretError::Corrupt)?;
    if sealed.version != RECORD_VERSION || nonce.len() != 12 {
        return Err(SecretError::Corrupt.into());
    }
    let key = record_key(profile, name)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| SecretError::Corrupt)?;
    let plain = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ct,
                    aad: &record_aad(name),
                },
            )
            // another profile, another wallet's record, or an edited file
            .map_err(|_| SecretError::Corrupt)?,
    );
    Ok(serde_json::from_slice(&plain).map_err(|_| SecretError::Corrupt)?)
}

fn write_record(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    record: &Record,
) -> Result<(), WalletError> {
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let key = record_key(profile, name)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| SecretError::Corrupt)?;
    let plain = Zeroizing::new(serde_json::to_vec(record).map_err(|_| SecretError::Corrupt)?);
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &plain,
                aad: &record_aad(name),
            },
        )
        .map_err(|_| SecretError::Corrupt)?;
    let sealed = SealedRecord {
        version: RECORD_VERSION,
        nonce: hex::encode(nonce),
        ciphertext: hex::encode(ct),
    };
    let path = record_path(dir, name);
    make_room_for_metadata(&path)?;
    Ok(secrets::write(&path, &sealed)?)
}

fn checksummed(a: Address) -> String {
    a.to_checksum(None)
}

/// Seals `secret` as wallet `name` under `pin` and writes its record.
fn save(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    pin: &str,
    secret: &Secret,
) -> Result<Record, WalletError> {
    let address = checksummed(sign::address(secret, 0)?);
    let record = Record {
        kind: secret.kind(),
        xpub: sign::accounts_xpub(secret)?,
        accounts: vec![AccountEntry {
            index: 0,
            name: "Account 1".into(),
            address: address.clone(),
        }],
        agent: Some(checksummed(sign::agent(secret)?.address())),
        next_gift: Some(gift_at(secret, 0)?),
        stealth: Some(stealth_of(secret)?),
        policy_seq: 0,
        pool_pending: None,
        pool_relay_pending: None,
        pool_notes: Vec::new(),
    };
    let file = secrets::seal(secret, &address, profile, pin)?;
    write_record(dir, profile, name, &record)?;
    secrets::write(&key_path(dir, name), &file)?;
    Ok(record)
}

fn new_wallet(dir: &Path, name: &str, pin: &str) -> Result<(), WalletError> {
    validate_name(name)?;
    secrets::validate_pin(pin)?;
    if exists(dir, name) {
        return Err(WalletError::Exists(name.to_owned()));
    }
    Ok(())
}

/// A new wallet with a fresh 12-word recovery phrase.
pub fn create(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    pin: &str,
) -> Result<Record, WalletError> {
    new_wallet(dir, name, pin)?;
    save(
        dir,
        profile,
        name,
        pin,
        &Secret::Mnemonic(sign::new_phrase()),
    )
}

/// A wallet from an existing recovery phrase or private key.
pub fn import(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    pin: &str,
    secret: ImportSecret,
) -> Result<Record, WalletError> {
    new_wallet(dir, name, pin)?;
    let secret = match secret {
        ImportSecret::Phrase(p) => Secret::Mnemonic(sign::parse_phrase(&p)?),
        ImportSecret::PrivateKey(k) => Secret::PrivateKey(sign::parse_private_key(&k)?),
    };
    save(dir, profile, name, pin, &secret)
}

/// The wallet's record (no PIN). A wallet whose Rust key predates records gets
/// one from the key file's public header: its first account, no public key yet.
pub fn record(dir: &Path, profile: &[u8; 32], name: &str) -> Result<Record, WalletError> {
    validate_name(name)?;
    let key = existing_key_path(dir, name).ok_or_else(|| WalletError::NotFound(name.to_owned()))?;
    let path = record_path(dir, name);
    if path.exists() && !prior_key_at(&path) {
        return read_record(dir, profile, name);
    }
    let file = secrets::read(&key)?;
    let first: Address = file.address.parse().map_err(|_| SecretError::Corrupt)?;
    let record = Record {
        kind: file.kind,
        xpub: None,
        accounts: vec![AccountEntry {
            index: 0,
            name: "Account 1".into(),
            address: checksummed(first),
        }],
        agent: None,
        next_gift: None,
        stealth: None,
        policy_seq: 0,
        pool_pending: None,
        pool_relay_pending: None,
        pool_notes: Vec::new(),
    };
    write_record(dir, profile, name, &record)?;
    Ok(record)
}

/// Records `seq` as the wallet's latest spending policy (written right after the policy file itself).
pub fn set_policy_seq(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    seq: u64,
) -> Result<(), WalletError> {
    let mut record = record(dir, profile, name)?;
    record.policy_seq = seq;
    write_record(dir, profile, name, &record)
}

/// The wallet's encrypted key file.
pub fn key_file(dir: &Path, name: &str) -> Result<KeyFile, WalletError> {
    validate_name(name)?;
    let path =
        existing_key_path(dir, name).ok_or_else(|| WalletError::NotFound(name.to_owned()))?;
    Ok(secrets::read(&path)?)
}

/// Checks the PIN and returns the record, adding the accounts' public key and the agent's address if
/// they were missing.
pub fn unlock(
    dir: &Path,
    profile: &crate::secrets::Profile,
    name: &str,
    pin: &str,
) -> Result<Record, WalletError> {
    secrets::validate_pin(pin)?;
    let file = key_file(dir, name)?;
    let secret = secrets::open(&file, profile, pin)?;
    let mut record = record(dir, profile, name)?;
    let mut changed = false;
    if record.xpub.is_none() && record.kind == Kind::Mnemonic {
        record.xpub = sign::accounts_xpub(&secret)?;
        changed = true;
    }
    if record.agent.is_none() {
        record.agent = Some(checksummed(sign::agent(&secret)?.address()));
        changed = true;
    }
    if record.next_gift.is_none() {
        record.next_gift = Some(gift_at(&secret, 0)?);
        changed = true;
    }
    if record.stealth.is_none() {
        record.stealth = Some(stealth_of(&secret)?);
        changed = true;
    }
    if changed {
        write_record(dir, profile, name, &record)?;
    }
    Ok(record)
}

/// Uses the wallet's next gift account: returns it (derived again from `secret`, so a tampered record
/// can't name another address) and records the one after it.
pub fn advance_gift(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    secret: &Secret,
) -> Result<NextGift, WalletError> {
    let mut record = record(dir, profile, name)?;
    let index = record.next_gift.as_ref().map_or(0, |g| g.index);
    let used = gift_at(secret, index)?;
    let after = index.checked_add(1).ok_or(KeyError::Signing)?;
    record.next_gift = Some(gift_at(secret, after)?);
    write_record(dir, profile, name, &record)?;
    Ok(used)
}

/// Moves the wallet's next gift account to `index` (restore recovery, or past an index that is already used) and
/// returns it. Only ever forward: an `index` at or below the current one leaves the record as it is.
pub fn set_next_gift(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    secret: &Secret,
    index: u32,
) -> Result<NextGift, WalletError> {
    let mut record = record(dir, profile, name)?;
    if let Some(next) = &record.next_gift
        && next.index >= index
    {
        return Ok(next.clone());
    }
    let next = gift_at(secret, index)?;
    record.next_gift = Some(next.clone());
    write_record(dir, profile, name, &record)?;
    Ok(next)
}

/// Gift accounts `from..from + count` (index and address), derived from `secret`. Public data only.
pub fn gift_addresses(
    secret: &Secret,
    from: u32,
    count: u32,
) -> Result<Vec<NextGift>, WalletError> {
    (from..from.saturating_add(count))
        .map(|i| gift_at(secret, i))
        .collect()
}

/// Changes the wallet's stealth state (scanning: the cursor and what was found). Refused before the
/// wallet's first PIN since stealth existed (no meta-address yet).
pub fn update_stealth<T>(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    change: impl FnOnce(&mut StealthRecord) -> T,
) -> Result<T, WalletError> {
    let mut record = record(dir, profile, name)?;
    let stealth = record.stealth.as_mut().ok_or(WalletError::NoStealth)?;
    let out = change(stealth);
    write_record(dir, profile, name, &record)?;
    Ok(out)
}

pub(crate) fn update_pool_pending<T>(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    change: impl FnOnce(&mut Option<PoolPending>) -> Result<T, PendingError>,
) -> Result<T, WalletError> {
    let mut record = record(dir, profile, name)?;
    if record.pool_relay_pending.is_some() {
        return Err(PendingError::Busy.into());
    }
    let result = change(&mut record.pool_pending)?;
    write_record(dir, profile, name, &record)?;
    #[cfg(unix)]
    fs::File::open(dir)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| SecretError::Io)?;
    Ok(result)
}

/// Adds `add` (skipping notes already listed) and drops every note held by a transaction in `drop`.
pub(crate) fn update_pool_notes(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    add: &[PoolNoteRef],
    drop_tx: Option<B256>,
) -> Result<(), WalletError> {
    let mut record = record(dir, profile, name)?;
    if let Some(tx) = drop_tx {
        record.pool_notes.retain(|note| note.tx != tx);
    }
    for note in add {
        if !record.pool_notes.contains(note) {
            record.pool_notes.push(*note);
        }
    }
    write_record(dir, profile, name, &record)
}

pub(crate) fn update_pool_relay_pending<T>(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    change: impl FnOnce(&mut Option<RelayPending>) -> Result<T, PendingError>,
) -> Result<T, WalletError> {
    let mut record = record(dir, profile, name)?;
    if record.pool_pending.is_some() {
        return Err(PendingError::Busy.into());
    }
    let result = change(&mut record.pool_relay_pending)?;
    write_record(dir, profile, name, &record)?;
    #[cfg(unix)]
    fs::File::open(dir)
        .and_then(|dir| dir.sync_all())
        .map_err(|_| SecretError::Io)?;
    Ok(result)
}

fn unique_label(accounts: &[AccountEntry], index: u32, label: &str) -> Result<(), WalletError> {
    let label = label.to_lowercase();
    if accounts
        .iter()
        .any(|account| account.index != index && account.name.to_lowercase() == label)
    {
        return Err(WalletError::DuplicateLabel);
    }
    Ok(())
}

/// Adds the next account (MetaMask-style), named `label` or "Account N", from the public key.
pub fn add_account(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    label: Option<&str>,
) -> Result<Record, WalletError> {
    let mut record = record(dir, profile, name)?;
    if record.kind == Kind::PrivateKey {
        return Err(WalletError::OneAccountOnly);
    }
    let label = label.map(validate_label).transpose()?;
    let xpub = record
        .xpub
        .clone()
        .ok_or_else(|| WalletError::Locked(name.to_owned()))?;
    let index = record.accounts.iter().map(|a| a.index).max().unwrap_or(0) + 1;
    if index >= sign::MAX_ACCOUNTS {
        return Err(WalletError::TooManyAccounts);
    }
    let label = label.unwrap_or_else(|| format!("Account {}", index + 1));
    unique_label(&record.accounts, index, &label)?;
    record.accounts.push(AccountEntry {
        index,
        name: label,
        address: checksummed(sign::address_from_xpub(&xpub, index)?),
    });
    write_record(dir, profile, name, &record)?;
    Ok(record)
}

/// Renames an account after the first (`index` 0-based).
pub fn rename_account(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    index: u32,
    label: &str,
) -> Result<Record, WalletError> {
    let label = validate_label(label)?;
    let mut record = record(dir, profile, name)?;
    unique_label(&record.accounts, index, &label)?;
    let account = record
        .accounts
        .iter_mut()
        .find(|a| a.index == index && index >= 1)
        .ok_or(WalletError::NoSuchAccount(index.saturating_add(1)))?;
    account.name = label;
    write_record(dir, profile, name, &record)?;
    Ok(record)
}

/// Removes a derived account (`index >= 1`) from the wallet's record. The first account (`index == 0`) cannot be removed.
pub fn remove_account(
    dir: &Path,
    profile: &[u8; 32],
    name: &str,
    index: u32,
) -> Result<Record, WalletError> {
    let mut record = record(dir, profile, name)?;
    let pos = record
        .accounts
        .iter()
        .position(|a| a.index == index && index >= 1)
        .ok_or(WalletError::NoSuchAccount(index.saturating_add(1)))?;
    record.accounts.remove(pos);
    write_record(dir, profile, name, &record)?;
    Ok(record)
}

/// The wallet's backup secret, opened with the PIN: its recovery phrase, or its private key as 0x hex.
/// Only for showing to the owner; never logged or stored.
pub fn reveal(
    dir: &Path,
    profile: &crate::secrets::Profile,
    name: &str,
    pin: &str,
) -> Result<(Kind, Zeroizing<String>), WalletError> {
    let file = key_file(dir, name)?;
    match secrets::open(&file, profile, pin)? {
        Secret::Mnemonic(p) => Ok((Kind::Mnemonic, p)),
        Secret::PrivateKey(k) => Ok((
            Kind::PrivateKey,
            Zeroizing::new(format!("0x{}", hex::encode(*k))),
        )),
    }
}

#[cfg(test)]
mod tests;
