// @pipeline sign
//! Wallet-side Clear Signing engine + 2-minute digest-bound review cache (`ReviewStore`).
//!
//! Every signing screen (app UI and CLI) receives a `SigningReview` built solely from the exact
//! unsigned bytes or EIP-712 grants that will be signed, and every signing command accepts only a
//! `digest` currently stored (non-blocked, unexpired) in `ReviewStore`.

pub mod asked;
pub mod caveats;
pub mod context;
pub mod ens;
pub mod erc7730;
pub mod model;
pub mod templates;

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, HashMap};
use std::sync::{LazyLock, Mutex};

use alloy_consensus::SignableTransaction;
use alloy_primitives::{Address, B256, TxKind, U256, keccak256};

use crate::signing::batch_amounts::Asset;
use crate::signing::grant::{self, DELEGATION_MANAGER, Delegation};
use crate::signing::policy_check::{self, Policy};
use crate::signing::swap_check::{self, Step as SwapStep};
use crate::signing::{
    APPROVAL_TTL_MS, BatchApproval, BatchKind, CHAIN_ID, Purpose, atomic_swap,
    check_atomic_swap_policy, check_batch_payments, decode,
};

use asked::{DecodedFacts, evaluate_you_asked};
use caveats::{caveat_detail_fields, decode_delegation, schedule_limits_view, summarize_bundle};
use context::LocalContext;
use erc7730::{AbiValue, Registry, resolve_abi_path};
use model::{
    BalanceEffect, DecodedField, EffectCertainty, EffectDirection, Erc7730Contract, Erc7730Details,
    LimitsView, PaymentLine, ReviewExpectation, ReviewKind, ReviewLevel, SigningReview,
    format_units, short_addr,
};

/// Mode controlling how `review_tx` validates and labels a transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReviewPurpose {
    Send,
    Swap(SwapStep),
    /// Pure inspection without forcing plain-ETH-only policy (used by clear-signing tests).
    #[cfg(test)]
    InspectCall,
}

#[derive(Debug, Clone)]
pub struct ReviewedSendSwap {
    pub wallet: String,
    pub id: String,
    pub step: Option<String>,
    pub purpose: Purpose,
    pub unsigned: Vec<u8>,
    pub digest: B256,
    pub from: Address,
    pub expires_at_ms: u64,
    /// The ENS name this send's recipient was checked against (the wallet's own lookup) and its
    /// address, recorded in `ens_payees` once the send is signed.
    pub ens_payee: Option<(String, Address)>,
    /// A swap approval's swap, checked with it again when signing.
    pub paired_swap: Option<crate::signing::swap_check::PairedSwap>,
}

#[derive(Debug, Clone)]
pub struct ReviewedBatch {
    pub wallet: String,
    pub id: String,
    pub approval: BatchApproval,
    pub revocation_freeze: bool,
    pub revocation_disable: Option<Vec<[u8; 32]>>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ReviewedScheduleInput {
    pub wallet: String,
    pub account: [u8; 20],
    pub chain_id: String,
    pub recipient: [u8; 20],
    pub amount_wei: u128,
    pub max_amount_wei: u128,
    pub max_total_wei: Option<u128>,
    pub max_payments: Option<u64>,
    pub fee_cap_wei: u128,
    pub valid_until: i64,
    pub recurrence_key: String,
    pub start_local: String,
    pub timezone: String,
    pub anchor_day: u8,
    pub grace_ms: i64,
    pub label: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ReviewedSchedule {
    pub digest: B256,
    pub fingerprint: ReviewedScheduleInput,
    pub schedule_id: String,
    pub authorization_id: String,
    pub first_run_at: i64,
    pub agent: Address,
    pub session: Address,
    pub plans: Vec<(Option<u32>, Delegation, i64, i64)>,
    pub kill: Delegation,
    pub expires_at_ms: u64,
}

#[derive(Debug, Clone)]
pub enum StoredReview {
    SendSwap(ReviewedSendSwap),
    Batch(ReviewedBatch),
    Schedule(Box<ReviewedSchedule>),
}

impl StoredReview {
    fn expires_at_ms(&self) -> u64 {
        match self {
            StoredReview::SendSwap(r) => r.expires_at_ms,
            StoredReview::Batch(r) => r.approval.expires_at_ms,
            StoredReview::Schedule(r) => r.expires_at_ms,
        }
    }
}

/// How long a signed approval's paired swap stays valid in memory (20 min, matching the swap quote).
pub const SWAP_PAIR_TTL_MS: u64 = 20 * 60 * 1000;

#[derive(Debug, Clone)]
struct RememberedSwapPair {
    swap: crate::signing::swap_check::PairedSwap,
    expires_at_ms: u64,
}

/// Thread-safe 2-minute TTL store binding `SigningReview.digest` to exact signable payloads, plus
/// in-memory pairing between a signed swap approval and its exact swap transaction.
#[derive(Default)]
pub struct ReviewStore {
    entries: Mutex<HashMap<B256, StoredReview>>,
    swap_pairs: Mutex<HashMap<(String, Address, String), RememberedSwapPair>>,
}

static GLOBAL_REVIEWS: LazyLock<ReviewStore> = LazyLock::new(ReviewStore::default);

pub fn global_store() -> &'static ReviewStore {
    &GLOBAL_REVIEWS
}

impl ReviewStore {
    pub fn remember_swap_pair(
        &self,
        wallet: &str,
        from: Address,
        id: &str,
        swap: crate::signing::swap_check::PairedSwap,
        now_ms: u64,
    ) {
        let mut pairs = self.swap_pairs.lock().unwrap_or_else(|e| e.into_inner());
        pairs.retain(|_, v| v.expires_at_ms >= now_ms);
        pairs.insert(
            (wallet.to_owned(), from, id.to_owned()),
            RememberedSwapPair {
                swap,
                expires_at_ms: now_ms.saturating_add(SWAP_PAIR_TTL_MS),
            },
        );
    }

    pub fn check_swap_pair(
        &self,
        wallet: &str,
        from: Address,
        id: &str,
        now_ms: u64,
    ) -> Option<crate::signing::swap_check::PairedSwap> {
        let mut pairs = self.swap_pairs.lock().unwrap_or_else(|e| e.into_inner());
        pairs.retain(|_, v| v.expires_at_ms >= now_ms);
        pairs
            .get(&(wallet.to_owned(), from, id.to_owned()))
            .map(|p| p.swap.clone())
    }

    pub fn take_swap_pair(
        &self,
        wallet: &str,
        from: Address,
        id: &str,
        now_ms: u64,
    ) -> Option<crate::signing::swap_check::PairedSwap> {
        let mut pairs = self.swap_pairs.lock().unwrap_or_else(|e| e.into_inner());
        pairs.retain(|_, v| v.expires_at_ms >= now_ms);
        pairs
            .remove(&(wallet.to_owned(), from, id.to_owned()))
            .map(|p| p.swap)
    }

    pub fn store_send_swap(&self, item: ReviewedSendSwap, now_ms: u64) {
        self.insert(item.digest, StoredReview::SendSwap(item), now_ms);
    }

    pub fn store_batch(&self, item: ReviewedBatch, now_ms: u64) {
        let digest = item.approval.digest;
        self.insert(digest, StoredReview::Batch(item), now_ms);
    }

    pub fn store_schedule(&self, item: ReviewedSchedule, now_ms: u64) {
        self.insert(item.digest, StoredReview::Schedule(Box::new(item)), now_ms);
    }

    fn insert(&self, digest: B256, item: StoredReview, now_ms: u64) {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| v.expires_at_ms() >= now_ms);
        map.insert(digest, item);
    }

