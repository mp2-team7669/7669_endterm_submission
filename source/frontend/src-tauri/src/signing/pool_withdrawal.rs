#[cfg(test)]
#[path = "pool_withdrawal/tests.rs"]
mod tests;

use alloy_consensus::TxEip1559;
use alloy_primitives::{Address, B256, Bytes, TxKind, U256, b256};
use alloy_sol_types::SolCall;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use super::pool_field::hash;
use super::pool_identity::PoolIdentity;
use super::pool_merkle::{MerkleError, Path};
use super::pool_note::{ChangeNote, NoteError, RecoveredNote};
use super::pool_quote::{CheckedWithdrawal, ProofBinding, QuoteError};
use super::pool_ragequit::VAULT;
use super::pool_tx::{
    NATIVE_ETH, ReviewLimits, SEPOLIA, TransactParams, TransactProof, transactCall,
};

const STATE_DEPTH: usize = 22;
const KEYSTORE_DEPTH: usize = 18;
pub(crate) const ASP_DEPTH: usize = 18;
const COMMITMENT_TAG: B256 =
    b256!("086205d9d9e32ce53fc309585685ddb629e878ddd2dd04f575089c3a421342d9");

/// Chain data for this commitment and nullifier, checked at one verified block.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) struct WithdrawState {
    pub state_root: B256,
    pub keystore_root: B256,
    pub association_root: B256,
    pub created_at: u64,
    pub block_timestamp: u64,
    pub spent: bool,
}

pub(crate) struct Paths {
    pub state: Path<STATE_DEPTH>,
    pub keystore: Path<KEYSTORE_DEPTH>,
    pub association: Path<ASP_DEPTH>,
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum WitnessError {
    #[error(transparent)]
    Merkle(#[from] MerkleError),
    #[error(transparent)]
    Note(#[from] NoteError),
    #[error(transparent)]
    Quote(#[from] QuoteError),
    #[error("The pool note is spent, missing, or its verified roots changed.")]
    State,
    #[error("Could not construct the Rust withdrawal witness.")]
    Encoding,
    #[error(
        "The withdrawal's gas estimate is missing, above the reviewed ceiling, or costs more than the reviewed fee."
    )]
    Gas,
}

/// The most gas a direct withdrawal may use; the review's fee limit is this times the max fee.
pub(crate) const DIRECT_WITHDRAW_GAS_CEILING: u64 = 1_500_000;

/// The reviewed limits for a direct withdrawal sent from `nonce`, before the proof exists.
pub(crate) fn direct_withdraw_limits(nonce: u64, max_fee_per_gas: u128) -> ReviewLimits {
    ReviewLimits {
        nonce,
        max_gas: DIRECT_WITHDRAW_GAS_CEILING,
        max_total_fee: U256::from(DIRECT_WITHDRAW_GAS_CEILING) * U256::from(max_fee_per_gas),
    }
}

/// The signed transaction's draft: PoolVault.transact with no value, the provider's estimate plus a
/// quarter (capped at the ceiling), inside the limits the user approved.
pub(crate) fn direct_withdraw_tx(
    calldata: Bytes,
    limits: &ReviewLimits,
    gas_estimate: u64,
    max_fee_per_gas: u128,
    max_priority_fee_per_gas: u128,
) -> Result<TxEip1559, WitnessError> {
    if gas_estimate == 0 || gas_estimate > DIRECT_WITHDRAW_GAS_CEILING {
        return Err(WitnessError::Gas);
    }
    let tx = TxEip1559 {
        chain_id: SEPOLIA,
        nonce: limits.nonce,
        gas_limit: (gas_estimate + gas_estimate.div_ceil(4)).min(DIRECT_WITHDRAW_GAS_CEILING),
        max_fee_per_gas,
        max_priority_fee_per_gas,
        to: TxKind::Call(VAULT),
        value: U256::ZERO,
        input: calldata,
        ..Default::default()
    };
    if !limits.allows(&tx) {
        return Err(WitnessError::Gas);
    }
    Ok(tx)
}

pub(crate) struct PreparedWithdrawal {
    witness: Zeroizing<Vec<u8>>,
    change: ChangeNote,
    state: WithdrawState,
    approved_digest: B256,
}

/// The public portion of a 1×1 proof produced by the local Rust prover.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PublicProof {
    p_a: [U256; 2],
    p_b: [[U256; 2]; 2],
    p_c: [U256; 2],
    public_signals: [U256; 8],
}

impl PreparedWithdrawal {
    pub(crate) fn relay_payload(
        &self,
        review: &CheckedWithdrawal,
        latest: WithdrawState,
        proof: &PublicProof,
        now_ms: u64,
    ) -> Result<serde_json::Value, WitnessError> {
        self.check_release(review, latest, &proof.public_signals, now_ms)?;
        // Arkworks supplies the Solidity ordering. The relay expects snarkjs ordering
        // and swaps each of the first two G2 rows before sending it to the contract.
        Ok(serde_json::json!({
            "proof": {
                "pi_a": [proof.p_a[0], proof.p_a[1], U256::ONE],
                "pi_b": [[proof.p_b[0][1], proof.p_b[0][0]], [proof.p_b[1][1], proof.p_b[1][0]], [U256::ONE, U256::ZERO]],
                "pi_c": [proof.p_c[0], proof.p_c[1], U256::ONE],
                "publicSignals": proof.public_signals,
            },
            "inputNullifierNumber": 1,
            "outputCommitmentNumber": 1,
            "noteData": [{ "hint": self.change.ciphertext.hint, "data": self.change.ciphertext.data }],
            "signedFeeCommitment": review.fee_commitment(),
        }))
    }

