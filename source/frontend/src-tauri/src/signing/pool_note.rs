#[cfg(test)]
#[path = "pool_note/tests.rs"]
mod tests;

use alloy_primitives::{Address, B256, Bytes, U256, keccak256};
use alloy_sol_types::SolValue;
use chacha20poly1305::aead::AeadInPlace;
use chacha20poly1305::{KeyInit, XChaCha20Poly1305, XNonce, aead::Aead};
use rand_core::{OsRng, RngCore};
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};
use zeroize::Zeroizing;

use super::pool_field::BN254_ORDER;
use super::pool_tx::{NATIVE_ETH, NoteData};

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
#[error("Pool note or field element is invalid.")]
pub(crate) struct NoteError;

pub(crate) struct DepositNote {
    address_hash: B256,
    label: B256,
    commitment: B256,
    principal: U256,
    note_secret: Zeroizing<[u8; 32]>,
    deposit_secret: Zeroizing<[u8; 32]>,
}

impl DepositNote {
    pub(crate) fn fresh(owner: Address, principal: U256) -> Result<Self, NoteError> {
        let note_secret = random_scalar()?;
        let deposit_secret = random_scalar()?;
        Self::derive(owner, principal, &note_secret, &deposit_secret)
    }

    pub(crate) fn derive(
        owner: Address,
        principal: U256,
        note_secret: &[u8; 32],
        deposit_secret: &[u8; 32],
    ) -> Result<Self, NoteError> {
        if owner.is_zero()
            || principal.is_zero()
            || principal > U256::from(u128::MAX)
            || !valid_secret(note_secret)
            || !valid_secret(deposit_secret)
        {
            return Err(NoteError);
        }
        let address_hash = address_hash(owner, note_secret)?;
        let precommitment = precommitment(address_hash, principal)?;
        let label = hash(&[precommitment.as_slice(), deposit_secret])?;
        let commitment = hash(&[precommitment.as_slice(), label.as_slice()])?;
        Ok(Self {
            address_hash,
            label,
            commitment,
            principal,
            note_secret: Zeroizing::new(*note_secret),
            deposit_secret: Zeroizing::new(*deposit_secret),
        })
    }

    pub(crate) fn seal(
        &self,
        recipient_viewing_key: B256,
        asp_public_key: B256,
    ) -> Result<(NoteData, Bytes), NoteError> {
        let note = seal_note(
            recipient_viewing_key,
            self.note_secret.as_ref(),
            self.principal,
            self.label,
        )?;
        let opening = seal_payload(asp_public_key, self.asp_payload()?)?;
        Ok((note, opening))
    }

    pub(crate) fn witness(&self, note: &NoteData) -> Result<Zeroizing<Vec<u8>>, NoteError> {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Witness<'a> {
            token_id: Address,
            value: U256,
            context: U256,
            note_address_hash: B256,
            deposit_secret: &'a str,
        }
        let mut secret = Zeroizing::new([0u8; 66]);
        secret[..2].copy_from_slice(b"0x");
        hex::encode_to_slice(self.deposit_secret.as_ref(), &mut secret[2..])
            .map_err(|_| NoteError)?;
        let mut bytes = Zeroizing::new(Vec::with_capacity(320));
        serde_json::to_writer(
            &mut *bytes,
            &Witness {
                token_id: NATIVE_ETH,
                value: self.principal,
                context: deposit_context(note),
                note_address_hash: self.address_hash,
                deposit_secret: std::str::from_utf8(secret.as_ref()).map_err(|_| NoteError)?,
            },
        )
        .map_err(|_| NoteError)?;
        Ok(bytes)
    }

    fn asp_payload(&self) -> Result<Zeroizing<Vec<u8>>, NoteError> {
        #[derive(serde::Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Opening<'a> {
            note_address_hash: B256,
            token_id: Address,
            value: U256,
            deposit_secret: &'a str,
            metadata: &'static str,
        }
        let mut encoded_secret = Zeroizing::new([0u8; 66]);
        encoded_secret[..2].copy_from_slice(b"0x");
        hex::encode_to_slice(self.deposit_secret.as_ref(), &mut encoded_secret[2..])
            .map_err(|_| NoteError)?;
        let mut bytes = Zeroizing::new(Vec::with_capacity(282));
        serde_json::to_writer(
            &mut *bytes,
            &Opening {
                note_address_hash: self.address_hash,
                token_id: NATIVE_ETH,
                value: self.principal,
                deposit_secret: std::str::from_utf8(encoded_secret.as_ref())
                    .map_err(|_| NoteError)?,
                metadata: "0x0",
            },
        )
        .map_err(|_| NoteError)?;
        Ok(bytes)
    }

    pub(crate) fn address_hash(&self) -> B256 {
        self.address_hash
    }

    pub(crate) fn label(&self) -> B256 {
        self.label
    }

    pub(crate) fn commitment(&self) -> B256 {
        self.commitment
    }

    pub(crate) fn principal(&self) -> U256 {
        self.principal
    }
}

