// @pipeline sign
//! Reads a batch payment from the exact bytes Rust will sign (wallet core gate 9). A batch is the
//! account calling itself: `execute(mode, executionCalldata)` on MetaMask's EIP-7702 delegator
//! (delegation-framework v1.3.0, `EIP7702DeleGatorCore.execute`, guarded by `onlyEntryPointOrSelf`),
//! with the ERC-7579 batch mode that reverts the whole batch if any call fails.
//!
//! Accepted, nothing else:
//!   mode: callType 0x01 (batch), execType 0x00 (revert on failure), the rest zero;
//!   executionCalldata: `abi.encode(Execution[])`, Execution = (address target, uint256 value, bytes callData);
//!   1 to 50 calls, each either an ETH transfer (empty callData, value > 0) or `transfer(to, amount)`
//!   on a listed token (value 0, amount > 0); no call to the zero address or to the account itself.
//! A stealth batch (`stealth_calls`) may end with ERC-5564 announcements: `announce(1, stealth, ephemeral,
//! viewTag)` on the pinned Announcer, value 0, one per stealth payment, after every payment.
//! Every layer must decode and re-encode to exactly the same bytes.
//!
//! The account's first batch also sets the delegation: an EIP-7702 (type 4) transaction carrying one
//! authorization (Sepolia, exactly this delegator, nonce = the transaction's nonce + 1). Node can't
//! sign that authorization, so it arrives with a zero signature and Rust signs it (sign.rs).
use alloy_consensus::transaction::RlpEcdsaDecodableTx;
use alloy_consensus::{SignableTransaction, TxEip1559, TxEip7702};
use alloy_eips::eip7702::SignedAuthorization;
use alloy_primitives::{Address, B256, Bytes, TxKind, U256, address};
#[cfg(test)]
use alloy_sol_types::SolCall;
use alloy_sol_types::{SolValue, sol};

use super::CHAIN_ID;
use super::batch_amounts::Asset;
use super::decode::DecodeError;
use super::swap_check::{listed_token, strict};

sol! {
    function execute(bytes32 mode, bytes executionCalldata);
    struct Execution { address target; uint256 value; bytes callData; }
    function transfer(address to, uint256 amount);
    function announce(uint256 schemeId, address stealthAddress, bytes ephemeralPubKey, bytes metadata);
}

/// MetaMask's `EIP7702StatelessDeleGatorImpl` (delegation-framework v1.3.0, same address on every
/// chain; on Sepolia: 11,185 bytes of code including `execute(bytes32,bytes)`, checked 2026-11-27).
pub const DELEGATOR: Address = address!("63c0c19a282a1b52b07dd5a65b58948a07dae32b");
/// ERC-7579 mode: batch call, default exec type (any failing call reverts the whole batch).
pub const BATCH_MODE: B256 = B256::new({
    let mut m = [0u8; 32];
    m[0] = 0x01;
    m
});
pub const MAX_CALLS: usize = 50;
/// The ERC-5564 Announcer (singleton; on Sepolia 709 bytes, code hash 0x80ed491c…77c4, checked
/// 2026-11-30 from three providers: research/scopes/26-stealth-plan.md).
pub const ANNOUNCER: Address = address!("55649e01b5df198d18d95b5cc5051630cfd45564");

/// One ERC-5564 announcement in a stealth batch. Paws publishes only the view tag as metadata.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Announcement {
    pub stealth: Address,
    pub ephemeral: [u8; super::stealth::EPHEMERAL_LEN],
    pub view_tag: u8,
}
/// The most gas one transaction may use (EIP-7825).
pub const MAX_TX_GAS: u64 = 16_777_216;

