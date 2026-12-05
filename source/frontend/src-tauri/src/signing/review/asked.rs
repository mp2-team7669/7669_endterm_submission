// @pipeline sign
//! Wallet-side "You asked" expectation comparison.
//!
//! Compares optional caller expectations (`recipient`, `amount`, `token`, `tokenOut`, `spender`)
//! against bytes decoded strictly from the transaction or delegation. Caller `source` labels are
//! displayed for transparency but never trusted; only Rust's local contacts DB / allowlist verifies
//! trust claims. Any mismatch sets `all_matched = false` so the caller/signer blocks the review.

use alloy_primitives::{Address, U256};

use crate::signing::review::context::LocalContext;
use crate::signing::review::ens;
use crate::signing::review::erc7730::Registry;
use crate::signing::review::model::{
    AskedMatch, ExpectedField, MatchStatus, ReviewExpectation, YouAskedView, format_units,
    parse_decimal_units, short_addr,
};

#[derive(Debug, Clone)]
pub struct DecodedFacts {
    pub recipient: Option<Address>,
    pub spender: Option<Address>,
    pub token_symbol: Option<String>,
    pub token_address: Option<Address>,
    pub token_decimals: u8,
    pub amount: Option<U256>,
    pub token_out_symbol: Option<String>,
    pub token_out_address: Option<Address>,
}

pub fn evaluate_you_asked(
    expected: Option<&ReviewExpectation>,
    facts: &DecodedFacts,
    ctx: &LocalContext,
    registry: &Registry,
) -> (Option<YouAskedView>, Vec<String>) {
    let Some(exp) = expected else {
        return (None, Vec::new());
    };
    if exp.recipient.is_none()
        && exp.amount.is_none()
        && exp.token.is_none()
        && exp.token_out.is_none()
        && exp.expected_spender.is_none()
    {
        return (None, Vec::new());
    }

    let mut matches = Vec::new();
    let mut blocks = Vec::new();

    if let Some(req) = &exp.recipient {
        let (m, reason) = check_address_field("recipient", req, facts.recipient, ctx, registry);
        if let Some(r) = reason {
            blocks.push(r);
        }
        matches.push(m);
    }

    if let Some(req) = &exp.expected_spender {
        let (m, reason) = check_address_field("spender", req, facts.spender, ctx, registry);
        if let Some(r) = reason {
            blocks.push(r);
        }
        matches.push(m);
    }

    if let Some(req) = &exp.token {
        let (m, reason) = check_token_field(
            "token",
            req,
            facts.token_symbol.as_deref(),
            facts.token_address,
        );
        if let Some(r) = reason {
            blocks.push(r);
        }
        matches.push(m);
    }

    if let Some(req) = &exp.token_out {
        let (m, reason) = check_token_field(
            "tokenOut",
            req,
            facts.token_out_symbol.as_deref(),
            facts.token_out_address,
        );
        if let Some(r) = reason {
            blocks.push(r);
        }
        matches.push(m);
    }

    if let Some(req) = &exp.amount {
        let (m, reason) = check_amount_field(
            req,
            facts.amount,
            facts.token_decimals,
            facts.token_symbol.as_deref(),
        );
        if let Some(r) = reason {
            blocks.push(r);
        }
        matches.push(m);
    }

    let all_matched = blocks.is_empty();
    (
        Some(YouAskedView {
            request_text: exp.request_text.clone(),
            matches,
            all_matched,
        }),
        blocks,
    )
}

