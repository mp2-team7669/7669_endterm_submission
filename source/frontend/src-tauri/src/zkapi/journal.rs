//! The note journal: everything the client must never lose or leak, in one file per wallet and deployment. It holds
//! the note state (its secret, balance and blinding inside zkAPI's `BrowserNoteState`), a deposit's secret before
//! its note exists, the request proved and not yet settled, whether the state is withheld, and an escape in flight.
//!
//! Sealed like the scheduler's session key (`secrets/session_key.rs`): AES-256-GCM under HKDF-SHA256 of this
//! profile's secret, with the wallet and the deployment as associated data, so a journal can't be opened by another
//! profile or moved to another wallet or deployment. Written atomically (`secrets::write`): a crash leaves the old
//! journal or the new one, never half. Never logged, never sent; the plaintext is zeroized after use.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;
use zkapi_browser::{BrowserNoteState, PendingRequestJournal};
use zkapi_types::Felt252;

use super::session::SeenRequest;

const VERSION: u8 = 1;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum JournalError {
    #[error("the zkAPI journal could not be read or written")]
    Io,
    /// Another profile, wallet or deployment, or an edited file: AES-GCM can't tell them apart.
    #[error("the zkAPI journal can't be opened with this profile")]
    Sealed,
    #[error("the zkAPI journal is damaged or not supported")]
    Corrupt,
}

/// A deposit whose secret exists but whose note isn't confirmed yet.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingDeposit {
    pub secret: Felt252,
    pub commitment: Felt252,
    pub amount_gwei: u128,
    /// The deposit transaction's hash, saved right after the broadcast: a restart confirms it from its receipt
    /// instead of depositing again.
    #[serde(default)]
    pub tx: Option<String>,
}

/// A credential that has left (or is about to leave) this computer and has no verified successor yet.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PendingRequest {
    pub journal: PendingRequestJournal,
    pub nonce_c: String,
    pub budget_gwei: u128,
    /// The signed context length per model of the offer the credential binds (worst cases are priced from it).
    pub context_lengths: BTreeMap<String, u128>,
    /// What the transport saw on the connection, once it closed; None while open, or when it was lost (a crash).
    #[serde(default)]
    pub records: Option<Vec<SeenRequest>>,
    /// When its records were saved (the connection closed). None while open, and in journals written before this
    /// field: such a close is at least as old as this process.
    #[serde(default)]
    pub closed_at_ms: Option<u64>,
}