/// One payment in a batch, as decoded from the calldata.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BatchCall {
    pub to: Address,
    pub asset: Asset,
    pub amount: U256,
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum BatchError {
    #[error(transparent)]
    Decode(#[from] DecodeError),
    #[error("A batch must be the account calling itself, with no ETH on the outer call.")]
    NotASelfCall,
    #[error("The agent's transaction isn't exactly the calls the wallet built.")]
    BadCalls,
    #[error("The atomic swap does not match the reviewed allowance, trade, and cleanup.")]
    BadSwap,
    #[error("The atomic swap deadline has passed or is too far away.")]
    SwapDeadline,
    #[error(
        "An atomic swap must sell more than 0 and at most $10,000 of a listed token, within its reviewed limit."
    )]
    SwapAmountLimit,
    #[error("This isn't a batch payment Paws makes.")]
    UnknownCall,
    #[error("The batch must revert as a whole if any payment fails.")]
    NotAtomic,
    #[error("A batch holds 1 to {MAX_CALLS} payments.")]
    BadSize,
    #[error("Payment {0} isn't a plain ETH or listed-token transfer.")]
    BadPayment(usize),
    #[error("Announcement {0} isn't exactly the one the wallet built.")]
    BadAnnouncement(usize),
    #[error("Payment {0} goes to an address that can't be paid.")]
    BadRecipient(usize),
    #[error("Paws' token list couldn't be read, so no token batch can be signed.")]
    NoLists,
    #[error(
        "The account upgrade must point at MetaMask's delegator, on Sepolia, for the next nonce."
    )]
    BadAuthorization,
    #[error(
        "Undoing the upgrade must be the account calling itself with nothing else: no ETH, no data, one authorization to no contract, on Sepolia, for the next nonce."
    )]
    BadRevoke,
}

/// The unsigned batch transaction: a type 2 self-call, or the first batch's type 4 with the upgrade.
#[derive(Debug, Clone, PartialEq)]
pub enum BatchTx {
    Plain(TxEip1559),
    Upgrade(TxEip7702),
}

impl BatchTx {
    pub fn chain_id(&self) -> u64 {
        match self {
            BatchTx::Plain(t) => t.chain_id,
            BatchTx::Upgrade(t) => t.chain_id,
        }
    }
    #[cfg(test)]
    pub fn nonce(&self) -> u64 {
        match self {
            BatchTx::Plain(t) => t.nonce,
            BatchTx::Upgrade(t) => t.nonce,
        }
    }
    pub fn gas_limit(&self) -> u64 {
        match self {
            BatchTx::Plain(t) => t.gas_limit,
            BatchTx::Upgrade(t) => t.gas_limit,
        }
    }
    pub fn max_fee_per_gas(&self) -> u128 {
        match self {
            BatchTx::Plain(t) => t.max_fee_per_gas,
            BatchTx::Upgrade(t) => t.max_fee_per_gas,
        }
    }
    pub fn input(&self) -> &Bytes {
        match self {
            BatchTx::Plain(t) => &t.input,
            BatchTx::Upgrade(t) => &t.input,
        }
    }
    /// The hash the user approved (for an upgrade: with the authorization's zero signature).
    pub fn signature_hash(&self) -> B256 {
        match self {
            BatchTx::Plain(t) => t.signature_hash(),
            BatchTx::Upgrade(t) => t.signature_hash(),
        }
    }
    /// The most this transaction can pay in fees: gas limit × max fee per gas.
    pub fn fee_reserve_wei(&self) -> U256 {
        U256::from(self.gas_limit()) * U256::from(self.max_fee_per_gas())
    }
}

/// The unsigned bytes: `0x02 || rlp` (already delegated) or `0x04 || rlp` (first batch, upgrading),
/// canonical only, sent by `from` to itself with no ETH on the outer call.
pub fn unsigned(bytes: &[u8], from: Address) -> Result<BatchTx, BatchError> {
    let tx = match bytes.first() {
        Some(0x02) => BatchTx::Plain(super::decode::unsigned_eip1559(bytes)?),
        Some(0x04) => BatchTx::Upgrade(unsigned_eip7702(bytes)?),
        Some(_) => return Err(DecodeError::UnsupportedType.into()),
        None => return Err(DecodeError::Malformed.into()),
    };
    let (to, value) = match &tx {
        BatchTx::Plain(t) => (t.to, t.value),
        BatchTx::Upgrade(t) => (TxKind::Call(t.to), t.value),
    };
    if to != TxKind::Call(from) || !value.is_zero() {
        return Err(BatchError::NotASelfCall);
    }
    if let BatchTx::Upgrade(t) = &tx {
        authorization_ok(t, DELEGATOR).map_err(|_| BatchError::BadAuthorization)?;
    }
    Ok(tx)
}

/// Gas for undoing the upgrade: 21,000 plus 25,000 for the authorization, with room to spare.
pub const REVOKE_MAX_GAS: u64 = 100_000;

