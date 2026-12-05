// @pipeline sign
//! Types and formatting helpers for deterministic, bytes-first Clear Signing (`SigningReview`).

use std::collections::BTreeMap;

use alloy_primitives::{Address, U256};
use serde::{Deserialize, Serialize};

/// One caller-supplied expectation for "You asked" matching.
///
/// The wallet checks `value` strictly against the decoded transaction bytes.
/// `source` is caller provenance ("from your message", "from earlier in chat", etc.)
/// shown to the user only — never trusted for authorization.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ExpectedField {
    pub value: String,
    pub source: Option<String>,
}

/// Optional caller expectations passed to `review_*` commands for deterministic comparison
/// against decoded bytes.
#[derive(Debug, Clone, Default, Deserialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewExpectation {
    pub request_text: Option<String>,
    pub recipient: Option<ExpectedField>,
    pub amount: Option<ExpectedField>,
    pub token: Option<ExpectedField>,
    pub token_out: Option<ExpectedField>,
    /// Optional swap output quote from Node (untrusted; displayed only as `Quoted`).
    pub quoted_out: Option<String>,
    pub expected_spender: Option<ExpectedField>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum ReviewLevel {
    Routine,
    Permission,
    Blocked,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum EffectCertainty {
    Exact,
    GuaranteedMinimum,
    Quoted,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum EffectDirection {
    Out,
    In,
    Neutral,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SentenceView {
    pub template_id: String,
    pub args: BTreeMap<String, String>,
    pub text: String,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "lowercase")]
pub enum MatchStatus {
    Matched,
    Mismatch,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct AskedMatch {
    pub field: String,
    pub status: MatchStatus,
    pub expected: String,
    pub decoded: String,
    pub caller_source: Option<String>,
    pub verified_by_wallet: bool,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct YouAskedView {
    pub request_text: Option<String>,
    pub matches: Vec<AskedMatch>,
    pub all_matched: bool,
}

/// One decoded payment of a batch, in call order: who it pays and how much.
#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct PaymentLine {
    pub address: String,
    pub amount: String,
    pub token: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct BalanceEffect {
    pub asset: String,
    pub delta: String,
    pub direction: EffectDirection,
    pub certainty: EffectCertainty,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct LimitsView {
    pub title: String,
    pub items: Vec<String>,
    pub footer: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum RecipientKind {
    SelfAccount,
    SavedContact,
    NewAddress,
    Contract,
}

#[derive(Debug, Clone, Serialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct CounterpartyContext {
    pub address: String,
    pub kind: RecipientKind,
    pub contact_name: Option<String>,
    pub contact_origin_note: Option<String>,
    /// The ENS name the wallet itself resolved to this address (the caller's name, or a primary
    /// name that points back); never a name a caller merely claims.
    pub ens_name: Option<String>,
    pub history_count: u32,
    pub last_tx_at_ms: Option<f64>,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReviewContext {
    pub counterparties: Vec<CounterpartyContext>,
    pub notes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Erc7730Contract {
    pub address: String,
    pub name: String,
    pub descriptor_id: Option<String>,
    pub descriptor_sha256: Option<String>,
    pub unknown: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DecodedField {
    pub label: String,
    pub value: String,
    pub path: String,
    pub format: String,
    pub source_note: Option<String>,
    pub flagged: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct Erc7730Details {
    pub title: String,
    pub intent: String,
    pub contract: Option<Erc7730Contract>,
    pub fields: Vec<DecodedField>,
    pub raw_calldata_hex: Option<String>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq, specta::Type)]
#[serde(rename_all = "snake_case")]
pub enum ReviewKind {
    Send,
    SwapApprove,
    Swap,
    Batch,
    ScheduleGrant,
}

/// Complete clear-signing review built solely from the bytes (or EIP-712 grants) that will be signed.
#[derive(Debug, Clone, Serialize, PartialEq, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SigningReview {
    pub digest: String,
    pub kind: ReviewKind,
    pub level: ReviewLevel,
    pub level_label: String,
    pub os_prompt: String,
    pub sentence: SentenceView,
    pub you_asked: Option<YouAskedView>,
    pub limits: Option<LimitsView>,
    pub effects: Vec<BalanceEffect>,
    pub context: ReviewContext,
    pub details: Erc7730Details,
    pub schedule_dates_ms: Vec<f64>,
    /// A batch's payments, decoded from its calls; empty for every other kind.
    pub payments: Vec<PaymentLine>,
    pub warnings: Vec<String>,
    pub block_reasons: Vec<String>,
    pub from: String,
    pub to: Option<String>,
    pub chain_id: u32,
    pub max_fee_wei: String,
    pub max_fee_eth: String,
    pub expires_at_ms: f64,
    pub signable: bool,
}

/// Short checksummed address for readable inline labels (`0x5290…9EE7`).
pub fn short_addr(addr: Address) -> String {
    let s = addr.to_checksum(None);
    format!("{}…{}", &s[..6], &s[s.len() - 4..])
}

/// Formats `value` in base `10^decimals` units with minimal trailing zeros.
pub fn format_units(value: U256, decimals: u8) -> String {
    if decimals == 0 {
        return value.to_string();
    }
    let d = decimals as usize;
    let s = value.to_string();
    if s == "0" {
        return "0".to_owned();
    }
    if s.len() <= d {
        let padded = format!("{:0>width$}", s, width = d);
        let trimmed = padded.trim_end_matches('0');
        return if trimmed.is_empty() {
            "0".to_owned()
        } else {
            format!("0.{trimmed}")
        };
    }
    let split = s.len() - d;
    let whole = &s[..split];
    let frac = s[split..].trim_end_matches('0');
    if frac.is_empty() {
        whole.to_owned()
    } else {
        format!("{whole}.{frac}")
    }
}

/// Parses a decimal string (or integer base units) into `U256` scaled by `10^decimals`.
pub fn parse_decimal_units(input: &str, decimals: u8) -> Option<U256> {
    let s = input.trim();
    if s.is_empty() {
        return None;
    }
    if let Some(raw) = s.strip_prefix("wei:") {
        return raw.trim().parse::<U256>().ok();
    }
    let (whole, frac) = match s.split_once('.') {
        Some((w, f)) => {
            if f.contains('.') {
                return None;
            }
            (w, f)
        }
        None => (s, ""),
    };
    if whole.is_empty() && frac.is_empty() {
        return None;
    }
    if !whole.bytes().all(|b| b.is_ascii_digit()) || !frac.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let d = decimals as usize;
    if frac.len() > d {
        return None;
    }
    let mut digits = String::with_capacity(whole.len() + d);
    digits.push_str(if whole.is_empty() { "0" } else { whole });
    digits.push_str(frac);
    for _ in 0..(d - frac.len()) {
        digits.push('0');
    }
    digits.parse::<U256>().ok()
}

/// Formats Unix epoch seconds into readable UTC timestamp (`2026-12-01 09:00 UTC`).
pub fn format_utc_datetime(secs: u64) -> String {
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    let hour = rem / 3_600;
    let minute = (rem % 3_600) / 60;
    // Howard Hinnant civil-from-days algorithm
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = (z - era * 146_097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146_096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if month <= 2 { 1 } else { 0 };
    format!("{year:04}-{month:02}-{day:02} {hour:02}:{minute:02} UTC")
}
