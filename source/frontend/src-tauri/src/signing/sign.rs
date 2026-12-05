//! Keys from the wallet's secret, and the one signing primitive. The user's own accounts follow
//! MetaMask's path m/44'/60'/0'/0/i (main is index 0; a private-key wallet's main is the key
//! itself); the accounts Paws creates (the agent) come from the wallet's root on hardened
//! paths of their own (docs/account-derivation.md). A derived key lives only as long as one
//! signature (k256 keys zeroize on drop).
use alloy_consensus::{SignableTransaction, TxEip1559, TxEip7702, TxEnvelope};
use alloy_eips::eip2718::Encodable2718;
use alloy_primitives::{Address, B256};
use alloy_signer::SignerSync;
use alloy_signer_local::coins_bip39::{English, Entropy, Mnemonic};
use alloy_signer_local::{MnemonicBuilder, PrivateKeySigner};
use zeroize::Zeroizing;

use crate::secrets::Secret;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum KeyError {
    #[error("That recovery phrase is not valid.")]
    InvalidPhrase,
    #[error("That private key is not valid.")]
    InvalidPrivateKey,
    #[error("A wallet imported from a private key has only one account.")]
    NoSuchAccount,
    #[error("Signing failed.")]
    Signing,
}

/// A new 12-word recovery phrase.
pub fn new_phrase() -> Zeroizing<String> {
    // 16 bytes of OS randomness = 128 bits = 12 words. (Our own RNG: coins-bip39's uses rand 0.10.)
    let mut entropy = Zeroizing::new([0u8; 16]);
    rand_core::RngCore::fill_bytes(&mut rand_core::OsRng, entropy.as_mut());
    Mnemonic::<English>::new_from_entropy(Entropy::from(*entropy)).to_phrase()
}

/// Validates a phrase the user typed (BIP-39 words and checksum) and normalises spacing.
pub fn parse_phrase(phrase: &str) -> Result<Zeroizing<String>, KeyError> {
    let normal = Zeroizing::new(
        phrase
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase(),
    );
    Mnemonic::<English>::new_from_phrase(&normal).map_err(|_| KeyError::InvalidPhrase)?;
    Ok(normal)
}

pub fn parse_private_key(hex_key: &str) -> Result<Zeroizing<[u8; 32]>, KeyError> {
    let s = hex_key.trim().trim_start_matches("0x");
    let bytes = Zeroizing::new(hex::decode(s).map_err(|_| KeyError::InvalidPrivateKey)?);
    let key: [u8; 32] = bytes
        .as_slice()
        .try_into()
        .map_err(|_| KeyError::InvalidPrivateKey)?;
    let key = Zeroizing::new(key);
    PrivateKeySigner::from_bytes(&B256::from(*key)).map_err(|_| KeyError::InvalidPrivateKey)?;
    Ok(key)
}

/// The signer for one account of the wallet.
pub fn signer(secret: &Secret, index: u32) -> Result<PrivateKeySigner, KeyError> {
    match secret {
        Secret::Mnemonic(phrase) => MnemonicBuilder::<English>::default()
            .phrase(phrase.as_str())
            .index(index)
            .map_err(|_| KeyError::InvalidPhrase)?
            .build()
            .map_err(|_| KeyError::InvalidPhrase),
        Secret::PrivateKey(key) if index == 0 => PrivateKeySigner::from_bytes(&B256::from(**key))
            .map_err(|_| KeyError::InvalidPrivateKey),
        Secret::PrivateKey(_) => Err(KeyError::NoSuchAccount),
    }
}

// ---- The root and the accounts Paws creates (docs/account-derivation.md) ---------------------------
//
// One root per wallet: the BIP-39 seed of the phrase, or, for an imported private key,
// HKDF-SHA256(key, salt "paws", info "paws/root/v1") as a 64-byte BIP-32 seed. Main stays where it
// is (the phrase's m/44'/60'/0'/0/0, or the imported key itself); everything Paws creates lives on
// hardened paths under m/44'/60'/20567' (0x5057, "PW"), never on MetaMask's /0/i indexes.

/// The agent account: batches (and later grants) run here; main never delegates.
pub const AGENT_PATH: &str = "m/44'/60'/20567'/0'/0'";
const ROOT_SALT: &[u8] = b"paws";
const ROOT_INFO: &[u8] = b"paws/root/v1";