/// Undoing the upgrade (EIP-7702: an authorization to the zero address clears the delegation): a
/// type 4 call from `from` to itself with no ETH and no data, and within `REVOKE_MAX_GAS`.
pub fn revoke(bytes: &[u8], from: Address) -> Result<BatchTx, BatchError> {
    if bytes.first() != Some(&0x04) {
        return Err(DecodeError::UnsupportedType.into());
    }
    let t = unsigned_eip7702(bytes)?;
    if t.to != from
        || !t.value.is_zero()
        || !t.input.is_empty()
        || t.gas_limit > REVOKE_MAX_GAS
        || authorization_ok(&t, Address::ZERO).is_err()
    {
        return Err(BatchError::BadRevoke);
    }
    Ok(BatchTx::Upgrade(t))
}

fn unsigned_eip7702(bytes: &[u8]) -> Result<TxEip7702, DecodeError> {
    let (_, mut body) = bytes.split_first().ok_or(DecodeError::Malformed)?;
    let header = alloy_rlp::Header::decode(&mut body).map_err(|_| DecodeError::Malformed)?;
    if !header.list || header.payload_length != body.len() {
        return Err(DecodeError::Malformed);
    }
    let tx = TxEip7702::rlp_decode_fields(&mut body).map_err(|_| DecodeError::Malformed)?;
    if !body.is_empty() {
        return Err(DecodeError::Malformed);
    }
    if tx.encoded_for_signing() != bytes {
        return Err(DecodeError::NotCanonical);
    }
    Ok(tx)
}

/// Exactly one authorization: Sepolia, `target`, the nonce after this transaction's (the sender's own
/// nonce moves first), and still unsigned (Rust signs it).
fn authorization_ok(tx: &TxEip7702, target: Address) -> Result<(), BatchError> {
    let [auth] = tx.authorization_list.as_slice() else {
        return Err(BatchError::BadAuthorization);
    };
    let unsigned =
        SignedAuthorization::new_unchecked(auth.inner().clone(), 0, U256::ZERO, U256::ZERO);
    if auth.chain_id != U256::from(CHAIN_ID)
        || auth.address != target
        || Some(auth.nonce) != tx.nonce.checked_add(1)
        || *auth != unsigned
    {
        return Err(BatchError::BadAuthorization);
    }
    Ok(())
}

/// The payments in a batch's calldata, in order, for the account `from`.
pub fn calls(input: &[u8], from: Address) -> Result<Vec<BatchCall>, BatchError> {
    executions(input)?
        .iter()
        .enumerate()
        .map(|(i, e)| payment(i, e, from))
        .collect()
}

/// A stealth batch: the payments, then exactly as many announcements, each on the pinned Announcer.
pub fn stealth_calls(
    input: &[u8],
    from: Address,
) -> Result<(Vec<BatchCall>, Vec<Announcement>), BatchError> {
    let all = executions(input)?;
    let first = all
        .iter()
        .position(|e| e.target == ANNOUNCER)
        .ok_or(BatchError::BadAnnouncement(0))?;
    let (pays, anns) = all.split_at(first);
    if pays.len() != anns.len() {
        return Err(BatchError::BadAnnouncement(0));
    }
    let payments = pays
        .iter()
        .enumerate()
        .map(|(i, e)| payment(i, e, from))
        .collect::<Result<Vec<_>, _>>()?;
    let announcements = anns
        .iter()
        .enumerate()
        .map(|(i, e)| announcement(e).ok_or(BatchError::BadAnnouncement(i)))
        .collect::<Result<Vec<_>, _>>()?;
    Ok((payments, announcements))
}

pub(crate) fn executions(input: &[u8]) -> Result<Vec<Execution>, BatchError> {
    let call = strict::<executeCall>(input).ok_or(BatchError::UnknownCall)?;
    if call.mode != BATCH_MODE {
        return Err(BatchError::NotAtomic);
    }
    let executions = Vec::<Execution>::abi_decode(&call.executionCalldata)
        .ok()
        .filter(|e| e.abi_encode() == call.executionCalldata.as_ref())
        .ok_or(BatchError::UnknownCall)?;
    if executions.is_empty() || executions.len() > MAX_CALLS {
        return Err(BatchError::BadSize);
    }
    Ok(executions)
}

fn payment(i: usize, e: &Execution, from: Address) -> Result<BatchCall, BatchError> {
    let paid = if e.callData.is_empty() {
        if e.value.is_zero() {
            return Err(BatchError::BadPayment(i));
        }
        BatchCall {
            to: e.target,
            asset: Asset::Eth,
            amount: e.value,
        }
    } else {
        let t = strict::<transferCall>(&e.callData).ok_or(BatchError::BadPayment(i))?;
        if !e.value.is_zero() || t.amount.is_zero() {
            return Err(BatchError::BadPayment(i));
        }
        if !listed_token(e.target).ok_or(BatchError::NoLists)? {
            return Err(BatchError::BadPayment(i));
        }
        BatchCall {
            to: t.to,
            asset: Asset::Token(e.target),
            amount: t.amount,
        }
    };
    if paid.to == Address::ZERO || paid.to == from || paid.to == ANNOUNCER {
        return Err(BatchError::BadRecipient(i));
    }
    Ok(paid)
}

