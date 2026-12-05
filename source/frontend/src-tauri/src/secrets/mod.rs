// @pipeline sign
//! The wallet's secret at rest: a recovery phrase, or one imported private key, in its own file.
//!
//! The file is AES-256-GCM under a key from Argon2id over the wallet PIN, keyed with the
//! profile secret (`Storage::wallet_key_secret`, which exists only while the device password has
//! unlocked storage). So opening it needs BOTH: a copied file can't be brute-forced through the
//! 10,000 PINs without also breaking the device password, and an unlocked app still needs the PIN
//! for every signature. The header (version, kind, first address, KDF settings) is bound as
//! associated data, so it can't be edited either.
//!
//! The secret never leaves this module except as `Zeroizing` values handed to signing/.
use std::fs;
use std::ops::Deref;
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::{Arc, Mutex};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use argon2::{Algorithm, Argon2, Params, Version};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

/// The wallet requires a four-digit PIN.
pub const PIN_LENGTH: usize = 4;
const VERSION: u8 = 1;
const MEMORY_KIB: u32 = 65_536;
const ITERATIONS: u32 = 3;
const PARALLELISM: u32 = 1;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SecretError {
    #[error("The PIN must be exactly 4 digits.")]
    InvalidPin,
    /// Wrong PIN, wrong profile, or an altered file: AES-GCM can't tell them apart.
    #[error("Wrong PIN for this wallet.")]
    WrongPin,
    /// The session's last wrong PIN: local data locks, and only the device password opens it again.
    #[error("Too many wrong PINs. Unlock with your device password.")]
    TooManyWrongPins,
    #[error("The wallet key file is damaged or not supported.")]
    Corrupt,
    #[error("The wallet key file could not be read or written.")]
    Io,
}

/// What the file holds.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum Kind {
    Mnemonic,
    PrivateKey,
}

/// The decrypted secret. Zeroized on drop.
pub enum Secret {
    Mnemonic(Zeroizing<String>),
    PrivateKey(Zeroizing<[u8; 32]>),
}

impl Secret {
    pub fn kind(&self) -> Kind {
        match self {
            Secret::Mnemonic(_) => Kind::Mnemonic,
            Secret::PrivateKey(_) => Kind::PrivateKey,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct KeyFile {
    pub version: u8,
    pub kind: Kind,
    /// The first account's address (public): checked against the derived key after opening.
    pub address: String,
    pub memory_kib: u32,
    pub iterations: u32,
    pub parallelism: u32,
    salt: String,
    nonce: String,
    ciphertext: String,
}

/// Wrong PINs allowed per unlock of local data, whoever sends them (the app's screens, a script
/// in the webview, the terminal). The webview's own counter (`lib/pinLockout.ts`) is only UX.
pub const MAX_WRONG_PINS: u32 = 3;

/// The profile secret of an unlocked session, with that session's wrong-PIN count. `open` takes
/// one, so every PIN check counts against the same limit; a new count starts only when the device
/// password unlocks local data again.
pub struct Profile {
    secret: Zeroizing<[u8; 32]>,
    wrong_pins: Arc<AtomicU32>,
    /// The ledger key (`sign::LEDGER_PATH`) of the last key file opened with the right PIN, kept
    /// for the ledger's anchor after that signature (storage/ledger.rs). None for test profiles.
    ledger_key: Option<Mutex<Option<Zeroizing<[u8; 32]>>>>,
}

impl Profile {
    pub(crate) fn new(secret: Zeroizing<[u8; 32]>, wrong_pins: Arc<AtomicU32>) -> Self {
        Self {
            secret,
            wrong_pins,
            ledger_key: Some(Mutex::new(None)),
        }
    }

    /// The ledger key the right PIN opened during this operation, if any.
    pub(crate) fn take_ledger_key(&self) -> Option<Zeroizing<[u8; 32]>> {
        let slot = self.ledger_key.as_ref()?;
        slot.lock().unwrap_or_else(|e| e.into_inner()).take()
    }

    fn keep_ledger_key(&self, secret: &Secret) {
        let Some(slot) = self.ledger_key.as_ref() else {
            return;
        };
        if let Ok(key) = crate::signing::sign::ledger(secret) {
            *slot.lock().unwrap_or_else(|e| e.into_inner()) =
                Some(Zeroizing::new(key.to_bytes().0));
        }
    }

    /// No PIN tries left in this session.
    pub fn exhausted(&self) -> bool {
        self.wrong_pins.load(Ordering::SeqCst) >= MAX_WRONG_PINS
    }

    #[cfg(test)]
    pub(crate) fn standalone(secret: [u8; 32]) -> Self {
        Self {
            secret: Zeroizing::new(secret),
            wrong_pins: Arc::default(),
            ledger_key: None,
        }
    }
}

impl Deref for Profile {
    type Target = [u8; 32];
    fn deref(&self) -> &[u8; 32] {
        &self.secret
    }
}

/// The profile secret for key files, from the database key (see `Storage::wallet_key_secret`).
pub(crate) fn profile_secret(db_key: &[u8; 32]) -> Result<Zeroizing<[u8; 32]>, SecretError> {
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(b"paws/wallet-key-file"), db_key)
        .expand(b"v1", out.as_mut())
        .map_err(|_| SecretError::Corrupt)?;
    Ok(out)
}

pub fn validate_pin(pin: &str) -> Result<(), SecretError> {
    if pin.len() == PIN_LENGTH && pin.bytes().all(|b| b.is_ascii_digit()) {
        Ok(())
    } else {
        Err(SecretError::InvalidPin)
    }
}

fn file_key(
    profile: &[u8; 32],
    pin: &str,
    salt: &[u8],
) -> Result<Zeroizing<[u8; 32]>, SecretError> {
    let params = Params::new(MEMORY_KIB, ITERATIONS, PARALLELISM, Some(32))
        .map_err(|_| SecretError::Corrupt)?;
    let argon = Argon2::new_with_secret(profile, Algorithm::Argon2id, Version::V0x13, params)
        .map_err(|_| SecretError::Corrupt)?;
    let mut key = Zeroizing::new([0u8; 32]);
    argon
        .hash_password_into(pin.as_bytes(), salt, key.as_mut())
        .map_err(|_| SecretError::Corrupt)?;
    Ok(key)
}

fn associated_data(f: &KeyFile) -> Vec<u8> {
    let kind = match f.kind {
        Kind::Mnemonic => "mnemonic",
        Kind::PrivateKey => "private_key",
    };
    format!(
        "paws-wallet-key|{}|{kind}|{}|{}|{}|{}|{}",
        f.version, f.address, f.memory_kib, f.iterations, f.parallelism, f.salt
    )
    .into_bytes()
}

fn plaintext(secret: &Secret) -> Zeroizing<Vec<u8>> {
    match secret {
        Secret::Mnemonic(p) => Zeroizing::new(p.as_bytes().to_vec()),
        Secret::PrivateKey(k) => Zeroizing::new(k.to_vec()),
    }
}

/// Encrypts `secret` for this profile and PIN. `address` is the first account's address.
pub fn seal(
    secret: &Secret,
    address: &str,
    profile: &[u8; 32],
    pin: &str,
) -> Result<KeyFile, SecretError> {
    validate_pin(pin)?;
    let mut salt = [0u8; 16];
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut salt);
    OsRng.fill_bytes(&mut nonce);
    let mut file = KeyFile {
        version: VERSION,
        kind: secret.kind(),
        address: address.to_string(),
        memory_kib: MEMORY_KIB,
        iterations: ITERATIONS,
        parallelism: PARALLELISM,
        salt: hex::encode(salt),
        nonce: hex::encode(nonce),
        ciphertext: String::new(),
    };
    let key = file_key(profile, pin, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| SecretError::Corrupt)?;
    let aad = associated_data(&file);
    let body = plaintext(secret);
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &body,
                aad: &aad,
            },
        )
        .map_err(|_| SecretError::Corrupt)?;
    file.ciphertext = hex::encode(ct);
    Ok(file)
}