    pub fn get_send_swap(
        &self,
        digest: B256,
        now_ms: u64,
    ) -> Result<ReviewedSendSwap, &'static str> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| v.expires_at_ms() >= now_ms);
        match map.get(&digest) {
            Some(StoredReview::SendSwap(r)) => Ok(r.clone()),
            Some(_) => Err("This approval digest is not for a send or swap transaction."),
            None => {
                Err("Review this transaction again before signing (review missing or expired).")
            }
        }
    }

    pub fn get_batch(&self, digest: B256, now_ms: u64) -> Result<ReviewedBatch, &'static str> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| v.expires_at_ms() >= now_ms);
        match map.get(&digest) {
            Some(StoredReview::Batch(r)) => Ok(r.clone()),
            Some(_) => Err("This approval digest is not for a batch payment."),
            None => Err("Review this batch again before signing (review missing or expired)."),
        }
    }

    pub fn get_schedule(
        &self,
        digest: B256,
        now_ms: u64,
    ) -> Result<ReviewedSchedule, &'static str> {
        let mut map = self.entries.lock().unwrap_or_else(|e| e.into_inner());
        map.retain(|_, v| v.expires_at_ms() >= now_ms);
        match map.get(&digest) {
            Some(StoredReview::Schedule(r)) => Ok((**r).clone()),
            Some(_) => Err("This approval digest is not for a schedule."),
            None => {
                Err("Review this schedule again before creating it (review missing or expired).")
            }
        }
    }

    pub fn consume(&self, digest: B256) {
        self.entries
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&digest);
    }
}

/// Deterministic digest over a schedule's grant delegations + kill switch.
pub fn schedule_bundle_digest(grants: &[Delegation], kill: &Delegation) -> B256 {
    let mut preimage = Vec::with_capacity((grants.len() + 1) * 32);
    for g in grants {
        preimage.extend_from_slice(grant::signing_hash(g).as_slice());
    }
    preimage.extend_from_slice(grant::signing_hash(kill).as_slice());
    keccak256(&preimage)
}

