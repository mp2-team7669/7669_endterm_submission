//! D6 layout, D8 "is it an invoice", D9 fields (spec §3.1, §3.4). Built only from what D5 let through: visible
//! text-layer words (payment-shaped ones only when OCR read them the same) or, on a scanned page, OCR words.
//!
//! - D6: words → lines (by vertical centre) → cells (split at wide gaps). A label's value is the rest of its cell, the
//!   next cell on the line, or the cell below it.
//! - D9 payee: an address / ENS name labelled as where to pay (pay to, payee, wallet, recipient, remit to, …), never
//!   one labelled from / bill to / customer. Two different payees → `doc.multiple_payees`. A verified QR can supply it.
//! - D9 amount: amount due > balance due > total due > grand total > total, never subtotal; its token (the symbol
//!   after it) or fiat (an ISO code next to it, or `$` `€` `£` `₹` `¥` before it). A European-format number fails
//!   closed (`doc.invalid_field`).
//! - D9 chain (the network a "network" / "chain" label names, from a fixed word list; one not on it is `other`, and
//!   its text never leaves the helper; goal 261201-doc-networks), due date (ISO), invoice number, payee
//!   name (display only), line items (display only) and the arithmetic check.
//! - D8: a payee, an amount with a token or currency, and an invoice cue, or `doc.not_invoice`.

use paws_doclaunch::{
    Arithmetic, Chain, Fiat, Field, FieldSource, LineItem, RejectCode, valid_payee,
};

use crate::visibility::{core, payment_shaped};

/// A word on a page, in points with the origin at the top left: `[x0, top, x1, bottom]`.
#[derive(Debug, Clone, PartialEq)]
pub struct Tok {
    pub text: String,
    pub bbox: [f32; 4],
    pub page: u32,
    /// For payment-shaped words: OCR read the same there (always true on a scanned page, where OCR is the source).
    pub verified: bool,
    pub source: FieldSource,
}

/// A line split into cells; each cell is a run of words without a wide gap.
#[derive(Debug, Clone)]
pub struct Line {
    pub cells: Vec<Vec<Tok>>,
}

impl Line {
    pub fn text(&self) -> String {
        self.cells
            .iter()
            .map(|c| cell_text(c))
            .collect::<Vec<_>>()
            .join("  ")
    }
}

fn cell_text(cell: &[Tok]) -> String {
    cell.iter()
        .map(|t| t.text.as_str())
        .collect::<Vec<_>>()
        .join(" ")
}

fn x_overlap(a: &[Tok], b: &[Tok]) -> bool {
    let span = |c: &[Tok]| {
        (
            c.iter().map(|t| t.bbox[0]).fold(f32::INFINITY, f32::min),
            c.iter()
                .map(|t| t.bbox[2])
                .fold(f32::NEG_INFINITY, f32::max),
        )
    };
    let ((a0, a1), (b0, b1)) = (span(a), span(b));
    a0 < b1 && b0 < a1
}

/// D6: tokens of one page → lines top to bottom, each split into cells at gaps wider than 2.5 line heights.
pub fn lines_of(mut toks: Vec<Tok>) -> Vec<Line> {
    toks.sort_by(|a, b| a.bbox[1].total_cmp(&b.bbox[1]));
    let mut rows: Vec<Vec<Tok>> = Vec::new();
    for t in toks {
        let centre = (t.bbox[1] + t.bbox[3]) / 2.0;
        match rows.last_mut() {
            Some(row)
                if row
                    .iter()
                    .any(|r| centre >= r.bbox[1] && centre <= r.bbox[3]) =>
            {
                row.push(t)
            }
            _ => rows.push(vec![t]),
        }
    }
    rows.into_iter()
        .map(|mut row| {
            row.sort_by(|a, b| a.bbox[0].total_cmp(&b.bbox[0]));
            let height = row
                .iter()
                .map(|t| t.bbox[3] - t.bbox[1])
                .fold(0.0f32, f32::max)
                .max(1.0);
            let mut cells: Vec<Vec<Tok>> = Vec::new();
            for t in row {
                match cells.last_mut() {
                    Some(c)
                        if t.bbox[0] - c.last().map_or(t.bbox[0], |l| l.bbox[2])
                            <= 2.5 * height =>
                    {
                        c.push(t)
                    }
                    _ => cells.push(vec![t]),
                }
            }
            Line { cells }
        })
        .collect()
}