    /// Calldata for PoolVault.transact when the recipient submits the withdrawal itself. The prover's
    /// points are already in the verifier's order (the deposit path passes them on unchanged).
    pub(crate) fn transact_calldata(
        &self,
        review: &CheckedWithdrawal,
        latest: WithdrawState,
        proof: &PublicProof,
        now_ms: u64,
    ) -> Result<Bytes, WitnessError> {
        self.check_release(review, latest, &proof.public_signals, now_ms)?;
        Ok(transactCall {
            _proof: TransactProof {
                pA: proof.p_a,
                pB: proof.p_b,
                pC: proof.p_c,
                pubSignals: proof.public_signals.iter().map(|s| vec![*s]).collect(),
            },
            _transactParams: TransactParams {
                processor: review.processor(),
                data: review.routing().clone(),
            },
            _noteData: vec![self.change.ciphertext.clone()],
        }
        .abi_encode()
        .into())
    }

    pub(crate) fn new(
        identity: &PoolIdentity,
        note: &RecoveredNote,
        reviewed: &CheckedWithdrawal,
        state: WithdrawState,
        paths: &Paths,
        now_ms: u64,
    ) -> Result<Self, WitnessError> {
        if state.spent || state.created_at == 0 || state.created_at > state.block_timestamp {
            return Err(WitnessError::State);
        }
        let owner = identity.owner();
        let commitment = note.commitment(owner)?;
        let (nullifying, revocable) = identity.proof_keys();
        let nullifier = hash_field(&[nullifying, commitment.as_slice()])?;
        reviewed.check_note(commitment, nullifier, note.principal, now_ms)?;
        paths
            .state
            .check(state_leaf(commitment, state.created_at)?, state.state_root)?;
        let registration = identity
            .registration()
            .map_err(|_| WitnessError::Encoding)?;
        paths
            .keystore
            .check(registration.leaf, state.keystore_root)?;
        paths
            .association
            .check(label_leaf(note.label)?, state.association_root)?;

        let change = note.change(owner, identity.viewing_public_key(), reviewed.change())?;
        let context = reviewed.context(&change.ciphertext);
        let witness = encode_witness(
            owner, note, reviewed, &state, paths, &change, context, nullifying, revocable,
        )?;
        Ok(Self {
            witness,
            change,
            state,
            approved_digest: reviewed.digest(),
        })
    }

    pub(crate) fn witness(&self) -> &[u8] {
        &self.witness
    }

