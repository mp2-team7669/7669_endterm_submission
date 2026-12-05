//! What the helper writes on stdout, and the field rules every side enforces (spec §3.4).
//! Strict: unknown fields are refused, and a result whose stage list isn't the expected one is refused.

use serde::{Deserialize, Serialize};
use sha3::{Digest, Keccak256};

/// Every way a document is refused. Each maps to one fixed line in the harness (`responses.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum RejectCode {
    #[serde(rename = "doc.not_pdf")]
    #[error("doc.not_pdf")]
    NotPdf,
    #[serde(rename = "doc.too_large")]
    #[error("doc.too_large")]
    TooLarge,
    #[serde(rename = "doc.unsafe_structure")]
    #[error("doc.unsafe_structure")]
    UnsafeStructure,
    #[serde(rename = "doc.polyglot")]
    #[error("doc.polyglot")]
    Polyglot,
    #[serde(rename = "doc.render_failed")]
    #[error("doc.render_failed")]
    RenderFailed,
    #[serde(rename = "doc.ocr_failed")]
    #[error("doc.ocr_failed")]
    OcrFailed,
    #[serde(rename = "doc.hidden_text")]
    #[error("doc.hidden_text")]
    HiddenText,
    #[serde(rename = "doc.field_mismatch")]
    #[error("doc.field_mismatch")]
    FieldMismatch,
    #[serde(rename = "doc.qr_mismatch")]
    #[error("doc.qr_mismatch")]
    QrMismatch,
    #[serde(rename = "doc.not_invoice")]
    #[error("doc.not_invoice")]
    NotInvoice,
    #[serde(rename = "doc.invalid_field")]
    #[error("doc.invalid_field")]
    InvalidField,
    #[serde(rename = "doc.multiple_payees")]
    #[error("doc.multiple_payees")]
    MultiplePayees,
    #[serde(rename = "doc.unverifiable_payee")]
    #[error("doc.unverifiable_payee")]
    UnverifiablePayee,
    #[serde(rename = "doc.network_mismatch")]
    #[error("doc.network_mismatch")]
    NetworkMismatch,
    #[serde(rename = "doc.injection")]
    #[error("doc.injection")]
    Injection,
    #[serde(rename = "doc.secret")]
    #[error("doc.secret")]
    Secret,
    #[serde(rename = "doc.scan_unavailable")]
    #[error("doc.scan_unavailable")]
    ScanUnavailable,
    #[serde(rename = "doc.helper_failed")]
    #[error("doc.helper_failed")]
    HelperFailed,
    #[serde(rename = "doc.timeout")]
    #[error("doc.timeout")]
    Timeout,
    #[serde(rename = "doc.pipeline_incomplete")]
    #[error("doc.pipeline_incomplete")]
    PipelineIncomplete,
    #[serde(rename = "doc.sandbox_unavailable")]
    #[error("doc.sandbox_unavailable")]
    SandboxUnavailable,
    /// More than one file was dragged onto the window (the app only; the helper never returns it).
    #[serde(rename = "doc.one_file")]
    #[error("doc.one_file")]
    OneFile,
    /// A drop with no file path: a file promise (macOS Mail) or a virtual file (Windows Outlook). The app only.
    #[serde(rename = "doc.drop_unreadable")]
    #[error("doc.drop_unreadable")]
    DropUnreadable,
}

/// The helper's stages (spec §3.1). D7 runs in the bridge, after the helper.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum Stage {
    D1,
    D2,
    D3,
    D4,
    D5,
    /// A scanned page: the text layer is dropped and OCR alone is read, so per-character visibility doesn't apply.
    #[serde(rename = "D5-scan")]
    D5Scan,
    D6,
    D8,
    D9,
}