/// `announce(1, stealth, 33-byte compressed key, 1-byte view tag)` with no ETH, nothing else.
fn announcement(e: &Execution) -> Option<Announcement> {
    if e.target != ANNOUNCER || !e.value.is_zero() {
        return None;
    }
    let a = strict::<announceCall>(&e.callData)?;
    let [view_tag] = a.metadata.as_ref() else {
        return None;
    };
    if a.schemeId != U256::from(super::stealth::SCHEME_ID) {
        return None;
    }
    Some(Announcement {
        stealth: a.stealthAddress,
        ephemeral: a.ephemeralPubKey.as_ref().try_into().ok()?,
        view_tag: *view_tag,
    })
}

/// The `announce` execution for `a` (tests, and the encoding the TypeScript builder must match).
#[cfg(test)]
pub fn announce_execution(a: &Announcement) -> Execution {
    Execution {
        target: ANNOUNCER,
        value: U256::ZERO,
        callData: announceCall {
            schemeId: U256::from(super::stealth::SCHEME_ID),
            stealthAddress: a.stealth,
            ephemeralPubKey: a.ephemeral.to_vec().into(),
            metadata: vec![a.view_tag].into(),
        }
        .abi_encode()
        .into(),
    }
}

/// The calldata for `calls` (tests, and the encoding the TypeScript builder must match).
#[cfg(test)]
pub fn encode(calls: &[BatchCall]) -> Vec<u8> {
    let executions: Vec<Execution> = calls
        .iter()
        .map(|c| match c.asset {
            Asset::Eth => Execution {
                target: c.to,
                value: c.amount,
                callData: Bytes::new(),
            },
            Asset::Token(token) => Execution {
                target: token,
                value: U256::ZERO,
                callData: transferCall {
                    to: c.to,
                    amount: c.amount,
                }
                .abi_encode()
                .into(),
            },
        })
        .collect();
    executeCall {
        mode: BATCH_MODE,
        executionCalldata: executions.abi_encode().into(),
    }
    .abi_encode()
}

#[cfg(test)]
mod tests {
    use super::*;
    use alloy_eips::eip7702::Authorization;
    use alloy_primitives::{Signature, address};

    const ALICE: Address = address!("a11ce00000000000000000000000000000000001");
    const BOB: Address = address!("b0b0000000000000000000000000000000000002");
    const EVE: Address = address!("e7e0000000000000000000000000000000000003");
    const USDC: Address = address!("1c7d4b196cb0c7b01d743fbc6116a902379c7238");
    const JUNK: Address = address!("d00d00000000000000000000000000000000dead");

    fn eth(to: Address, wei: u64) -> BatchCall {
        BatchCall {
            to,
            asset: Asset::Eth,
            amount: U256::from(wei),
        }
    }
    fn usdc(to: Address, units: u64) -> BatchCall {
        BatchCall {
            to,
            asset: Asset::Token(USDC),
            amount: U256::from(units),
        }
    }
    fn execute_with(mode: B256, executions: Vec<Execution>) -> Vec<u8> {
        executeCall {
            mode,
            executionCalldata: executions.abi_encode().into(),
        }
        .abi_encode()
    }
    fn plain_tx(input: Vec<u8>) -> TxEip1559 {
        TxEip1559 {
            chain_id: CHAIN_ID,
            nonce: 7,
            gas_limit: 200_000,
            max_fee_per_gas: 2_000_000_000,
            max_priority_fee_per_gas: 1_000_000_000,
            to: TxKind::Call(ALICE),
            value: U256::ZERO,
            access_list: Default::default(),
            input: input.into(),
        }
    }
    fn upgrade_tx(input: Vec<u8>, auth: SignedAuthorization) -> TxEip7702 {
        TxEip7702 {
            chain_id: CHAIN_ID,
            nonce: 7,
            gas_limit: 300_000,
            max_fee_per_gas: 2_000_000_000,
            max_priority_fee_per_gas: 1_000_000_000,
            to: ALICE,
            value: U256::ZERO,
            access_list: Default::default(),
            authorization_list: vec![auth],
            input: input.into(),
        }
    }
    fn auth(chain: u64, to: Address, nonce: u64) -> SignedAuthorization {
        SignedAuthorization::new_unchecked(
            Authorization {
                chain_id: U256::from(chain),
                address: to,
                nonce,
            },
            0,
            U256::ZERO,
            U256::ZERO,
        )
    }

