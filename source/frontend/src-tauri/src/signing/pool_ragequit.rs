#[cfg(test)]
#[path = "pool_ragequit/tests.rs"]
mod tests;

use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256, Bytes, TxKind, U256, address};
use alloy_sol_types::SolCall;
use serde::Serialize;
use zeroize::Zeroizing;

use super::pool_field::hash;
use super::pool_identity::PoolIdentity;
use super::pool_merkle::{MerkleError, Path};
use super::pool_note::{NoteError, RecoveredNote};
use super::pool_tx::{NATIVE_ETH, RagequitProof, ReviewLimits, SEPOLIA, ragequitCall};

pub(crate) const VAULT: Address = address!("09b94d3127019298757a6ceeb7911922085f7c01");
pub(crate) const RAGEQUIT_GAS_LIMIT: u64 = 750_000;
const KEYSTORE_DEPTH: usize = 18;

#[derive(Debug, thiserror::Error)]
pub(crate) enum RagequitError {
    #[error(transparent)]
    Merkle(#[from] MerkleError),
    #[error(transparent)]
    Note(#[from] NoteError),
    #[error("The pool note is spent or unconfirmed on chain.")]
    State,
    #[error("The ragequit proof does not match this wallet's note or owner.")]
    Proof,
    #[error("The transaction differs from the reviewed Sepolia pool ragequit.")]
    Draft,
    #[error("Fund the dedicated pool account with enough Sepolia ETH for the ragequit gas fee.")]
    Gas,
    #[error("Could not construct the Rust ragequit witness.")]
    Encoding,
}

pub(crate) struct PreparedRagequit {
    witness: Zeroizing<Vec<u8>>,
    owner: Address,
    commitment: B256,
    nullifier: B256,
    label: B256,
    principal: U256,
    keystore_root: B256,
}

impl PreparedRagequit {
    pub(crate) fn new(
        identity: &PoolIdentity,
        note: &RecoveredNote,
        commitment_created_at: u64,
        spent: bool,
        keystore_root: B256,
        keystore_path: &Path<KEYSTORE_DEPTH>,
    ) -> Result<Self, RagequitError> {
        if spent || commitment_created_at == 0 || keystore_root.is_zero() {
            return Err(RagequitError::State);
        }
        let owner = identity.owner();
        let commitment = note.commitment(owner)?;
        let (nullifying, revocable) = identity.proof_keys();
        let nullifier =
            hash(&[nullifying, commitment.as_slice()]).map_err(|_| RagequitError::Encoding)?;
        let registration = identity
            .registration()
            .map_err(|_| RagequitError::Encoding)?;
        keystore_path.check(registration.leaf, keystore_root)?;

        let mut nullifying_hex = Zeroizing::new([0u8; 66]);
        let mut revocable_hex = Zeroizing::new([0u8; 66]);
        let mut note_secret_hex = Zeroizing::new([0u8; 66]);
        for (dst, src) in [
            (&mut nullifying_hex, nullifying.as_slice()),
            (&mut revocable_hex, revocable.as_slice()),
            (&mut note_secret_hex, note.note_secret.as_ref()),
        ] {
            dst[..2].copy_from_slice(b"0x");
            hex::encode_to_slice(src, &mut dst[2..]).map_err(|_| RagequitError::Encoding)?;
        }

        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Witness<'a> {
            keystore_root: B256,
            owner_address: Address,
            value: U256,
            token_id: Address,
            label: B256,
            note_secret: &'a str,
            metadata: &'static str,
            private_nullifying_key: &'a str,
            private_revocable_key: &'a str,
            keystore_leaf_index: U256,
            keystore_siblings: &'a [B256; KEYSTORE_DEPTH],
            keystore_tree_depth: U256,
        }

        fn str_of(b: &Zeroizing<[u8; 66]>) -> Result<&str, RagequitError> {
            std::str::from_utf8(b.as_ref()).map_err(|_| RagequitError::Encoding)
        }
        let mut witness = Zeroizing::new(Vec::with_capacity(2048));
        serde_json::to_writer(
            &mut *witness,
            &Witness {
                keystore_root,
                owner_address: owner,
                value: note.principal,
                token_id: NATIVE_ETH,
                label: note.label,
                note_secret: str_of(&note_secret_hex)?,
                metadata: "0x0",
                private_nullifying_key: str_of(&nullifying_hex)?,
                private_revocable_key: str_of(&revocable_hex)?,
                keystore_leaf_index: U256::from(keystore_path.index),
                keystore_siblings: &keystore_path.siblings,
                keystore_tree_depth: U256::from(keystore_path.depth),
            },
        )
        .map_err(|_| RagequitError::Encoding)?;

        Ok(Self {
            witness,
            owner,
            commitment,
            nullifier,
            label: note.label,
            principal: note.principal,
            keystore_root,
        })
    }

    pub(crate) fn witness(&self) -> &[u8] {
        &self.witness
    }

    pub(crate) fn commitment(&self) -> B256 {
        self.commitment
    }

    pub(crate) fn nullifier(&self) -> B256 {
        self.nullifier
    }

    pub(crate) fn build(&self, proof: RagequitProof) -> Result<Ragequit, RagequitError> {
        let field = |w: B256| U256::from_be_bytes(w.0);
        let expected = [
            field(self.nullifier),
            field(self.commitment),
            field(self.keystore_root),
            U256::from_be_slice(self.owner.as_slice()),
            self.principal,
            U256::from_be_slice(NATIVE_ETH.as_slice()),
            field(self.label),
        ];
        if proof.pubSignals != expected {
            return Err(RagequitError::Proof);
        }
        Ok(Ragequit {
            call: ragequitCall { _proof: proof },
            owner: self.owner,
            value: self.principal,
        })
    }
}

pub(crate) struct Ragequit {
    call: ragequitCall,
    owner: Address,
    value: U256,
}

impl Ragequit {
    pub(crate) fn calldata(&self) -> Bytes {
        self.call.abi_encode().into()
    }