pub(crate) struct RecoveredNote {
    pub note_secret: Zeroizing<[u8; 32]>,
    pub label: B256,
    pub principal: U256,
}

pub(crate) struct ChangeNote {
    pub address_hash: B256,
    pub commitment: B256,
    pub ciphertext: NoteData,
}

impl RecoveredNote {
    pub(crate) fn commitment(&self, owner: Address) -> Result<B256, NoteError> {
        let precommitment = precommitment(
            address_hash(owner, self.note_secret.as_ref())?,
            self.principal,
        )?;
        hash(&[precommitment.as_slice(), self.label.as_slice()])
    }

    pub(crate) fn change(
        &self,
        owner: Address,
        viewing_public_key: B256,
        value: U256,
    ) -> Result<ChangeNote, NoteError> {
        if value.is_zero() || value >= self.principal {
            return Err(NoteError);
        }
        let secret = random_scalar()?;
        let address_hash = address_hash(owner, secret.as_ref())?;
        let precommitment = precommitment(address_hash, value)?;
        let commitment = hash(&[precommitment.as_slice(), self.label.as_slice()])?;
        let ciphertext = seal_note(viewing_public_key, secret.as_ref(), value, self.label)?;
        Ok(ChangeNote {
            address_hash,
            commitment,
            ciphertext,
        })
    }
    pub(super) fn decrypt(
        viewing_key: &StaticSecret,
        ciphertext: &[u8],
    ) -> Result<Self, NoteError> {
        let plaintext = open(viewing_key, ciphertext)?;
        let mut remaining = plaintext.as_slice();
        let mut fields =
            alloy_rlp::Header::decode_bytes(&mut remaining, true).map_err(|_| NoteError)?;
        if !remaining.is_empty() {
            return Err(NoteError);
        }
        let mut next =
            || alloy_rlp::Header::decode_bytes(&mut fields, false).map_err(|_| NoteError);
        if next()? != [2] || next()? != [1] {
            return Err(NoteError);
        }
        let secret = next()?;
        let value = next()?;
        let asset = next()?;
        let label = next()?;
        if !fields.is_empty()
            || secret.is_empty()
            || secret.len() > 32
            || value.is_empty()
            || value.len() > 16
            || asset != NATIVE_ETH.as_slice()
            || label.len() != 32
        {
            return Err(NoteError);
        }
        let mut note_secret = Zeroizing::new([0u8; 32]);
        note_secret[32 - secret.len()..].copy_from_slice(secret);
        let principal = U256::from_be_slice(value);
        let label = B256::from_slice(label);
        if !valid_secret(&note_secret) || principal.is_zero() {
            return Err(NoteError);
        }
        Ok(Self {
            note_secret,
            label,
            principal,
        })
    }
}