    #[test]
    fn reads_eth_and_token_payments_in_order() {
        let paid = vec![eth(BOB, 10), usdc(EVE, 5), eth(EVE, 1)];
        assert_eq!(calls(&encode(&paid), ALICE), Ok(paid));
    }

    #[test]
    fn the_batch_mode_is_exactly_batch_and_revert_on_failure() {
        assert_eq!(hex::encode(BATCH_MODE), format!("01{}", "00".repeat(31)));
        let one = vec![Execution {
            target: BOB,
            value: U256::from(1),
            callData: Bytes::new(),
        }];
        for mode in [
            B256::ZERO,
            B256::new({
                let mut m = [0u8; 32];
                m[0] = 1;
                m[1] = 1;
                m
            }),
            B256::new({
                let mut m = [0u8; 32];
                m[0] = 1;
                m[31] = 1;
                m
            }),
        ] {
            assert_eq!(
                calls(&execute_with(mode, one.clone()), ALICE),
                Err(BatchError::NotAtomic)
            );
        }
    }

    #[test]
    fn holds_1_to_50_payments() {
        assert_eq!(
            calls(&execute_with(BATCH_MODE, vec![]), ALICE),
            Err(BatchError::BadSize)
        );
        let fifty: Vec<_> = (0..50).map(|_| eth(BOB, 1)).collect();
        assert!(calls(&encode(&fifty), ALICE).is_ok());
        let more: Vec<_> = (0..51).map(|_| eth(BOB, 1)).collect();
        assert_eq!(calls(&encode(&more), ALICE), Err(BatchError::BadSize));
    }

    #[test]
    fn only_plain_eth_and_listed_token_transfers() {
        let zero_eth = vec![Execution {
            target: BOB,
            value: U256::ZERO,
            callData: Bytes::new(),
        }];
        assert_eq!(
            calls(&execute_with(BATCH_MODE, zero_eth), ALICE),
            Err(BatchError::BadPayment(0))
        );
        let transfer = |token, value: u64| Execution {
            target: token,
            value: U256::from(value),
            callData: transferCall {
                to: BOB,
                amount: U256::from(5),
            }
            .abi_encode()
            .into(),
        };
        assert_eq!(
            calls(&execute_with(BATCH_MODE, vec![transfer(USDC, 1)]), ALICE),
            Err(BatchError::BadPayment(0))
        );
        assert_eq!(
            calls(&execute_with(BATCH_MODE, vec![transfer(JUNK, 0)]), ALICE),
            Err(BatchError::BadPayment(0))
        );
        sol! { function approve(address spender, uint256 amount); }
        let approval = vec![Execution {
            target: USDC,
            value: U256::ZERO,
            callData: approveCall {
                spender: BOB,
                amount: U256::MAX,
            }
            .abi_encode()
            .into(),
        }];
        assert_eq!(
            calls(&execute_with(BATCH_MODE, approval), ALICE),
            Err(BatchError::BadPayment(0))
        );
        let mut sneaky = transferCall {
            to: BOB,
            amount: U256::from(5),
        }
        .abi_encode();
        sneaky.push(0);
        let extra = vec![Execution {
            target: USDC,
            value: U256::ZERO,
            callData: sneaky.into(),
        }];
        assert_eq!(
            calls(&execute_with(BATCH_MODE, extra), ALICE),
            Err(BatchError::BadPayment(0))
        );
    }

    #[test]
    fn no_payment_to_the_zero_address_or_the_account_itself() {
        assert_eq!(
            calls(&encode(&[eth(BOB, 1), eth(Address::ZERO, 1)]), ALICE),
            Err(BatchError::BadRecipient(1))
        );
        assert_eq!(
            calls(&encode(&[usdc(ALICE, 1)]), ALICE),
            Err(BatchError::BadRecipient(0))
        );
    }

    #[test]
    fn anything_after_or_around_the_call_is_refused() {
        let mut input = encode(&[eth(BOB, 1)]);
        input.push(0);
        assert_eq!(calls(&input, ALICE), Err(BatchError::UnknownCall));
        assert_eq!(
            calls(&[0xde, 0xad, 0xbe, 0xef], ALICE),
            Err(BatchError::UnknownCall)
        );
    }