const PAY_CUES: &[&str] = &[
    "pay to",
    "payee",
    "pay-to",
    "recipient",
    "wallet",
    "payment address",
    "send to",
    "send payment to",
    "remit to",
    "beneficiary",
    "deposit address",
    "receiving address",
    "settlement address",
    "pay this address",
];
const NOT_PAYEE_CUES: &[&str] = &[
    "from",
    "issuer",
    "billed by",
    "sender",
    "payer",
    "bill to",
    "billed to",
    "customer",
    "buyer",
    "client",
    "refund",
];
/// Highest priority first; `total` never matches inside `subtotal`.
const AMOUNT_LABELS: &[&str] = &[
    "amount due",
    "balance due",
    "total due",
    "grand total",
    "total",
];
const DUE_LABELS: &[&str] = &["due date", "payment due", "due by", "due on", "pay by"];
const NUMBER_LABELS: &[&str] = &[
    "invoice number",
    "invoice no",
    "invoice #",
    "invoice id",
    "number",
    "no.",
    "#",
];
const CHAIN_LABELS: &[&str] = &["network", "chain", "blockchain"];
/// Network names. The generic Ethereum words count only when no other network is named ("Ethereum Sepolia" is
/// Sepolia, "Base Mainnet" Base, "OP Mainnet" Optimism); two other networks named at once ("Base Sepolia", an L2
/// testnet) are `other`, never Sepolia.
const NETWORK_WORDS: &[(&str, Chain)] = &[
    ("sepolia", Chain::Sepolia),
    ("holesky", Chain::Holesky),
    ("polygon", Chain::Polygon),
    ("matic", Chain::Polygon),
    ("arbitrum", Chain::Arbitrum),
    ("optimism", Chain::Optimism),
    ("op mainnet", Chain::Optimism),
    ("base", Chain::Base),
    ("bnb", Chain::Bnb),
    ("bsc", Chain::Bnb),
    ("binance", Chain::Bnb),
    ("avalanche", Chain::Avalanche),
    ("avax", Chain::Avalanche),
    ("bitcoin", Chain::Bitcoin),
    ("btc", Chain::Bitcoin),
    ("solana", Chain::Solana),
    ("tron", Chain::Tron),
    ("trc-20", Chain::Tron),
    ("trc20", Chain::Tron),
    ("ethereum", Chain::Ethereum),
    ("mainnet", Chain::Ethereum),
    ("erc-20", Chain::Ethereum),
    ("erc20", Chain::Ethereum),
];
const INVOICE_CUES: &[&str] = &[
    "invoice",
    "bill",
    "amount due",
    "balance due",
    "payment request",
    "due date",
];

fn lower(s: &str) -> String {
    s.to_lowercase()
}

/// `label` occurs in `text` as whole words (so `total` doesn't match `subtotal`).
fn has_label(text: &str, label: &str) -> bool {
    let t = lower(text);
    let mut from = 0;
    while let Some(i) = t[from..].find(label) {
        let start = from + i;
        let end = start + label.len();
        let before_ok = start == 0 || !t[..start].chars().last().is_some_and(char::is_alphanumeric);
        let after_ok =
            end == t.len() || !t[end..].chars().next().is_some_and(char::is_alphanumeric);
        if before_ok && after_ok {
            return true;
        }
        from = start + label.len().max(1);
    }
    false
}

/// The value tokens for a label: the rest of the cell after the label, then the next cell on the line, then the cell
/// right below (stacked labels).
fn value_tokens<'a>(lines: &'a [Line], li: usize, ci: usize, label: &str) -> Vec<&'a Tok> {
    let cell = &lines[li].cells[ci];
    let mut out: Vec<&Tok> = Vec::new();
    // Tokens after the label's last word inside the same cell (a symbol label like `#` matches the token holding it).
    let last = label.split_whitespace().last().unwrap_or(label);
    let last_core = last.trim_matches(|c: char| !c.is_alphanumeric());
    let pos = cell.iter().position(|t| {
        if last_core.is_empty() {
            t.text.contains(last)
        } else {
            lower(core(&t.text)) == last_core
        }
    });
    if let Some(pos) = pos {
        out.extend(cell.iter().skip(pos + 1));
    }
    if let Some(next) = lines[li].cells.get(ci + 1) {
        out.extend(next.iter());
    }
    if let Some(below) = lines
        .get(li + 1)
        .and_then(|l| l.cells.iter().find(|c| x_overlap(c, cell)))
    {
        out.extend(below.iter());
    }
    out
}

/// Every `(line, cell)` whose text carries `label`.
fn find_label(lines: &[Line], label: &str) -> Vec<(usize, usize)> {
    let mut out = Vec::new();
    for (li, l) in lines.iter().enumerate() {
        for (ci, c) in l.cells.iter().enumerate() {
            if has_label(&cell_text(c), label) {
                out.push((li, ci));
            }
        }
    }
    out
}