/// Builds a `SigningReview` solely from `unsigned` EIP-1559 bytes, `policy`, `ctx`, and optional `expected`.
#[allow(clippy::too_many_arguments)]
pub fn review_tx(
    unsigned: &[u8],
    from: Address,
    purpose: ReviewPurpose,
    policy: &Policy,
    ctx: &LocalContext,
    expected: Option<&ReviewExpectation>,
    expires_at_ms: u64,
    now_ms: u64,
) -> Result<SigningReview, String> {
    let registry = Registry::bundled().map_err(|e| e.to_string())?;
    let tx = decode::unsigned_eip1559(unsigned).map_err(|e| e.to_string())?;
    let digest = tx.signature_hash();

    let mut block_reasons = Vec::new();
    if tx.chain_id != CHAIN_ID {
        block_reasons.push(format!(
            "Wrong network (chainId {} — PAWS signs only for Sepolia {}).",
            tx.chain_id, CHAIN_ID
        ));
    }

    match purpose {
        ReviewPurpose::Send => {
            if let Err(e) = policy_check::check(policy, &tx) {
                block_reasons.push(e.to_string());
            }
        }
        ReviewPurpose::Swap(step) => {
            if let Err(e) = policy_check::check_value(policy, &tx) {
                block_reasons.push(e.to_string());
            }
            if let Err(e) = swap_check::check(step, &tx, from, now_ms / 1000) {
                block_reasons.push(e.to_string());
            } else if let Err(e) = super::check_swap_tokens(policy, step, &tx) {
                block_reasons.push(e.to_string());
            }
        }
        #[cfg(test)]
        ReviewPurpose::InspectCall => {
            if let Err(e) = policy_check::check_value(policy, &tx) {
                block_reasons.push(e.to_string());
            }
        }
    }

    let max_fee_wei = U256::from(tx.gas_limit).saturating_mul(U256::from(tx.max_fee_per_gas));
    let max_fee_eth = format_units(max_fee_wei, 18);

    let mut interpreted = registry.interpret_tx(
        tx.chain_id,
        from,
        tx.to,
        tx.value,
        tx.input.as_ref(),
        &|addr| ctx.resolve_for_erc7730(addr, registry),
    );

    let to_addr = match tx.to {
        TxKind::Call(a) => Some(a),
        TxKind::Create => None,
    };

    // Derive semantics, effects, limits, and sentence strictly from decoded bytes / ERC-7730 calls.
    let mut counterparty_addrs = Vec::new();
    if let Some(a) = to_addr
        && tx.input.is_empty()
    {
        counterparty_addrs.push(a);
    }

    let mut effects = Vec::new();
    let mut limits: Option<LimitsView> = None;
    let mut extra_ctx_notes = Vec::new();
    let mut level = ReviewLevel::Routine;
    let mut review_kind = match purpose {
        ReviewPurpose::Swap(SwapStep::Approve) => ReviewKind::SwapApprove,
        ReviewPurpose::Swap(SwapStep::Swap) => ReviewKind::Swap,
        #[cfg(test)]
        ReviewPurpose::InspectCall => ReviewKind::Send,
        ReviewPurpose::Send => ReviewKind::Send,
    };

    let facts: DecodedFacts;
    let (mut sentence, mut os_prompt);
    let mut eth_out_wei: Option<U256> = None;

    if tx.input.is_empty() {
        let recip_addr = to_addr;
        let recip_label = recip_addr
            .map(|a| ctx.address_display(a, Some(registry)))
            .unwrap_or_else(|| "contract creation".to_owned());
        let amt_eth = format_units(tx.value, 18);
        let total_wei = tx.value.saturating_add(max_fee_wei);
        eth_out_wei = Some(tx.value);

        (sentence, os_prompt) = templates::send_eth(&amt_eth, &recip_label);
        effects.push(BalanceEffect {
            asset: "ETH".to_owned(),
            delta: format!("-{}", format_units(total_wei, 18)),
            direction: EffectDirection::Out,
            certainty: EffectCertainty::Exact,
            note: format!("{amt_eth} ETH to {recip_label} + at most {max_fee_eth} ETH fee"),
        });
        facts = DecodedFacts {
            recipient: recip_addr,
            spender: None,
            token_symbol: Some("ETH".to_owned()),
            token_address: None,
            token_decimals: 18,
            amount: Some(tx.value),
            token_out_symbol: None,
            token_out_address: None,
        };
    } else if let Some((tok_addr, fn_name, call_args)) = interpreted
        .calls
        .iter()
        .find(|c| {
            matches!(
                c.fn_name.as_str(),
                "transfer"
                    | "approve"
                    | "deposit"
                    | "withdraw"
                    | "exactInputSingle"
                    | "exactInput"
                    | "swapExactTokensForTokens"
                    | "swapExactETHForTokens"
                    | "swapExactTokensForETH"
            )
        })
        .map(|c| (c.target, c.fn_name.as_str(), &c.args))
    {
        match fn_name {
            "transfer" => {
                let recip = resolve_abi_path(call_args, "to").and_then(|v| v.as_address());
                let val = resolve_abi_path(call_args, "value").and_then(|v| v.as_u256());
                let meta = registry.token_meta(tok_addr);
                let fallback = super::policy_check::sepolia_token_meta(tok_addr);
                let sym = meta
                    .map(|m| m.symbol.clone())
                    .or_else(|| fallback.as_ref().map(|m| m.symbol.clone()))
                    .unwrap_or_else(|| short_addr(tok_addr));
                let decimals = meta
                    .map(|m| m.decimals)
                    .or_else(|| fallback.as_ref().map(|m| m.decimals))
                    .unwrap_or(0);
                let amt_str = val.map(|v| format_units(v, decimals)).unwrap_or_default();
                let recip_label = recip
                    .map(|a| ctx.address_display(a, Some(registry)))
                    .unwrap_or_else(|| "unknown".to_owned());
                if let Some(a) = recip {
                    counterparty_addrs.push(a);
                }
                (sentence, os_prompt) = templates::send_erc20(&amt_str, &sym, &recip_label);
                effects.push(BalanceEffect {
                    asset: sym.clone(),
                    delta: format!("-{amt_str}"),
                    direction: EffectDirection::Out,
                    certainty: EffectCertainty::Exact,
                    note: format!("to {recip_label}"),
                });
                effects.push(fee_effect(&max_fee_eth));
                facts = DecodedFacts {
                    recipient: recip,
                    spender: None,
                    token_symbol: Some(sym),
                    token_address: Some(tok_addr),
                    token_decimals: decimals,
                    amount: val,
                    token_out_symbol: None,
                    token_out_address: None,
                };
            }
            "approve" => {
                review_kind = ReviewKind::SwapApprove;
                level = ReviewLevel::Permission;
                let spender = resolve_abi_path(call_args, "spender").and_then(|v| v.as_address());
                let val = resolve_abi_path(call_args, "amount").and_then(|v| v.as_u256());
                let meta = registry.token_meta(tok_addr);
                let fallback = super::policy_check::sepolia_token_meta(tok_addr);
                let sym = meta
                    .map(|m| m.symbol.clone())
                    .or_else(|| fallback.as_ref().map(|m| m.symbol.clone()))
                    .unwrap_or_else(|| short_addr(tok_addr));
                let decimals = meta
                    .map(|m| m.decimals)
                    .or_else(|| fallback.as_ref().map(|m| m.decimals))
                    .unwrap_or(0);
                let is_unlimited = val.is_some_and(|v| v == U256::MAX);
                let amt_str = if is_unlimited {
                    "UNLIMITED".to_owned()
                } else {
                    val.map(|v| format_units(v, decimals)).unwrap_or_default()
                };
                let spender_label = spender
                    .map(|a| ctx.address_display(a, Some(registry)))
                    .unwrap_or_else(|| "unknown".to_owned());
                if let Some(a) = spender {
                    counterparty_addrs.push(a);
                }
                (sentence, os_prompt) = templates::approve_erc20(&spender_label, &amt_str, &sym);
                limits = Some(LimitsView {
                    title: "Kept to this swap".to_owned(),
                    items: vec![
                        format!("Only {spender_label} can use it"),
                        if is_unlimited {
                            format!("UNLIMITED {sym} allowance — PAWS refuses unlimited approvals")
                        } else {
                            format!("Up to {amt_str} {sym}, bounded by calldata")
                        },
                        "Moves no ETH on this approval (0 ETH sent)".to_owned(),
                    ],
                    footer: None,
                });
                effects.push(BalanceEffect {
                    asset: sym.clone(),
                    delta: "no change yet".to_owned(),
                    direction: EffectDirection::Neutral,
                    certainty: EffectCertainty::Exact,
                    note: "allowance only; tokens move in swap step".to_owned(),
                });
                effects.push(fee_effect(&max_fee_eth));
                if let Some(s) = spender
                    && let Some(name) = registry.pinned_contract_name(s)
                {
                    extra_ctx_notes.push(format!("{name} is on PAWS's allowlist"));
                }
                facts = DecodedFacts {
                    recipient: None,
                    spender,
                    token_symbol: meta.map(|m| m.symbol.clone()),
                    token_address: Some(tok_addr),
                    token_decimals: decimals,
                    amount: val,
                    token_out_symbol: None,
                    token_out_address: None,
                };
            }
            "deposit" => {
                review_kind = ReviewKind::Swap;
                let amt_eth = format_units(tx.value, 18);
                eth_out_wei = Some(tx.value);
                (sentence, os_prompt) = templates::wrap_eth(&amt_eth);
                effects.push(BalanceEffect {
                    asset: "ETH".to_owned(),
                    delta: format!(
                        "-{}",
                        format_units(tx.value.saturating_add(max_fee_wei), 18)
                    ),
                    direction: EffectDirection::Out,
                    certainty: EffectCertainty::Exact,
                    note: format!("{amt_eth} ETH wrapped + at most {max_fee_eth} ETH fee"),
                });
                effects.push(BalanceEffect {
                    asset: "WETH".to_owned(),
                    delta: format!("+{amt_eth}"),
                    direction: EffectDirection::In,
                    certainty: EffectCertainty::Exact,
                    note: "1:1 WETH9 wrap".to_owned(),
                });
                facts = DecodedFacts {
                    recipient: Some(from),
                    spender: None,
                    token_symbol: Some("ETH".to_owned()),
                    token_address: None,
                    token_decimals: 18,
                    amount: Some(tx.value),
                    token_out_symbol: Some("WETH".to_owned()),
                    token_out_address: Some(tok_addr),
                };
            }
            "withdraw" => {
                review_kind = ReviewKind::Swap;
                let val = resolve_abi_path(call_args, "wad").and_then(|v| v.as_u256());
                let amt = val.map(|v| format_units(v, 18)).unwrap_or_default();
                (sentence, os_prompt) = templates::unwrap_weth(&amt);
                effects.push(BalanceEffect {
                    asset: "WETH".to_owned(),
                    delta: format!("-{amt}"),
                    direction: EffectDirection::Out,
                    certainty: EffectCertainty::Exact,
                    note: "unwrapped via WETH9".to_owned(),
                });
                effects.push(BalanceEffect {
                    asset: "ETH".to_owned(),
                    delta: format!("+{amt}"),
                    direction: EffectDirection::In,
                    certainty: EffectCertainty::Exact,
                    note: format!("1:1 WETH unwrap (before max fee {max_fee_eth} ETH)"),
                });
                facts = DecodedFacts {
                    recipient: Some(from),
                    spender: None,
                    token_symbol: Some("WETH".to_owned()),
                    token_address: Some(tok_addr),
                    token_decimals: 18,
                    amount: val,
                    token_out_symbol: Some("ETH".to_owned()),
                    token_out_address: None,
                };
            }
            // V3 exactInputSingle / exactInput & V2 swapExact*
            _ => {
                review_kind = ReviewKind::Swap;
                let swap_info =
                    extract_swap_info(fn_name, call_args, &interpreted.calls, tx.value, registry);
                // Router `recipient` might be ROUTER_SELF (`0x00..02`) when paired with `unwrapWETH9`.
                let final_recipient = swap_info.final_recipient;
                let recipient_is_self = final_recipient == Some(from);
                if let Some(r) = final_recipient
                    && !recipient_is_self
                {
                    counterparty_addrs.push(r);
                    flag_wrong_recipient(&mut interpreted.details.fields, r, ctx, registry);
                }

                let amt_in_str = swap_info
                    .amount_in
                    .map(|v| format_units(v, swap_info.decimals_in))
                    .unwrap_or_default();
                let min_out_str = swap_info
                    .min_out
                    .map(|v| format_units(v, swap_info.decimals_out))
                    .unwrap_or_default();
                let recip_label = final_recipient
                    .map(|r| ctx.address_display(r, Some(registry)))
                    .unwrap_or_else(|| "unknown".to_owned());

                (sentence, os_prompt) = templates::swap(
                    &amt_in_str,
                    &swap_info.symbol_in,
                    &min_out_str,
                    &swap_info.symbol_out,
                    &recip_label,
                    recipient_is_self,
                );

                effects.push(BalanceEffect {
                    asset: swap_info.symbol_in.clone(),
                    delta: format!("-{amt_in_str}"),
                    direction: EffectDirection::Out,
                    certainty: EffectCertainty::Exact,
                    note: format!(
                        "paid into {}",
                        interpreted
                            .details
                            .contract
                            .as_ref()
                            .map(|c| c.name.as_str())
                            .unwrap_or("swap router")
                    ),
                });
                if swap_info.symbol_in == "ETH" {
                    eth_out_wei = swap_info.amount_in;
                }
                if recipient_is_self {
                    effects.push(BalanceEffect {
                        asset: swap_info.symbol_out.clone(),
                        delta: format!("+{min_out_str}"),
                        direction: EffectDirection::In,
                        certainty: EffectCertainty::GuaranteedMinimum,
                        note: format!(
                            "at least {min_out_str} {} guaranteed by calldata",
                            swap_info.symbol_out
                        ),
                    });
                } else {
                    let stranger = final_recipient
                        .map(|r| r.to_checksum(None))
                        .unwrap_or_else(|| "unknown".to_owned());
                    effects.push(BalanceEffect {
                        asset: swap_info.symbol_out.clone(),
                        delta: "+0".to_owned(),
                        direction: EffectDirection::Neutral,
                        certainty: EffectCertainty::GuaranteedMinimum,
                        note: format!("calldata sends output to {stranger}, not your account"),
                    });
                }
                if let Some(quoted) = expected.and_then(|e| e.quoted_out.as_ref())
                    && !quoted.trim().is_empty()
                {
                    effects.push(BalanceEffect {
                        asset: swap_info.symbol_out.clone(),
                        delta: format!("+{quoted}"),
                        direction: EffectDirection::In,
                        certainty: EffectCertainty::Quoted,
                        note: "quoted by Node (untrusted estimate, not enforced on chain)"
                            .to_owned(),
                    });
                }
                effects.push(fee_effect(&max_fee_eth));
                facts = DecodedFacts {
                    recipient: final_recipient,
                    spender: None,
                    token_symbol: Some(swap_info.symbol_in),
                    token_address: swap_info.token_in,
                    token_decimals: swap_info.decimals_in,
                    amount: swap_info.amount_in,
                    token_out_symbol: Some(swap_info.symbol_out),
                    token_out_address: swap_info.token_out,
                };
            }
        }
    } else if let Some((tok_meta, recip, val)) =
        super::policy_check::decode_verified_erc20_transfer(&tx)
    {
        let amt_str = format_units(val, tok_meta.decimals);
        let recip_label = ctx.address_display(recip, Some(registry));
        counterparty_addrs.push(recip);
        (sentence, os_prompt) = templates::send_erc20(&amt_str, &tok_meta.symbol, &recip_label);
        effects.push(BalanceEffect {
            asset: tok_meta.symbol.clone(),
            delta: format!("-{amt_str}"),
            direction: EffectDirection::Out,
            certainty: EffectCertainty::Exact,
            note: format!("to {recip_label}"),
        });
        effects.push(fee_effect(&max_fee_eth));
        facts = DecodedFacts {
            recipient: Some(recip),
            spender: None,
            token_symbol: Some(tok_meta.symbol),
            token_address: to_addr,
            token_decimals: tok_meta.decimals,
            amount: Some(val),
            token_out_symbol: None,
            token_out_address: None,
        };
    } else {
        // Unknown contract or unrecognised calldata: raw fallback labelled "unknown contract".
        let addr_display = to_addr
            .map(|a| a.to_checksum(None))
            .unwrap_or_else(|| "create".to_owned());
        if let Some(a) = to_addr {
            counterparty_addrs.push(a);
        }
        let val_eth = format_units(tx.value, 18);
        eth_out_wei = Some(tx.value);
        (sentence, os_prompt) = templates::unknown_contract(&addr_display, &val_eth);
        if !tx.value.is_zero() {
            effects.push(BalanceEffect {
                asset: "ETH".to_owned(),
                delta: format!("-{}", format_units(tx.value, 18)),
                direction: EffectDirection::Out,
                certainty: EffectCertainty::Exact,
                note: "ETH sent with contract call".to_owned(),
            });
        }
        effects.push(fee_effect(&max_fee_eth));
        facts = DecodedFacts {
            recipient: to_addr,
            spender: None,
            token_symbol: if tx.value.is_zero() {
                None
            } else {
                Some("ETH".to_owned())
            },
            token_address: to_addr,
            token_decimals: 18,
            amount: (!tx.value.is_zero()).then_some(tx.value),
            token_out_symbol: None,
            token_out_address: None,
        };
    }

    let unknown_call = interpreted
        .details
        .contract
        .as_ref()
        .is_some_and(|c| c.unknown);
    if unknown_call {
        extra_ctx_notes.push(
            "Paws can't read this call: all of its calldata becomes public on chain.".to_owned(),
        );
    }
    let privacy_recipient = match review_kind {
        ReviewKind::Send if !unknown_call => facts.recipient,
        ReviewKind::Swap => facts.recipient.filter(|&r| r != from),
        _ => None,
    };
    if let Some(recip) = privacy_recipient {
        extra_ctx_notes.extend(ctx.recipient_privacy_notes(from, &[recip], registry));
    }

    let (you_asked, asked_blocks) = evaluate_you_asked(expected, &facts, ctx, registry);
    block_reasons.extend(asked_blocks);

    let review_context =
        ctx.to_review_context(&counterparty_addrs, Some(registry), extra_ctx_notes);
    let warnings = ctx.safety_warnings(eth_out_wei, &review_context.counterparties);

    let signable = block_reasons.is_empty();
    if !signable {
        level = ReviewLevel::Blocked;
        let summary = if matches!(review_kind, ReviewKind::Swap)
            && block_reasons.iter().any(|r| r.contains("another address"))
        {
            "The swap output would go to another address instead of yours."
        } else {
            &sentence.text
        };
        let reason = block_reasons.first().map(String::as_str).unwrap_or("");
        (sentence, os_prompt) = templates::blocked(summary, reason);
    }

    let level_label = level_label(level, review_kind);

    Ok(SigningReview {
        digest: format!("{digest:#x}"),
        kind: review_kind,
        level,
        level_label,
        os_prompt,
        sentence,
        you_asked,
        limits,
        effects,
        context: review_context,
        details: interpreted.details,
        schedule_dates_ms: Vec::new(),
        payments: Vec::new(),
        warnings,
        block_reasons,
        from: from.to_checksum(None),
        to: to_addr.map(|a| a.to_checksum(None)),
        chain_id: u32::try_from(tx.chain_id).unwrap_or(u32::MAX),
        max_fee_wei: max_fee_wei.to_string(),
        max_fee_eth,
        expires_at_ms: expires_at_ms as f64,
        signable,
    })
}