    #[test]
    fn a_batch_is_the_account_calling_itself_with_no_outer_value() {
        let input = encode(&[eth(BOB, 1)]);
        let ok = plain_tx(input.clone()).encoded_for_signing();
        assert!(matches!(unsigned(&ok, ALICE), Ok(BatchTx::Plain(_))));
        let elsewhere = TxEip1559 {
            to: TxKind::Call(BOB),
            ..plain_tx(input.clone())
        }
        .encoded_for_signing();
        assert_eq!(unsigned(&elsewhere, ALICE), Err(BatchError::NotASelfCall));
        let paying = TxEip1559 {
            value: U256::from(1),
            ..plain_tx(input)
        }
        .encoded_for_signing();
        assert_eq!(unsigned(&paying, ALICE), Err(BatchError::NotASelfCall));
    }

    #[test]
    fn the_upgrade_points_at_the_delegator_on_sepolia_for_the_next_nonce_unsigned() {
        let input = encode(&[eth(BOB, 1)]);
        let ok = upgrade_tx(input.clone(), auth(CHAIN_ID, DELEGATOR, 8)).encoded_for_signing();
        assert!(matches!(unsigned(&ok, ALICE), Ok(BatchTx::Upgrade(_))));
        for bad in [
            auth(1, DELEGATOR, 8),
            auth(CHAIN_ID, JUNK, 8),
            auth(CHAIN_ID, DELEGATOR, 7),
            auth(0, DELEGATOR, 8),
        ] {
            let tx = upgrade_tx(input.clone(), bad).encoded_for_signing();
            assert_eq!(unsigned(&tx, ALICE), Err(BatchError::BadAuthorization));
        }
        let signed = Authorization {
            chain_id: U256::from(CHAIN_ID),
            address: DELEGATOR,
            nonce: 8,
        }
        .into_signed(Signature::new(U256::from(1), U256::from(1), false));
        assert_eq!(
            unsigned(
                &upgrade_tx(input.clone(), signed).encoded_for_signing(),
                ALICE
            ),
            Err(BatchError::BadAuthorization)
        );
        let two = TxEip7702 {
            authorization_list: vec![auth(CHAIN_ID, DELEGATOR, 8), auth(CHAIN_ID, DELEGATOR, 8)],
            ..upgrade_tx(input, auth(CHAIN_ID, DELEGATOR, 8))
        };
        assert_eq!(
            unsigned(&two.encoded_for_signing(), ALICE),
            Err(BatchError::BadAuthorization)
        );
    }

    /// The bytes TypeScript builds (backend/src/tx/batch.ts): decoded here, and the same calldata
    /// encoded here, byte for byte.
    #[test]
    fn decodes_and_encodes_exactly_what_the_typescript_builder_makes() {
        let v: serde_json::Value =
            serde_json::from_str(include_str!("batch_tx_vector.json")).unwrap();
        let hexed = |k: &str| hex::decode(v[k].as_str().unwrap().trim_start_matches("0x")).unwrap();
        let account: Address = v["account"].as_str().unwrap().parse().unwrap();
        let want: Vec<BatchCall> = v["payments"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| BatchCall {
                to: p["to"].as_str().unwrap().parse().unwrap(),
                asset: match p["asset"].as_str().unwrap() {
                    "ETH" => Asset::Eth,
                    a => Asset::Token(a.parse().unwrap()),
                },
                amount: p["amount"].as_str().unwrap().parse().unwrap(),
            })
            .collect();
        assert_eq!(encode(&want), hexed("calldata"));
        for kind in ["plain", "upgrade"] {
            let tx = unsigned(&hexed(kind), account).unwrap_or_else(|e| panic!("{kind}: {e}"));
            assert_eq!(calls(tx.input(), account).unwrap(), want, "{kind}");
            assert_eq!(
                (tx.nonce(), tx.gas_limit(), tx.max_fee_per_gas()),
                (7, 250_000, 2_000_000_000),
                "{kind}"
            );
        }
    }