fn is_address(t: &str) -> bool {
    let c = core(t);
    (c.len() == 42 && c.starts_with("0x") && c[2..].bytes().all(|b| b.is_ascii_hexdigit()))
        || is_ens(c)
}

fn is_ens(c: &str) -> bool {
    c.ends_with(".eth")
        && c.len() > 4
        && c.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'-')
}

/// On a scanned page OCR is the only source: a token shaped like an address (`Ox…`, `i` for `1`) is read with the
/// same safe folding as D5 (only letters that can't be hex). The address's EIP-55 checksum (D9) still catches any
/// misread that folding can't fix, so a wrong address fails closed instead of being used.
pub fn scan_token(text: &str) -> String {
    let c = core(text);
    let folded: String = c
        .chars()
        .enumerate()
        .map(|(i, ch)| match (i, ch) {
            (1, 'x' | 'X') => 'x',
            (_, 'O' | 'o') => '0',
            (_, 'I' | 'i' | 'l' | 'L' | '|') => '1',
            (_, 'S' | 's') => '5',
            (_, 'Z' | 'z') => '2',
            (_, 'g') => '9',
            (_, ch) => ch,
        })
        .collect();
    let is_addr = folded.len() == 42
        && folded.starts_with("0x")
        && folded[2..].bytes().all(|b| b.is_ascii_hexdigit());
    if is_addr {
        text.replacen(c, &folded, 1)
    } else {
        text.to_owned()
    }
}

/// A printed amount as a plain decimal: `1,250.00` → `1250.00`, `$0.25` → `0.25`. A European format (`1.250,00`,
/// `0,25`) or anything unclear → `None`.
pub fn normalise_amount(raw: &str) -> Option<String> {
    let s = core(raw.trim_start_matches(['$', '€', '£']));
    if s.is_empty()
        || !s
            .bytes()
            .all(|b| b.is_ascii_digit() || b == b'.' || b == b',')
    {
        return None;
    }
    let int_frac: (&str, &str) = match (s.rfind('.'), s.rfind(',')) {
        (Some(d), Some(c)) if d > c => (&s[..d], &s[d + 1..]),
        (Some(_), Some(_)) => return None,
        (Some(d), None) => (&s[..d], &s[d + 1..]),
        (None, Some(_)) => (s, ""),
        (None, None) => (s, ""),
    };
    let (int, frac) = int_frac;
    if int.contains('.') || frac.contains(',') || frac.contains('.') {
        return None;
    }
    let digits = if int.contains(',') {
        let groups: Vec<&str> = int.split(',').collect();
        let ok = (1..=3).contains(&groups[0].len()) && groups[1..].iter().all(|g| g.len() == 3);
        if !ok {
            return None;
        }
        groups.concat()
    } else {
        int.to_owned()
    };
    if digits.is_empty() || (s.contains('.') && frac.is_empty()) {
        return None;
    }
    let digits = digits.trim_start_matches('0');
    let digits = if digits.is_empty() { "0" } else { digits };
    Some(if frac.is_empty() {
        digits.to_owned()
    } else {
        format!("{digits}.{frac}")
    })
}

/// Fixed-point value of a decimal string, 18 places (for the arithmetic check).
fn to_units(s: &str) -> Option<i128> {
    let (int, frac) = s.split_once('.').unwrap_or((s, ""));
    if frac.len() > 18 {
        return None;
    }
    let int: i128 = int.parse().ok()?;
    let frac_v: i128 = if frac.is_empty() {
        0
    } else {
        format!("{frac:0<18}").parse().ok()?
    };
    int.checked_mul(10i128.pow(18))?.checked_add(frac_v)
}

fn field<T>(value: T, t: &Tok) -> Field<T> {
    Field {
        value,
        page: t.page,
        bbox: t.bbox.map(f64::from),
        source: t.source,
    }
}

/// The first verified, payment-shaped number among `toks`, normalised, with its token.
fn first_amount<'a>(toks: &[&'a Tok]) -> Option<(String, &'a Tok)> {
    toks.iter().find_map(|t| {
        let usable = t.verified
            && payment_shaped(&t.text)
            && !is_address(&t.text)
            && !looks_like_date(&t.text);
        if usable {
            normalise_amount(&t.text).map(|a| (a, *t))
        } else {
            None
        }
    })
}

fn looks_like_date(t: &str) -> bool {
    let c = core(t);
    let b = c.as_bytes();
    b.len() == 10
        && b[4] == b'-'
        && b[7] == b'-'
        && c.bytes().filter(u8::is_ascii_digit).count() == 8
}