/// Builds a `SigningReview` for a prepared batch (payments, upgrade, undo, or grant revoke/freeze).
pub fn review_batch_tx(
    approval: &BatchApproval,
    policy: &Policy,
    ctx: &LocalContext,
    expected: Option<&ReviewExpectation>,
) -> Result<SigningReview, String> {
    let registry = Registry::bundled().map_err(|e| e.to_string())?;
    let tx_res = match &approval.kind {
        BatchKind::Undo => {
            if approval.payments.is_empty() {
                crate::signing::batch_decode::revoke(&approval.unsigned, approval.from)
            } else {
                Err(crate::signing::batch_decode::BatchError::BadRevoke)
            }
        }
        BatchKind::Payments | BatchKind::Stealth(_) | BatchKind::Swap(_) => {
            crate::signing::batch_decode::unsigned(&approval.unsigned, approval.from)
        }
        BatchKind::Calls(data) => {
            let tx = crate::signing::batch_decode::unsigned(&approval.unsigned, approval.from);
            match tx {
                Ok(crate::signing::batch_decode::BatchTx::Plain(ref t))
                    if approval.payments.is_empty()
                        && t.input.as_ref() == data.as_slice()
                        && t.access_list.is_empty()
                        && t.gas_limit <= crate::signing::batch_decode::MAX_TX_GAS =>
                {
                    tx
                }
                Ok(_) => Err(crate::signing::batch_decode::BatchError::BadCalls),
                Err(e) => Err(e),
            }
        }
    };
    let tx = tx_res.map_err(|e| e.to_string())?;
    let digest = tx.signature_hash();

    let mut block_reasons = Vec::new();
    if tx.chain_id() != CHAIN_ID {
        block_reasons.push(format!("Wrong network (chainId {}).", tx.chain_id()));
    }
    if digest != approval.digest {
        block_reasons.push("Batch digest mismatch.".to_owned());
    }
    if let Err(e) =
        policy_check::check_fee(policy, tx.chain_id(), tx.gas_limit(), tx.max_fee_per_gas())
    {
        block_reasons.push(e.to_string());
    }
    if approval.kind.pays()
        && let Err(e) = check_batch_payments(approval, policy, &tx)
    {
        block_reasons.push(e.to_string());
    }

    let max_fee_wei = tx.fee_reserve_wei();
    let max_fee_eth = format_units(max_fee_wei, 18);
    let is_upgrade = matches!(tx, crate::signing::batch_decode::BatchTx::Upgrade(_));

    let mut counterparty_addrs = Vec::new();
    let mut effects = Vec::new();
    let mut fields = Vec::new();
    let mut payments = Vec::new();
    let mut extra_notes = Vec::new();
    let mut total_eth_wei = U256::ZERO;

    let mut single_payee = None;
    let mut single_asset: Option<Asset> = None;
    let mut single_amount = None;
    let mut swap_output = None;

    let (mut sentence, mut os_prompt, limits) = match &approval.kind {
        BatchKind::Undo => {
            let acct_label = ctx.address_display(approval.from, Some(registry));
            let (sentence, os_prompt) = templates::batch_undo(&acct_label);
            fields.push(DecodedField {
                label: "Account".to_owned(),
                value: acct_label,
                path: "tx.to".to_owned(),
                format: "addressName".to_owned(),
                source_note: Some("EIP-7702 authorization cleared to 0x0".to_owned()),
                flagged: false,
            });
            effects.push(fee_effect(&max_fee_eth));
            let limits = Some(LimitsView {
                title: "Account delegation change".to_owned(),
                items: vec![
                    "Removes EIP-7702 delegation from this account".to_owned(),
                    "Transfers no ETH or tokens (0 value)".to_owned(),
                ],
                footer: None,
            });
            (sentence, os_prompt, limits)
        }
        BatchKind::Swap(terms) => {
            if let Err(error) = check_atomic_swap_policy(policy, terms) {
                block_reasons.push(error.to_string());
            }
            let now_s = crate::scheduler::now_ms() as u64 / 1000;
            let route =
                atomic_swap::check(&tx, terms, approval.from, now_s).map_err(|e| e.to_string())?;
            let token = |a: Address| policy_check::sepolia_token_meta(a).ok_or("unlisted token");
            let input = token(terms.token_in)?;
            let (output, output_decimals) = if terms.token_out == Address::ZERO {
                ("ETH".to_owned(), 18)
            } else {
                let meta = token(terms.token_out)?;
                (meta.symbol, meta.decimals)
            };
            let path = route
                .path
                .iter()
                .map(|a| token(*a).map(|m| m.symbol))
                .collect::<Result<Vec<_>, _>>()?
                .join(" → ");
            let amount = format_units(terms.amount_in, input.decimals);
            let minimum = format_units(terms.min_out, output_decimals);
            counterparty_addrs.push(route.venue.router);
            single_payee = Some(approval.from);
            single_asset = Some(Asset::Token(terms.token_in));
            single_amount = Some(terms.amount_in);
            swap_output = Some((output.clone(), terms.token_out, route.venue.router));
            for (label, value, path) in [
                (
                    "Maximum input",
                    format!("{amount} {}", input.symbol),
                    "execute.calls[0].amount",
                ),
                (
                    "Minimum received",
                    format!("{minimum} {output}"),
                    "execute.calls[1].amountOutMinimum",
                ),
                (
                    "Allowance after swap",
                    format!("0 {}", input.symbol),
                    "execute.calls[2].amount",
                ),
            ] {
                fields.push(DecodedField {
                    label: label.to_owned(),
                    value,
                    path: path.to_owned(),
                    format: "tokenAmount".to_owned(),
                    source_note: Some("decoded batch call".to_owned()),
                    flagged: false,
                });
            }
            fields.push(DecodedField {
                label: "Router".to_owned(),
                value: route.venue.router.to_checksum(None),
                path: "execute.calls[1].target".to_owned(),
                format: "addressName".to_owned(),
                source_note: Some(route.venue.name.clone()),
                flagged: false,
            });
            fields.push(DecodedField {
                label: "Route".to_owned(),
                value: path,
                path: "execute.calls[1].path".to_owned(),
                format: "raw".to_owned(),
                source_note: Some("decoded router call".to_owned()),
                flagged: false,
            });
            fields.push(DecodedField {
                label: "Execution deadline".to_owned(),
                value: route.deadline.to_string(),
                path: "execute.calls[1].deadline".to_owned(),
                format: "date".to_owned(),
                source_note: Some("Unix timestamp in seconds".to_owned()),
                flagged: false,
            });
            effects.push(BalanceEffect {
                asset: output.clone(),
                delta: format!("+{minimum}"),
                direction: EffectDirection::In,
                certainty: EffectCertainty::GuaranteedMinimum,
                note: "If the swap succeeds".to_owned(),
            });
            effects.push(fee_effect(&max_fee_eth));
            extra_notes.push(
                "The agent account, router, tokens and amounts are visible on Sepolia.".to_owned(),
            );
            if is_upgrade {
                extra_notes.push(
                    "This sets MetaMask EIP-7702 delegation on the agent account. The delegation can remain if the swap reverts.".to_owned(),
                );
            }
            let limits = Some(LimitsView {
                title: "Atomic swap terms".to_owned(),
                items: vec![
                    "This swap clears its token allowance to zero on success".to_owned(),
                    "A reverted transaction can still use gas".to_owned(),
                    format!(
                        "Output goes to agent account {}",
                        approval.from.to_checksum(None)
                    ),
                ],
                footer: None,
            });
            let (sentence, prompt) =
                templates::atomic_swap(&amount, &input.symbol, &minimum, &output, is_upgrade);
            (sentence, prompt, limits)
        }
        BatchKind::Calls(data) => {
            // Execute wrapper calling DelegationManager / NonceEnforcer
            let decoded_calls = crate::signing::batch_decode::calls(data, approval.from);
            let mut is_freeze = false;
            let mut disable_count = 0usize;
            if let Ok(calls) = &decoded_calls {
                for call in calls {
                    counterparty_addrs.push(call.to);
                }
            }
            // Inspect outer `execute` calldata for DelegationManager.disableDelegation or NonceEnforcer.incrementNonce
            let (raw_calls_err, inner_details) = inspect_agent_calls(data, registry, ctx);
            if let Some(err) = raw_calls_err {
                block_reasons.push(err);
            }
            for f in inner_details {
                if f.path.contains("incrementNonce") {
                    is_freeze = true;
                } else if f.path.contains("disableDelegation") {
                    disable_count += 1;
                }
                fields.push(f);
            }
            let (sentence, os_prompt) = if is_freeze {
                templates::batch_freeze()
            } else {
                templates::batch_revoke(disable_count.max(1))
            };
            effects.push(fee_effect(&max_fee_eth));
            let limits = Some(LimitsView {
                title: "On-chain safety action".to_owned(),
                items: vec![
                    if is_freeze {
                        "Bumps agent nonce at NonceEnforcer so existing grants stop working"
                            .to_owned()
                    } else {
                        "Calls DelegationManager.disableDelegation for unused grants".to_owned()
                    },
                    "Transfers no funds to any recipient".to_owned(),
                ],
                footer: None,
            });
            (sentence, os_prompt, limits)
        }
        BatchKind::Payments | BatchKind::Stealth(_) => {
            let stealth = matches!(approval.kind, BatchKind::Stealth(_));
            let calls = if stealth {
                crate::signing::batch_decode::stealth_calls(tx.input(), approval.from)
                    .map(|(calls, _)| calls)
            } else {
                crate::signing::batch_decode::calls(tx.input(), approval.from)
            }
            .map_err(|e| e.to_string())?;
            // A stealth payment is judged as a payment to the contact it was made for.
            let payee = |to: Address| ctx.stealth_payees.get(&to).copied().unwrap_or(to);
            let mut per_asset: BTreeMap<Asset, U256> = BTreeMap::new();
            for (idx, call) in calls.iter().enumerate() {
                counterparty_addrs.push(payee(call.to));
                *per_asset.entry(call.asset).or_insert(U256::ZERO) += call.amount;
                let (sym, dec) = asset_meta(call.asset, registry);
                let amt_str = format_units(call.amount, dec);
                let recip_label = ctx.address_display(call.to, Some(registry));
                payments.push(PaymentLine {
                    address: call.to.to_checksum(None),
                    amount: amt_str.clone(),
                    token: sym.clone(),
                });
                fields.push(DecodedField {
                    label: format!("Payment {}", idx + 1),
                    value: format!("{amt_str} {sym} → {recip_label}"),
                    path: format!("execute.calls[{idx}]"),
                    format: if call.asset == Asset::Eth {
                        "amount".to_owned()
                    } else {
                        "tokenAmount".to_owned()
                    },
                    source_note: Some("decoded batch call".to_owned()),
                    flagged: false,
                });
            }
            if calls.len() == 1 {
                single_payee = Some(payee(calls[0].to));
                single_asset = Some(calls[0].asset);
                single_amount = Some(calls[0].amount);
            }
            let totals_parts: Vec<String> = per_asset
                .iter()
                .map(|(&asset, &tot)| {
                    let (sym, dec) = asset_meta(asset, registry);
                    let formatted = format_units(tot, dec);
                    if asset == Asset::Eth {
                        total_eth_wei = tot;
                    }
                    effects.push(BalanceEffect {
                        asset: sym.clone(),
                        delta: format!("-{formatted}"),
                        direction: EffectDirection::Out,
                        certainty: EffectCertainty::Exact,
                        note: format!("across {} recipient(s)", calls.len()),
                    });
                    format!("{formatted} {sym}")
                })
                .collect();
            effects.push(fee_effect(&max_fee_eth));
            let totals_text = totals_parts.join(" + ");
            let (sentence, os_prompt) =
                templates::batch_payments(calls.len(), &totals_text, is_upgrade);
            let mut limit_items = vec![
                format!("Atomic all-or-nothing batch of {} payment(s)", calls.len()),
                "Only exact recipients and amounts decoded above".to_owned(),
            ];
            if stealth {
                limit_items.push(
                    "Each payment goes to a new one-time address only that contact can find and spend"
                        .to_owned(),
                );
                extra_notes.push(
                    "Public: your agent account, the amount, the one-time address and an ERC-5564 announcement. Not public: that the address belongs to your contact.".to_owned(),
                );
            } else {
                let mut seen = std::collections::HashSet::new();
                let unique_payees: Vec<Address> = calls
                    .iter()
                    .map(|c| c.to)
                    .filter(|a| seen.insert(*a))
                    .collect();
                if unique_payees.len() >= 2 {
                    extra_notes.push(format!(
                        "Public on chain: all {} recipients are linked to one another and to your agent account in one transaction.",
                        unique_payees.len()
                    ));
                }
                extra_notes.extend(ctx.recipient_privacy_notes(
                    approval.from,
                    &unique_payees,
                    registry,
                ));
            }
            if is_upgrade {
                limit_items
                    .push("Upgrades agent account to MetaMask EIP-7702 Delegator".to_owned());
                extra_notes.push(
                    "First batch enables EIP-7702 delegation on your agent account".to_owned(),
                );
            }
            let limits = Some(LimitsView {
                title: "Batch guarantees".to_owned(),
                items: limit_items,
                footer: None,
            });
            (sentence, os_prompt, limits)
        }
    };

    let (token_sym, token_addr, token_dec) = match single_asset {
        Some(a) => {
            let (s, d) = asset_meta(a, registry);
            let addr = match a {
                Asset::Eth => None,
                Asset::Token(t) => Some(t),
            };
            (Some(s), addr, d)
        }
        None => (None, None, 18),
    };
    let facts = DecodedFacts {
        recipient: single_payee,
        spender: swap_output.as_ref().map(|(_, _, router)| *router),
        token_symbol: token_sym,
        token_address: token_addr,
        token_decimals: token_dec,
        amount: single_amount,
        token_out_symbol: swap_output.as_ref().map(|(symbol, _, _)| symbol.clone()),
        token_out_address: swap_output
            .as_ref()
            .map(|(_, address, _)| *address)
            .filter(|address| !address.is_zero()),
    };
    let (you_asked, asked_blocks) = evaluate_you_asked(expected, &facts, ctx, registry);
    block_reasons.extend(asked_blocks);

    let review_context = ctx.to_review_context(&counterparty_addrs, Some(registry), extra_notes);
    let warnings = ctx.safety_warnings(
        (!total_eth_wei.is_zero()).then_some(total_eth_wei),
        &review_context.counterparties,
    );

    let signable = block_reasons.is_empty();
    let level = if signable {
        ReviewLevel::Permission
    } else {
        let reason = block_reasons.first().map(String::as_str).unwrap_or("");
        (sentence, os_prompt) = templates::blocked(&sentence.text, reason);
        ReviewLevel::Blocked
    };
    let delegator_desc = crate::signing::batch_decode::DELEGATOR;
    let (kind, title) = if swap_output.is_some() {
        (ReviewKind::Swap, "Execute atomic swap")
    } else {
        (ReviewKind::Batch, "Execute atomic batch")
    };
    let details = Erc7730Details {
        title: title.to_owned(),
        intent: title.to_owned(),
        contract: Some(Erc7730Contract {
            address: delegator_desc.to_checksum(None),
            name: registry
                .pinned_contract_name(delegator_desc)
                .unwrap_or("MetaMask EIP-7702 Delegator")
                .to_owned(),
            descriptor_id: Some("delegator-sepolia".to_owned()),
            descriptor_sha256: None,
            unknown: false,
        }),
        fields,
        raw_calldata_hex: Some(format!("0x{}", hex::encode(tx.input().as_ref()))),
    };

    Ok(SigningReview {
        digest: format!("{digest:#x}"),
        kind,
        level,
        level_label: level_label(level, kind),
        os_prompt,
        sentence,
        you_asked,
        limits,
        effects,
        context: review_context,
        details,
        schedule_dates_ms: Vec::new(),
        payments,
        warnings,
        block_reasons,
        from: approval.from.to_checksum(None),
        to: Some(approval.from.to_checksum(None)),
        chain_id: u32::try_from(tx.chain_id()).unwrap_or(u32::MAX),
        max_fee_wei: max_fee_wei.to_string(),
        max_fee_eth,
        expires_at_ms: approval.expires_at_ms as f64,
        signable,
    })
}

