// @pipeline scheduler
//! Scheduled payments in the wallet core (Lane B): the scheduler pays by redeeming the schedule's
//! grant (signing/grant.rs) with the wallet's session key. `sign_redemption` is the local enforcer
//! and the signing step: the redemption must be exactly the grant's own call at the pinned
//! DelegationManager, the grant must pay this schedule's recipient and amount, the wallet's spending
//! policy and the fee cap apply, and the signed bytes are re-parsed (every field, the sender) before
//! anything is saved or broadcast. Count, total, timing and expiry are enforced by the scheduler's
//! claim (storage/schedules.rs) and again on chain by the grant's caveats.
use alloy_consensus::SignableTransaction;
use alloy_primitives::{Address, B256, TxKind, U256};
use alloy_signer_local::PrivateKeySigner;

use super::policy_check::{self, Policy, PolicyError};
use super::{CHAIN_ID, decode, first_difference, sign};

/// What one schedule's authorization allows (schedule_authorizations).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScheduleTerms {
    pub authorization_id: String,
    pub account: Address,
    pub recipient: Address,
    pub max_amount_wei: U256,
    pub fee_cap_wei: U256,
}

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum ScheduleError {
    #[error("Scheduled payments are Sepolia-only.")]
    WrongChain,
    #[error("The worst-case fee is above this schedule's fee cap.")]
    OverFeeCap,
    #[error(transparent)]
    Policy(#[from] PolicyError),
    #[error(transparent)]
    Decode(#[from] decode::DecodeError),
    #[error("The transaction's hash doesn't match what the backend prepared.")]
    DigestMismatch,
    #[error("The session key couldn't sign.")]
    Key,
    #[error("The session key isn't this schedule's sender or the grant's delegate.")]
    WrongAccount,
    #[error("The signed transaction differs from the checked one ({0}).")]
    Tampered(&'static str),
    #[error(
        "A scheduled payment must redeem exactly its own grant at the pinned DelegationManager."
    )]
    NotRedemption,
    #[error("The grant doesn't pay this schedule's recipient and amount.")]
    GrantMismatch,
}

/// A scheduled payment signed by the wallet core.
pub struct ScheduledSigned {
    pub raw: Vec<u8>,
    pub hash: B256,
    pub nonce: u64,
}

/// Lane B: the scheduler's payment is a redemption of the schedule's grant, sent by the wallet's
/// session key. Checks the backend-prepared transaction and signs it with `session`:
/// - Sepolia, the approved digest;
/// - to the pinned DelegationManager, no ETH, and exactly the grant's own `redeemDelegations`
///   calldata (built here from the stored grant, compared byte for byte);
/// - the grant's one allowed call pays this schedule's recipient exactly `amount_wei`, within the
///   authorized maximum and the wallet's spending policy;
/// - the grant names the session key as its delegate, and the session key is the schedule's sender;
/// - the worst-case fee within the fee cap.
///
/// After signing: re-parsed, every field compared, the sender recovered.
pub fn sign_redemption(
    terms: &ScheduleTerms,
    policy: &Policy,
    amount_wei: U256,
    grant: &super::grant::StoredDelegation,
    unsigned: &[u8],
    digest: B256,
    session: &PrivateKeySigner,
) -> Result<ScheduledSigned, ScheduleError> {
    let tx = decode::unsigned_eip1559(unsigned)?;
    if tx.chain_id != CHAIN_ID {
        return Err(ScheduleError::WrongChain);
    }
    if tx.signature_hash() != digest {
        return Err(ScheduleError::DigestMismatch);
    }
    let calldata = grant
        .redemption_calldata()
        .ok_or(ScheduleError::NotRedemption)?;
    if tx.to != TxKind::Call(super::grant::DELEGATION_MANAGER)
        || !tx.value.is_zero()
        || tx.input.as_ref() != calldata.as_slice()
        || !tx.access_list.is_empty()
    {
        return Err(ScheduleError::NotRedemption);
    }
    let (target, value, data) = grant.execution().ok_or(ScheduleError::NotRedemption)?;
    if target != terms.recipient
        || !data.is_empty()
        || value != amount_wei
        || amount_wei.is_zero()
        || amount_wei > terms.max_amount_wei
    {
        return Err(ScheduleError::GrantMismatch);
    }
    policy_check::check_amount(policy, tx.chain_id, value)?;
    if grant.delegate != session.address() || session.address() != terms.account {
        return Err(ScheduleError::WrongAccount);
    }
    let worst_fee = U256::from(tx.gas_limit).saturating_mul(U256::from(tx.max_fee_per_gas));
    if worst_fee > terms.fee_cap_wei {
        return Err(ScheduleError::OverFeeCap);
    }
    policy_check::check_fee(policy, tx.chain_id, tx.gas_limit, tx.max_fee_per_gas)?;
    let raw = sign::sign_eip1559(tx.clone(), session).map_err(|_| ScheduleError::Key)?;
    let signed = decode::signed_eip1559(&raw)?;
    if let Some(field) = first_difference(&tx, &signed.tx) {
        return Err(ScheduleError::Tampered(field));
    }
    if signed.sender != terms.account {
        return Err(ScheduleError::Tampered("sender"));
    }
    Ok(ScheduledSigned {
        raw,
        hash: signed.hash,
        nonce: tx.nonce,
    })
}
