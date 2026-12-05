// @pipeline sign
//! The one signing path (wallet core gate 9). The signer trusts nothing that came before it:
//!   before signing: the approval hasn't expired, the bytes decode canonically, the chain is
//!     Sepolia, their signing hash is exactly the approved digest, and the user's spending policy
//!     allows them (gate 3, checked here so no caller can skip it);
//!   unlock: the PIN (per signature) opens the key file, and the derived account must be the
//!     approved sender;
//!   after signing: the signed bytes are decoded again, every field is compared with the approved
//!     transaction, and the sender is recovered from the signature.
//! The secret and the derived key are dropped (zeroized) as soon as the signature exists.
//!
//! Called by the app's send path (commands/signing.rs); `confirm` joins with the approval window.
pub mod atomic_swap;
pub mod batch_amounts;
pub mod batch_decode;
pub mod confirm;
pub mod decode;
pub mod gift;
pub mod grant;
pub mod ledger;
pub mod policy_check;
pub(crate) mod pool_deposit;
pub(crate) mod pool_field;
pub(crate) mod pool_identity;
pub(crate) mod pool_merkle;
pub(crate) mod pool_note;
pub(crate) mod pool_pending;
pub(crate) mod pool_prover;
pub(crate) mod pool_quote;
pub(crate) mod pool_ragequit;
pub(crate) mod pool_registration;
pub(crate) mod pool_scan;
pub(crate) mod pool_state;
pub(crate) mod pool_tx;
pub(crate) mod pool_withdrawal;
pub mod review;
pub mod schedule_check;
pub mod sign;
pub mod stealth;
pub mod swap_check;
pub mod vault_check;

use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256};

use crate::secrets::{self, KeyFile, SecretError};

/// Sepolia, the only chain PAWS signs for.
pub const CHAIN_ID: u64 = 11_155_111;
/// How long an approval holds (internal_docs: tied to the exact bytes for 2 minutes).
#[cfg_attr(not(test), allow(dead_code))] // the bridge sets the expiry (tx/send.ts); tests use this
pub const APPROVAL_TTL_MS: u64 = 2 * 60 * 1000;

/// What the user approved: the exact unsigned bytes, their digest, the sending account.
pub struct Approval {
    /// `0x02 || rlp(fields)`, unsigned.
    pub unsigned: Vec<u8>,
    /// keccak256(unsigned): the EIP-1559 signing hash.
    pub digest: B256,
    pub from: Address,
    /// The account's index, or None to find the account whose address is `from`.
    pub account_index: Option<u32>,
    pub expires_at_ms: u64,
    pub purpose: Purpose,
    /// For a swap's approval: the swap it is for (swap_check::check_approve_pair). Required then.
    pub paired_swap: Option<swap_check::PairedSwap>,
}

/// What a transaction is for: each gets its own checks before signing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Purpose {
    /// A plain ETH send (policy_check::check).
    Send,
    /// A swap step (swap_check::check, and the ETH it pays against the policy).
    Swap(swap_check::Step),
}

pub struct Signed {
    pub raw: Vec<u8>,
    #[cfg_attr(not(test), allow(dead_code))] // the bridge recomputes it from the raw bytes
    pub hash: B256,
}

/// What the user approved for a batch: the exact unsigned bytes and their digest, the sending
/// account, and what Rust resolved when the batch was prepared: each payment's recipient and rule,
/// in the user's order. `balances` is the snapshot the amounts are worked out from.
#[derive(Debug, Clone)]
pub struct BatchApproval {
    pub unsigned: Vec<u8>,
    pub digest: B256,
    pub from: Address,
    pub expires_at_ms: u64,
    pub payments: Vec<(Address, batch_amounts::Step)>,
    pub balances: std::collections::BTreeMap<batch_amounts::Asset, alloy_primitives::U256>,
    /// What the batch does: set from Rust's own record of what it asked Node to prepare.
    pub kind: BatchKind,
}

/// What a prepared batch does.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BatchKind {
    Swap(atomic_swap::Terms),
    /// Pay `payments`, worked out again from the snapshot.
    Payments,
    /// Undo the account's upgrade (no payments).
    Undo,
    /// The agent's own calls, built in Rust (signing/grant.rs: disable grants, freeze): exactly
    /// these calldata bytes, nothing else.
    Calls(Vec<u8>),
    /// Pay `payments` at one-time stealth addresses Rust generated (signing/stealth.rs), the batch
    /// ending with exactly these announcements, the i-th for the i-th payment.
    Stealth(Vec<batch_decode::Announcement>),
}