/// The wallet's root seed (64 bytes), zeroized on drop.
fn root_seed(secret: &Secret) -> Result<Zeroizing<[u8; 64]>, KeyError> {
    let mut seed = Zeroizing::new([0u8; 64]);
    match secret {
        Secret::Mnemonic(phrase) => {
            let m = Mnemonic::<English>::new_from_phrase(phrase)
                .map_err(|_| KeyError::InvalidPhrase)?;
            let s = Zeroizing::new(m.to_seed(None).map_err(|_| KeyError::InvalidPhrase)?);
            seed.copy_from_slice(&s[..]);
        }
        Secret::PrivateKey(key) => {
            hkdf::Hkdf::<sha2::Sha256>::new(Some(ROOT_SALT), key.as_slice())
                .expand(ROOT_INFO, seed.as_mut())
                .map_err(|_| KeyError::InvalidPrivateKey)?;
        }
    }
    Ok(seed)
}

/// The key at `path` under the wallet's root. Only for Paws' own hardened paths.
pub fn derived(secret: &Secret, path: &str) -> Result<PrivateKeySigner, KeyError> {
    let seed = root_seed(secret)?;
    let child = coins_bip32::prelude::XPriv::root_from_seed(seed.as_slice(), None)
        .and_then(|root| root.derive_path(path))
        .map_err(|_| KeyError::Signing)?;
    let key: &coins_bip32::ecdsa::SigningKey = child.as_ref();
    // coins-bip32 and alloy use different k256 versions: cross over as raw bytes, wiped after.
    let bytes = Zeroizing::new(<[u8; 32]>::from(key.to_bytes()));
    PrivateKeySigner::from_bytes(&B256::from(*bytes)).map_err(|_| KeyError::Signing)
}

/// The agent account's key.
pub fn agent(secret: &Secret) -> Result<PrivateKeySigner, KeyError> {
    derived(secret, AGENT_PATH)
}

/// The ledger key: signs only the ledger's anchors (signing/ledger.rs), never a transaction, so an
/// anchor can't be taken for a payment, and the device password alone can't forge one.
pub const LEDGER_PATH: &str = "m/44'/60'/20567'/4'/0'";

pub fn ledger(secret: &Secret) -> Result<PrivateKeySigner, KeyError> {
    derived(secret, LEDGER_PATH)
}

/// One-time gift accounts, `GIFT_BRANCH/<index>'`. A gift link carries one of these keys, and the
/// hardened step keeps it from revealing the root or any other account.
pub const GIFT_BRANCH: &str = "m/44'/60'/20567'/3'";

pub fn gift_path(index: u32) -> String {
    format!("{GIFT_BRANCH}/{index}'")
}

/// Gift account `index`'s key. `index` must be below 2^31 (a hardened index).
pub fn gift(secret: &Secret, index: u32) -> Result<PrivateKeySigner, KeyError> {
    if index >= 1 << 31 {
        return Err(KeyError::Signing);
    }
    derived(secret, &gift_path(index))
}

/// Accounts searched for an address (the Node wallet's MAX_ACCOUNTS, backend/src/wallet/accounts.ts).
pub const MAX_ACCOUNTS: u32 = 100;

/// The signer for whichever of the wallet's accounts has `address`.
pub fn find_signer(secret: &Secret, address: Address) -> Result<PrivateKeySigner, KeyError> {
    let agent = agent(secret)?;
    if agent.address() == address {
        return Ok(agent);
    }
    for index in 0..MAX_ACCOUNTS {
        match signer(secret, index) {
            Ok(key) if key.address() == address => return Ok(key),
            Ok(_) => {}
            Err(KeyError::NoSuchAccount) => break,
            Err(e) => return Err(e),
        }
    }
    Err(KeyError::NoSuchAccount)
}

pub fn address(secret: &Secret, index: u32) -> Result<Address, KeyError> {
    Ok(signer(secret, index)?.address())
}

/// The accounts' parent key, m/44'/60'/0'/0, as an extended PUBLIC key (base58): it derives every
/// account's address but can't sign. Kept in the wallet's encrypted record, so adding an account
/// needs no PIN. None for a private-key wallet (one account only).
pub fn accounts_xpub(secret: &Secret) -> Result<Option<String>, KeyError> {
    let Secret::Mnemonic(phrase) = secret else {
        return Ok(None);
    };
    let xpub = Mnemonic::<English>::new_from_phrase(phrase)
        .and_then(|m| m.derive_key("m/44'/60'/0'/0", None))
        .map_err(|_| KeyError::InvalidPhrase)?
        .verify_key();
    let base58 = serde_json::to_value(xpub).map_err(|_| KeyError::InvalidPhrase)?;
    base58
        .as_str()
        .map(|s| Some(s.to_owned()))
        .ok_or(KeyError::InvalidPhrase)
}

