#[cfg(test)]
#[path = "pool_pending/tests.rs"]
mod tests;

use alloy_primitives::{Address, B256, Bytes, U256, keccak256};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct PoolTransaction {
    pub hash: B256,
    pub from: Address,
    pub to: Address,
    pub nonce: u64,
    pub raw: Bytes,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "stage", content = "transaction")]
pub(crate) enum PoolPending {
    Signed(PoolTransaction),
    Released(PoolTransaction),
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum PendingError {
    #[error("Reconcile the wallet's pending pool transaction first.")]
    Busy,
    #[error("This pool transaction is no longer pending.")]
    Missing,
    #[error("The pool transaction may already have been submitted. Reconcile it by hash.")]
    Released,
    #[error("This pool transaction has not been released.")]
    Unreleased,
}

impl PoolPending {
    pub(crate) fn transaction(&self) -> &PoolTransaction {
        match self {
            Self::Signed(tx) | Self::Released(tx) => tx,
        }
    }
}

pub(crate) fn save(
    slot: &mut Option<PoolPending>,
    tx: PoolTransaction,
) -> Result<(), PendingError> {
    if slot.is_some() {
        return Err(PendingError::Busy);
    }
    *slot = Some(PoolPending::Signed(tx));
    Ok(())
}

pub(crate) fn claim(
    slot: &mut Option<PoolPending>,
    hash: B256,
) -> Result<PoolTransaction, PendingError> {
    let pending = slot
        .as_ref()
        .filter(|pending| pending.transaction().hash == hash)
        .ok_or(PendingError::Missing)?;
    let PoolPending::Signed(tx) = pending else {
        return Err(PendingError::Released);
    };
    let tx = tx.clone();
    *slot = Some(PoolPending::Released(tx.clone()));
    Ok(tx)
}

pub(crate) fn retry(
    slot: &Option<PoolPending>,
    hash: B256,
) -> Result<PoolTransaction, PendingError> {
    match slot {
        Some(PoolPending::Released(tx)) if tx.hash == hash => Ok(tx.clone()),
        Some(PoolPending::Signed(tx)) if tx.hash == hash => Err(PendingError::Unreleased),
        _ => Err(PendingError::Missing),
    }
}

pub(crate) fn discard(slot: &mut Option<PoolPending>, hash: B256) -> Result<(), PendingError> {
    match slot {
        Some(PoolPending::Signed(tx)) if tx.hash == hash => {
            *slot = None;
            Ok(())
        }
        Some(PoolPending::Released(tx)) if tx.hash == hash => Err(PendingError::Released),
        _ => Err(PendingError::Missing),
    }
}

/// Clear after verified finality proves either the receipt or that the original nonce was used.
pub(crate) fn finalized(slot: &mut Option<PoolPending>, hash: B256) -> Result<(), PendingError> {
    match slot {
        Some(PoolPending::Released(tx)) if tx.hash == hash => {
            *slot = None;
            Ok(())
        }
        Some(PoolPending::Signed(tx)) if tx.hash == hash => Err(PendingError::Unreleased),
        _ => Err(PendingError::Missing),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct RelaySubmission {
    pub payload_hash: B256,
    pub commitment: B256,
    pub nullifier: B256,
    pub change_commitment: B256,
    pub state_root: B256,
    pub keystore_root: B256,
    pub association_root: B256,
    pub recipient: Address,
    pub gross_amount: U256,
    pub net_amount: U256,
    pub fee_amount: U256,
    pub quote_expires_at_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relayer_tx_hash: Option<B256>,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", tag = "stage", content = "relay")]
pub(crate) enum RelayPending {
    Prepared(RelaySubmission),
    Released(RelaySubmission),
}

impl RelayPending {
    pub(crate) fn submission(&self) -> &RelaySubmission {
        match self {
            Self::Prepared(s) | Self::Released(s) => s,
        }
    }

    pub(crate) fn is_released(&self) -> bool {
        matches!(self, Self::Released(_))
    }
}

pub(crate) fn payload_hash(payload: &Value) -> Result<B256, PendingError> {
    let encoded = serde_json::to_vec(payload).map_err(|_| PendingError::Missing)?;
    Ok(keccak256(encoded))
}

pub(crate) fn save_relay(
    slot: &mut Option<RelayPending>,
    submission: RelaySubmission,
) -> Result<(), PendingError> {
    if slot.is_some() {
        return Err(PendingError::Busy);
    }
    *slot = Some(RelayPending::Prepared(submission));
    Ok(())
}

pub(crate) fn claim_relay(
    slot: &mut Option<RelayPending>,
    hash: B256,
) -> Result<RelaySubmission, PendingError> {
    let pending = slot
        .as_ref()
        .filter(|p| p.submission().payload_hash == hash)
        .ok_or(PendingError::Missing)?;
    let RelayPending::Prepared(submission) = pending else {
        return Err(PendingError::Released);
    };
    let submission = submission.clone();
    *slot = Some(RelayPending::Released(submission.clone()));
    Ok(submission)
}

pub(crate) fn record_relay_tx_hash(
    slot: &mut Option<RelayPending>,
    hash: B256,
    tx_hash: B256,
) -> Result<(), PendingError> {
    match slot {
        Some(RelayPending::Released(s)) if s.payload_hash == hash => {
            if let Some(existing) = s.relayer_tx_hash
                && existing != tx_hash
            {
                return Err(PendingError::Released);
            }
            s.relayer_tx_hash = Some(tx_hash);
            Ok(())
        }
        Some(RelayPending::Prepared(s)) if s.payload_hash == hash => Err(PendingError::Unreleased),
        _ => Err(PendingError::Missing),
    }
}

pub(crate) fn discard_relay(
    slot: &mut Option<RelayPending>,
    hash: B256,
) -> Result<(), PendingError> {
    match slot {
        Some(RelayPending::Prepared(s)) if s.payload_hash == hash => {
            *slot = None;
            Ok(())
        }
        Some(RelayPending::Released(s)) if s.payload_hash == hash => Err(PendingError::Released),
        _ => Err(PendingError::Missing),
    }
}

/// Clear only after verified finalized settlement or proof the released payload can never settle.
pub(crate) fn reconcile_relay_clear(
    slot: &mut Option<RelayPending>,
    hash: B256,
    settled_or_unsettleable: bool,
) -> Result<(), PendingError> {
    if !settled_or_unsettleable {
        return Err(PendingError::Released);
    }
    match slot {
        Some(RelayPending::Released(s)) if s.payload_hash == hash => {
            *slot = None;
            Ok(())
        }
        Some(RelayPending::Prepared(s)) if s.payload_hash == hash => Err(PendingError::Unreleased),
        _ => Err(PendingError::Missing),
    }
}