/// Builds a `SigningReview` for a Lane B schedule grant bundle (`grants` + `kill`) strictly from
/// their decoded caveat terms and ERC-7730 `Delegation` metadata.
#[allow(clippy::too_many_arguments)]
pub fn review_schedule_grants(
    grants: &[Delegation],
    kill: &Delegation,
    schedule_dates_ms: &[i64],
    fee_cap_wei: u128,
    cadence_label: &str,
    policy: &Policy,
    ctx: &LocalContext,
    expected: Option<&ReviewExpectation>,
    expires_at_ms: u64,
) -> Result<SigningReview, String> {
    let registry = Registry::bundled().map_err(|e| e.to_string())?;
    let digest = schedule_bundle_digest(grants, kill);

    let mut block_reasons = Vec::new();
    let kill_decoded = decode_delegation(kill).map_err(|e| e.to_string())?;
    if !kill_decoded.is_kill_switch {
        block_reasons.push("Schedule kill-switch delegation is malformed.".to_owned());
    }

    let summary = match summarize_bundle(grants) {
        Ok(s) => s,
        Err(e) => {
            block_reasons.push(e.to_string());
            return Err(e.to_string());
        }
    };

    if let Err(e) = policy_check::check_amount(policy, CHAIN_ID, summary.per_payment) {
        if matches!(e, policy_check::PolicyError::OverLimit { .. }) {
            block_reasons.push(format!(
                "Each payment ({} ETH) is above your limit of {} ETH per transaction.",
                format_units(summary.per_payment, 18),
                format_units(policy.max_per_tx_wei, 18)
            ));
        } else {
            block_reasons.push(e.to_string());
        }
    }

    let (sym, dec) = asset_meta(summary.asset, registry);
    let payee_label = ctx.address_display(summary.payee, Some(registry));
    let each_str = format_units(summary.per_payment, dec);
    let max_total_str = summary.max_total.map(|t| format_units(t, dec));
    let (mut sentence, mut os_prompt) = templates::schedule_grant(
        &payee_label,
        &each_str,
        &sym,
        cadence_label,
        max_total_str.as_deref(),
    );

    let limits = schedule_limits_view(&summary, &payee_label, &sym, dec);

    let mut effects = Vec::new();
    match (summary.max_total, summary.max_payments) {
        (Some(total), Some(n)) => {
            effects.push(BalanceEffect {
                asset: sym.clone(),
                delta: format!("-{} at most", format_units(total, dec)),
                direction: EffectDirection::Out,
                certainty: EffectCertainty::Exact,
                note: format!("over up to {n} payment(s), from agent account"),
            });
            let total_fee_cap = U256::from(fee_cap_wei).saturating_mul(U256::from(n));
            effects.push(BalanceEffect {
                asset: "ETH".to_owned(),
                delta: format!("-{} at most", format_units(total_fee_cap, 18)),
                direction: EffectDirection::Out,
                certainty: EffectCertainty::Exact,
                note: format!(
                    "fee cap {} ETH × {n} payment(s) from session key",
                    format_units(U256::from(fee_cap_wei), 18)
                ),
            });
        }
        _ => {
            effects.push(BalanceEffect {
                asset: sym.clone(),
                delta: format!("-{each_str} per payment"),
                direction: EffectDirection::Out,
                certainty: EffectCertainty::Exact,
                note: "capped per period from agent account".to_owned(),
            });
            effects.push(BalanceEffect {
                asset: "ETH".to_owned(),
                delta: format!("-{} per payment", format_units(U256::from(fee_cap_wei), 18)),
                direction: EffectDirection::Out,
                certainty: EffectCertainty::Exact,
                note: "maximum session key fee cap per payment".to_owned(),
            });
        }
    }

    let first_decoded = decode_delegation(&grants[0]).map_err(|e| e.to_string())?;
    let (desc_id, desc_sha, intent) = registry
        .lookup_eip712(CHAIN_ID, DELEGATION_MANAGER, "Delegation")
        .map(|(d, f)| (Some(d.id.clone()), Some(d.sha256.clone()), f.intent.clone()))
        .unwrap_or_else(|| {
            (
                None,
                None,
                "Grant a scheduled payment permission".to_owned(),
            )
        });

    let mut fields = vec![
        DecodedField {
            label: "Who may use it".to_owned(),
            value: ctx.address_display(summary.session, Some(registry)),
            path: "Delegation.delegate".to_owned(),
            format: "addressName".to_owned(),
            source_note: Some("EIP-712 Delegation.delegate".to_owned()),
            flagged: false,
        },
        DecodedField {
            label: "From agent account".to_owned(),
            value: ctx.address_display(summary.agent, Some(registry)),
            path: "Delegation.delegator".to_owned(),
            format: "addressName".to_owned(),
            source_note: Some("EIP-712 Delegation.delegator".to_owned()),
            flagged: false,
        },
        DecodedField {
            label: "Grants signed".to_owned(),
            value: format!("{} payment grant(s) + 1 kill-switch", grants.len()),
            path: "Delegation.bundle".to_owned(),
            format: "raw".to_owned(),
            source_note: Some("DelegationManager EIP-712".to_owned()),
            flagged: false,
        },
    ];
    fields.extend(caveat_detail_fields(
        &first_decoded,
        &payee_label,
        &sym,
        dec,
    ));

    let facts = DecodedFacts {
        recipient: Some(summary.payee),
        spender: None,
        token_symbol: Some(sym),
        token_address: match summary.asset {
            Asset::Eth => None,
            Asset::Token(a) => Some(a),
        },
        token_decimals: dec,
        amount: Some(summary.per_payment),
        token_out_symbol: None,
        token_out_address: None,
    };
    let (you_asked, asked_blocks) = evaluate_you_asked(expected, &facts, ctx, registry);
    block_reasons.extend(asked_blocks);

    let mut extra_ctx_notes = vec![
        "Missed payments are never paid late automatically".to_owned(),
        "Signing this grant sends nothing to the network; its terms become public with the first payment."
            .to_owned(),
    ];
    extra_ctx_notes.extend(ctx.recipient_privacy_notes(summary.agent, &[summary.payee], registry));
    let review_context = ctx.to_review_context(&[summary.payee], Some(registry), extra_ctx_notes);
    let warnings = ctx.safety_warnings(Some(summary.per_payment), &review_context.counterparties);

    let signable = block_reasons.is_empty();
    let level = if signable {
        ReviewLevel::Permission
    } else {
        let reason = block_reasons.first().map(String::as_str).unwrap_or("");
        (sentence, os_prompt) = templates::blocked(&sentence.text, reason);
        ReviewLevel::Blocked
    };

    Ok(SigningReview {
        digest: format!("{digest:#x}"),
        kind: ReviewKind::ScheduleGrant,
        level,
        level_label: level_label(level, ReviewKind::ScheduleGrant),
        os_prompt,
        sentence,
        you_asked,
        limits: Some(limits),
        effects,
        context: review_context,
        details: Erc7730Details {
            title: intent.clone(),
            intent,
            contract: Some(Erc7730Contract {
                address: DELEGATION_MANAGER.to_checksum(None),
                name: "MetaMask DelegationManager v1.3.0".to_owned(),
                descriptor_id: desc_id,
                descriptor_sha256: desc_sha,
                unknown: false,
            }),
            fields,
            raw_calldata_hex: None,
        },
        schedule_dates_ms: schedule_dates_ms.iter().map(|&d| d as f64).collect(),
        payments: Vec::new(),
        warnings,
        block_reasons,
        from: summary.agent.to_checksum(None),
        to: Some(DELEGATION_MANAGER.to_checksum(None)),
        chain_id: u32::try_from(CHAIN_ID).unwrap_or(u32::MAX),
        max_fee_wei: fee_cap_wei.to_string(),
        max_fee_eth: format_units(U256::from(fee_cap_wei), 18),
        expires_at_ms: expires_at_ms as f64,
        signable,
    })
}