    /// Verify the same roots again immediately before releasing the public proof.
    pub(crate) fn check_release(
        &self,
        review: &CheckedWithdrawal,
        latest: WithdrawState,
        signals: &[U256; 8],
        now_ms: u64,
    ) -> Result<(), WitnessError> {
        if latest.spent
            || latest.created_at != self.state.created_at
            || latest.block_timestamp < self.state.block_timestamp
            || latest.state_root != self.state.state_root
            || latest.keystore_root != self.state.keystore_root
            || latest.association_root != self.state.association_root
        {
            return Err(WitnessError::State);
        }
        review.check_proof(
            &ProofBinding {
                approved_digest: self.approved_digest,
                change_commitment: self.change.commitment,
                state_root: self.state.state_root,
                keystore_root: self.state.keystore_root,
                association_root: self.state.association_root,
                change_note: &self.change.ciphertext,
            },
            signals,
            now_ms,
        )?;
        Ok(())
    }
}

pub(crate) fn state_leaf(commitment: B256, timestamp: u64) -> Result<B256, WitnessError> {
    hash_field(&[
        COMMITMENT_TAG.as_slice(),
        commitment.as_slice(),
        &U256::from(timestamp).to_be_bytes::<32>(),
    ])
}

pub(crate) fn label_leaf(label: B256) -> Result<B256, WitnessError> {
    hash_field(&[label.as_slice()])
}

fn hash_field(fields: &[&[u8]]) -> Result<B256, WitnessError> {
    hash(fields).map_err(|_| WitnessError::Encoding)
}

fn secret_hex(secret: &[u8]) -> Result<Zeroizing<[u8; 66]>, WitnessError> {
    let mut bytes = Zeroizing::new([0u8; 66]);
    bytes[..2].copy_from_slice(b"0x");
    hex::encode_to_slice(secret, &mut bytes[2..]).map_err(|_| WitnessError::Encoding)?;
    Ok(bytes)
}

#[allow(clippy::too_many_arguments)]
fn encode_witness(
    owner: Address,
    note: &RecoveredNote,
    reviewed: &CheckedWithdrawal,
    roots: &WithdrawState,
    paths: &Paths,
    change: &ChangeNote,
    context: U256,
    nullifying: &[u8; 32],
    revocable: &[u8; 32],
) -> Result<Zeroizing<Vec<u8>>, WitnessError> {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Witness<'a> {
        state_root: B256,
        keystore_root: B256,
        association_set_root: B256,
        amount_out: U256,
        token_id_out: Address,
        context: U256,
        owner_address: Address,
        private_nullifying_key: &'a str,
        private_revocable_key: &'a str,
        keystore_leaf_index: U256,
        keystore_siblings: &'a [B256; KEYSTORE_DEPTH],
        keystore_tree_depth: U256,
        note_secret: [&'a str; 1],
        token_id: Address,
        value: [U256; 1],
        label: [B256; 1],
        state_leaf_index: [U256; 1],
        state_siblings: &'a [B256; STATE_DEPTH],
        state_tree_depth: [U256; 1],
        association_set_leaf_index: [U256; 1],
        association_set_siblings: &'a [B256; ASP_DEPTH],
        association_set_tree_depth: [U256; 1],
        timestamp: [U256; 1],
        output_note_address_hash: [B256; 1],
        output_value: [U256; 1],
        output_label: [B256; 1],
    }

    let nullifying = secret_hex(nullifying)?;
    let revocable = secret_hex(revocable)?;
    let secret = secret_hex(note.note_secret.as_ref())?;
    let text = |bytes| std::str::from_utf8(bytes).map_err(|_| WitnessError::Encoding);
    let mut encoded = Zeroizing::new(Vec::with_capacity(6000));
    serde_json::to_writer(
        &mut *encoded,
        &Witness {
            state_root: roots.state_root,
            keystore_root: roots.keystore_root,
            association_set_root: roots.association_root,
            amount_out: reviewed.receipt().0,
            token_id_out: NATIVE_ETH,
            context,
            owner_address: owner,
            private_nullifying_key: text(nullifying.as_ref())?,
            private_revocable_key: text(revocable.as_ref())?,
            keystore_leaf_index: U256::from(paths.keystore.index),
            keystore_siblings: &paths.keystore.siblings,
            keystore_tree_depth: U256::from(paths.keystore.depth),
            note_secret: [text(secret.as_ref())?],
            token_id: NATIVE_ETH,
            value: [note.principal],
            label: [note.label],
            state_leaf_index: [U256::from(paths.state.index)],
            state_siblings: &paths.state.siblings,
            state_tree_depth: [U256::from(paths.state.depth)],
            association_set_leaf_index: [U256::from(paths.association.index)],
            association_set_siblings: &paths.association.siblings,
            association_set_tree_depth: [U256::from(paths.association.depth)],
            timestamp: [U256::from(roots.created_at)],
            output_note_address_hash: [change.address_hash],
            output_value: [reviewed.change()],
            output_label: [note.label],
        },
    )
    .map_err(|_| WitnessError::Encoding)?;
    Ok(encoded)
}