/// The fiat a currency symbol stands for (`$` is USD, as on every invoice PAWS can pay).
fn fiat_symbol(text: &str) -> Option<Fiat> {
    match text.trim_start().chars().next()? {
        '$' => Some(Fiat::Usd),
        '€' => Some(Fiat::Eur),
        '£' => Some(Fiat::Gbp),
        '₹' => Some(Fiat::Inr),
        '¥' => Some(Fiat::Jpy),
        _ => None,
    }
}

/// The currency of an amount: a symbol before it, or the code or symbol right after (or before) it. A fiat code
/// (`EUR`) is fiat; any other uppercase code is a token.
fn currency(toks: &[&Tok], amount: &Tok) -> (Option<String>, Option<Fiat>) {
    // a code next to the amount beats a bare symbol: "$1,250.00 CAD" is CAD, not USD
    let i = toks
        .iter()
        .position(|t| std::ptr::eq(*t, amount))
        .unwrap_or(0);
    let around = toks
        .get(i + 1)
        .into_iter()
        .chain(i.checked_sub(1).and_then(|j| toks.get(j)));
    for t in around {
        let c = core(&t.text);
        if let Some(f) = Fiat::from_code(c).or_else(|| {
            (t.text.trim().chars().count() == 1)
                .then(|| fiat_symbol(&t.text))
                .flatten()
        }) {
            return (None, Some(f));
        }
        if (2..=11).contains(&c.len())
            && c.bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            && c.bytes().any(|b| b.is_ascii_uppercase())
        {
            return (Some(c.to_owned()), None);
        }
    }
    (None, fiat_symbol(&amount.text))
}

/// What D9 extracts before the QR check and validation.
#[derive(Debug)]
pub struct Extracted {
    pub payee: Option<Field<String>>,
    pub amount: Field<String>,
    pub token: Option<Field<String>>,
    pub fiat: Option<Field<Fiat>>,
    pub chain: Option<Field<Chain>>,
    pub due_date: Option<Field<String>>,
    pub invoice_no: Option<Field<String>>,
    pub payee_name: Option<Field<String>>,
    pub arithmetic: Arithmetic,
    pub line_items: Vec<LineItem>,
}

/// D8 + D9 over every page's lines (page order).
pub fn extract(pages: &[Vec<Line>]) -> Result<Extracted, RejectCode> {
    let all: Vec<Line> = pages.iter().flatten().cloned().collect();
    let text = lower(&all.iter().map(Line::text).collect::<Vec<_>>().join("\n"));

    let payee = payee(&all)?;
    let (amount, amount_tok, token, fiat) = amount(&all)?.ok_or(RejectCode::NotInvoice)?;
    let invoice_cue = INVOICE_CUES.iter().any(|c| has_label(&text, c));
    // D8: the QR may still supply a payee, so only the amount, its currency and the cue are required here.
    if !invoice_cue || (token.is_none() && fiat.is_none()) {
        return Err(RejectCode::NotInvoice);
    }
    let chain = chain(&all)?;
    Ok(Extracted {
        payee,
        amount: field(amount, &amount_tok),
        token: token.map(|t| field(t, &amount_tok)),
        fiat: fiat.map(|f| field(f, &amount_tok)),
        chain,
        due_date: labelled(&all, DUE_LABELS, |t| looks_like_date(&t.text) && t.verified)
            .map(|t| field(core(&t.text).to_owned(), t)),
        invoice_no: labelled(&all, NUMBER_LABELS, |t| {
            valid_invoice_no(core(&t.text)) && !is_address(&t.text)
        })
        .map(|t| field(core(&t.text).to_owned(), t)),
        payee_name: payee_name(pages),
        arithmetic: arithmetic(&all),
        line_items: line_items(&all),
    })
}

fn valid_invoice_no(c: &str) -> bool {
    (1..=40).contains(&c.len())
        && c.bytes().any(|b| b.is_ascii_digit())
        && c.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'/'))
}

fn labelled<'a>(lines: &'a [Line], labels: &[&str], ok: impl Fn(&Tok) -> bool) -> Option<&'a Tok> {
    labels.iter().find_map(|label| {
        find_label(lines, label).into_iter().find_map(|(li, ci)| {
            value_tokens(lines, li, ci, label)
                .into_iter()
                .find(|t| ok(t))
        })
    })
}

