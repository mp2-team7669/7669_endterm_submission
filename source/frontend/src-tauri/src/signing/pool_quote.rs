#[cfg(test)]
#[path = "pool_quote/tests.rs"]
mod tests;
use alloy_primitives::{Address, B256, Bytes, Signature, U256, address, keccak256};
use alloy_sol_types::{SolStruct, SolValue, eip712_domain, sol};
use serde::Deserialize;

use super::pool_field::BN254_ORDER;

use super::pool_tx::{NATIVE_ETH, NoteData, SEPOLIA, TransactParams};

const POOL: Address = address!("09b94d3127019298757a6ceeb7911922085f7c01");
const PROCESSOR: Address = address!("7430cc030d7eb8c83e76cd983996982c8c054204");
pub(crate) const RELAY_SIGNER: Address = address!("4ba5ff376865b370790a56276c63e7984dcff1f7");

sol! {
    struct RelayWithdrawalCommitment {
        bytes data;
        address asset;
        uint256 expiration;
        uint256 amountSent;
        uint256 amountReceived;
    }

    struct PayoutRouting {
        address recipient;
        address feeRecipient;
        uint256 feeAmount;
        uint256 nativeGas;
    }
}

/// Values resolved by Rust from the active note and the user's requested withdrawal.
pub(crate) struct WithdrawalPolicy {
    pub recipient: Address,
    pub net: U256,
    pub max_fee: U256,
    pub note_value: U256,
    pub commitment: B256,
    pub nullifier: B256,
}

pub(crate) struct WithdrawalQuote {
    pub display_recipient: Address,
    pub display_fee: U256,
    pub data: Bytes,
    pub asset: Address,
    pub expires_at_ms: u64,
    pub gross: U256,
    pub net: U256,
    pub signature: Signature,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuoteResponse {
    processor: Address,
    fee_amount: String,
    amount_sent: String,
    amount_received: String,
    fee_commitment: QuoteCommitment,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct QuoteCommitment {
    recipient: Address,
    asset: Address,
    data: Bytes,
    fee_amount: String,
    amount_sent: String,
    amount_received: String,
    expiration: u64,
    signed_relayer_commitment: String,
}

#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub(crate) enum QuoteError {
    #[error("The relay quote is malformed.")]
    Malformed,
    #[error("The relay quote has expired.")]
    Expired,
    #[error("The relay quote was not signed by the pinned relayer.")]
    Signer,
    #[error("The relay quote does not pay the reviewed recipient and asset.")]
    Routing,
    #[error("The withdrawal amount, fee or remaining note value is outside the review.")]
    Value,
    #[error("The proof's public signals do not match the review and verified pool state.")]
    ProofMismatch,
}

pub(crate) struct CheckedWithdrawal {
    digest: B256,
    gross: U256,
    net: U256,
    change: U256,
    commitment: B256,
    note_value: U256,
    nullifier: B256,
    /// msg.sender of the spend: the relay contract, or the recipient itself for a direct withdrawal.
    processor: Address,
    routing: Bytes,
    expires_at_ms: u64,
    recipient: Address,
    /// The relayer's fee commitment; none when the recipient submits the withdrawal itself.
    signature: Option<Signature>,
}

/// State roots supplied by the wallet's verified reads, with its own recoverable change note.
pub(crate) struct ProofBinding<'a> {
    pub approved_digest: B256,
    pub change_commitment: B256,
    pub state_root: B256,
    pub keystore_root: B256,
    pub association_root: B256,
    pub change_note: &'a NoteData,
}

impl CheckedWithdrawal {
    pub fn digest(&self) -> B256 {
        self.digest
    }

    pub fn receipt(&self) -> (U256, U256) {
        (self.gross, self.net)
    }

    pub fn change(&self) -> U256 {
        self.change
    }

    pub(crate) fn processor(&self) -> Address {
        self.processor
    }

    pub(crate) fn routing(&self) -> &Bytes {
        &self.routing
    }

    /// A withdrawal the recipient submits itself: it is the processor, the vault pays it the whole
    /// amount, there is no fee, and the rest of the note stays in the pool as change.
    pub(crate) fn direct(policy: &WithdrawalPolicy, now_ms: u64) -> Result<Self, QuoteError> {
        if policy.net.is_zero()
            || policy.net >= policy.note_value
            || policy.note_value > U256::from(u128::MAX)
            || policy.recipient.is_zero()
        {
            return Err(QuoteError::Value);
        }
        let digest = keccak256(
            (
                keccak256("paws/privacy-pool/withdraw-direct/v1"),
                POOL,
                policy.recipient,
                policy.commitment,
                policy.nullifier,
                policy.note_value,
                policy.net,
            )
                .abi_encode(),
        );
        Ok(Self {
            digest,
            gross: policy.net,
            net: policy.net,
            change: policy.note_value - policy.net,
            commitment: policy.commitment,
            note_value: policy.note_value,
            nullifier: policy.nullifier,
            processor: policy.recipient,
            routing: Bytes::new(),
            expires_at_ms: now_ms + 120_000,
            recipient: policy.recipient,
            signature: None,
        })
    }

    pub(crate) fn check_note(
        &self,
        commitment: B256,
        nullifier: B256,
        value: U256,
        now_ms: u64,
    ) -> Result<(), QuoteError> {
        if now_ms >= self.expires_at_ms {
            return Err(QuoteError::Expired);
        }
        if self.commitment != commitment || self.nullifier != nullifier || self.note_value != value
        {
            return Err(QuoteError::ProofMismatch);
        }
        Ok(())
    }