fn check_address_field(
    field: &str,
    req: &ExpectedField,
    decoded: Option<Address>,
    ctx: &LocalContext,
    registry: &Registry,
) -> (AskedMatch, Option<String>) {
    let trimmed = req.value.trim();
    let mismatch = |summary: String, reason: String| {
        (
            AskedMatch {
                field: field.to_owned(),
                status: MatchStatus::Mismatch,
                expected: req.value.clone(),
                decoded: decoded
                    .map(|a| a.to_checksum(None))
                    .unwrap_or_else(|| "none".to_owned()),
                caller_source: req.source.clone(),
                verified_by_wallet: false,
                summary,
            },
            Some(reason),
        )
    };
    // An ENS name the wallet resolved itself, shown as "alice.eth · 0x1234…abcd" once matched.
    let mut ens_name = None;
    let (expected_addr, verified_by_wallet) = if let Ok(addr) = trimmed.parse::<Address>() {
        let verified = if req
            .source
            .as_deref()
            .is_some_and(|s| s.to_ascii_lowercase().contains("contact"))
        {
            ctx.contacts.contains_key(&addr)
        } else {
            ctx.contacts.contains_key(&addr)
                || ctx.own_addresses.contains_key(&addr)
                || registry.pinned_contract_name(addr).is_some()
        };
        (Some(addr), verified)
    } else if ens::is_ens_like(trimmed) {
        match ctx.ens_address(trimmed) {
            Ok((name, addr)) => {
                ens_name = Some(name);
                (Some(addr), true)
            }
            Err(why) => return mismatch(format!("{} ✗ (ENS name not confirmed)", req.value), why),
        }
    } else if let Some(contact) = ctx.resolve_contact_by_name(trimmed) {
        (Some(contact.address), true)
    } else {
        return mismatch(
            format!("{} ✗ (unverified contact)", req.value),
            format!(
                "Expected {field} '{}' could not be verified in local contacts.",
                req.value
            ),
        );
    };

    match (expected_addr, decoded) {
        (Some(exp_addr), Some(dec_addr)) if exp_addr == dec_addr => {
            let label = match &ens_name {
                Some(n) => format!("{n} · {}", short_addr(dec_addr)),
                None => ctx.address_display(dec_addr, Some(registry)),
            };
            (
                AskedMatch {
                    field: field.to_owned(),
                    status: MatchStatus::Matched,
                    expected: exp_addr.to_checksum(None),
                    decoded: dec_addr.to_checksum(None),
                    caller_source: req.source.clone(),
                    verified_by_wallet,
                    summary: format!("{label} ✓"),
                },
                None,
            )
        }
        (Some(exp_addr), Some(dec_addr)) => {
            let dec_short = short_addr(dec_addr);
            let exp_short = short_addr(exp_addr);
            let reason = match &ens_name {
                Some(n) => format!(
                    "{n} points to {} on Sepolia, but this pays {}.",
                    exp_addr.to_checksum(None),
                    dec_addr.to_checksum(None)
                ),
                None => format!(
                    "Decoded {field} ({}) does not match expected {field} ({}).",
                    dec_addr.to_checksum(None),
                    exp_addr.to_checksum(None)
                ),
            };
            let expected_label = match &ens_name {
                Some(n) => format!("{n} ({exp_short})"),
                None => exp_short,
            };
            (
                AskedMatch {
                    field: field.to_owned(),
                    status: MatchStatus::Mismatch,
                    expected: exp_addr.to_checksum(None),
                    decoded: dec_addr.to_checksum(None),
                    caller_source: req.source.clone(),
                    verified_by_wallet,
                    summary: format!("{expected_label} ✗ goes to {dec_short}"),
                },
                Some(reason),
            )
        }
        _ => {
            let reason = format!(
                "No {field} found in decoded bytes to match '{}'.",
                req.value
            );
            (
                AskedMatch {
                    field: field.to_owned(),
                    status: MatchStatus::Mismatch,
                    expected: req.value.clone(),
                    decoded: "none".to_owned(),
                    caller_source: req.source.clone(),
                    verified_by_wallet: false,
                    summary: format!("{} ✗ missing in bytes", req.value),
                },
                Some(reason),
            )
        }
    }
}

fn check_token_field(
    field: &str,
    req: &ExpectedField,
    decoded_symbol: Option<&str>,
    decoded_addr: Option<Address>,
) -> (AskedMatch, Option<String>) {
    let want = req.value.trim();
    let matches_addr = want.parse::<Address>().ok().is_some_and(|a| {
        decoded_addr == Some(a) || (a == Address::ZERO && decoded_symbol == Some("ETH"))
    });
    let matches_sym = decoded_symbol.is_some_and(|s| s.eq_ignore_ascii_case(want));
    let decoded_display = decoded_symbol
        .map(str::to_owned)
        .or_else(|| decoded_addr.map(|a| a.to_checksum(None)))
        .unwrap_or_else(|| "unknown".to_owned());

    if matches_addr || matches_sym {
        (
            AskedMatch {
                field: field.to_owned(),
                status: MatchStatus::Matched,
                expected: req.value.clone(),
                decoded: decoded_display.clone(),
                caller_source: req.source.clone(),
                verified_by_wallet: true,
                summary: format!("{decoded_display} ✓"),
            },
            None,
        )
    } else {
        let reason = format!(
            "Decoded {field} ({decoded_display}) does not match expected '{}'.",
            req.value
        );
        (
            AskedMatch {
                field: field.to_owned(),
                status: MatchStatus::Mismatch,
                expected: req.value.clone(),
                decoded: decoded_display.clone(),
                caller_source: req.source.clone(),
                verified_by_wallet: false,
                summary: format!("{} ✗ decoded {decoded_display}", req.value),
            },
            Some(reason),
        )
    }
}

fn check_amount_field(
    req: &ExpectedField,
    decoded: Option<U256>,
    decimals: u8,
    symbol: Option<&str>,
) -> (AskedMatch, Option<String>) {
    let Some(dec_amt) = decoded else {
        return (
            AskedMatch {
                field: "amount".to_owned(),
                status: MatchStatus::Mismatch,
                expected: req.value.clone(),
                decoded: "none".to_owned(),
                caller_source: req.source.clone(),
                verified_by_wallet: false,
                summary: format!("{} ✗ missing in bytes", req.value),
            },
            Some(format!(
                "No amount in decoded bytes to match '{}'.",
                req.value
            )),
        );
    };

    let parsed = parse_decimal_units(&req.value, decimals);
    let dec_str = match symbol {
        Some(sym) => format!("{} {sym}", format_units(dec_amt, decimals)),
        None => format_units(dec_amt, decimals),
    };
    if parsed == Some(dec_amt) {
        (
            AskedMatch {
                field: "amount".to_owned(),
                status: MatchStatus::Matched,
                expected: req.value.clone(),
                decoded: dec_str.clone(),
                caller_source: req.source.clone(),
                verified_by_wallet: true,
                summary: format!("{dec_str} ✓"),
            },
            None,
        )
    } else {
        let reason = format!(
            "Decoded amount ({dec_str}) does not match expected '{}'.",
            req.value
        );
        (
            AskedMatch {
                field: "amount".to_owned(),
                status: MatchStatus::Mismatch,
                expected: req.value.clone(),
                decoded: dec_str.clone(),
                caller_source: req.source.clone(),
                verified_by_wallet: false,
                summary: format!("{} ✗ decoded {dec_str}", req.value),
            },
            Some(reason),
        )
    }
}