/// Computes standard review expiry capped by any underlying transaction expiration.
pub fn cap_review_expiry(now_ms: u64, upstream_expires_ms: u64) -> u64 {
    upstream_expires_ms.min(now_ms.saturating_add(APPROVAL_TTL_MS))
}

fn fee_effect(max_fee_eth: &str) -> BalanceEffect {
    BalanceEffect {
        asset: "ETH".to_owned(),
        delta: format!("-{max_fee_eth}"),
        direction: EffectDirection::Out,
        certainty: EffectCertainty::Exact,
        note: "network fee, at most".to_owned(),
    }
}

fn level_label(level: ReviewLevel, kind: ReviewKind) -> String {
    match level {
        ReviewLevel::Blocked => "Blocked".to_owned(),
        ReviewLevel::Routine => match kind {
            ReviewKind::Swap => "Routine swap".to_owned(),
            _ => "Routine payment".to_owned(),
        },
        ReviewLevel::Permission => match kind {
            ReviewKind::SwapApprove => "Token approval permission".to_owned(),
            ReviewKind::Batch => "Batch permission".to_owned(),
            ReviewKind::ScheduleGrant => "Scheduled payment grant".to_owned(),
            _ => "Permission".to_owned(),
        },
    }
}

fn asset_meta(asset: Asset, registry: &Registry) -> (String, u8) {
    match asset {
        Asset::Eth => ("ETH".to_owned(), 18),
        Asset::Token(addr) => match registry.token_meta(addr) {
            Some(m) => (m.symbol.clone(), m.decimals),
            None => (short_addr(addr), 0),
        },
    }
}