/// An escape in flight: its note and when it can be finalized.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct EscapeRecord {
    pub note_id: u32,
    pub challenge_deadline: u64,
    pub tx: String,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Journal {
    pub deposit: Option<PendingDeposit>,
    pub state: Option<BrowserNoteState>,
    pub pending: Option<PendingRequest>,
    /// The last credential dropped because serverd hadn't reserved it (`forget_unreserved`). Kept, not deleted: it can
    /// still reach the node after the check (a race, a slow start), and its successor needs its journal (the user's
    /// rerandomization). Settled or replaced by the next settlement.
    #[serde(default)]
    pub forgotten: Option<PendingRequest>,
    /// Why the operator's successor failed a check. Set, no further connection is proved from this state.
    pub withheld: Option<String>,
    pub escape: Option<EscapeRecord>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Sealed {
    version: u8,
    nonce: String,
    ciphertext: String,
}

/// One wallet's journal for one deployment.
pub struct Store {
    path: PathBuf,
    key: Zeroizing<[u8; 32]>,
    aad: Vec<u8>,
}

impl Store {
    /// `wallet` and `deployment_id` are bound in; `path` is chosen by the caller.
    pub fn new(
        path: &Path,
        profile: &[u8; 32],
        wallet: &str,
        deployment_id: &str,
    ) -> Result<Self, JournalError> {
        let mut key = Zeroizing::new([0u8; 32]);
        Hkdf::<Sha256>::new(Some(b"paws/zkapi-journal"), profile)
            .expand(wallet.as_bytes(), key.as_mut())
            .map_err(|_| JournalError::Corrupt)?;
        let aad = [
            b"paws/zkapi-journal/v1\0".as_slice(),
            wallet.as_bytes(),
            b"\0",
            deployment_id.as_bytes(),
        ]
        .concat();
        Ok(Self {
            path: path.to_path_buf(),
            key,
            aad,
        })
    }

    /// The journal, or an empty one when this wallet has none yet.
    pub fn load(&self) -> Result<Journal, JournalError> {
        let bytes = match std::fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Journal::default()),
            Err(_) => return Err(JournalError::Io),
        };
        let sealed: Sealed = serde_json::from_slice(&bytes).map_err(|_| JournalError::Corrupt)?;
        if sealed.version != VERSION {
            return Err(JournalError::Corrupt);
        }
        let nonce = hex::decode(&sealed.nonce).map_err(|_| JournalError::Corrupt)?;
        let ct = hex::decode(&sealed.ciphertext).map_err(|_| JournalError::Corrupt)?;
        if nonce.len() != 12 {
            return Err(JournalError::Corrupt);
        }
        let plain = Zeroizing::new(
            self.cipher()?
                .decrypt(
                    Nonce::from_slice(&nonce),
                    Payload {
                        msg: &ct,
                        aad: &self.aad,
                    },
                )
                .map_err(|_| JournalError::Sealed)?,
        );
        serde_json::from_slice(&plain).map_err(|_| JournalError::Corrupt)
    }

    /// Seals and writes the journal; returns only once it is on disk.
    pub fn save(&self, journal: &Journal) -> Result<(), JournalError> {
        let plain = Zeroizing::new(serde_json::to_vec(journal).map_err(|_| JournalError::Corrupt)?);
        let mut nonce = [0u8; 12];
        OsRng.fill_bytes(&mut nonce);
        let ct = self
            .cipher()?
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &plain,
                    aad: &self.aad,
                },
            )
            .map_err(|_| JournalError::Corrupt)?;
        let sealed = Sealed {
            version: VERSION,
            nonce: hex::encode(nonce),
            ciphertext: hex::encode(ct),
        };
        crate::secrets::write(&self.path, &sealed).map_err(|_| JournalError::Io)
    }

    fn cipher(&self) -> Result<Aes256Gcm, JournalError> {
        Aes256Gcm::new_from_slice(self.key.as_ref()).map_err(|_| JournalError::Corrupt)
    }
}

#[cfg(test)]
mod tests {
    // @pipeline zkapi-payment
    use super::*;

    fn journal() -> Journal {
        let params = zkapi_browser::generate_deposit_params();
        Journal {
            deposit: Some(PendingDeposit {
                secret: params.secret,
                commitment: params.registration_commitment,
                amount_gwei: 1_000_000,
                tx: None,
            }),
            withheld: Some("test".into()),
            ..Journal::default()
        }
    }

    #[test]
    fn round_trips_and_opens_only_for_its_profile_wallet_and_deployment() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("w.journal");
        let store = Store::new(&path, &[7; 32], "w", "dep").unwrap();
        assert!(
            store.load().unwrap().deposit.is_none(),
            "no file is an empty journal"
        );
        let j = journal();
        store.save(&j).unwrap();
        let back = store.load().unwrap();
        assert_eq!(back.deposit.unwrap().secret, j.deposit.unwrap().secret);
        for other in [
            Store::new(&path, &[8; 32], "w", "dep").unwrap(),
            Store::new(&path, &[7; 32], "other", "dep").unwrap(),
            Store::new(&path, &[7; 32], "w", "other").unwrap(),
        ] {
            assert_eq!(other.load().unwrap_err(), JournalError::Sealed);
        }
    }

    #[test]
    fn the_file_holds_no_plaintext_and_an_edit_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("w.journal");
        let store = Store::new(&path, &[7; 32], "w", "dep").unwrap();
        let j = journal();
        store.save(&j).unwrap();
        let text = std::fs::read_to_string(&path).unwrap();
        let secret = serde_json::to_string(&j.deposit.unwrap().secret).unwrap();
        assert!(!text.contains(secret.trim_matches('"')) && !text.contains("withheld"));
        let mut sealed: serde_json::Value = serde_json::from_str(&text).unwrap();
        let ct = sealed["ciphertext"].as_str().unwrap().to_string();
        let flipped = if ct.ends_with('0') { "1" } else { "0" };
        sealed["ciphertext"] = format!("{}{flipped}", &ct[..ct.len() - 1]).into();
        std::fs::write(&path, sealed.to_string()).unwrap();
        assert_eq!(store.load().unwrap_err(), JournalError::Sealed);
    }
}