fn payee(lines: &[Line]) -> Result<Option<Field<String>>, RejectCode> {
    let mut found: Vec<&Tok> = Vec::new();
    for (li, l) in lines.iter().enumerate() {
        for (ci, cell) in l.cells.iter().enumerate() {
            for (ti, t) in cell.iter().enumerate() {
                if !is_address(&t.text) || !t.verified {
                    continue;
                }
                // The label: words before it in the cell, else the previous cell, else the cell above.
                let before = cell_text(&cell[..ti]);
                let label = if !before.trim().is_empty() {
                    before
                } else if ci > 0 {
                    cell_text(&l.cells[ci - 1])
                } else {
                    li.checked_sub(1)
                        .and_then(|p| lines[p].cells.iter().find(|c| x_overlap(c, cell)))
                        .map(|c| cell_text(c))
                        .unwrap_or_default()
                };
                let pay = PAY_CUES.iter().any(|c| has_label(&label, c));
                let not = NOT_PAYEE_CUES.iter().any(|c| has_label(&label, c));
                if pay && !not {
                    found.push(t);
                }
            }
        }
    }
    let first = found.first().copied();
    if found
        .iter()
        .any(|t| !core(&t.text).eq_ignore_ascii_case(core(first.map_or("", |f| f.text.as_str()))))
    {
        return Err(RejectCode::MultiplePayees);
    }
    match first {
        Some(t) => {
            let v = core(&t.text).to_owned();
            if !valid_payee(&v) {
                return Err(RejectCode::InvalidField);
            }
            Ok(Some(field(v, t)))
        }
        None => Ok(None),
    }
}

type AmountFound = (String, Tok, Option<String>, Option<Fiat>);

/// The highest-priority labelled amount. A labelled value that is a number but not an unambiguous one (a European
/// `1.234,56`) fails closed with `doc.invalid_field` rather than falling through to a lower label.
fn amount(lines: &[Line]) -> Result<Option<AmountFound>, RejectCode> {
    for label in AMOUNT_LABELS {
        for (li, ci) in find_label(lines, label) {
            let toks = value_tokens(lines, li, ci, label);
            if let Some((a, t)) = first_amount(&toks) {
                let (token, fiat) = currency(&toks, t);
                return Ok(Some((a, t.clone(), token, fiat)));
            }
            let unparseable = toks.iter().any(|t| {
                t.verified
                    && payment_shaped(&t.text)
                    && !is_address(&t.text)
                    && !looks_like_date(&t.text)
                    && normalise_amount(&t.text).is_none()
            });
            if unparseable {
                return Err(RejectCode::InvalidField);
            }
        }
    }
    Ok(None)
}

/// The network the invoice's "network" / "chain" labels name. Two labels naming different networks reject the
/// document (`doc.network_mismatch`); a label word inside a value already read ("Base (Chain ID 8453)") is not one.
fn chain(lines: &[Line]) -> Result<Option<Field<Chain>>, RejectCode> {
    let mut found: Option<Field<Chain>> = None;
    let mut read_lines: Vec<usize> = Vec::new();
    for label in CHAIN_LABELS {
        for (li, ci) in find_label(lines, label) {
            if read_lines.contains(&li) {
                continue;
            }
            read_lines.push(li);
            let toks = value_tokens(lines, li, ci, label);
            let Some(first) = toks.first() else { continue };
            let value = lower(
                &toks
                    .iter()
                    .map(|t| t.text.as_str())
                    .collect::<Vec<_>>()
                    .join(" "),
            );
            let named = network_named(&value);
            match &found {
                Some(f) if f.value != named => return Err(RejectCode::NetworkMismatch),
                Some(_) => {}
                None => found = Some(field(named, first)),
            }
        }
    }
    Ok(found)
}

/// The one network `value` names (see NETWORK_WORDS), or `other`.
fn network_named(value: &str) -> Chain {
    let mut named: Vec<Chain> = NETWORK_WORDS
        .iter()
        .filter(|(word, _)| has_label(value, word))
        .map(|(_, chain)| *chain)
        .collect();
    named.dedup();
    let specific: Vec<Chain> = named
        .iter()
        .copied()
        .filter(|c| *c != Chain::Ethereum)
        .collect();
    match (specific.as_slice(), named.as_slice()) {
        ([one], _) => *one,
        ([], [Chain::Ethereum]) => Chain::Ethereum,
        _ => Chain::Other,
    }
}

/// The first cell of the first line on page 1, when it reads as a name (letters, ≤ 60 characters, not a title word).
fn payee_name(pages: &[Vec<Line>]) -> Option<Field<String>> {
    let first = pages.first()?.first()?.cells.first()?;
    let name = cell_text(first);
    let t = lower(&name);
    let is_title = ["invoice", "receipt", "bill", "statement"]
        .iter()
        .any(|w| has_label(&t, w));
    let letters = name.chars().filter(|c| c.is_alphabetic()).count();
    let ok = !is_title
        && letters >= 2
        && name.chars().count() <= 60
        && !name.chars().any(|c| c.is_control());
    ok.then(|| field(name, &first[0]))
}