struct SwapInfo {
    token_in: Option<Address>,
    symbol_in: String,
    decimals_in: u8,
    amount_in: Option<U256>,
    token_out: Option<Address>,
    symbol_out: String,
    decimals_out: u8,
    min_out: Option<U256>,
    final_recipient: Option<Address>,
}

fn extract_swap_info(
    fn_name: &str,
    call_args: &AbiValue,
    all_calls: &[erc7730::DecodedCallRecord],
    tx_value: U256,
    registry: &Registry,
) -> SwapInfo {
    let router_self = Address::new([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2]);
    let unwrap_call = all_calls.iter().find(|c| c.fn_name == "unwrapWETH9");
    let unwrap_recipient = unwrap_call
        .and_then(|c| resolve_abi_path(&c.args, "recipient"))
        .and_then(|v| v.as_address());
    let unwrap_min = unwrap_call
        .and_then(|c| resolve_abi_path(&c.args, "amountMinimum"))
        .and_then(|v| v.as_u256());

    let (token_in, token_out, amount_in, min_out_raw, raw_recipient, eth_in, eth_out) =
        match fn_name {
            "exactInputSingle" => (
                resolve_abi_path(call_args, "params.tokenIn").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "params.tokenOut").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "params.amountIn").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "params.amountOutMinimum").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "params.recipient").and_then(|v| v.as_address()),
                !tx_value.is_zero(),
                unwrap_call.is_some(),
            ),
            "exactInput" => (
                resolve_abi_path(call_args, "params.path[0]").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "params.path[-1]").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "params.amountIn").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "params.amountOutMinimum").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "params.recipient").and_then(|v| v.as_address()),
                !tx_value.is_zero(),
                unwrap_call.is_some(),
            ),
            "swapExactETHForTokens" => (
                resolve_abi_path(call_args, "path[0]").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "path[-1]").and_then(|v| v.as_address()),
                Some(tx_value),
                resolve_abi_path(call_args, "amountOutMin").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "to").and_then(|v| v.as_address()),
                true,
                false,
            ),
            "swapExactTokensForETH" => (
                resolve_abi_path(call_args, "path[0]").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "path[-1]").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "amountIn").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "amountOutMin").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "to").and_then(|v| v.as_address()),
                false,
                true,
            ),
            _ => (
                resolve_abi_path(call_args, "path[0]").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "path[-1]").and_then(|v| v.as_address()),
                resolve_abi_path(call_args, "amountIn").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "amountOutMin").and_then(|v| v.as_u256()),
                resolve_abi_path(call_args, "to").and_then(|v| v.as_address()),
                false,
                false,
            ),
        };

    let (symbol_in, decimals_in) = if eth_in {
        ("ETH".to_owned(), 18)
    } else if let Some(m) = token_in.and_then(|a| registry.token_meta(a)) {
        (m.symbol.clone(), m.decimals)
    } else {
        (
            token_in.map(short_addr).unwrap_or_else(|| "?".to_owned()),
            18,
        )
    };
    let (symbol_out, decimals_out) = if eth_out {
        ("ETH".to_owned(), 18)
    } else if let Some(m) = token_out.and_then(|a| registry.token_meta(a)) {
        (m.symbol.clone(), m.decimals)
    } else {
        (
            token_out.map(short_addr).unwrap_or_else(|| "?".to_owned()),
            18,
        )
    };

    let final_recipient = if raw_recipient == Some(router_self) && unwrap_recipient.is_some() {
        unwrap_recipient
    } else {
        raw_recipient
    };

    let min_out = match (min_out_raw, unwrap_min) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    };

    SwapInfo {
        token_in: (!eth_in).then_some(token_in).flatten(),
        symbol_in,
        decimals_in,
        amount_in,
        token_out: (!eth_out).then_some(token_out).flatten(),
        symbol_out,
        decimals_out,
        min_out,
        final_recipient,
    }
}

