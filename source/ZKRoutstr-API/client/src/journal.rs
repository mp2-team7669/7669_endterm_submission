// @pipeline zkapi-payment
//! The encrypted local journal: everything the wallet must never lose or leak, in one file.
//!
//! It holds the note state (`s`, the balance `B`, its blinding `r`, the current and previous anchors, the state
//! signature, `bound_at_state`, all inside zkAPI's `BrowserNoteState`), a deposit's secret before its note exists,
//! the pending request journal, and whether the current state is withheld (the operator's successor failed a
//! check). The file is `salt (16) ‖ nonce (12) ‖ AES-256-GCM(Argon2id(passphrase, salt), json)`, written to a
//! temporary file, synced and renamed, so a crash leaves either the old or the new journal, never half of one.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{bail, Context, Result};
use rand::RngCore;
use serde::{Deserialize, Serialize};
use zkapi_browser::{BrowserNoteState, PendingRequestJournal};
use zkapi_types::Felt252;

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Journal {
    /// A deposit's secret, saved before its transaction is sent; cleared once the note is confirmed.
    pub deposit_secret: Option<Felt252>,
    pub deposit_amount_gwei: Option<u128>,
    pub state: Option<BrowserNoteState>,
    /// The note's first state, kept only for the stale-state escape drill (`escape-start --stale`): once two
    /// requests have been made, its successor has spent too, so the challenger can defeat an escape from it.
    pub previous: Option<BrowserNoteState>,
    /// The request proved at `state` and not yet answered by a verified successor.
    pub pending: Option<PendingRequestJournal>,
    /// The operator's successor for the pending request failed a check: exit with `escape-start`.
    pub withheld: Option<String>,
    /// An escape in flight: its note and challenge deadline.
    pub escape: Option<EscapeRecord>,
    /// One line per settled chat, for `status`.
    pub history: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct EscapeRecord {
    pub note_id: u32,
    pub challenge_deadline: u64,
    pub tx: String,
}

pub struct Store {
    path: PathBuf,
    passphrase: String,
}

impl Store {
    pub fn new(path: PathBuf, passphrase: String) -> Result<Self> {
        if passphrase.len() < 12 {
            bail!("JOURNAL_PASSPHRASE must be at least 12 characters");
        }
        Ok(Self { path, passphrase })
    }

    fn key(&self, salt: &[u8]) -> Result<[u8; 32]> {
        let mut key = [0u8; 32];
        argon2::Argon2::default()
            .hash_password_into(self.passphrase.as_bytes(), salt, &mut key)
            .map_err(|error| anyhow::anyhow!("argon2: {error}"))?;
        Ok(key)
    }

    pub fn load(&self) -> Result<Journal> {
        if !self.path.exists() {
            return Ok(Journal::default());
        }
        let bytes =
            fs::read(&self.path).with_context(|| format!("read {}", self.path.display()))?;
        if bytes.len() < 28 {
            bail!("the journal is truncated");
        }
        let (salt, rest) = bytes.split_at(16);
        let (nonce, ciphertext) = rest.split_at(12);
        let cipher = Aes256Gcm::new_from_slice(&self.key(salt)?)?;
        let plain = cipher
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .map_err(|_| {
                anyhow::anyhow!("the journal does not decrypt: wrong JOURNAL_PASSPHRASE?")
            })?;
        Ok(serde_json::from_slice(&plain)?)
    }

    pub fn save(&self, journal: &Journal) -> Result<()> {
        let mut salt = [0u8; 16];
        let mut nonce = [0u8; 12];
        rand::thread_rng().fill_bytes(&mut salt);
        rand::thread_rng().fill_bytes(&mut nonce);
        let cipher = Aes256Gcm::new_from_slice(&self.key(&salt)?)?;
        let ciphertext = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                serde_json::to_vec(journal)?.as_slice(),
            )
            .map_err(|_| anyhow::anyhow!("journal encryption failed"))?;
        write_private(&self.path, &[&salt[..], &nonce[..], &ciphertext].concat())
    }
}

/// Write `bytes` to `path` atomically, readable by its owner only.
pub fn write_private(path: &Path, bytes: &[u8]) -> Result<()> {
    use std::os::unix::fs::OpenOptionsExt;
    let dir = path.parent().context("a file path has a directory")?;
    fs::create_dir_all(dir)?;
    let temporary = path.with_extension("tmp");
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&temporary)?;
    file.write_all(bytes)?;
    file.sync_all()?;
    fs::rename(&temporary, path)?;
    fs::File::open(dir)?.sync_all()?;
    Ok(())
}
