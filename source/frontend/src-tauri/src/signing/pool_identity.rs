#[cfg(test)]
#[path = "pool_identity/tests.rs"]
mod tests;
use alloy_primitives::{Address, B256, U512, keccak256};
use alloy_signer::SignerSync;
use alloy_sol_types::{SolStruct, eip712_domain, sol};
use hkdf::Hkdf;
use sha2::Sha256;
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use super::pool_note::{self, NoteError};
use crate::secrets::Secret;
#[cfg(test)]
use alloy_primitives::U256;

use super::{
    pool_field::BN254_ORDER,
    pool_registration::{Registration, RegistrationError},
    pool_state::RegistrationQuery,
    sign,
};

const OWNER_PATH: &str = "m/44'/60'/20567'/5'/0'";
const APP_IDENTIFIER: &str = "TODO-privacy-pools-v2";
const PURPOSE: &str = "This signature is used to deterministically derive application-specific secrets from your master seed. It is not a transaction and will not cost any gas.";

sol! {
    struct SecretDerivation {
        string purpose;
        bytes32 addressHash;
    }
}

pub(crate) struct PoolIdentity {
    owner: Address,
    nullifying_key: Zeroizing<[u8; 32]>,
    revocable_key: Zeroizing<[u8; 32]>,
    viewing_key: StaticSecret,
}

impl PoolIdentity {
    pub(crate) fn derive(secret: &Secret) -> Result<Self, sign::KeyError> {
        let signer = owner_signer(secret)?;
        let owner = signer.address();
        let digest = SecretDerivation {
            purpose: PURPOSE.to_owned(),
            addressHash: keccak256(owner),
        }
        .eip712_signing_hash(&eip712_domain! {
            name: "Standardized Secret Derivation",
            version: "1",
            verifying_contract: Address::ZERO,
            salt: keccak256(APP_IDENTIFIER),
        });
        // The ECDSA r value is the protocol's derivation input. The signature stays in Rust.
        let signature = Zeroizing::new(
            signer
                .sign_hash_sync(&digest)
                .map_err(|_| sign::KeyError::Signing)?
                .as_bytes(),
        );
        let root = expand::<32>(
            &Hkdf::new(Some(owner.as_slice()), &signature[..32]),
            b"Standardized-Secret-Derivation-v1-Root",
        )?;
        let application = expand::<32>(
            &Hkdf::new(Some(APP_IDENTIFIER.as_bytes()), root.as_ref()),
            b"Standardized-Secret-Derivation-v1-App",
        )?;
        let master = Hkdf::new(Some(b"PP_V2"), application.as_ref());
        let identity = expand::<32>(&master, b"IDENTITY")?;
        let viewing = expand::<32>(&master, b"VIEWING")?;
        let identity = Hkdf::from_prk(identity.as_ref()).map_err(|_| sign::KeyError::Signing)?;
        let viewing = Hkdf::from_prk(viewing.as_ref()).map_err(|_| sign::KeyError::Signing)?;
        let revocable_info = [b"AUTH0:REVOCABLE".as_slice(), &0u64.to_be_bytes()].concat();
        let nullifying_key = scalar(expand::<48>(&identity, b"NULLIFYING")?);
        let revocable_key = scalar(expand::<48>(&identity, &revocable_info)?);
        let viewing_key = StaticSecret::from(*expand::<32>(&viewing, b"VIEWING_KEY")?);
        Ok(Self {
            owner,
            nullifying_key,
            revocable_key,
            viewing_key,
        })
    }

    pub(crate) fn registration(&self) -> Result<Registration, RegistrationError> {
        Registration::derive(
            self.owner,
            &self.nullifying_key,
            &self.revocable_key,
            self.viewing_public_key(),
        )
    }

    pub(crate) fn registration_query(&self) -> Result<RegistrationQuery, RegistrationError> {
        Ok(self.registration()?.query())
    }

    pub(super) fn identify_note(
        &self,
        ciphertext: &[u8],
    ) -> Result<(B256, pool_note::RecoveredNote), NoteError> {
        let note = pool_note::RecoveredNote::decrypt(&self.viewing_key, ciphertext)?;
        Ok((note.commitment(self.owner)?, note))
    }

    pub(crate) fn proof_keys(&self) -> (&[u8; 32], &[u8; 32]) {
        (&self.nullifying_key, &self.revocable_key)
    }

    #[cfg(test)]
    pub(crate) fn recover_note(
        &self,
        ciphertext: &[u8],
        commitment: B256,
        principal: U256,
    ) -> Result<pool_note::RecoveredNote, pool_note::NoteError> {
        let (found_commitment, note) = self.identify_note(ciphertext)?;
        if found_commitment != commitment || note.principal != principal {
            return Err(NoteError);
        }
        Ok(note)
    }

    #[cfg(test)]
    pub(crate) fn open_note_payload(
        &self,
        ciphertext: &[u8],
    ) -> Result<Zeroizing<Vec<u8>>, NoteError> {
        pool_note::open(&self.viewing_key, ciphertext)
    }

    pub(crate) fn owner(&self) -> Address {
        self.owner
    }

    pub(crate) fn viewing_public_key(&self) -> B256 {
        B256::from(PublicKey::from(&self.viewing_key).to_bytes())
    }
}

pub(crate) fn owner_signer(
    secret: &Secret,
) -> Result<alloy_signer_local::PrivateKeySigner, sign::KeyError> {
    sign::derived(secret, OWNER_PATH)
}

fn expand<const N: usize>(
    key: &Hkdf<Sha256>,
    info: &[u8],
) -> Result<Zeroizing<[u8; N]>, sign::KeyError> {
    let mut out = Zeroizing::new([0; N]);
    key.expand(info, out.as_mut())
        .map_err(|_| sign::KeyError::Signing)?;
    Ok(out)
}

fn scalar(bytes: Zeroizing<[u8; 48]>) -> Zeroizing<[u8; 32]> {
    let value = U512::from_be_slice(bytes.as_ref()) % U512::from(BN254_ORDER);
    let wide = Zeroizing::new(value.to_be_bytes::<64>());
    let mut field = Zeroizing::new([0; 32]);
    field.copy_from_slice(&wide[32..]);
    field
}