fn value_of(lines: &[Line], labels: &[&str]) -> Option<i128> {
    labels.iter().find_map(|label| {
        find_label(lines, label).into_iter().find_map(|(li, ci)| {
            first_amount(&value_tokens(lines, li, ci, label)).and_then(|(a, _)| to_units(&a))
        })
    })
}

/// subtotal + tax − discount = total; total − paid = due; Σ line items = subtotal (or total).
fn arithmetic(lines: &[Line]) -> Arithmetic {
    let subtotal = value_of(lines, &["subtotal", "sub total", "sub-total"]);
    let tax = value_of(lines, &["tax", "vat", "gst"]).unwrap_or(0);
    let discount = value_of(lines, &["discount"]).unwrap_or(0);
    let total = value_of(lines, &["grand total", "total"]);
    let paid = value_of(lines, &["amount paid", "paid"]);
    let due = value_of(lines, &["amount due", "balance due", "total due"]);
    let items: Option<i128> = {
        let units: Vec<i128> = line_items(lines)
            .iter()
            .filter_map(|i| to_units(&i.amount))
            .collect();
        (!units.is_empty()).then(|| units.iter().sum())
    };
    let mut checks = Vec::new();
    if let (Some(s), Some(t)) = (subtotal, total) {
        checks.push(s + tax - discount == t);
    }
    if let (Some(t), Some(p), Some(d)) = (total, paid, due) {
        checks.push(t - p == d);
    }
    if let (Some(sum), Some(s)) = (items, subtotal.or(total)) {
        checks.push(sum == s);
    }
    match (checks.is_empty(), checks.iter().all(|c| *c)) {
        (false, true) => Arithmetic::Consistent,
        (false, false) => Arithmetic::Inconsistent,
        (true, _) if items.is_some() => Arithmetic::Computed,
        _ => Arithmetic::Absent,
    }
}