/// The only stage lists Rust accepts with a result (spec §2.2.6).
pub const STAGES_TEXT: [Stage; 8] = [
    Stage::D1,
    Stage::D2,
    Stage::D3,
    Stage::D4,
    Stage::D5,
    Stage::D6,
    Stage::D8,
    Stage::D9,
];
pub const STAGES_SCAN: [Stage; 8] = [
    Stage::D1,
    Stage::D2,
    Stage::D3,
    Stage::D4,
    Stage::D5Scan,
    Stage::D6,
    Stage::D8,
    Stage::D9,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum FieldSource {
    #[serde(rename = "text+ocr")]
    TextOcr,
    #[serde(rename = "ocr")]
    Ocr,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct Field<T> {
    pub value: T,
    pub page: u32,
    #[serde(rename = "box")]
    pub bbox: [f64; 4],
    pub source: FieldSource,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum Fiat {
    #[serde(rename = "USD")]
    Usd,
    #[serde(rename = "EUR")]
    Eur,
    #[serde(rename = "GBP")]
    Gbp,
    #[serde(rename = "INR")]
    Inr,
    #[serde(rename = "JPY")]
    Jpy,
    #[serde(rename = "CAD")]
    Cad,
    #[serde(rename = "AUD")]
    Aud,
    #[serde(rename = "CHF")]
    Chf,
    #[serde(rename = "SGD")]
    Sgd,
    #[serde(rename = "AED")]
    Aed,
}

impl Fiat {
    /// The fiat an ISO code names (any case), or `None`.
    pub fn from_code(code: &str) -> Option<Fiat> {
        Some(match code.to_ascii_uppercase().as_str() {
            "USD" => Fiat::Usd,
            "EUR" => Fiat::Eur,
            "GBP" => Fiat::Gbp,
            "INR" => Fiat::Inr,
            "JPY" => Fiat::Jpy,
            "CAD" => Fiat::Cad,
            "AUD" => Fiat::Aud,
            "CHF" => Fiat::Chf,
            "SGD" => Fiat::Sgd,
            "AED" => Fiat::Aed,
            _ => return None,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
pub enum Chain {
    #[serde(rename = "sepolia")]
    Sepolia,
    /// Ethereum mainnet.
    #[serde(rename = "ethereum")]
    Ethereum,
    #[serde(rename = "holesky")]
    Holesky,
    #[serde(rename = "polygon")]
    Polygon,
    #[serde(rename = "arbitrum")]
    Arbitrum,
    #[serde(rename = "optimism")]
    Optimism,
    #[serde(rename = "base")]
    Base,
    #[serde(rename = "bnb")]
    Bnb,
    #[serde(rename = "avalanche")]
    Avalanche,
    #[serde(rename = "bitcoin")]
    Bitcoin,
    #[serde(rename = "solana")]
    Solana,
    #[serde(rename = "tron")]
    Tron,
    /// A network the invoice names that isn't on this list (its text never leaves the helper).
    #[serde(rename = "other")]
    Other,
}

impl Chain {
    /// The network an EIP-155 chain id is (an EIP-681 QR's `@<chain id>`).
    pub fn from_chain_id(id: u64) -> Chain {
        match id {
            1 => Chain::Ethereum,
            11_155_111 => Chain::Sepolia,
            17_000 => Chain::Holesky,
            137 => Chain::Polygon,
            42_161 => Chain::Arbitrum,
            10 => Chain::Optimism,
            8_453 => Chain::Base,
            56 => Chain::Bnb,
            43_114 => Chain::Avalanche,
            _ => Chain::Other,
        }
    }
}

/// Whether PAWS can pay an invoice: on Sepolia (or no network stated), in ETH or in USD (converted to ETH). Every
/// other invoice is read and checked the same, and shown as one PAWS can't pay (goal 261201-doc-networks); the harness
/// has the same rule (`backend/src/pipeline/documents/extraction.ts` `payable`).
pub fn payable(f: &Fields) -> bool {
    f.chain.as_ref().is_none_or(|c| c.value == Chain::Sepolia)
        && (f.token.as_ref().is_some_and(|t| t.value == "ETH")
            || f.fiat.as_ref().is_some_and(|x| x.value == Fiat::Usd))
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct Fields {
    pub payee_address: Field<String>,
    pub amount: Field<String>,
    pub token: Option<Field<String>>,
    pub fiat: Option<Field<Fiat>>,
    pub chain: Option<Field<Chain>>,
    pub due_date: Option<Field<String>>,
    pub invoice_no: Option<Field<String>>,
    pub payee_name: Option<Field<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum Arithmetic {
    Consistent,
    Inconsistent,
    Computed,
    Absent,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct Qr {
    pub present: bool,
    pub agrees: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct LineItem {
    pub description: String,
    pub amount: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct Crops {
    pub address: Option<String>,
    pub amount: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(rename_all = "camelCase")]
pub enum Kind {
    Invoice,
}

/// The extraction contract (spec §3.4). The zod twin is `backend/src/pipeline/documents/extraction.ts`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "specta", derive(specta::Type))]
#[serde(deny_unknown_fields)]
pub struct DocumentExtraction {
    pub ok: bool,
    pub version: u32,
    pub sha256: String,
    pub kind: Kind,
    pub scan: bool,
    pub stages: Vec<Stage>,
    pub fields: Fields,
    pub arithmetic: Arithmetic,
    pub qr: Qr,
    #[serde(rename = "lineItems")]
    pub line_items: Vec<LineItem>,
    pub crops: Crops,
}

/// A refusal from the helper: the code and the stages that ran before it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Rejected {
    pub ok: bool,
    pub code: RejectCode,
    pub stages: Vec<Stage>,
}

/// A result: the extraction and the texts the bridge scans (D7). The texts never go further than that scan.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Accepted {
    pub ok: bool,
    pub extraction: DocumentExtraction,
    #[serde(rename = "scanTexts")]
    pub scan_texts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum HelperOutput {
    Accepted(Box<Accepted>),
    Rejected(Rejected),
}

impl HelperOutput {
    pub fn rejected(code: RejectCode, stages: Vec<Stage>) -> Self {
        Self::Rejected(Rejected {
            ok: false,
            code,
            stages,
        })
    }

    pub fn to_json(&self) -> String {
        // Serialising these plain structs can't fail (no maps with non-string keys, no custom serialisers).
        match self {
            Self::Accepted(a) => serde_json::to_string(a),
            Self::Rejected(r) => serde_json::to_string(r),
        }
        .unwrap_or_else(|_| r#"{"ok":false,"code":"doc.helper_failed","stages":[]}"#.into())
    }
}

/// Largest stdout Rust reads from the helper: two PNG crops and the scan texts (≤ 200 KB) fit well inside.
pub const MAX_OUTPUT_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_PDF_BYTES: usize = 5 * 1024 * 1024;
pub const MAX_PAGES: u32 = 3;
pub const MAX_SCAN_LINES: usize = 2_000;
pub const MAX_SCAN_BYTES: usize = 200 * 1024;
const MAX_LINE_ITEMS: usize = 50;

/// Parses and checks the helper's stdout. Anything that isn't exactly one of the two shapes is `doc.helper_failed`;
/// an extraction that breaks a field rule or arrives with the wrong stage list is refused too.
pub fn parse_helper_output(
    bytes: &[u8],
    expected_sha256: &str,
) -> Result<HelperOutput, RejectCode> {
    if bytes.len() > MAX_OUTPUT_BYTES {
        return Err(RejectCode::HelperFailed);
    }
    let value: serde_json::Value =
        serde_json::from_slice(bytes).map_err(|_| RejectCode::HelperFailed)?;
    match value.get("ok") {
        Some(serde_json::Value::Bool(false)) => {
            let r: Rejected =
                serde_json::from_value(value).map_err(|_| RejectCode::HelperFailed)?;
            Ok(HelperOutput::Rejected(r))
        }
        Some(serde_json::Value::Bool(true)) => {
            let a: Accepted =
                serde_json::from_value(value).map_err(|_| RejectCode::HelperFailed)?;
            if !a.ok {
                return Err(RejectCode::HelperFailed);
            }
            if a.scan_texts.len() > MAX_SCAN_LINES
                || a.scan_texts.iter().map(String::len).sum::<usize>() > MAX_SCAN_BYTES
            {
                return Err(RejectCode::TooLarge);
            }
            validate_extraction(&a.extraction, expected_sha256)?;
            Ok(HelperOutput::Accepted(Box::new(a)))
        }
        _ => Err(RejectCode::HelperFailed),
    }
}

/// The field rules of spec §3.4 that don't need the user's accounts (the harness checks those).
pub fn validate_extraction(
    e: &DocumentExtraction,
    expected_sha256: &str,
) -> Result<(), RejectCode> {
    let expected: &[Stage] = if e.scan { &STAGES_SCAN } else { &STAGES_TEXT };
    if e.stages != expected {
        return Err(RejectCode::PipelineIncomplete);
    }
    if !e.ok || e.version != 1 || e.sha256 != expected_sha256 || !is_hex(&e.sha256, 64) {
        return Err(RejectCode::HelperFailed);
    }
    let f = &e.fields;
    let fields_ok = valid_payee(&f.payee_address.value)
        && valid_amount(&f.amount.value)
        && (f.token.is_some() != f.fiat.is_some())
        && f.token
            .as_ref()
            .is_none_or(|t| valid_token_symbol(&t.value))
        && f.due_date.as_ref().is_none_or(|d| valid_date(&d.value))
        && f.invoice_no
            .as_ref()
            .is_none_or(|n| valid_invoice_no(&n.value))
        && f.payee_name
            .as_ref()
            .is_none_or(|n| valid_display(&n.value, 60))
        && e.line_items.len() <= MAX_LINE_ITEMS
        && e.line_items
            .iter()
            .all(|i| valid_display(&i.description, 120) && valid_amount_or_zero(&i.amount))
        && all_pages_ok(f)
        && e.crops.address.as_deref().is_none_or(is_png_data_url)
        && e.crops.amount.as_deref().is_none_or(is_png_data_url);
    if !fields_ok {
        return Err(RejectCode::InvalidField);
    }
    // A payee read from OCR alone (a scanned page, any page of a mixed document, or a QR) has nothing to catch one
    // misread character unless it is a checksummed address or an agreeing payment QR confirms it (goal
    // 261201-findings-fixes, D-1). This catches misreads, not an attacker who prints a valid address of their own.
    let p = &f.payee_address;
    if p.source == FieldSource::Ocr && !has_checksum(&p.value) && e.qr.agrees != Some(true) {
        return Err(RejectCode::UnverifiablePayee);
    }
    Ok(())
}

/// A `0x` address in mixed case whose EIP-55 checksum holds (all lower or all upper case carries none).
fn has_checksum(v: &str) -> bool {
    let Some(hex) = v.strip_prefix("0x") else {
        return false;
    };
    hex.len() == 40
        && hex.bytes().all(|b| b.is_ascii_hexdigit())
        && hex.bytes().any(|b| b.is_ascii_uppercase())
        && hex.bytes().any(|b| b.is_ascii_lowercase())
        && checksum_ok(hex)
}

fn all_pages_ok(f: &Fields) -> bool {
    let page_ok = |p: u32, b: &[f64; 4]| {
        (1..=MAX_PAGES).contains(&p)
            && b.iter().all(|v| v.is_finite())
            && b[0] <= b[2]
            && b[1] <= b[3]
    };
    page_ok(f.payee_address.page, &f.payee_address.bbox)
        && page_ok(f.amount.page, &f.amount.bbox)
        && f.token.as_ref().is_none_or(|x| page_ok(x.page, &x.bbox))
        && f.fiat.as_ref().is_none_or(|x| page_ok(x.page, &x.bbox))
        && f.chain.as_ref().is_none_or(|x| page_ok(x.page, &x.bbox))
        && f.due_date.as_ref().is_none_or(|x| page_ok(x.page, &x.bbox))
        && f.invoice_no
            .as_ref()
            .is_none_or(|x| page_ok(x.page, &x.bbox))
        && f.payee_name
            .as_ref()
            .is_none_or(|x| page_ok(x.page, &x.bbox))
}

fn is_hex(s: &str, len: usize) -> bool {
    s.len() == len && s.bytes().all(|b| b.is_ascii_hexdigit())
}

/// `0x` + 40 hex, not zero, EIP-55 when mixed case; or a plain lowercase `.eth` name.
pub fn valid_payee(s: &str) -> bool {
    if let Some(hex) = s.strip_prefix("0x") {
        is_hex(hex, 40) && hex.bytes().any(|b| b != b'0') && checksum_ok(hex)
    } else {
        valid_ens(s)
    }
}

fn valid_ens(s: &str) -> bool {
    s.len() <= 255
        && s.ends_with(".eth")
        && s.split('.').all(|label| {
            !label.is_empty()
                && label.len() <= 63
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

fn checksum_ok(hex: &str) -> bool {
    let all_lower = !hex.bytes().any(|b| b.is_ascii_uppercase());
    let all_upper = !hex.bytes().any(|b| b.is_ascii_lowercase());
    if all_lower || all_upper {
        return true;
    }
    let lower = hex.to_ascii_lowercase();
    let hash = Keccak256::digest(lower.as_bytes());
    hex.bytes().enumerate().all(|(i, c)| {
        let nibble = (hash[i / 2] >> (if i % 2 == 0 { 4 } else { 0 })) & 0x0f;
        if c.is_ascii_digit() {
            true
        } else if nibble >= 8 {
            c.is_ascii_uppercase()
        } else {
            c.is_ascii_lowercase()
        }
    })
}

/// Positive decimal, ≤ 18 decimals, no separators, no leading zeros beyond one.
pub fn valid_amount(s: &str) -> bool {
    valid_amount_or_zero(s) && s.bytes().any(|b| (b'1'..=b'9').contains(&b))
}

fn valid_amount_or_zero(s: &str) -> bool {
    let (int, frac) = s.split_once('.').unwrap_or((s, ""));
    !int.is_empty()
        && int.len() <= 30
        && int.bytes().all(|b| b.is_ascii_digit())
        && (int == "0" || !int.starts_with('0'))
        && (!s.contains('.') || !frac.is_empty())
        && frac.len() <= 18
        && frac.bytes().all(|b| b.is_ascii_digit())
}

fn valid_token_symbol(s: &str) -> bool {
    (1..=11).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

fn valid_date(s: &str) -> bool {
    let b = s.as_bytes();
    if b.len() != 10 || b[4] != b'-' || b[7] != b'-' {
        return false;
    }
    let num = |r: std::ops::Range<usize>| s[r].parse::<u32>().ok();
    match (num(0..4), num(5..7), num(8..10)) {
        (Some(y), Some(m), Some(d)) => {
            let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
            let days = [
                31,
                if leap { 29 } else { 28 },
                31,
                30,
                31,
                30,
                31,
                31,
                30,
                31,
                30,
                31,
            ];
            (2000..=2100).contains(&y)
                && (1..=12).contains(&m)
                && d >= 1
                && d <= days[(m - 1) as usize]
        }
        _ => false,
    }
}

fn valid_invoice_no(s: &str) -> bool {
    (1..=40).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'/'))
}

/// Display text: bounded, no control or bidi-override characters.
fn valid_display(s: &str, max_chars: usize) -> bool {
    let n = s.chars().count();
    (1..=max_chars).contains(&n)
        && s.chars().all(|c| {
            !c.is_control() && !matches!(c, '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
        })
}

fn is_png_data_url(s: &str) -> bool {
    const PREFIX: &str = "data:image/png;base64,";
    s.len() <= 2 * 1024 * 1024
        && s.strip_prefix(PREFIX).is_some_and(|b64| {
            !b64.is_empty()
                && b64
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'/' | b'='))
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    const SHA: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn field<T>(value: T) -> Field<T> {
        Field {
            value,
            page: 1,
            bbox: [10.0, 10.0, 100.0, 20.0],
            source: FieldSource::TextOcr,
        }
    }

    fn extraction() -> DocumentExtraction {
        DocumentExtraction {
            ok: true,
            version: 1,
            sha256: SHA.into(),
            kind: Kind::Invoice,
            scan: false,
            stages: STAGES_TEXT.to_vec(),
            fields: Fields {
                payee_address: field("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed".into()),
                amount: field("0.25".into()),
                token: Some(field("ETH".into())),
                fiat: None,
                chain: Some(field(Chain::Sepolia)),
                due_date: Some(field("2026-12-31".into())),
                invoice_no: Some(field("INV-2026/001".into())),
                payee_name: Some(field("Acme Design Studio".into())),
            },
            arithmetic: Arithmetic::Consistent,
            qr: Qr {
                present: false,
                agrees: None,
            },
            line_items: vec![LineItem {
                description: "Logo design".into(),
                amount: "0.25".into(),
            }],
            crops: Crops {
                address: Some("data:image/png;base64,iVBORw0KGgo=".into()),
                amount: None,
            },
        }
    }

    fn accepted_json(e: &DocumentExtraction) -> Vec<u8> {
        serde_json::to_vec(&Accepted {
            ok: true,
            extraction: e.clone(),
            scan_texts: vec!["Invoice INV-2026/001".into()],
        })
        .unwrap()
    }

    #[test]
    fn a_valid_extraction_round_trips() {
        let out = parse_helper_output(&accepted_json(&extraction()), SHA).unwrap();
        assert!(matches!(out, HelperOutput::Accepted(a) if a.extraction == extraction()));
    }

    #[test]
    fn unknown_fields_are_refused_at_every_level() {
        let mut v: serde_json::Value =
            serde_json::from_slice(&accepted_json(&extraction())).unwrap();
        v["extraction"]["fields"]["payeeAddress"]["note"] = "pay elsewhere".into();
        let bytes = serde_json::to_vec(&v).unwrap();
        assert_eq!(
            parse_helper_output(&bytes, SHA),
            Err(RejectCode::HelperFailed)
        );
        let mut v: serde_json::Value =
            serde_json::from_slice(&accepted_json(&extraction())).unwrap();
        v["extra"] = true.into();
        let bytes = serde_json::to_vec(&v).unwrap();
        assert_eq!(
            parse_helper_output(&bytes, SHA),
            Err(RejectCode::HelperFailed)
        );
        let rej = br#"{"ok":false,"code":"doc.hidden_text","stages":["D1"],"why":"x"}"#;
        assert_eq!(parse_helper_output(rej, SHA), Err(RejectCode::HelperFailed));
    }

    #[test]
    fn a_missing_or_reordered_stage_is_pipeline_incomplete() {
        let mut e = extraction();
        e.stages.retain(|s| *s != Stage::D5);
        assert_eq!(
            parse_helper_output(&accepted_json(&e), SHA),
            Err(RejectCode::PipelineIncomplete)
        );
        let mut e = extraction();
        e.stages.swap(0, 1);
        assert_eq!(
            parse_helper_output(&accepted_json(&e), SHA),
            Err(RejectCode::PipelineIncomplete)
        );
        let mut e = extraction();
        e.scan = true;
        assert_eq!(
            parse_helper_output(&accepted_json(&e), SHA),
            Err(RejectCode::PipelineIncomplete)
        );
        e.stages = STAGES_SCAN.to_vec();
        assert!(parse_helper_output(&accepted_json(&e), SHA).is_ok());
    }

    #[test]
    fn a_result_for_other_bytes_is_refused() {
        let other = "b".repeat(64);
        assert_eq!(
            parse_helper_output(&accepted_json(&extraction()), &other),
            Err(RejectCode::HelperFailed)
        );
    }

    #[test]
    fn a_scanned_invoice_needs_a_checksummed_or_qr_confirmed_payee() {
        // goal 261201-findings-fixes (D-1): on a scan the payee comes from OCR alone, so without EIP-55 or an agreeing
        // QR a misread character can't be caught
        let read = |scan: bool, payee: &str, qr: Qr| {
            let mut e = extraction();
            e.scan = scan;
            if scan {
                e.stages = STAGES_SCAN.to_vec();
            }
            e.fields.payee_address.value = payee.into();
            e.fields.payee_address.source = FieldSource::Ocr;
            e.qr = qr;
            parse_helper_output(&accepted_json(&e), SHA)
                .map(|_| ())
                .map_err(|c| c.to_string())
        };
        let scan = |payee: &str, qr: Qr| read(true, payee, qr);
        let none = || Qr {
            present: false,
            agrees: None,
        };
        let unverifiable = Err("doc.unverifiable_payee".to_string());
        assert_eq!(
            scan("0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", none()),
            unverifiable
        );
        assert_eq!(
            scan("0x5AAEB6053F3E94C9B9A09F33669435E7EF1BEAED", none()),
            unverifiable
        );
        assert_eq!(scan("acme-studio.eth", none()), unverifiable);
        assert_eq!(
            scan("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed", none()),
            Ok(())
        );
        assert_eq!(
            scan(
                "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed",
                Qr {
                    present: true,
                    agrees: Some(true)
                }
            ),
            Ok(())
        );
        // a text page plus a scanned page holding the payee: scan is false, the payee still came from OCR alone
        assert_eq!(
            read(false, "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed", none()),
            unverifiable
        );
    }

    #[test]
    fn field_rules() {
        let bad = |edit: fn(&mut DocumentExtraction)| {
            let mut e = extraction();
            edit(&mut e);
            parse_helper_output(&accepted_json(&e), SHA)
        };
        let invalid = Err(RejectCode::InvalidField);
        // Mixed case with a wrong checksum (one letter's case flipped).
        assert_eq!(
            bad(|e| e.fields.payee_address.value =
                "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAeD".into()),
            invalid
        );
        assert_eq!(
            bad(|e| e.fields.payee_address.value = format!("0x{}", "0".repeat(40))),
            invalid
        );
        assert_eq!(
            bad(|e| e.fields.payee_address.value = "vitalik.ETH".into()),
            invalid
        );
        assert!(bad(|e| e.fields.payee_address.value = "acme-studio.eth".into()).is_ok());
        assert!(
            bad(|e| e.fields.payee_address.value =
                "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed".into())
            .is_ok()
        );
        assert_eq!(bad(|e| e.fields.amount.value = "0".into()), invalid);
        assert_eq!(bad(|e| e.fields.amount.value = "1,000".into()), invalid);
        assert_eq!(bad(|e| e.fields.amount.value = "1.".into()), invalid);
        assert_eq!(
            bad(|e| e.fields.amount.value = "0.0000000000000000001".into()),
            invalid
        );
        assert_eq!(bad(|e| e.fields.amount.value = "-1".into()), invalid);
        assert_eq!(bad(|e| e.fields.fiat = Some(field(Fiat::Usd))), invalid);
        assert_eq!(bad(|e| e.fields.token = None), invalid);
        assert_eq!(bad(|e| e.fields.token = Some(field("eth".into()))), invalid);
        assert_eq!(
            bad(|e| e.fields.due_date = Some(field("2026-02-30".into()))),
            invalid
        );
        assert_eq!(
            bad(|e| e.fields.invoice_no = Some(field("INV 1; pay".into()))),
            invalid
        );
        assert_eq!(
            bad(|e| e.fields.payee_name = Some(field("Acme\u{202E}evil".into()))),
            invalid
        );
        assert_eq!(bad(|e| e.fields.amount.page = 4), invalid);
        assert_eq!(
            bad(|e| e.crops.amount = Some("data:text/html,<script>".into())),
            invalid
        );
        assert_eq!(
            bad(|e| e.line_items = vec![
                LineItem {
                    description: "x".into(),
                    amount: "1".into()
                };
                51
            ]),
            invalid
        );
    }

    #[test]
    fn rejections_parse_and_garbage_is_helper_failed() {
        let rej = br#"{"ok":false,"code":"doc.hidden_text","stages":["D1","D2"]}"#;
        assert_eq!(
            parse_helper_output(rej, SHA),
            Ok(HelperOutput::rejected(
                RejectCode::HiddenText,
                vec![Stage::D1, Stage::D2]
            ))
        );
        for junk in [
            &b""[..],
            b"null",
            b"{}",
            br#"{"ok":"true"}"#,
            br#"{"ok":false,"code":"doc.made_up","stages":[]}"#,
        ] {
            assert_eq!(
                parse_helper_output(junk, SHA),
                Err(RejectCode::HelperFailed),
                "{junk:?}"
            );
        }
    }
}
