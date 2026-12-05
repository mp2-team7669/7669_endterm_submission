// @pipeline sign
//! Inverse decoder for the pinned MetaMask Delegation Framework enforcers used by `signing/grant.rs`.
//!
//! Each enforcer packs `Caveat.terms` as raw concatenated big-endian bytes rather than ABI encoding.
//! Decoding those bytes back produces the exact on-chain limits for `SigningReview.limits`.

use alloy_primitives::{Address, U256};
use alloy_sol_types::SolCall;

use crate::signing::batch_amounts::Asset;
use crate::signing::grant::{
    DELEGATION_MANAGER, Delegation, ERC20_PERIOD_ENFORCER, EXACT_EXECUTION_ENFORCER,
    LIMITED_CALLS_ENFORCER, NATIVE_PERIOD_ENFORCER, NONCE_ENFORCER, REDEEMER_ENFORCER,
    ROOT_AUTHORITY, TIMESTAMP_ENFORCER, incrementNonceCall, transferCall,
};
use crate::signing::review::model::{
    DecodedField, LimitsView, format_units, format_utc_datetime, short_addr,
};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodedExecution {
    NativeTransfer {
        payee: Address,
        amount: U256,
    },
    Erc20Transfer {
        token: Address,
        payee: Address,
        amount: U256,
    },
    FreezeNonce {
        delegation_manager: Address,
    },
    Raw {
        target: Address,
        value: U256,
        calldata: Vec<u8>,
    },
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DecodedCaveat {
    ExactExecution {
        target: Address,
        value: U256,
        calldata: Vec<u8>,
        interpreted: DecodedExecution,
    },
    NativePeriod {
        amount: U256,
        duration_s: u64,
        start_s: u64,
    },
    Erc20Period {
        token: Address,
        amount: U256,
        duration_s: u64,
        start_s: u64,
    },
    Timestamp {
        after_s: u64,
        before_s: u64,
    },
    Redeemer(Address),
    LimitedCalls(u64),
    Nonce(U256),
    Unknown {
        enforcer: Address,
        terms_hex: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CaveatError {
    #[error("Malformed caveat terms for pinned enforcer {enforcer}.")]
    MalformedTerms { enforcer: Address },
    #[error("Delegation uses an unknown enforcer {0}.")]
    UnknownEnforcer(Address),
    #[error("No caveats on delegation.")]
    NoCaveats,
    #[error("Missing required caveat: {0}.")]
    MissingCaveat(&'static str),
    #[error("Delegation grants disagree on limit ({0}).")]
    InconsistentBundle(&'static str),
}

fn word(slice: &[u8]) -> Option<U256> {
    if slice.len() != 32 {
        return None;
    }
    Some(U256::from_be_slice(slice))
}

fn u64_word(slice: &[u8], enforcer: Address) -> Result<u64, CaveatError> {
    let v = word(slice).ok_or(CaveatError::MalformedTerms { enforcer })?;
    u64::try_from(v).map_err(|_| CaveatError::MalformedTerms { enforcer })
}

/// Decodes one pinned caveat back from `enforcer` + packed `terms`.
pub fn decode_caveat(enforcer: Address, terms: &[u8]) -> Result<DecodedCaveat, CaveatError> {
    if enforcer == EXACT_EXECUTION_ENFORCER {
        // single(target, value, calldata) => 20 + 32 + N
        if terms.len() < 52 {
            return Err(CaveatError::MalformedTerms { enforcer });
        }
        let target = Address::from_slice(&terms[..20]);
        let value = U256::from_be_slice(&terms[20..52]);
        let calldata = terms[52..].to_vec();
        let interpreted = if calldata.is_empty() && value > U256::ZERO {
            DecodedExecution::NativeTransfer {
                payee: target,
                amount: value,
            }
        } else if target == NONCE_ENFORCER
            && value.is_zero()
            && incrementNonceCall::abi_decode_validate(&calldata)
                .map(|c| c.delegationManager == DELEGATION_MANAGER)
                .unwrap_or(false)
        {
            DecodedExecution::FreezeNonce {
                delegation_manager: DELEGATION_MANAGER,
            }
        } else if value.is_zero() {
            if let Ok(tr) = transferCall::abi_decode_validate(&calldata) {
                DecodedExecution::Erc20Transfer {
                    token: target,
                    payee: tr.to,
                    amount: tr.amount,
                }
            } else {
                DecodedExecution::Raw {
                    target,
                    value,
                    calldata: calldata.clone(),
                }
            }
        } else {
            DecodedExecution::Raw {
                target,
                value,
                calldata: calldata.clone(),
            }
        };
        return Ok(DecodedCaveat::ExactExecution {
            target,
            value,
            calldata,
            interpreted,
        });
    }

    if enforcer == NATIVE_PERIOD_ENFORCER {
        if terms.len() != 96 {
            return Err(CaveatError::MalformedTerms { enforcer });
        }
        return Ok(DecodedCaveat::NativePeriod {
            amount: word(&terms[0..32]).ok_or(CaveatError::MalformedTerms { enforcer })?,
            duration_s: u64_word(&terms[32..64], enforcer)?,
            start_s: u64_word(&terms[64..96], enforcer)?,
        });
    }

    if enforcer == ERC20_PERIOD_ENFORCER {
        if terms.len() != 116 {
            return Err(CaveatError::MalformedTerms { enforcer });
        }
        let token = Address::from_slice(&terms[0..20]);
        return Ok(DecodedCaveat::Erc20Period {
            token,
            amount: word(&terms[20..52]).ok_or(CaveatError::MalformedTerms { enforcer })?,
            duration_s: u64_word(&terms[52..84], enforcer)?,
            start_s: u64_word(&terms[84..116], enforcer)?,
        });
    }

    if enforcer == TIMESTAMP_ENFORCER {
        if terms.len() != 32 {
            return Err(CaveatError::MalformedTerms { enforcer });
        }
        let after = u128::from_be_bytes(
            terms[0..16]
                .try_into()
                .map_err(|_| CaveatError::MalformedTerms { enforcer })?,
        );
        let before = u128::from_be_bytes(
            terms[16..32]
                .try_into()
                .map_err(|_| CaveatError::MalformedTerms { enforcer })?,
        );
        return Ok(DecodedCaveat::Timestamp {
            after_s: u64::try_from(after).map_err(|_| CaveatError::MalformedTerms { enforcer })?,
            before_s: u64::try_from(before)
                .map_err(|_| CaveatError::MalformedTerms { enforcer })?,
        });
    }

    if enforcer == REDEEMER_ENFORCER {
        if terms.len() != 20 {
            return Err(CaveatError::MalformedTerms { enforcer });
        }
        return Ok(DecodedCaveat::Redeemer(Address::from_slice(terms)));
    }

    if enforcer == LIMITED_CALLS_ENFORCER {
        if terms.len() != 32 {
            return Err(CaveatError::MalformedTerms { enforcer });
        }
        return Ok(DecodedCaveat::LimitedCalls(u64_word(terms, enforcer)?));
    }

    if enforcer == NONCE_ENFORCER {
        if terms.len() != 32 {
            return Err(CaveatError::MalformedTerms { enforcer });
        }
        return Ok(DecodedCaveat::Nonce(
            word(terms).ok_or(CaveatError::MalformedTerms { enforcer })?,
        ));
    }

    Ok(DecodedCaveat::Unknown {
        enforcer,
        terms_hex: format!("0x{}", hex::encode(terms)),
    })
}

/// Summary extracted strictly from decoding a single `Delegation` and its caveats.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedGrant {
    pub delegate: Address,
    pub delegator: Address,
    pub is_root: bool,
    pub caveats: Vec<DecodedCaveat>,
    pub payee: Option<Address>,
    pub asset: Option<Asset>,
    pub amount: Option<U256>,
    pub period_amount: Option<U256>,
    pub period_seconds: Option<u64>,
    pub period_start_s: Option<u64>,
    pub after_s: Option<u64>,
    pub before_s: Option<u64>,
    pub max_calls: Option<u64>,
    pub redeemer: Option<Address>,
    pub nonce: Option<U256>,
    pub is_kill_switch: bool,
    pub unknown_enforcer: Option<Address>,
}

/// Decodes an entire `Delegation` struct and validates every pinned caveat.
pub fn decode_delegation(d: &Delegation) -> Result<DecodedGrant, CaveatError> {
    if d.caveats.is_empty() {
        return Err(CaveatError::NoCaveats);
    }
    let mut caveats = Vec::with_capacity(d.caveats.len());
    for c in &d.caveats {
        caveats.push(decode_caveat(c.enforcer, c.terms.as_ref())?);
    }
    let mut out = DecodedGrant {
        delegate: d.delegate,
        delegator: d.delegator,
        is_root: d.authority == ROOT_AUTHORITY,
        caveats: caveats.clone(),
        payee: None,
        asset: None,
        amount: None,
        period_amount: None,
        period_seconds: None,
        period_start_s: None,
        after_s: None,
        before_s: None,
        max_calls: None,
        redeemer: None,
        nonce: None,
        is_kill_switch: false,
        unknown_enforcer: None,
    };

    for c in caveats {
        match c {
            DecodedCaveat::ExactExecution { interpreted, .. } => match interpreted {
                DecodedExecution::NativeTransfer { payee, amount } => {
                    out.payee = Some(payee);
                    out.asset = Some(Asset::Eth);
                    out.amount = Some(amount);
                }
                DecodedExecution::Erc20Transfer {
                    token,
                    payee,
                    amount,
                } => {
                    out.payee = Some(payee);
                    out.asset = Some(Asset::Token(token));
                    out.amount = Some(amount);
                }
                DecodedExecution::FreezeNonce { .. } => {
                    out.is_kill_switch = true;
                }
                DecodedExecution::Raw { .. } => {}
            },
            DecodedCaveat::NativePeriod {
                amount,
                duration_s,
                start_s,
            } => {
                out.asset = Some(Asset::Eth);
                out.period_amount = Some(amount);
                out.period_seconds = Some(duration_s);
                out.period_start_s = Some(start_s);
            }
            DecodedCaveat::Erc20Period {
                token,
                amount,
                duration_s,
                start_s,
            } => {
                out.asset = Some(Asset::Token(token));
                out.period_amount = Some(amount);
                out.period_seconds = Some(duration_s);
                out.period_start_s = Some(start_s);
            }
            DecodedCaveat::Timestamp { after_s, before_s } => {
                out.after_s = Some(after_s);
                out.before_s = Some(before_s);
            }
            DecodedCaveat::Redeemer(addr) => out.redeemer = Some(addr),
            DecodedCaveat::LimitedCalls(n) => out.max_calls = Some(n),
            DecodedCaveat::Nonce(n) => out.nonce = Some(n),
            DecodedCaveat::Unknown { enforcer, .. } => {
                if out.unknown_enforcer.is_none() {
                    out.unknown_enforcer = Some(enforcer);
                }
            }
        }
    }
    Ok(out)
}

/// Summary of an entire schedule's decoded grant bundle (`N` per-payment grants or `1` period grant).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodedBundleLimits {
    pub agent: Address,
    pub session: Address,
    pub payee: Address,
    pub asset: Asset,
    pub per_payment: U256,
    pub max_payments: Option<u64>,
    pub max_total: Option<U256>,
    pub period_seconds: Option<u64>,
    pub valid_after_s: Option<u64>,
    pub valid_before_s: u64,
    pub nonce: U256,
    pub grant_count: usize,
}

/// Validates and aggregates decoded payment delegations strictly from their caveats.
pub fn summarize_bundle(grants: &[Delegation]) -> Result<DecodedBundleLimits, CaveatError> {
    if grants.is_empty() {
        return Err(CaveatError::NoCaveats);
    }
    let decoded: Vec<DecodedGrant> = grants
        .iter()
        .map(decode_delegation)
        .collect::<Result<_, _>>()?;
    if let Some(bad) = decoded.iter().find_map(|g| g.unknown_enforcer) {
        return Err(CaveatError::UnknownEnforcer(bad));
    }
    let first = &decoded[0];
    let payee = first
        .payee
        .ok_or(CaveatError::MissingCaveat("ExactExecution"))?;
    let asset = first
        .asset
        .ok_or(CaveatError::MissingCaveat("ExactExecution"))?;
    let per_payment = first
        .amount
        .ok_or(CaveatError::MissingCaveat("ExactExecution"))?;
    let redeemer = first
        .redeemer
        .ok_or(CaveatError::MissingCaveat("Redeemer"))?;
    let nonce = first.nonce.ok_or(CaveatError::MissingCaveat("Nonce"))?;
    let mut max_before = first
        .before_s
        .ok_or(CaveatError::MissingCaveat("Timestamp"))?;
    let mut min_after = first.after_s.filter(|&a| a > 0);
    let period_seconds = first.period_seconds;

    let mut total_calls: u64 = 0;
    let mut all_bounded = true;
    for g in &decoded {
        if g.is_kill_switch || !g.is_root {
            return Err(CaveatError::InconsistentBundle("authority"));
        }
        if g.delegator != first.delegator
            || g.delegate != first.delegate
            || g.redeemer != Some(redeemer)
            || g.delegate != redeemer
        {
            return Err(CaveatError::InconsistentBundle("delegate"));
        }
        if g.payee != Some(payee) || g.asset != Some(asset) || g.amount != Some(per_payment) {
            return Err(CaveatError::InconsistentBundle("payment"));
        }
        if g.nonce != Some(nonce) {
            return Err(CaveatError::InconsistentBundle("nonce"));
        }
        if let Some(before) = g.before_s {
            max_before = max_before.max(before);
        } else {
            return Err(CaveatError::MissingCaveat("Timestamp"));
        }
        if let Some(after) = g.after_s.filter(|&a| a > 0) {
            min_after = Some(min_after.map_or(after, |m| m.min(after)));
        }
        if g.period_seconds != period_seconds {
            return Err(CaveatError::InconsistentBundle("period"));
        }
        if let Some(pa) = g.period_amount
            && pa != per_payment
        {
            return Err(CaveatError::InconsistentBundle("period amount"));
        }
        match g.max_calls {
            Some(c) => total_calls = total_calls.saturating_add(c),
            None => all_bounded = false,
        }
    }

    let max_payments = all_bounded.then_some(total_calls);
    let max_total = max_payments.map(|n| per_payment.saturating_mul(U256::from(n)));
    Ok(DecodedBundleLimits {
        agent: first.delegator,
        session: first.delegate,
        payee,
        asset,
        per_payment,
        max_payments,
        max_total,
        period_seconds,
        valid_after_s: min_after,
        valid_before_s: max_before,
        nonce,
        grant_count: grants.len(),
    })
}

/// Formats human-readable duration (`"7 days"`, `"5 minutes"`, `"24 hours"`).
pub fn format_period(seconds: u64) -> String {
    if seconds.is_multiple_of(86_400) {
        let d = seconds / 86_400;
        if d == 1 {
            "1 day".to_owned()
        } else {
            format!("{d} days")
        }
    } else if seconds.is_multiple_of(3_600) {
        let h = seconds / 3_600;
        if h == 1 {
            "1 hour".to_owned()
        } else {
            format!("{h} hours")
        }
    } else if seconds.is_multiple_of(60) {
        let m = seconds / 60;
        if m == 1 {
            "1 minute".to_owned()
        } else {
            format!("{m} minutes")
        }
    } else {
        format!("{seconds} s")
    }
}

/// Converts decoded caveat summary into the "Locked in by the contract" checklist.
pub fn schedule_limits_view(
    summary: &DecodedBundleLimits,
    payee_label: &str,
    symbol: &str,
    decimals: u8,
) -> LimitsView {
    let each = format!("{} {symbol}", format_units(summary.per_payment, decimals));
    let mut items = vec![format!("Pays only {payee_label} ({each} per execution)")];
    if let Some(period_s) = summary.period_seconds {
        items.push(format!(
            "Never more than {each} per {}",
            format_period(period_s)
        ));
    }
    match (summary.max_payments, summary.max_total) {
        (Some(n), Some(total)) => {
            items.push(format!(
                "Ends by {}, {} {} in total at most ({} payment{})",
                format_utc_datetime(summary.valid_before_s),
                format_units(total, decimals),
                symbol,
                n,
                if n == 1 { "" } else { "s" }
            ));
        }
        _ => {
            items.push(format!(
                "Ends by {}",
                format_utc_datetime(summary.valid_before_s)
            ));
        }
    }
    items.push(format!(
        "Redeemed only by PAWS session key ({})",
        short_addr(summary.session)
    ));
    items.push(format!(
        "Bound to agent nonce {} — freeze or revoke any time with one PIN",
        summary.nonce
    ));
    LimitsView {
        title: "Locked in by the contract".to_owned(),
        items,
        footer: Some("These hold even if something on this computer went wrong.".to_owned()),
    }
}

/// Renders one `DecodedDelegation`'s caveats as ERC-7730-style detail rows.
pub fn caveat_detail_fields(
    d: &DecodedGrant,
    payee_label: &str,
    symbol: &str,
    decimals: u8,
) -> Vec<DecodedField> {
    d.caveats
        .iter()
        .map(|c| match c {
            DecodedCaveat::ExactExecution { interpreted, .. } => match interpreted {
                DecodedExecution::NativeTransfer { amount, .. } => DecodedField {
                    label: "Only this payment".to_owned(),
                    value: format!(
                        "{} {symbol} to {payee_label}",
                        format_units(*amount, decimals)
                    ),
                    path: "caveats.ExactExecutionEnforcer".to_owned(),
                    format: "raw".to_owned(),
                    source_note: Some("ExactExecutionEnforcer terms".to_owned()),
                    flagged: false,
                },
                DecodedExecution::Erc20Transfer { amount, .. } => DecodedField {
                    label: "Only this payment".to_owned(),
                    value: format!(
                        "{} {symbol} to {payee_label}",
                        format_units(*amount, decimals)
                    ),
                    path: "caveats.ExactExecutionEnforcer".to_owned(),
                    format: "tokenAmount".to_owned(),
                    source_note: Some("ExactExecutionEnforcer terms".to_owned()),
                    flagged: false,
                },
                DecodedExecution::FreezeNonce { delegation_manager } => DecodedField {
                    label: "Kill-switch target".to_owned(),
                    value: format!("incrementNonce({})", short_addr(*delegation_manager)),
                    path: "caveats.ExactExecutionEnforcer".to_owned(),
                    format: "raw".to_owned(),
                    source_note: Some("ExactExecutionEnforcer terms".to_owned()),
                    flagged: false,
                },
                DecodedExecution::Raw { target, value, .. } => DecodedField {
                    label: "Exact execution".to_owned(),
                    value: format!(
                        "{} (value {})",
                        short_addr(*target),
                        format_units(*value, 18)
                    ),
                    path: "caveats.ExactExecutionEnforcer".to_owned(),
                    format: "raw".to_owned(),
                    source_note: Some("ExactExecutionEnforcer terms".to_owned()),
                    flagged: false,
                },
            },
            DecodedCaveat::NativePeriod {
                amount,
                duration_s,
                start_s,
            } => DecodedField {
                label: "Period limit".to_owned(),
                value: format!(
                    "At most {} ETH per {} (from {})",
                    format_units(*amount, 18),
                    format_period(*duration_s),
                    format_utc_datetime(*start_s)
                ),
                path: "caveats.NativeTokenPeriodTransferEnforcer".to_owned(),
                format: "amount".to_owned(),
                source_note: Some("NativeTokenPeriodTransferEnforcer terms".to_owned()),
                flagged: false,
            },
            DecodedCaveat::Erc20Period {
                amount,
                duration_s,
                start_s,
                ..
            } => DecodedField {
                label: "Period limit".to_owned(),
                value: format!(
                    "At most {} {symbol} per {} (from {})",
                    format_units(*amount, decimals),
                    format_period(*duration_s),
                    format_utc_datetime(*start_s)
                ),
                path: "caveats.ERC20PeriodTransferEnforcer".to_owned(),
                format: "tokenAmount".to_owned(),
                source_note: Some("ERC20PeriodTransferEnforcer terms".to_owned()),
                flagged: false,
            },
            DecodedCaveat::Timestamp { after_s, before_s } => DecodedField {
                label: "Valid".to_owned(),
                value: if *after_s == 0 {
                    format!("Until {}", format_utc_datetime(*before_s))
                } else {
                    format!(
                        "{} – {}",
                        format_utc_datetime(*after_s),
                        format_utc_datetime(*before_s)
                    )
                },
                path: "caveats.TimestampEnforcer".to_owned(),
                format: "date".to_owned(),
                source_note: Some("TimestampEnforcer terms".to_owned()),
                flagged: false,
            },
            DecodedCaveat::Redeemer(addr) => DecodedField {
                label: "Redeemed only by".to_owned(),
                value: format!("Session key · {}", short_addr(*addr)),
                path: "caveats.RedeemerEnforcer".to_owned(),
                format: "addressName".to_owned(),
                source_note: Some("RedeemerEnforcer terms".to_owned()),
                flagged: false,
            },
            DecodedCaveat::LimitedCalls(n) => DecodedField {
                label: "Max redemptions".to_owned(),
                value: n.to_string(),
                path: "caveats.LimitedCallsEnforcer".to_owned(),
                format: "raw".to_owned(),
                source_note: Some("LimitedCallsEnforcer terms".to_owned()),
                flagged: false,
            },
            DecodedCaveat::Nonce(n) => DecodedField {
                label: "Agent nonce lock".to_owned(),
                value: n.to_string(),
                path: "caveats.NonceEnforcer".to_owned(),
                format: "raw".to_owned(),
                source_note: Some("NonceEnforcer terms".to_owned()),
                flagged: false,
            },
            DecodedCaveat::Unknown {
                enforcer,
                terms_hex,
            } => DecodedField {
                label: format!("Unknown enforcer {}", short_addr(*enforcer)),
                value: terms_hex.clone(),
                path: "caveats.unknown".to_owned(),
                format: "raw".to_owned(),
                source_note: Some("Unpinned enforcer".to_owned()),
                flagged: true,
            },
        })
        .collect()
}