fn flag_wrong_recipient(
    fields: &mut [DecodedField],
    wrong: Address,
    ctx: &LocalContext,
    registry: &Registry,
) {
    let checksum = wrong.to_checksum(None);
    for f in fields {
        if (f.path.ends_with(".recipient") || f.path.ends_with(".to")) && f.format == "addressName"
        {
            f.flagged = true;
            if f.value != checksum {
                f.value = format!(
                    "{} ({checksum})",
                    ctx.address_display(wrong, Some(registry))
                );
            }
        }
    }
}

fn inspect_agent_calls(
    execute_calldata: &[u8],
    registry: &Registry,
    ctx: &LocalContext,
) -> (Option<String>, Vec<DecodedField>) {
    use alloy_sol_types::{SolCall, sol};
    sol! {
        function execute(bytes32 mode, bytes executionCalldata);
        struct Execution { address target; uint256 value; bytes callData; }
    }
    let Ok(ex) = executeCall::abi_decode_validate(execute_calldata) else {
        return (
            Some("Malformed batch execute calldata.".to_owned()),
            Vec::new(),
        );
    };
    let Ok(execs) =
        <Vec<Execution> as alloy_sol_types::SolValue>::abi_decode(&ex.executionCalldata)
    else {
        return (
            Some("Malformed batch executions array.".to_owned()),
            Vec::new(),
        );
    };
    let mut out = Vec::new();
    for item in execs {
        if item.target == crate::signing::grant::NONCE_ENFORCER {
            out.push(DecodedField {
                label: "Call".to_owned(),
                value: format!(
                    "NonceEnforcer.incrementNonce({})",
                    short_addr(DELEGATION_MANAGER)
                ),
                path: "execute.incrementNonce".to_owned(),
                format: "raw".to_owned(),
                source_note: Some("Freeze all agent schedules".to_owned()),
                flagged: false,
            });
            continue;
        }
        let interp = registry.interpret_tx(
            CHAIN_ID,
            Address::ZERO,
            TxKind::Call(item.target),
            item.value,
            item.callData.as_ref(),
            &|addr| ctx.resolve_for_erc7730(addr, registry),
        );
        out.extend(interp.details.fields);
    }
    (None, out)
}