impl BatchKind {
    /// Pays recipients: the amounts are worked out again and the policy judges the ETH total.
    pub fn pays(&self) -> bool {
        matches!(self, BatchKind::Payments | BatchKind::Stealth(_))
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum SignError {
    #[error("The approval has expired. Review the payment again.")]
    Expired,
    #[error(transparent)]
    Decode(#[from] decode::DecodeError),
    #[error("PAWS signs only on Sepolia.")]
    WrongChain,
    #[error("These bytes are not the ones that were approved.")]
    DigestMismatch,
    #[error(transparent)]
    Secret(#[from] SecretError),
    #[error(transparent)]
    Key(#[from] sign::KeyError),
    #[error(transparent)]
    Policy(#[from] policy_check::PolicyError),
    #[error(transparent)]
    Swap(#[from] swap_check::SwapError),
    #[error("The approved sender is not this wallet's account.")]
    SenderMismatch,
    #[error("The signed transaction differs from the approved one ({0}).")]
    Tampered(&'static str),
    #[error(transparent)]
    Batch(#[from] batch_decode::BatchError),
    #[error(transparent)]
    Amount(#[from] batch_amounts::AmountError),
    #[error("The batch doesn't pay exactly what was approved (payment {0}).")]
    BatchMismatch(usize),
    #[error(
        "Batches come only from the wallet's agent account: main and your other accounts never delegate."
    )]
    NotAgent,
}

/// The first field where `a` and `b` differ, if any.
pub(crate) fn first_difference(a: &TxEip1559, b: &TxEip1559) -> Option<&'static str> {
    [
        ("chain", a.chain_id == b.chain_id),
        ("nonce", a.nonce == b.nonce),
        ("gas", a.gas_limit == b.gas_limit),
        ("max fee", a.max_fee_per_gas == b.max_fee_per_gas),
        (
            "priority fee",
            a.max_priority_fee_per_gas == b.max_priority_fee_per_gas,
        ),
        ("recipient", a.to == b.to),
        ("value", a.value == b.value),
        ("data", a.input == b.input),
        ("access list", a.access_list == b.access_list),
    ]
    .into_iter()
    .find_map(|(name, same)| (!same).then_some(name))
}

fn check_approval_and_policy(
    approval: &Approval,
    policy: &policy_check::Policy,
    now_ms: u64,
) -> Result<TxEip1559, SignError> {
    if now_ms > approval.expires_at_ms {
        return Err(SignError::Expired);
    }
    let tx = decode::unsigned_eip1559(&approval.unsigned)?;
    if tx.chain_id != CHAIN_ID {
        return Err(SignError::WrongChain);
    }
    if tx.signature_hash() != approval.digest {
        return Err(SignError::DigestMismatch);
    }
    match approval.purpose {
        Purpose::Send => policy_check::check(policy, &tx)?,
        Purpose::Swap(step) => {
            policy_check::check_value(policy, &tx)?;
            swap_check::check(step, &tx, approval.from, now_ms / 1000)?;
            // A swap that pays with a token carries no ETH value, so check_value can't see it: the token amount
            // is checked against the limit too (postmortem hunt: "swap 2 WETH to USDC" was never limited).
            if let Some((token, amount)) = swap_check::paid_token(&tx) {
                policy_check::check_token_amount(policy, token, amount)?;
            }
            match step {
                swap_check::Step::Approve => {
                    let swap = approval
                        .paired_swap
                        .as_ref()
                        .ok_or(swap_check::SwapError::ApprovalMismatch)?;
                    swap_check::check_approve_pair(&tx, swap, approval.from, now_ms / 1000)?;
                }
                swap_check::Step::Swap => {
                    if swap_check::needs_approval_pair(&tx) {
                        let swap = approval
                            .paired_swap
                            .as_ref()
                            .ok_or(swap_check::SwapError::MissingApprovalPair)?;
                        swap_check::check_swap_matches_pair(&tx, swap)?;
                    }
                }
            }
            check_swap_tokens(policy, step, &tx)?;
        }
    }
    Ok(tx)
}

fn sign_with_secret(
    tx: TxEip1559,
    approval: &Approval,
    secret: &secrets::Secret,
) -> Result<Signed, SignError> {
    let key = match approval.account_index {
        Some(i) => sign::signer(secret, i)?,
        None => sign::find_signer(secret, approval.from).map_err(|_| SignError::SenderMismatch)?,
    };
    sign_checked_eip1559(tx, approval.from, key)
}

/// Signs exactly what was approved, or refuses. `pin` is asked for every signature.
pub fn sign_approved(
    approval: &Approval,
    policy: &policy_check::Policy,
    now_ms: u64,
    key_file: &KeyFile,
    profile: &crate::secrets::Profile,
    pin: &str,
) -> Result<Signed, SignError> {
    let tx = check_approval_and_policy(approval, policy, now_ms)?;
    let secret = secrets::open(key_file, profile, pin)?;
    sign_with_secret(tx, approval, &secret)
}

/// Signs an approved transaction using a `Secret` already opened for this request.
pub(crate) fn sign_approved_with_secret(
    approval: &Approval,
    policy: &policy_check::Policy,
    now_ms: u64,
    secret: &secrets::Secret,
) -> Result<Signed, SignError> {
    let tx = check_approval_and_policy(approval, policy, now_ms)?;
    sign_with_secret(tx, approval, secret)
}

pub(crate) fn sign_checked_eip1559(
    tx: TxEip1559,
    from: Address,
    key: alloy_signer_local::PrivateKeySigner,
) -> Result<Signed, SignError> {
    if tx.chain_id != CHAIN_ID {
        return Err(SignError::WrongChain);
    }
    if key.address() != from {
        return Err(SignError::SenderMismatch);
    }
    let raw = sign::sign_eip1559(tx.clone(), &key)?;
    drop(key);

    let signed = decode::signed_eip1559(&raw)?;
    if let Some(field) = first_difference(&tx, &signed.tx) {
        return Err(SignError::Tampered(field));
    }
    if signed.sender != from {
        return Err(SignError::Tampered("sender"));
    }
    Ok(Signed {
        raw,
        hash: signed.hash,
    })
}

/// Signs exactly the approved batch, or refuses. Before signing: expiry, the bytes (a self-call to the
/// delegator's batch execute, or the first batch's upgrade), Sepolia, the approved digest; then every
/// payment is read from the calldata and must be exactly the recipient and rule Rust resolved, with
/// the amount Rust works out again from the snapshot (to the wei); the policy judges the batch's ETH
/// total. After signing: decoded again, every field compared, the sender (and the upgrade's signer)
/// recovered. Only from the wallet's agent account. With `revoke`, an account's upgrade is undone
/// instead (no payments), from any of the wallet's accounts.
pub fn sign_batch(
    approval: &BatchApproval,
    policy: &policy_check::Policy,
    now_ms: u64,
    key_file: &KeyFile,
    profile: &crate::secrets::Profile,
    pin: &str,
) -> Result<Signed, SignError> {
    if now_ms > approval.expires_at_ms {
        return Err(SignError::Expired);
    }
    let tx = match &approval.kind {
        BatchKind::Undo => {
            if !approval.payments.is_empty() {
                return Err(batch_decode::BatchError::BadRevoke.into());
            }
            batch_decode::revoke(&approval.unsigned, approval.from)?
        }
        BatchKind::Payments | BatchKind::Stealth(_) => {
            batch_decode::unsigned(&approval.unsigned, approval.from)?
        }
        BatchKind::Swap(terms) => {
            let tx = batch_decode::unsigned(&approval.unsigned, approval.from)?;
            atomic_swap::check(&tx, terms, approval.from, now_ms / 1000)?;
            tx
        }
        BatchKind::Calls(data) => {
            let tx = batch_decode::unsigned(&approval.unsigned, approval.from)?;
            // the agent is already upgraded (its grants exist): a plain self-call, exactly Rust's bytes
            match &tx {
                batch_decode::BatchTx::Plain(t)
                    if approval.payments.is_empty()
                        && t.input.as_ref() == data.as_slice()
                        && t.access_list.is_empty()
                        && t.gas_limit <= batch_decode::MAX_TX_GAS => {}
                _ => return Err(batch_decode::BatchError::BadCalls.into()),
            }
            tx
        }
    };
    if tx.chain_id() != CHAIN_ID {
        return Err(SignError::WrongChain);
    }
    if tx.signature_hash() != approval.digest {
        return Err(SignError::DigestMismatch);
    }
    policy_check::check_fee(policy, tx.chain_id(), tx.gas_limit(), tx.max_fee_per_gas())?;
    if let BatchKind::Swap(terms) = approval.kind {
        check_atomic_swap_policy(policy, &terms)?;
    } else if approval.kind.pays() {
        check_batch_payments(approval, policy, &tx)?;
    }

    let raw = {
        let secret = secrets::open(key_file, profile, pin)?;
        // Rule: main never delegates. A batch (and its upgrade) is signed only for the agent account,
        // derived here from the root; undoing an upgrade is allowed from any of the wallet's accounts
        // (it only removes code another wallet may have set).
        let key = if approval.kind == BatchKind::Undo {
            sign::find_signer(&secret, approval.from).map_err(|_| SignError::SenderMismatch)?
        } else {
            let agent = sign::agent(&secret)?;
            if agent.address() != approval.from {
                return Err(SignError::NotAgent);
            }
            agent
        };
        if key.address() != approval.from {
            return Err(SignError::SenderMismatch);
        }
        match tx.clone() {
            batch_decode::BatchTx::Plain(t) => sign::sign_eip1559(t, &key)?,
            batch_decode::BatchTx::Upgrade(t) => sign::sign_eip7702_upgrade(t, &key)?,
        }
        // `key` and `secret` are dropped (zeroized) here
    };

    let signed = decode::signed_batch(&raw)?;
    if signed.tx != tx {
        return Err(SignError::Tampered("batch transaction"));
    }
    if signed.sender != approval.from {
        return Err(SignError::Tampered("sender"));
    }
    if matches!(tx, batch_decode::BatchTx::Upgrade(_)) && signed.authority != Some(approval.from) {
        return Err(SignError::Tampered("upgrade signer"));
    }
    Ok(Signed {
        raw,
        hash: signed.hash,
    })
}

/// SG-05: the tokens a swap step spends (an approval's amount, a token-in swap's input, an
/// unwrap's WETH) count against the per-transaction limit, like ETH. Used by the review and the signer.
pub(crate) fn check_swap_tokens(
    policy: &policy_check::Policy,
    step: swap_check::Step,
    tx: &TxEip1559,
) -> Result<(), SignError> {
    let Some((token, amount)) = swap_check::token_spent(step, tx) else {
        return Ok(());
    };
    match policy_check::sepolia_token_meta(token) {
        Some(meta) => Ok(policy_check::check_erc20_amount(policy, &meta, amount)?),
        None if swap_check::is_weth(token) => {
            Ok(policy_check::check_amount(policy, tx.chain_id, amount)?)
        }
        None => Err(swap_check::SwapError::UnknownToken.into()),
    }
}

pub(crate) fn check_atomic_swap_policy(
    policy: &policy_check::Policy,
    terms: &atomic_swap::Terms,
) -> Result<(), SignError> {
    let token = policy_check::sepolia_token_meta(terms.token_in)
        .ok_or(batch_decode::BatchError::BadSwap)?;
    Ok(policy_check::check_erc20_amount(
        policy,
        &token,
        terms.amount_in,
    )?)
}

/// The payments in `tx` are exactly the approved ones, recomputed from the snapshot, and their ETH
/// total is within the transfer policy.
pub(crate) fn check_batch_payments(
    approval: &BatchApproval,
    policy: &policy_check::Policy,
    tx: &batch_decode::BatchTx,
) -> Result<(), SignError> {
    use alloy_primitives::U256;
    let calls = match &approval.kind {
        BatchKind::Stealth(expected) => {
            let (calls, announced) = batch_decode::stealth_calls(tx.input(), approval.from)?;
            if let Some(i) = (0..announced.len().max(expected.len())).find(|&i| {
                announced.get(i) != expected.get(i)
                    || calls.get(i).map(|c| c.to) != expected.get(i).map(|a| a.stealth)
            }) {
                return Err(batch_decode::BatchError::BadAnnouncement(i).into());
            }
            calls
        }
        _ => batch_decode::calls(tx.input(), approval.from)?,
    };
    let rules: Vec<_> = approval.payments.iter().map(|(_, step)| *step).collect();
    let amounts = batch_amounts::compute(&approval.balances, tx.fee_reserve_wei(), &rules)?.amounts;
    if calls.len() != approval.payments.len() {
        return Err(SignError::BatchMismatch(
            calls.len().min(approval.payments.len()),
        ));
    }
    for (i, ((call, (to, step)), amount)) in calls
        .iter()
        .zip(&approval.payments)
        .zip(&amounts)
        .enumerate()
    {
        if call.to != *to || call.asset != step.asset || call.amount != *amount {
            return Err(SignError::BatchMismatch(i));
        }
    }
    // SG-07: token legs count too, in ETH at the list's rates; a token with no rate can't be judged.
    let mut eth_total = U256::ZERO;
    for c in &calls {
        let wei = match c.asset {
            batch_amounts::Asset::Eth => c.amount,
            batch_amounts::Asset::Token(t) => policy_check::sepolia_token_meta(t)
                .and_then(|m| policy_check::erc20_eth_equivalent(&m, c.amount))
                .ok_or(policy_check::PolicyError::OverLimit {
                    limit_eth: policy_check::eth(policy.max_per_tx_wei),
                })?,
        };
        eth_total = eth_total.saturating_add(wei);
    }
    policy_check::check_batch(policy, tx.chain_id(), eth_total)?;
    Ok(())
}

#[cfg(test)]
mod batch_tests;
#[cfg(test)]
mod tests;