/// Account `index`'s address from the accounts' extended public key (`accounts_xpub`).
pub fn address_from_xpub(xpub: &str, index: u32) -> Result<Address, KeyError> {
    use coins_bip32::prelude::{Parent, XPub};
    let child = xpub
        .parse::<XPub>()
        .and_then(|x| x.derive_child(index))
        .map_err(|_| KeyError::NoSuchAccount)?;
    let point: &coins_bip32::ecdsa::VerifyingKey = child.as_ref();
    // coins-bip32 and alloy use different k256 versions: cross over as SEC1 bytes.
    let key = alloy_signer::k256::ecdsa::VerifyingKey::from_sec1_bytes(&point.to_sec1_bytes())
        .map_err(|_| KeyError::NoSuchAccount)?;
    Ok(Address::from_public_key(&key))
}

/// Signs the first batch's EIP-7702 transaction: first the one authorization (the account delegating
/// to the batch delegator; batch_decode checked its fields), then the transaction. Returns the signed
/// EIP-2718 bytes.
pub fn sign_eip7702_upgrade(
    mut tx: TxEip7702,
    key: &PrivateKeySigner,
) -> Result<Vec<u8>, KeyError> {
    let [auth] = tx.authorization_list.as_slice() else {
        return Err(KeyError::Signing);
    };
    let inner = auth.inner().clone();
    let auth_sig = key
        .sign_hash_sync(&inner.signature_hash())
        .map_err(|_| KeyError::Signing)?;
    tx.authorization_list = vec![inner.into_signed(auth_sig)];
    let sig = key
        .sign_hash_sync(&tx.signature_hash())
        .map_err(|_| KeyError::Signing)?;
    Ok(TxEnvelope::from(tx.into_signed(sig)).encoded_2718())
}

/// Signs an EIP-1559 transaction; returns the signed EIP-2718 bytes.
pub fn sign_eip1559(tx: TxEip1559, key: &PrivateKeySigner) -> Result<Vec<u8>, KeyError> {
    let sig = key
        .sign_hash_sync(&tx.signature_hash())
        .map_err(|_| KeyError::Signing)?;
    Ok(TxEnvelope::from(tx.into_signed(sig)).encoded_2718())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The shared vectors (account_vectors.json), also reproduced by the independent TypeScript
    /// recovery script (backend/scripts/recover-accounts.ts).
    #[test]
    fn reproduces_the_published_account_vectors() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("account_vectors.json")).unwrap();
        for case in v["cases"].as_array().unwrap() {
            let secret = if let Some(p) = case["secret"]["phrase"].as_str() {
                Secret::Mnemonic(parse_phrase(p).unwrap())
            } else {
                Secret::PrivateKey(
                    parse_private_key(case["secret"]["privateKey"].as_str().unwrap()).unwrap(),
                )
            };
            let addr = |k: &str| case[k].as_str().unwrap().parse::<Address>().unwrap();
            assert_eq!(address(&secret, 0).unwrap(), addr("main"));
            assert_eq!(agent(&secret).unwrap().address(), addr("agent"));
            assert_eq!(ledger(&secret).unwrap().address(), addr("ledger"));
            for (i, g) in case["gifts"].as_array().unwrap().iter().enumerate() {
                let want: Address = g.as_str().unwrap().parse().unwrap();
                assert_eq!(gift(&secret, i as u32).unwrap().address(), want, "gift {i}");
            }
        }
    }

    #[test]
    fn gift_paths_are_hardened_and_never_metamask() {
        assert_eq!(gift_path(0), "m/44'/60'/20567'/3'/0'");
        let secret = Secret::Mnemonic(
            parse_phrase("test test test test test test test test test test test junk").unwrap(),
        );
        assert!(gift(&secret, 1 << 31).is_err());
        let g = gift(&secret, 0).unwrap().address();
        assert_ne!(g, agent(&secret).unwrap().address());
        for i in 0..MAX_ACCOUNTS {
            assert_ne!(address(&secret, i).unwrap(), g, "index {i}");
        }
    }

    #[test]
    fn the_agent_is_found_for_signing_and_is_never_a_metamask_index() {
        let secret = Secret::Mnemonic(
            parse_phrase("test test test test test test test test test test test junk").unwrap(),
        );
        let agent = agent(&secret).unwrap().address();
        assert_eq!(find_signer(&secret, agent).unwrap().address(), agent);
        for i in 0..MAX_ACCOUNTS {
            assert_ne!(address(&secret, i).unwrap(), agent, "index {i}");
        }
    }
}