    /// The first batch PAWS sent on Sepolia (`pnpm harness pay`), as mined: tx
    /// 0xdaceb5ab…e5f22b, block 12223465, status 1. Its upgrade and its payments decode as signed.
    #[test]
    fn decodes_the_first_batch_mined_on_sepolia() {
        let raw = hex::decode(
            include_str!("fixtures/sepolia_batch_upgrade.hex")
                .trim()
                .trim_start_matches("0x"),
        )
        .unwrap();
        let signed = super::super::decode::signed_batch(&raw).unwrap();
        let from = address!("762977c9453e67ade7d735478b945d964060c3f3");
        assert_eq!(
            signed.hash,
            "0xdaceb5abf136e324b7c96e859bb85459956b4352024f0317059217f7f0e5f22b"
                .parse::<B256>()
                .unwrap()
        );
        assert_eq!((signed.sender, signed.authority), (from, Some(from)));
        let BatchTx::Upgrade(tx) = &signed.tx else {
            panic!("the first batch carries the upgrade")
        };
        assert_eq!((tx.chain_id, tx.nonce), (11155111, 16));
        assert_eq!(tx.authorization_list[0].address, DELEGATOR);
        assert_eq!(tx.authorization_list[0].nonce, 17);
        assert_eq!(
            calls(signed.tx.input(), from).unwrap(),
            vec![
                BatchCall {
                    to: address!("f6930d0f03578ca86d21a5cba084307d00cd6130"),
                    asset: Asset::Eth,
                    amount: U256::from(1_000_000_000_000_000u64),
                },
                BatchCall {
                    to: address!("8b8f72201ca8c532f05e805bda83bdd2adecb349"),
                    asset: Asset::Eth,
                    amount: U256::from(4_948_356_854_559_134u64),
                },
            ]
        );
    }

    /// The undo of that upgrade, as mined (`pnpm harness unbatch`): tx 0xd4f5dfb4…d009fe, block
    /// 12223598, status 1; the account's code was 0x after it. Its signed fields are exactly the
    /// shape `revoke` accepts.
    #[test]
    fn decodes_the_undo_mined_on_sepolia() {
        use alloy_consensus::SignableTransaction;
        let raw = hex::decode(
            include_str!("fixtures/sepolia_batch_revoke.hex")
                .trim()
                .trim_start_matches("0x"),
        )
        .unwrap();
        let signed = super::super::decode::signed_batch(&raw).unwrap();
        let from = address!("762977c9453e67ade7d735478b945d964060c3f3");
        assert_eq!(
            signed.hash,
            "0xd4f5dfb47706545570cd97f689b8abb10943bb4acbccbbe08fe6bf50aed009fe"
                .parse::<B256>()
                .unwrap()
        );
        assert_eq!((signed.sender, signed.authority), (from, Some(from)));
        let BatchTx::Upgrade(tx) = &signed.tx else {
            panic!("the undo is type 4")
        };
        assert_eq!(
            (
                tx.nonce,
                tx.authorization_list[0].address,
                tx.authorization_list[0].nonce
            ),
            (18, Address::ZERO, 19)
        );
        // the signed fields, authorization signature zeroed as approved, pass the strict check
        assert_eq!(
            revoke(&tx.encoded_for_signing(), from),
            Ok(signed.tx.clone())
        );
        assert!(unsigned(&tx.encoded_for_signing(), from).is_err());
    }

    /// A plain batch from the agent account (already delegated), as mined: tx 0x210724c1…b6ce, block
    /// 12228704, status 1; it paid exactly the two approved amounts.
    #[test]
    fn decodes_the_agents_plain_batch_mined_on_sepolia() {
        let raw = hex::decode(
            include_str!("fixtures/sepolia_batch_plain_agent.hex")
                .trim()
                .trim_start_matches("0x"),
        )
        .unwrap();
        let signed = super::super::decode::signed_batch(&raw).unwrap();
        let agent = address!("1d369051b6e272b0947a1b9be48aa799350437bc");
        assert_eq!(
            signed.hash,
            "0x210724c1209cff912e90b7f1120ff1814ab17bc2fafeb8ccac0aa32d61d3b6ce"
                .parse::<B256>()
                .unwrap()
        );
        assert_eq!((signed.sender, signed.authority), (agent, None));
        assert!(matches!(signed.tx, BatchTx::Plain(_)));
        assert_eq!(
            calls(signed.tx.input(), agent).unwrap(),
            vec![
                BatchCall {
                    to: address!("f6930d0f03578ca86d21a5cba084307d00cd6130"),
                    asset: Asset::Eth,
                    amount: U256::from(1_000_000_000_000_000u64),
                },
                BatchCall {
                    to: address!("8b8f72201ca8c532f05e805bda83bdd2adecb349"),
                    asset: Asset::Eth,
                    amount: U256::from(17_609_583_997_276u64),
                },
            ]
        );
    }