    pub(crate) fn draft(
        &self,
        nonce: u64,
        balance: U256,
        max_fee_per_gas: u128,
        max_priority_fee_per_gas: u128,
    ) -> Result<(TxEip1559, ReviewLimits), RagequitError> {
        if max_fee_per_gas == 0 || max_priority_fee_per_gas > max_fee_per_gas {
            return Err(RagequitError::Draft);
        }
        let max_total_fee = U256::from(RAGEQUIT_GAS_LIMIT) * U256::from(max_fee_per_gas);
        if balance < max_total_fee {
            return Err(RagequitError::Gas);
        }
        let limits = ReviewLimits {
            nonce,
            max_gas: RAGEQUIT_GAS_LIMIT,
            max_total_fee,
        };
        let tx = TxEip1559 {
            chain_id: SEPOLIA,
            nonce,
            gas_limit: RAGEQUIT_GAS_LIMIT,
            max_fee_per_gas,
            max_priority_fee_per_gas,
            to: TxKind::Call(VAULT),
            value: U256::ZERO,
            input: self.calldata(),
            ..Default::default()
        };
        self.review(&tx, &limits)?;
        Ok((tx, limits))
    }

    pub(crate) fn review(
        &self,
        tx: &TxEip1559,
        limits: &ReviewLimits,
    ) -> Result<B256, RagequitError> {
        if !limits.allows(tx)
            || tx.to != TxKind::Call(VAULT)
            || tx.value != U256::ZERO
            || tx.input != self.calldata()
        {
            return Err(RagequitError::Draft);
        }
        Ok(tx.signature_hash())
    }

    pub(crate) fn owner(&self) -> Address {
        self.owner
    }

    pub(crate) fn principal(&self) -> U256 {
        self.value
    }
}