    pub(crate) fn context(&self, change: &NoteData) -> U256 {
        U256::from_be_bytes(
            keccak256(
                (
                    TransactParams {
                        processor: self.processor,
                        data: self.routing.clone(),
                    },
                    vec![change.clone()],
                )
                    .abi_encode_params(),
            )
            .0,
        ) % BN254_ORDER
    }

    pub(crate) fn fee_commitment(&self) -> serde_json::Value {
        serde_json::json!({
            "recipient": self.recipient,
            "asset": NATIVE_ETH,
            "data": self.routing,
            "expiration": self.expires_at_ms,
            "feeAmount": (self.gross - self.net).to_string(),
            "amountSent": self.gross.to_string(),
            "amountReceived": self.net.to_string(),
            "signedRelayerCommitment": self.signature.map(|s| Bytes::copy_from_slice(&s.as_bytes())),
        })
    }

    pub(crate) fn check_proof(
        &self,
        binding: &ProofBinding<'_>,
        signals: &[U256; 8],
        now_ms: u64,
    ) -> Result<(), QuoteError> {
        if now_ms >= self.expires_at_ms {
            return Err(QuoteError::Expired);
        }
        let field = |word: B256| U256::from_be_bytes(word.0);
        let expected = [
            field(self.nullifier),
            field(binding.change_commitment),
            field(binding.state_root),
            field(binding.keystore_root),
            field(binding.association_root),
            self.gross,
            U256::from_be_slice(NATIVE_ETH.as_slice()),
            self.context(binding.change_note),
        ];
        if binding.approved_digest != self.digest || *signals != expected {
            return Err(QuoteError::ProofMismatch);
        }
        Ok(())
    }
}

impl WithdrawalQuote {
    pub(crate) fn from_response(response: &serde_json::Value) -> Result<Self, QuoteError> {
        let wire = QuoteResponse::deserialize(response).map_err(|_| QuoteError::Malformed)?;
        let commitment = wire.fee_commitment;
        if wire.processor != PROCESSOR {
            return Err(QuoteError::Routing);
        }
        if wire.fee_amount != commitment.fee_amount
            || wire.amount_sent != commitment.amount_sent
            || wire.amount_received != commitment.amount_received
        {
            return Err(QuoteError::Value);
        }
        let amount =
            |value: &str| U256::from_str_radix(value, 10).map_err(|_| QuoteError::Malformed);
        Ok(Self {
            display_recipient: commitment.recipient,
            display_fee: amount(&commitment.fee_amount)?,
            data: commitment.data,
            asset: commitment.asset,
            expires_at_ms: commitment.expiration,
            gross: amount(&commitment.amount_sent)?,
            net: amount(&commitment.amount_received)?,
            signature: commitment
                .signed_relayer_commitment
                .parse()
                .map_err(|_| QuoteError::Malformed)?,
        })
    }

    pub(crate) fn validate_pinned(
        &self,
        policy: &WithdrawalPolicy,
        now_ms: u64,
    ) -> Result<CheckedWithdrawal, QuoteError> {
        self.validate(policy, RELAY_SIGNER, now_ms)
    }

    fn signing_hash(&self) -> B256 {
        // EIP-712 RelayWithdrawalCommitment from the 0xbow v2 EVM relayer.
        RelayWithdrawalCommitment {
            data: self.data.clone(),
            asset: self.asset,
            expiration: U256::from(self.expires_at_ms),
            amountSent: self.gross,
            amountReceived: self.net,
        }
        .eip712_signing_hash(&eip712_domain! {
            name: "Privacy Pools Relayer",
            version: "1",
            chain_id: SEPOLIA,
            verifying_contract: PROCESSOR,
        })
    }

    fn validate(
        &self,
        policy: &WithdrawalPolicy,
        signer: Address,
        now_ms: u64,
    ) -> Result<CheckedWithdrawal, QuoteError> {
        if self.expires_at_ms <= now_ms {
            return Err(QuoteError::Expired);
        }
        let data_hash = self.signing_hash();
        if self
            .signature
            .recover_address_from_prehash(&data_hash)
            .map_err(|_| QuoteError::Signer)?
            != signer
        {
            return Err(QuoteError::Signer);
        }
        let payout =
            PayoutRouting::abi_decode_validate(&self.data).map_err(|_| QuoteError::Routing)?;
        if payout.abi_encode().as_slice() != self.data.as_ref()
            || self.asset != NATIVE_ETH
            || payout.recipient != policy.recipient
            || payout.recipient != self.display_recipient
            || payout.recipient.is_zero()
            || !payout.nativeGas.is_zero()
        {
            return Err(QuoteError::Routing);
        }
        if self.net != policy.net
            || self.net.is_zero()
            || payout.feeAmount != self.display_fee
            || payout.feeAmount > policy.max_fee
            || self.net.checked_add(payout.feeAmount) != Some(self.gross)
            || self.gross >= policy.note_value
            || policy.note_value > U256::from(u128::MAX)
        {
            return Err(QuoteError::Value);
        }
        // Include the note and its authorized bounds. The quote alone can be used for other notes.
        let digest = keccak256(
            (
                keccak256("paws/privacy-pool/withdraw/v1"),
                POOL,
                signer,
                policy.commitment,
                policy.nullifier,
                policy.note_value,
                policy.max_fee,
                data_hash,
            )
                .abi_encode(),
        );
        Ok(CheckedWithdrawal {
            digest,
            gross: self.gross,
            net: self.net,
            change: policy.note_value - self.gross,
            commitment: policy.commitment,
            note_value: policy.note_value,
            nullifier: policy.nullifier,
            processor: PROCESSOR,
            routing: self.data.clone(),
            expires_at_ms: self.expires_at_ms,
            recipient: payout.recipient,
            signature: Some(self.signature),
        })
    }
}