/// Rows between a header (description / item + amount / total / price) and the first summary line.
fn line_items(lines: &[Line]) -> Vec<LineItem> {
    let is_header = |l: &Line| {
        let t = lower(&l.text());
        ["description", "item", "service"]
            .iter()
            .any(|w| has_label(&t, w))
            && ["amount", "total", "price", "rate"]
                .iter()
                .any(|w| has_label(&t, w))
    };
    let is_summary = |l: &Line| {
        let t = lower(&l.text());
        [
            "subtotal",
            "sub total",
            "total",
            "tax",
            "vat",
            "amount due",
            "balance due",
        ]
        .iter()
        .any(|w| has_label(&t, w))
    };
    let Some(start) = lines.iter().position(is_header) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for l in lines[start + 1..].iter().take_while(|l| !is_summary(l)) {
        let toks: Vec<&Tok> = l.cells.iter().flatten().collect();
        let Some(last_num) = toks
            .iter()
            .rposition(|t| payment_shaped(&t.text) && !is_address(&t.text))
        else {
            continue;
        };
        let Some(amount) = normalise_amount(&toks[last_num].text) else {
            continue;
        };
        let first_num = toks
            .iter()
            .position(|t| payment_shaped(&t.text))
            .unwrap_or(last_num);
        let description: String = toks[..first_num]
            .iter()
            .map(|t| t.text.as_str())
            .collect::<Vec<_>>()
            .join(" ");
        let description: String = description
            .chars()
            .filter(|c| !c.is_control())
            .take(120)
            .collect();
        if !description.trim().is_empty() {
            out.push(LineItem {
                description,
                amount,
            });
        }
        if out.len() == 50 {
            break;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn line(cells: &[&[&str]], top: f32) -> Line {
        let mut x = 10.0;
        Line {
            cells: cells
                .iter()
                .map(|words| {
                    let c: Vec<Tok> = words
                        .iter()
                        .map(|w| {
                            let t = Tok {
                                text: (*w).into(),
                                bbox: [x, top, x + 30.0, top + 10.0],
                                page: 1,
                                verified: true,
                                source: FieldSource::TextOcr,
                            };
                            x += 35.0;
                            t
                        })
                        .collect();
                    x += 100.0;
                    c
                })
                .collect(),
        }
    }

    const ADDR: &str = "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed";
    const OTHER: &str = "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359";

    fn invoice(extra: Vec<Line>) -> Vec<Vec<Line>> {
        let mut lines = vec![
            line(&[&["Kestrel", "Creative", "Co."], &["INVOICE"]], 10.0),
            line(&[&["Invoice", "Number:", "ETH-2025-0001"]], 30.0),
            line(&[&["Due", "Date:", "2026-12-31"]], 50.0),
            line(&[&["Pay", "to:", ADDR]], 70.0),
            line(&[&["Description"], &["Amount"]], 90.0),
            line(&[&["Logo", "design"], &["0.20"]], 110.0),
            line(&[&["Brand", "kit"], &["0.05"]], 130.0),
            line(&[&["Subtotal"], &["0.25"]], 150.0),
            line(&[&["Total", "Due"], &["0.25", "ETH"]], 170.0),
        ];
        lines.extend(extra);
        vec![lines]
    }

    #[test]
    fn a_clean_invoice() {
        let e = extract(&invoice(vec![])).unwrap();
        assert_eq!(e.payee.unwrap().value, ADDR);
        assert_eq!(e.amount.value, "0.25");
        assert_eq!(e.token.unwrap().value, "ETH");
        assert!(e.fiat.is_none());
        assert_eq!(e.due_date.unwrap().value, "2026-12-31");
        assert_eq!(e.invoice_no.unwrap().value, "ETH-2025-0001");
        assert_eq!(e.payee_name.unwrap().value, "Kestrel Creative Co.");
        assert_eq!(e.arithmetic, Arithmetic::Consistent);
        assert_eq!(e.line_items.len(), 2);
        assert!(e.chain.is_none());
    }

    #[test]
    fn the_amount_due_wins_and_subtotal_never_counts() {
        let pages = vec![vec![
            line(&[&["Invoice"]], 0.0),
            line(&[&["Pay", "to:", ADDR]], 10.0),
            line(&[&["Subtotal"], &["9.00", "ETH"]], 20.0),
            line(&[&["Total"], &["10.00", "ETH"]], 30.0),
            line(&[&["Paid"], &["4.00", "ETH"]], 40.0),
            line(&[&["Amount", "Due"], &["6.00", "ETH"]], 50.0),
        ]];
        assert_eq!(extract(&pages).unwrap().amount.value, "6.00");
    }

    #[test]
    fn an_address_under_bill_to_or_from_is_not_the_payee() {
        let pages = vec![vec![
            line(&[&["Invoice"]], 0.0),
            line(&[&["Bill", "to:", OTHER]], 10.0),
            line(&[&["Total"], &["1", "ETH"]], 20.0),
        ]];
        assert!(extract(&pages).unwrap().payee.is_none());
    }

    #[test]
    fn two_payees_are_refused() {
        let r = extract(&invoice(vec![line(&[&["Wallet:", OTHER]], 200.0)]));
        assert!(matches!(r, Err(RejectCode::MultiplePayees)));
    }

    #[test]
    fn an_unverified_amount_is_not_used() {
        let mut pages = invoice(vec![]);
        for l in pages[0].iter_mut() {
            for c in l.cells.iter_mut() {
                for t in c.iter_mut() {
                    if t.text == "0.25" {
                        t.verified = false;
                    }
                }
            }
        }
        assert!(matches!(extract(&pages), Err(RejectCode::NotInvoice)));
    }

    #[test]
    fn every_named_network_is_read_and_an_unknown_one_is_other() {
        let network = |words: &[&str]| {
            let mut cells = vec!["Network:"];
            cells.extend_from_slice(words);
            extract(&invoice(vec![line(&[&cells], 200.0)]))
                .unwrap()
                .chain
                .map(|c| c.value)
        };
        assert_eq!(network(&["Sepolia"]), Some(Chain::Sepolia));
        assert_eq!(network(&["Ethereum", "Sepolia"]), Some(Chain::Sepolia));
        assert_eq!(network(&["Ethereum", "Mainnet"]), Some(Chain::Ethereum));
        assert_eq!(network(&["Ethereum"]), Some(Chain::Ethereum));
        assert_eq!(
            network(&["Base", "(Chain", "ID", "8453)"]),
            Some(Chain::Base)
        );
        assert_eq!(network(&["OP", "Mainnet"]), Some(Chain::Optimism));
        assert_eq!(network(&["Arbitrum", "One"]), Some(Chain::Arbitrum));
        assert_eq!(network(&["Polygon", "PoS"]), Some(Chain::Polygon));
        assert_eq!(network(&["BNB", "Smart", "Chain"]), Some(Chain::Bnb));
        assert_eq!(network(&["Solana"]), Some(Chain::Solana));
        assert_eq!(network(&["Lightning"]), Some(Chain::Other));
        assert_eq!(
            network(&["Base", "Sepolia"]),
            Some(Chain::Other),
            "an L2 testnet is not Sepolia"
        );
        assert_eq!(network(&["Arbitrum", "Sepolia"]), Some(Chain::Other));
        assert_eq!(
            network(&["Ethereum", "Sepolia", "or", "Polygon"]),
            Some(Chain::Other)
        );
        assert_eq!(
            network(&["Database"]),
            Some(Chain::Other),
            "a word inside another isn't a network"
        );
    }

    #[test]
    fn fiat_codes_and_symbols_are_fiat_and_other_codes_are_tokens() {
        let unit = |amount: &[&str]| {
            let e = extract(&[vec![
                line(&[&["Invoice"]], 0.0),
                line(&[&["Amount", "Due"], amount], 10.0),
            ]])
            .unwrap();
            (
                e.amount.value,
                e.token.map(|t| t.value),
                e.fiat.map(|f| f.value),
            )
        };
        assert_eq!(
            unit(&["€1,250.00"]),
            ("1250.00".into(), None, Some(Fiat::Eur))
        );
        assert_eq!(
            unit(&["1,250.00", "EUR"]),
            ("1250.00".into(), None, Some(Fiat::Eur))
        );
        assert_eq!(
            unit(&["₹5,000.00"]),
            ("5000.00".into(), None, Some(Fiat::Inr))
        );
        assert_eq!(unit(&["£40.00"]), ("40.00".into(), None, Some(Fiat::Gbp)));
        assert_eq!(
            unit(&["120.00", "usd"]),
            ("120.00".into(), None, Some(Fiat::Usd))
        );
        assert_eq!(
            unit(&["250", "USDC"]),
            ("250".into(), Some("USDC".into()), None)
        );
        assert_eq!(
            unit(&["$1,250.00", "CAD"]),
            ("1250.00".into(), None, Some(Fiat::Cad)),
            "the code beats `$`"
        );
        assert_eq!(
            unit(&["CAD", "$1,250.00"]),
            ("1250.00".into(), None, Some(Fiat::Cad))
        );
    }

    #[test]
    fn two_labels_naming_different_networks_reject_the_invoice() {
        let r = extract(&invoice(vec![
            line(&[&["Network:", "Sepolia"]], 200.0),
            line(&[&["Blockchain:", "Ethereum", "Mainnet"]], 220.0),
        ]));
        assert!(matches!(r, Err(RejectCode::NetworkMismatch)));
        let same = extract(&invoice(vec![
            line(&[&["Network:", "Sepolia"]], 200.0),
            line(&[&["Chain:", "Ethereum", "Sepolia"]], 220.0),
        ]));
        assert_eq!(same.unwrap().chain.map(|c| c.value), Some(Chain::Sepolia));
    }

    #[test]
    fn not_an_invoice() {
        let pages = vec![vec![
            line(&[&["Meeting", "notes"]], 0.0),
            line(&[&["Total"], &["3", "ETH"]], 10.0),
        ]];
        assert!(matches!(extract(&pages), Err(RejectCode::NotInvoice)));
    }

    #[test]
    fn usd_invoices_and_number_formats() {
        let pages = vec![vec![
            line(&[&["Invoice"]], 0.0),
            line(&[&["Amount", "Due"], &["$1,250.00"]], 10.0),
        ]];
        let e = extract(&pages).unwrap();
        assert_eq!(
            (e.amount.value.as_str(), e.fiat.map(|f| f.value)),
            ("1250.00", Some(Fiat::Usd))
        );
        assert_eq!(normalise_amount("1,250.00").as_deref(), Some("1250.00"));
        assert_eq!(normalise_amount("0.0664").as_deref(), Some("0.0664"));
        assert_eq!(
            normalise_amount("1.250,00"),
            None,
            "European format fails closed"
        );
        assert_eq!(normalise_amount("0,25"), None);
        assert_eq!(normalise_amount("12,50"), None);
    }

    #[test]
    fn scan_tokens_fold_only_what_cannot_be_hex() {
        assert_eq!(
            scan_token("Ox5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"),
            "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
        );
        assert_eq!(
            scan_token("Ox5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed,"),
            "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed,"
        );
        assert_eq!(scan_token("Invoice"), "Invoice", "words are untouched");
        assert_eq!(scan_token("0.005"), "0.005");
    }

    #[test]
    fn a_european_amount_fails_closed() {
        let pages = vec![vec![
            line(&[&["Invoice"]], 0.0),
            line(&[&["Pay", "to:", ADDR]], 10.0),
            line(&[&["Amount", "Due"], &["1.234,56", "ETH"]], 20.0),
        ]];
        assert!(matches!(extract(&pages), Err(RejectCode::InvalidField)));
    }

    #[test]
    fn inconsistent_arithmetic_is_reported() {
        let pages = vec![vec![
            line(&[&["Invoice"]], 0.0),
            line(&[&["Subtotal"], &["1.00", "ETH"]], 10.0),
            line(&[&["Total"], &["2.00", "ETH"]], 20.0),
        ]];
        assert_eq!(
            extract(&pages).unwrap().arithmetic,
            Arithmetic::Inconsistent
        );
    }
}
