//! Decodes transactions from raw bytes. Never trusts a TypeScript summary: every field the
//! signer checks comes from here. Accepts only canonical encodings (decode, re-encode, compare).
use alloy_consensus::transaction::RlpEcdsaDecodableTx;
use alloy_consensus::{SignableTransaction, TxEip1559, TxEnvelope};
use alloy_eips::eip2718::{Decodable2718, Encodable2718};
use alloy_primitives::{Address, B256};

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum DecodeError {
    #[error("Only EIP-1559 (type 2) transactions are supported.")]
    UnsupportedType,
    #[error("The transaction bytes are malformed.")]
    Malformed,
    #[error("The transaction bytes are not in canonical form.")]
    NotCanonical,
}

/// The unsigned EIP-1559 transaction, as `0x02 || rlp(fields)` (what viem's serializeTransaction
/// returns and what tx/send.ts hashes into its approval id).
pub fn unsigned_eip1559(bytes: &[u8]) -> Result<TxEip1559, DecodeError> {
    let (&ty, mut body) = bytes.split_first().ok_or(DecodeError::Malformed)?;
    if ty != 0x02 {
        return Err(DecodeError::UnsupportedType);
    }
    let header = alloy_rlp::Header::decode(&mut body).map_err(|_| DecodeError::Malformed)?;
    if !header.list || header.payload_length != body.len() {
        return Err(DecodeError::Malformed);
    }
    let tx = TxEip1559::rlp_decode_fields(&mut body).map_err(|_| DecodeError::Malformed)?;
    if !body.is_empty() {
        return Err(DecodeError::Malformed);
    }
    if tx.encoded_for_signing() != bytes {
        return Err(DecodeError::NotCanonical);
    }
    Ok(tx)
}

/// A signed batch transaction: its fields (for an upgrade: with the authorization's signature cleared,
/// as approved), its hash, the recovered sender and, for an upgrade, the authorization's signer.
pub struct SignedBatch {
    pub tx: super::batch_decode::BatchTx,
    pub hash: B256,
    pub sender: Address,
    pub authority: Option<Address>,
}

pub fn signed_batch(bytes: &[u8]) -> Result<SignedBatch, DecodeError> {
    use super::batch_decode::BatchTx;
    use alloy_eips::eip7702::SignedAuthorization;
    use alloy_primitives::U256;
    let mut slice = bytes;
    let env = TxEnvelope::decode_2718(&mut slice).map_err(|_| DecodeError::Malformed)?;
    if !slice.is_empty() || env.encoded_2718() != bytes {
        return Err(DecodeError::NotCanonical);
    }
    match env {
        TxEnvelope::Eip1559(signed) => {
            let sender = signed
                .recover_signer()
                .map_err(|_| DecodeError::Malformed)?;
            let hash = *signed.hash();
            Ok(SignedBatch {
                tx: BatchTx::Plain(signed.strip_signature()),
                hash,
                sender,
                authority: None,
            })
        }
        TxEnvelope::Eip7702(signed) => {
            let sender = signed
                .recover_signer()
                .map_err(|_| DecodeError::Malformed)?;
            let hash = *signed.hash();
            let mut tx = signed.strip_signature();
            let [auth] = tx.authorization_list.as_slice() else {
                return Err(DecodeError::Malformed);
            };
            let authority = auth
                .recover_authority()
                .map_err(|_| DecodeError::Malformed)?;
            tx.authorization_list = vec![SignedAuthorization::new_unchecked(
                auth.inner().clone(),
                0,
                U256::ZERO,
                U256::ZERO,
            )];
            Ok(SignedBatch {
                tx: BatchTx::Upgrade(tx),
                hash,
                sender,
                authority: Some(authority),
            })
        }
        _ => Err(DecodeError::UnsupportedType),
    }
}

/// The signed transaction's fields, its hash and the recovered sender.
pub struct SignedEip1559 {
    pub tx: TxEip1559,
    pub hash: B256,
    pub sender: Address,
}

pub fn signed_eip1559(bytes: &[u8]) -> Result<SignedEip1559, DecodeError> {
    let mut slice = bytes;
    let env = TxEnvelope::decode_2718(&mut slice).map_err(|_| DecodeError::Malformed)?;
    if !slice.is_empty() {
        return Err(DecodeError::Malformed);
    }
    if env.encoded_2718() != bytes {
        return Err(DecodeError::NotCanonical);
    }
    let TxEnvelope::Eip1559(signed) = env else {
        return Err(DecodeError::UnsupportedType);
    };
    let sender = signed
        .recover_signer()
        .map_err(|_| DecodeError::Malformed)?;
    let hash = *signed.hash();
    Ok(SignedEip1559 {
        tx: signed.strip_signature(),
        hash,
        sender,
    })
}
