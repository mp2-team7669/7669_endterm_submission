#[cfg(test)]
#[path = "pool_registration/tests.rs"]
mod tests;

use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256};
use alloy_primitives::{Bytes, TxKind, U256, address};
use alloy_sol_types::{SolCall, sol};

#[cfg(test)]
use super::pool_field::BN254_ORDER;
use super::pool_field::hash;
use super::pool_state::RegistrationQuery;
use super::pool_tx::ReviewLimits;

pub(crate) const REGISTRY: Address = address!("6d264acb9c3a7a3105c29470afe2f5f1ec203c73");
#[cfg(test)]
const KEYSTORE_MAX_DEPTH: usize = 18;

sol! {
    function setAuthPolicy(uint256 authDigest, uint256 nullifyingKeyHash);
    function setViewingKey(bytes32 viewingKey);
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum Step {
    AuthPolicy,
    ViewingKey,
}

const MAX_FEE_PER_GAS: u128 = 3_000_000_000;

fn gas_limit(step: Step) -> u64 {
    match step {
        Step::AuthPolicy => 750_000,
        Step::ViewingKey => 200_000,
    }
}

/// The most a registration step can cost: its fixed gas limit at the reviewed fee cap.
pub(crate) fn max_fee(step: Step) -> U256 {
    U256::from(gas_limit(step)) * U256::from(MAX_FEE_PER_GAS)
}

pub(crate) struct Registration {
    pub owner: Address,
    pub leaf: B256,
    pub nullifying_key_hash: B256,
    auth_digest: B256,
    viewing_key: B256,
}

#[cfg(test)]
pub(crate) struct KeystoreRegistration {
    pub root: B256,
    pub viewing_key: B256,
    pub nullifying_key_hash: B256,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum RegistrationError {
    #[error("Pool registration could not derive a valid Keystore leaf.")]
    InvalidLeaf,
    #[cfg(test)]
    #[error("The wallet's pool identity does not match the verified Keystore registration.")]
    Membership,
    #[error("The transaction does not match the reviewed Sepolia pool registration.")]
    Draft,
    #[error(
        "Fund the dedicated pool account with enough Sepolia ETH for the reviewed registration fee."
    )]
    Gas,
}

impl Registration {
    pub(crate) fn draft(
        &self,
        step: Step,
        nonce: u64,
        balance: U256,
    ) -> Result<(TxEip1559, ReviewLimits), RegistrationError> {
        let gas_limit = gas_limit(step);
        let max_fee_per_gas = MAX_FEE_PER_GAS;
        let max_total_fee = max_fee(step);
        if balance < max_total_fee {
            return Err(RegistrationError::Gas);
        }
        let limits = ReviewLimits {
            nonce,
            max_gas: gas_limit,
            max_total_fee,
        };
        let tx = TxEip1559 {
            chain_id: super::pool_tx::SEPOLIA,
            nonce,
            gas_limit,
            max_fee_per_gas,
            max_priority_fee_per_gas: 1_000_000_000,
            to: TxKind::Call(REGISTRY),
            input: self.calldata(step),
            ..Default::default()
        };
        self.review(step, &tx, &limits)?;
        Ok((tx, limits))
    }

    pub(super) fn derive(
        owner: Address,
        nullifying_key: &[u8; 32],
        revocable_key: &[u8; 32],
        viewing_key: B256,
    ) -> Result<Self, RegistrationError> {
        let nullifying_key_hash =
            hash(&[nullifying_key]).map_err(|_| RegistrationError::InvalidLeaf)?;
        let auth_digest = hash(&[B256::ZERO.as_slice(), revocable_key])
            .map_err(|_| RegistrationError::InvalidLeaf)?;
        let leaf = hash(&[
            owner.into_word().as_slice(),
            nullifying_key_hash.as_slice(),
            auth_digest.as_slice(),
        ])
        .map_err(|_| RegistrationError::InvalidLeaf)?;
        if nullifying_key_hash.is_zero() || leaf.is_zero() {
            return Err(RegistrationError::InvalidLeaf);
        }
        Ok(Self {
            owner,
            leaf,
            nullifying_key_hash,
            auth_digest,
            viewing_key,
        })
    }

    pub(crate) fn query(&self) -> RegistrationQuery {
        RegistrationQuery {
            address: self.owner,
            leaf: self.leaf,
            viewing_key: self.viewing_key,
            nullifying_key_hash: self.nullifying_key_hash,
        }
    }

    #[cfg(test)]
    /// Bind an externally supplied compressed LeanIMT path to the wallet's local auth leaf.
    /// The root and both registry values must come from the same verified block for this owner.
    pub(crate) fn check_registered(
        &self,
        state: &KeystoreRegistration,
        path: u32,
        siblings: &[B256],
    ) -> Result<(), RegistrationError> {
        if state.viewing_key != self.viewing_key
            || state.nullifying_key_hash != self.nullifying_key_hash
            || state.root.is_zero()
            || siblings.len() > KEYSTORE_MAX_DEPTH
            || path >> siblings.len() != 0
        {
            return Err(RegistrationError::Membership);
        }
        let mut node = self.leaf;
        for (depth, sibling) in siblings.iter().enumerate() {
            if sibling.is_zero() || U256::from_be_bytes(sibling.0) >= BN254_ORDER {
                return Err(RegistrationError::Membership);
            }
            let input = if (path >> depth) & 1 == 0 {
                [node.as_slice(), sibling.as_slice()]
            } else {
                [sibling.as_slice(), node.as_slice()]
            };
            node = hash(&input).map_err(|_| RegistrationError::Membership)?;
        }
        if node != state.root {
            return Err(RegistrationError::Membership);
        }
        Ok(())
    }

    pub(crate) fn calldata(&self, step: Step) -> Bytes {
        match step {
            Step::AuthPolicy => setAuthPolicyCall {
                authDigest: U256::from_be_slice(self.auth_digest.as_slice()),
                nullifyingKeyHash: U256::from_be_slice(self.nullifying_key_hash.as_slice()),
            }
            .abi_encode(),
            Step::ViewingKey => setViewingKeyCall {
                viewingKey: self.viewing_key,
            }
            .abi_encode(),
        }
        .into()
    }

    /// Accept only the canonical call built from the local identity. The caller supplies
    /// the nonce from verified state and the fee bounds from the user's approval.
    pub(crate) fn review(
        &self,
        step: Step,
        tx: &TxEip1559,
        limits: &ReviewLimits,
    ) -> Result<B256, RegistrationError> {
        if !limits.allows(tx)
            || tx.to != TxKind::Call(REGISTRY)
            || !tx.value.is_zero()
            || tx.input != self.calldata(step)
        {
            return Err(RegistrationError::Draft);
        }
        Ok(tx.signature_hash())
    }
}