/// Decrypts the file with this profile and PIN. A wrong PIN uses one of the session's tries; the
/// right one gives them all back.
pub fn open(file: &KeyFile, profile: &Profile, pin: &str) -> Result<Secret, SecretError> {
    validate_pin(pin)?;
    // Only our own settings: a tampered file can't ask for absurd work or weaker settings.
    if file.version != VERSION
        || file.memory_kib != MEMORY_KIB
        || file.iterations != ITERATIONS
        || file.parallelism != PARALLELISM
    {
        return Err(SecretError::Corrupt);
    }
    let salt = hex::decode(&file.salt).map_err(|_| SecretError::Corrupt)?;
    let nonce = hex::decode(&file.nonce).map_err(|_| SecretError::Corrupt)?;
    let ct = hex::decode(&file.ciphertext).map_err(|_| SecretError::Corrupt)?;
    if salt.len() != 16 || nonce.len() != 12 {
        return Err(SecretError::Corrupt);
    }
    // A try is counted before Argon2 runs, so tries made in parallel can't get past the limit.
    profile
        .wrong_pins
        .try_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
            (n < MAX_WRONG_PINS).then_some(n + 1)
        })
        .map_err(|_| SecretError::TooManyWrongPins)?;
    let key = file_key(profile, pin, &salt)?;
    let cipher = Aes256Gcm::new_from_slice(key.as_ref()).map_err(|_| SecretError::Corrupt)?;
    let body = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ct,
                    aad: &associated_data(file),
                },
            )
            .map_err(|_| {
                if profile.exhausted() {
                    SecretError::TooManyWrongPins
                } else {
                    SecretError::WrongPin
                }
            })?,
    );
    profile.wrong_pins.store(0, Ordering::SeqCst);
    let secret = match file.kind {
        Kind::Mnemonic => {
            let phrase = std::str::from_utf8(&body).map_err(|_| SecretError::Corrupt)?;
            Secret::Mnemonic(Zeroizing::new(phrase.to_string()))
        }
        Kind::PrivateKey => {
            let bytes: [u8; 32] = body
                .as_slice()
                .try_into()
                .map_err(|_| SecretError::Corrupt)?;
            Secret::PrivateKey(Zeroizing::new(bytes))
        }
    };
    profile.keep_ledger_key(&secret);
    Ok(secret)
}

/// Writes a key or policy file atomically, readable only by the owner on Unix.
pub fn write<T: Serialize>(path: &Path, file: &T) -> Result<(), SecretError> {
    let dir = path.parent().ok_or(SecretError::Io)?;
    fs::create_dir_all(dir).map_err(|_| SecretError::Io)?;
    let json = serde_json::to_vec_pretty(file).map_err(|_| SecretError::Io)?;
    let tmp = tempfile::NamedTempFile::new_in(dir).map_err(|_| SecretError::Io)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o600))
            .map_err(|_| SecretError::Io)?;
    }
    fs::write(tmp.path(), json).map_err(|_| SecretError::Io)?;
    tmp.as_file().sync_all().map_err(|_| SecretError::Io)?;
    tmp.persist(path).map_err(|_| SecretError::Io)?;
    Ok(())
}

pub fn read(path: &Path) -> Result<KeyFile, SecretError> {
    let bytes = fs::read(path).map_err(|_| SecretError::Io)?;
    serde_json::from_slice(&bytes).map_err(|_| SecretError::Corrupt)
}

pub mod session_key;

#[cfg(test)]
mod tests;
