// @pipeline scheduler
//! A wallet's session key (Lane B): a random secp256k1 key, the only key the scheduler holds. It can
//! do nothing but redeem the wallet's grants, and each grant's caveats limit that on chain (payee,
//! amount, period, expiry, nonce). Sealed with AES-256-GCM under a key derived (HKDF-SHA256) from this
//! profile's secret and the wallet name, with its address as associated data, so a sealed key can't
//! be moved to another wallet or address. Never backed up: if it is lost, grants are re-signed.
use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use alloy_primitives::{Address, B256};
use alloy_signer_local::PrivateKeySigner;
use hkdf::Hkdf;
use rand_core::{OsRng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::Sha256;
use zeroize::Zeroizing;

use super::SecretError;

const VERSION: u8 = 1;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct SealedSessionKey {
    pub version: u8,
    nonce: String,
    ciphertext: String,
}

fn key_for(profile: &[u8; 32], wallet: &str) -> Result<Zeroizing<[u8; 32]>, SecretError> {
    let mut out = Zeroizing::new([0u8; 32]);
    Hkdf::<Sha256>::new(Some(b"paws/session-key"), profile)
        .expand(wallet.as_bytes(), out.as_mut())
        .map_err(|_| SecretError::Corrupt)?;
    Ok(out)
}

/// A fresh session key from OS randomness, sealed for this profile and wallet. Returns its address.
pub fn generate(
    profile: &[u8; 32],
    wallet: &str,
) -> Result<(Address, SealedSessionKey), SecretError> {
    let key = loop {
        let mut bytes = Zeroizing::new([0u8; 32]);
        OsRng.fill_bytes(bytes.as_mut());
        // a valid secp256k1 scalar (fails only for 0 or >= n, about 2^-128)
        if let Ok(signer) = PrivateKeySigner::from_bytes(&B256::from(*bytes)) {
            break (bytes, signer.address());
        }
    };
    let (bytes, address) = key;
    let mut nonce = [0u8; 12];
    OsRng.fill_bytes(&mut nonce);
    let kek = key_for(profile, wallet)?;
    let cipher = Aes256Gcm::new_from_slice(kek.as_ref()).map_err(|_| SecretError::Corrupt)?;
    let ct = cipher
        .encrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: bytes.as_slice(),
                aad: address.as_slice(),
            },
        )
        .map_err(|_| SecretError::Corrupt)?;
    Ok((
        address,
        SealedSessionKey {
            version: VERSION,
            nonce: hex::encode(nonce),
            ciphertext: hex::encode(ct),
        },
    ))
}

/// Opens the wallet's session key with this profile; it must be the key for `address`.
pub fn open(
    profile: &[u8; 32],
    wallet: &str,
    address: Address,
    sealed: &SealedSessionKey,
) -> Result<PrivateKeySigner, SecretError> {
    if sealed.version != VERSION {
        return Err(SecretError::Corrupt);
    }
    let nonce = hex::decode(&sealed.nonce).map_err(|_| SecretError::Corrupt)?;
    let ct = hex::decode(&sealed.ciphertext).map_err(|_| SecretError::Corrupt)?;
    if nonce.len() != 12 {
        return Err(SecretError::Corrupt);
    }
    let kek = key_for(profile, wallet)?;
    let cipher = Aes256Gcm::new_from_slice(kek.as_ref()).map_err(|_| SecretError::Corrupt)?;
    let plain = Zeroizing::new(
        cipher
            .decrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &ct,
                    aad: address.as_slice(),
                },
            )
            // another profile, another wallet or address, or an edited row
            .map_err(|_| SecretError::WrongPin)?,
    );
    let bytes: [u8; 32] = plain
        .as_slice()
        .try_into()
        .map_err(|_| SecretError::Corrupt)?;
    let signer =
        PrivateKeySigner::from_bytes(&B256::from(bytes)).map_err(|_| SecretError::Corrupt)?;
    if signer.address() != address {
        return Err(SecretError::Corrupt);
    }
    Ok(signer)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_only_for_its_profile_wallet_and_address() {
        let profile = [7u8; 32];
        let (address, sealed) = generate(&profile, "w").unwrap();
        assert_eq!(
            open(&profile, "w", address, &sealed).unwrap().address(),
            address
        );
        assert!(open(&[8u8; 32], "w", address, &sealed).is_err());
        assert!(open(&profile, "other", address, &sealed).is_err());
        assert!(open(&profile, "w", Address::repeat_byte(1), &sealed).is_err());
        let (second, _) = generate(&profile, "w").unwrap();
        assert_ne!(second, address, "each key is fresh");
    }
}
