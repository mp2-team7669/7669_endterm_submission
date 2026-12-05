#[cfg(test)]
#[path = "pool_deposit/tests.rs"]
mod tests;

use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256, Bytes, TxKind, U256, address};
use alloy_sol_types::SolCall;

use super::pool_field::BN254_ORDER;
use super::pool_note::{DepositNote, deposit_context};
use super::pool_tx::{DepositProof, NATIVE_ETH, NoteData, ReviewLimits, depositCall};

pub(crate) const ENTRYPOINT: Address = address!("eb3e3961008952348445513e418ad6f43c23ca9a");
const MAX_PRINCIPAL_WEI: U256 = U256::from_limbs([10_000_000_000_000_000, 0, 0, 0]);
/// The most gas a deposit may reserve. The live Sepolia deposit needed 916,364 at block 12,263,504
/// (it grows with the pool's tree); a fixed 900,000 limit ran out of gas, tx 0x6416…7f13.
pub(crate) const DEPOSIT_GAS_CEILING: u64 = 1_500_000;

/// The provider's estimate plus a quarter, for state that changes before inclusion. The estimate is
/// unverified, so it only sets a limit inside the ceiling; it can't raise the fee beyond it.
pub(crate) fn deposit_gas_limit(estimate: u64) -> Result<u64, DepositError> {
    let limit = estimate
        .checked_add(estimate.div_ceil(4))
        .ok_or(DepositError::GasEstimate)?;
    if estimate == 0 || limit > DEPOSIT_GAS_CEILING {
        return Err(DepositError::GasEstimate);
    }
    Ok(limit)
}

pub(crate) struct AssetConfig {
    pub enabled: bool,
    pub min_amount: U256,
    pub vetting_fee_bps: u16,
}

pub(crate) struct Deposit {
    call: depositCall,
    value: U256,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum DepositError {
    #[error("The deposit proof or ciphertext differs from the locally prepared note.")]
    Proof,
    #[error("Sepolia ETH deposit is disabled or the principal or fee is outside the policy.")]
    Value,
    #[error("The transaction differs from the reviewed Sepolia pool deposit.")]
    Draft,
    #[error("Fund the stealth address with enough Sepolia ETH for the deposit and gas.")]
    Gas,
    #[error("The deposit's gas estimate is missing or above the reviewed ceiling.")]
    GasEstimate,
}

impl Deposit {
    /// The caller must supply a commitment and ciphertexts built in Rust for the registered
    /// wallet-owned recipient, a locally verified proof and verified Entrypoint configuration.
    pub(crate) fn new(
        proof: DepositProof,
        note: NoteData,
        asp_ciphertext: Bytes,
        prepared: &DepositNote,
        config: &AssetConfig,
    ) -> Result<Self, DepositError> {
        let commitment = U256::from_be_bytes(prepared.commitment().0);
        let principal = prepared.principal();
        if !config.enabled
            || config.min_amount.is_zero()
            || principal < config.min_amount
            || principal > MAX_PRINCIPAL_WEI
            || config.vetting_fee_bps >= 10_000
        {
            return Err(DepositError::Value);
        }
        let context = deposit_context(&note);
        if commitment.is_zero()
            || commitment >= BN254_ORDER
            || note.data.is_empty()
            || asp_ciphertext.is_empty()
            || proof.pubSignals
                != [
                    commitment,
                    U256::from_be_slice(NATIVE_ETH.as_slice()),
                    principal,
                    context,
                ]
        {
            return Err(DepositError::Proof);
        }
        let fee = principal * U256::from(config.vetting_fee_bps) / U256::from(10_000);
        Ok(Self {
            call: depositCall {
                proof,
                noteData: note,
                aspCiphertext: asp_ciphertext,
            },
            value: principal + fee,
        })
    }

    pub(crate) fn value(&self) -> U256 {
        self.value
    }

    pub(crate) fn calldata(&self) -> Bytes {
        self.call.abi_encode().into()
    }

    pub(crate) fn draft(
        &self,
        nonce: u64,
        balance: U256,
        max_fee_per_gas: u128,
        max_priority_fee_per_gas: u128,
        gas_estimate: u64,
    ) -> Result<(TxEip1559, ReviewLimits), DepositError> {
        if max_fee_per_gas == 0 || max_priority_fee_per_gas > max_fee_per_gas {
            return Err(DepositError::Draft);
        }
        let gas_limit = deposit_gas_limit(gas_estimate)?;
        let max_total_fee = U256::from(gas_limit) * U256::from(max_fee_per_gas);
        let needed = self
            .value
            .checked_add(max_total_fee)
            .ok_or(DepositError::Gas)?;
        if balance < needed {
            return Err(DepositError::Gas);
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
            max_priority_fee_per_gas,
            to: TxKind::Call(ENTRYPOINT),
            value: self.value,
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
    ) -> Result<B256, DepositError> {
        if !limits.allows(tx)
            || tx.to != TxKind::Call(ENTRYPOINT)
            || tx.value != self.value
            || tx.input != self.calldata()
        {
            return Err(DepositError::Draft);
        }
        Ok(tx.signature_hash())
    }
}