fn seal_note(
    viewing_key: B256,
    secret: &[u8],
    principal: U256,
    label: B256,
) -> Result<NoteData, NoteError> {
    let value = principal.to_be_bytes::<32>();
    let start = value
        .iter()
        .position(|byte| *byte != 0)
        .unwrap_or(value.len());
    let fields: [&[u8]; 6] = [
        &[2],
        &[1],
        secret,
        &value[start..],
        NATIVE_ETH.as_slice(),
        label.as_slice(),
    ];
    let mut bytes = Zeroizing::new(Vec::with_capacity(128));
    alloy_rlp::encode_list::<_, &[u8]>(&fields, &mut *bytes);
    let mut hint = B256::ZERO;
    OsRng
        .try_fill_bytes(hint.as_mut_slice())
        .map_err(|_| NoteError)?;
    Ok(NoteData {
        hint,
        data: seal_payload(viewing_key, bytes)?,
    })
}

fn valid_secret(bytes: &[u8; 32]) -> bool {
    let secret = U256::from_be_bytes(*bytes);
    !secret.is_zero() && secret < BN254_ORDER
}

fn random_scalar() -> Result<Zeroizing<[u8; 32]>, NoteError> {
    let mut bytes = Zeroizing::new([0u8; 32]);
    loop {
        OsRng
            .try_fill_bytes(bytes.as_mut())
            .map_err(|_| NoteError)?;
        if valid_secret(&bytes) {
            return Ok(bytes);
        }
    }
}

pub(super) fn deposit_context(note: &NoteData) -> U256 {
    U256::from_be_bytes(keccak256(note.abi_encode()).0) % BN254_ORDER
}

fn address_hash(owner: Address, note_secret: &[u8]) -> Result<B256, NoteError> {
    hash(&[owner.into_word().as_slice(), note_secret])
}

fn precommitment(address_hash: B256, principal: U256) -> Result<B256, NoteError> {
    hash(&[
        address_hash.as_slice(),
        NATIVE_ETH.into_word().as_slice(),
        &principal.to_be_bytes::<32>(),
        B256::ZERO.as_slice(),
    ])
}

fn cipher(secret: &StaticSecret, remote: &PublicKey) -> Result<XChaCha20Poly1305, NoteError> {
    let shared = secret.diffie_hellman(remote);
    if !shared.was_contributory() {
        return Err(NoteError);
    }
    let key = Zeroizing::new(<[u8; 32]>::from(Sha256::digest(shared.as_bytes())));
    XChaCha20Poly1305::new_from_slice(key.as_ref()).map_err(|_| NoteError)
}

fn seal_payload(recipient: B256, mut plaintext: Zeroizing<Vec<u8>>) -> Result<Bytes, NoteError> {
    let mut ephemeral = Zeroizing::new([0; 32]);
    OsRng
        .try_fill_bytes(ephemeral.as_mut())
        .map_err(|_| NoteError)?;
    let ephemeral = StaticSecret::from(*ephemeral);
    let mut nonce = XNonce::default();
    OsRng
        .try_fill_bytes(nonce.as_mut())
        .map_err(|_| NoteError)?;
    cipher(&ephemeral, &PublicKey::from(recipient.0))?
        .encrypt_in_place(&nonce, b"", &mut *plaintext)
        .map_err(|_| NoteError)?;
    let mut bytes = Vec::with_capacity(56 + plaintext.len());
    bytes.extend_from_slice(PublicKey::from(&ephemeral).as_bytes());
    bytes.extend_from_slice(&nonce);
    bytes.extend_from_slice(plaintext.as_slice());
    Ok(bytes.into())
}

pub(super) fn open(
    recipient: &StaticSecret,
    payload: &[u8],
) -> Result<Zeroizing<Vec<u8>>, NoteError> {
    let (public, rest) = payload.split_at_checked(32).ok_or(NoteError)?;
    let (nonce, ciphertext) = rest.split_at_checked(24).ok_or(NoteError)?;
    let public = PublicKey::from(<[u8; 32]>::try_from(public).map_err(|_| NoteError)?);
    cipher(recipient, &public)?
        .decrypt(
            &XNonce::from(<[u8; 24]>::try_from(nonce).map_err(|_| NoteError)?),
            ciphertext,
        )
        .map(Zeroizing::new)
        .map_err(|_| NoteError)
}

fn hash(inputs: &[&[u8]]) -> Result<B256, NoteError> {
    super::pool_field::hash(inputs).map_err(|_| NoteError)
}