    #[test]
    fn other_transaction_types_are_refused() {
        assert_eq!(
            unsigned(&[0x01, 0xc0], ALICE),
            Err(BatchError::Decode(DecodeError::UnsupportedType))
        );
        assert_eq!(
            unsigned(&[], ALICE),
            Err(BatchError::Decode(DecodeError::Malformed))
        );
    }

    fn vector() -> serde_json::Value {
        serde_json::from_str(include_str!("stealth_batch_vector.json")).unwrap()
    }

    fn vector_announcements() -> Vec<Announcement> {
        vector()["announcements"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| Announcement {
                stealth: a["stealth"].as_str().unwrap().parse().unwrap(),
                ephemeral: hex::decode(a["ephemeral"].as_str().unwrap().trim_start_matches("0x"))
                    .unwrap()
                    .try_into()
                    .unwrap(),
                view_tag: a["viewTag"].as_u64().unwrap() as u8,
            })
            .collect()
    }

    fn stealth_executions(pays: &[BatchCall], anns: &[Announcement]) -> Vec<Execution> {
        let mut ex: Vec<Execution> = pays
            .iter()
            .map(|c| Execution {
                target: c.to,
                value: c.amount,
                callData: Bytes::new(),
            })
            .collect();
        ex.extend(anns.iter().map(announce_execution));
        ex
    }

    /// TypeScript's encoding (tx/batch.ts encodeBatch) decodes to the same payments and announcements.
    #[test]
    fn decodes_the_typescript_stealth_batch() {
        let v = vector();
        let data = hex::decode(v["data"].as_str().unwrap().trim_start_matches("0x")).unwrap();
        let (pays, anns) = stealth_calls(&data, ALICE).unwrap();
        let anns_expected = vector_announcements();
        assert_eq!(anns, anns_expected);
        assert_eq!(pays.len(), 2);
        for (p, a) in pays.iter().zip(&anns_expected) {
            assert_eq!(p.to, a.stealth);
            assert_eq!(p.asset, Asset::Eth);
        }
        assert_eq!(
            execute_with(BATCH_MODE, stealth_executions(&pays, &anns)),
            data
        );
        // and a plain batch never accepts an announcement
        assert!(calls(&data, ALICE).is_err());
    }

    #[test]
    fn refuses_announcements_that_are_not_exactly_paws_shape() {
        let anns = vector_announcements();
        let pays: Vec<BatchCall> = anns.iter().map(|a| eth(a.stealth, 1000)).collect();
        let ok = |ex: Vec<Execution>| stealth_calls(&execute_with(BATCH_MODE, ex), ALICE);
        assert!(ok(stealth_executions(&pays, &anns)).is_ok());

        // fewer announcements than payments, or none
        assert!(ok(stealth_executions(&pays, &anns[..1])).is_err());
        assert!(ok(stealth_executions(&pays, &[])).is_err());
        // an announcement before a payment
        let mut ex = stealth_executions(&pays, &anns);
        ex.swap(1, 2);
        assert!(ok(ex).is_err());
        // ETH sent to the Announcer, as a payment or with the call
        let mut ex = stealth_executions(&pays, &anns);
        ex[2].value = U256::from(1);
        assert!(ok(ex).is_err());
        let mut to_announcer = pays.clone();
        to_announcer[0].to = ANNOUNCER;
        assert!(ok(stealth_executions(&to_announcer, &anns)).is_err());
        // another scheme, extra metadata, a short ephemeral key, another contract
        let bad_call = |scheme: u64, eph: Vec<u8>, meta: Vec<u8>| {
            let mut ex = stealth_executions(&pays, &anns);
            ex[2].callData = announceCall {
                schemeId: U256::from(scheme),
                stealthAddress: anns[0].stealth,
                ephemeralPubKey: eph.into(),
                metadata: meta.into(),
            }
            .abi_encode()
            .into();
            ok(ex)
        };
        let eph = anns[0].ephemeral.to_vec();
        assert!(bad_call(1, eph.clone(), vec![anns[0].view_tag]).is_ok());
        assert!(bad_call(2, eph.clone(), vec![anns[0].view_tag]).is_err());
        assert!(bad_call(1, eph.clone(), vec![anns[0].view_tag, 0xee]).is_err());
        assert!(bad_call(1, eph.clone(), vec![]).is_err());
        assert!(bad_call(1, eph[..32].to_vec(), vec![anns[0].view_tag]).is_err());
        let mut ex = stealth_executions(&pays, &anns);
        ex[3].target = JUNK;
        assert!(ok(ex).is_err());
    }
}
