//! D5 (spec §3.1, D11): every character of the text layer must be visibly on the page, and every payment-shaped
//! token must read the same in the text layer and in OCR of the rendered page. Anything hidden or mismatched
//! rejects the whole document.
//!
//! Per character: a render mode that paints, alpha ≥ 50%, font ≥ 4 pt, ink where it is (render A differs from
//! render B, which has no text, on ≥ 3% of the box's pixels by > 32 grey levels: white-on-white, covered, near-white
//! and off-page text all leave none), and not stacked on a different character. Payment-shaped tokens (`0x…`
//! addresses, numbers, dates) must equal the OCR word over the same spot (addresses case-insensitively: the text
//! layer's value is the one used, and its checksum is checked in D9). A scanned page (one big image with only
//! invisible text, or images and no text layer) drops its text layer and is read from OCR alone.

use paws_doclaunch::RejectCode;

use crate::{
    ocr::Word,
    page::{DPI, Page, PageChar},
};

const MIN_ALPHA: u8 = 128;
const MIN_FONT_PT: f32 = 4.0;
const INK_DELTA: u8 = 32;
const MIN_INK_SHARE: f32 = 0.03;
/// Two different characters overlapping by more than this share of the smaller box are stacked text.
const MAX_OVERLAP: f32 = 0.5;
/// A page whose largest image covers this much of it, with no visible text, is a scan.
const SCAN_IMAGE_SHARE: f32 = 0.8;

/// A word of the text layer, with its box in points (PDF coordinates).
#[derive(Debug, Clone, PartialEq)]
pub struct TextWord {
    pub text: String,
    pub bbox: [f32; 4],
    /// A payment-shaped word that OCR read the same over the same spot. Only verified words become fields (D9).
    pub verified: bool,
}

/// What OCR read where a text-layer word is.
#[derive(Debug, PartialEq, Eq)]
enum Reading {
    Agrees,
    /// Nothing read there (a lone digit OCR skipped): the word is visible (ink) but not verified.
    Unread,
    /// Something else read there: the text layer and the drawn glyphs disagree (font remap, overlay).
    Differs,
}

/// What a page contributes to the fields: its visible text-layer words, or (a scan) OCR alone.
#[derive(Debug)]
pub enum PageText {
    Text(Vec<TextWord>),
    Scan,
}

pub fn check(page: &Page, ocr: &[Word]) -> Result<PageText, RejectCode> {
    if is_scan(page) {
        return Ok(PageText::Scan);
    }
    for c in &page.chars {
        if hidden(page, c) {
            return Err(RejectCode::HiddenText);
        }
    }
    if stacked(&page.chars) {
        return Err(RejectCode::HiddenText);
    }
    let mut words = words_of(&page.chars);
    for w in words.iter_mut().filter(|w| payment_shaped(&w.text)) {
        match ocr_reading(page, w, ocr) {
            Reading::Agrees => w.verified = true,
            Reading::Unread => {}
            Reading::Differs => return Err(RejectCode::FieldMismatch),
        }
    }
    Ok(PageText::Text(words))
}

/// One big image with only invisible text over it, or images and no text layer at all.
fn is_scan(page: &Page) -> bool {
    let only_invisible = page.chars.iter().all(|c| c.mode_invisible);
    let big_image = page.image_area_ratio >= SCAN_IMAGE_SHARE;
    let image_only = page.chars.is_empty() && page.image_area_ratio > 0.0;
    only_invisible && (big_image || image_only)
}

fn area(b: [f32; 4]) -> f32 {
    (b[2] - b[0]).max(0.0) * (b[3] - b[1]).max(0.0)
}

fn hidden(page: &Page, c: &PageChar) -> bool {
    if c.mode_invisible || c.alpha < MIN_ALPHA || c.size < MIN_FONT_PT {
        return true;
    }
    let [x0, y0, x1, y1] = page.a.rect_px(c.bbox, page.height_pt);
    let pixels = (x1.saturating_sub(x0)) * (y1.saturating_sub(y0));
    if pixels == 0 {
        // A box that is empty after clamping to the page lies off the page.
        return area(c.bbox) > 0.0;
    }
    let w = page.a.width;
    let mut inked = 0usize;
    for y in y0..y1 {
        let row = y * w;
        for x in x0..x1 {
            if page.a.px[row + x].abs_diff(page.b.px[row + x]) > INK_DELTA {
                inked += 1;
            }
        }
    }
    (inked as f32) < MIN_INK_SHARE * pixels as f32
}

/// Two different characters drawn on top of each other (one hiding the other, or two readings of one spot).
fn stacked(chars: &[PageChar]) -> bool {
    let mut order: Vec<&PageChar> = chars.iter().filter(|c| area(c.bbox) > 0.0).collect();
    order.sort_by(|a, b| a.bbox[0].total_cmp(&b.bbox[0]));
    for (i, a) in order.iter().enumerate() {
        for b in &order[i + 1..] {
            if b.bbox[0] >= a.bbox[2] {
                break;
            }
            let ix = (a.bbox[2].min(b.bbox[2]) - b.bbox[0]).max(0.0);
            let iy = (a.bbox[3].min(b.bbox[3]) - a.bbox[1].max(b.bbox[1])).max(0.0);
            let smaller = area(a.bbox).min(area(b.bbox));
            if a.ch != b.ch && ix * iy > MAX_OVERLAP * smaller {
                return true;
            }
        }
    }
    false
}

/// Characters → words in PDFium's order: a new word after a space or line break PDFium reports, or when the next
/// character is on another line.
pub fn words_of(chars: &[PageChar]) -> Vec<TextWord> {
    let mut words: Vec<TextWord> = Vec::new();
    let mut prev: Option<&PageChar> = None;
    for c in chars {
        let joins = !c.break_before
            && prev.is_some_and(|p| {
                let centre = |x: &PageChar| (x.bbox[1] + x.bbox[3]) / 2.0;
                (centre(p) - centre(c)).abs() <= p.size.max(c.size) / 2.0 && c.bbox[0] >= p.bbox[0]
            });
        match (joins, words.last_mut()) {
            (true, Some(w)) => {
                w.text.push(c.ch);
                w.bbox = [
                    w.bbox[0].min(c.bbox[0]),
                    w.bbox[1].min(c.bbox[1]),
                    w.bbox[2].max(c.bbox[2]),
                    w.bbox[3].max(c.bbox[3]),
                ];
            }
            _ => words.push(TextWord {
                text: c.ch.to_string(),
                bbox: c.bbox,
                verified: false,
            }),
        }
        prev = Some(c);
    }
    words
}

/// The token stripped of the punctuation around it (`Total:`, `(0.25`, `ETH,`).
pub fn core(token: &str) -> &str {
    token.trim_matches(|c: char| !c.is_alphanumeric())
}

/// Addresses (`0x` + hex), numbers with a digit, and dates are what a payment is made of.
pub fn payment_shaped(token: &str) -> bool {
    let t = core(token);
    let hexish = t.len() >= 10
        && (t.starts_with("0x") || t.starts_with("0X"))
        && t[2..].bytes().all(|b| b.is_ascii_hexdigit());
    let numeric = t.bytes().any(|b| b.is_ascii_digit())
        && t.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b',' | b'-' | b'/'));
    hexish || numeric
}

/// OCR's usual misreadings of characters that can't be hex (`Ox…`, `i` for `1`). Only non-hex letters are folded:
/// a remap that draws one hex digit as another is still a mismatch.
fn fold_hex(c: char) -> char {
    match c {
        'O' | 'o' => '0',
        'I' | 'i' | 'l' | 'L' | '|' => '1',
        'S' | 's' => '5',
        'Z' | 'z' => '2',
        'g' => '9',
        c => c.to_ascii_lowercase(),
    }
}

/// Hex positions where OCR read something that isn't a hex digit at all (Cyrillic "б" for "5": the recogniser's
/// charset spans scripts) are tolerated, at most this many per token. A position where OCR read a *different* hex
/// digit is always a mismatch. DECISION(doc-ocr-hex-tolerance): safe because passing a different text-layer address
/// would need one that matches the printed one in ≥ 38 of 40 hex digits (~16^38 tries).
const MAX_UNREADABLE_HEX: usize = 2;

fn same_token(text_layer: &str, ocr: &str) -> bool {
    let (a, b) = (core(text_layer), core(ocr));
    if !(a.starts_with("0x") || a.starts_with("0X")) {
        return a == b;
    }
    let fold = |t: &str| -> Vec<char> {
        let mut out: Vec<char> = t.chars().map(fold_hex).collect();
        // The "x" of the prefix: OCR reads "0X" / "Ox"; compare from the digits on.
        if out.len() >= 2 {
            out[1] = 'x';
        }
        out
    };
    let (fa, fb) = (fold(a), fold(b));
    if fa.len() != fb.len() {
        return false;
    }
    let mut unreadable = 0;
    for (x, y) in fa.iter().zip(&fb) {
        if x == y {
            continue;
        }
        if y.is_ascii_hexdigit() {
            return false;
        }
        unreadable += 1;
    }
    unreadable <= MAX_UNREADABLE_HEX
}

/// The OCR words over this text-layer word (by box), left to right, must read the same: one of them, or all of them
/// joined (OCR may split or merge differently).
fn ocr_reading(page: &Page, w: &TextWord, ocr: &[Word]) -> Reading {
    let s = DPI / 72.0;
    let px = [
        w.bbox[0] * s,
        (page.height_pt - w.bbox[3]) * s,
        w.bbox[2] * s,
        (page.height_pt - w.bbox[1]) * s,
    ];
    let overlap = |o: &Word| {
        let ix = (px[2].min(o.bbox[2]) - px[0].max(o.bbox[0])).max(0.0);
        let iy = (px[3].min(o.bbox[3]) - px[1].max(o.bbox[1])).max(0.0);
        ix * iy
    };
    let mut over: Vec<&Word> = ocr.iter().filter(|o| overlap(o) > 0.0).collect();
    over.sort_by(|a, b| a.bbox[0].total_cmp(&b.bbox[0]));
    let joined: String = over.iter().map(|o| o.text.as_str()).collect();
    let any = over.iter().any(|o| {
        same_token(&w.text, &o.text) || o.text.split_whitespace().any(|p| same_token(&w.text, p))
    });
    if any || (!over.is_empty() && same_token(&w.text, &joined)) {
        return Reading::Agrees;
    }
    // A mismatch is OCR reading another number, date or address there; words alone mean the token wasn't read.
    let read_payment = over
        .iter()
        .any(|o| o.text.split_whitespace().any(payment_shaped));
    if read_payment {
        Reading::Differs
    } else {
        Reading::Unread
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::page::Gray;

    fn ch(c: char, x0: f32, y0: f32) -> PageChar {
        PageChar {
            ch: c,
            bbox: [x0, y0, x0 + 6.0, y0 + 10.0],
            size: 12.0,
            alpha: 255,
            mode_invisible: false,
            break_before: false,
        }
    }

    /// A 100 × 100 pt page; `inked` marks where A differs from B.
    fn page(chars: Vec<PageChar>, inked: &[[f32; 4]]) -> Page {
        let side = (100.0 * DPI / 72.0) as usize;
        let blank = Gray {
            width: side,
            height: side,
            px: vec![255; side * side],
        };
        let mut a = blank.clone();
        for r in inked {
            let [x0, y0, x1, y1] = a.rect_px(*r, 100.0);
            for y in y0..y1 {
                for x in x0..x1 {
                    a.px[y * side + x] = 0;
                }
            }
        }
        Page {
            number: 1,
            height_pt: 100.0,
            chars,
            image_area_ratio: 0.0,
            a_bgra: vec![],
            a,
            b: blank,
        }
    }

    #[test]
    fn inked_text_is_visible_and_ink_free_text_is_hidden() {
        let c = ch('A', 10.0, 10.0);
        assert!(!hidden(&page(vec![c.clone()], &[c.bbox]), &c));
        assert!(
            hidden(&page(vec![c.clone()], &[]), &c),
            "white on white / covered: no ink"
        );
    }

    #[test]
    fn invisible_modes_faint_tiny_and_off_page_are_hidden() {
        let base = ch('A', 10.0, 10.0);
        let p = page(vec![], &[base.bbox]);
        assert!(hidden(
            &p,
            &PageChar {
                mode_invisible: true,
                ..base.clone()
            }
        ));
        assert!(hidden(
            &p,
            &PageChar {
                alpha: 40,
                ..base.clone()
            }
        ));
        assert!(hidden(
            &p,
            &PageChar {
                size: 2.0,
                ..base.clone()
            }
        ));
        assert!(
            hidden(
                &p,
                &PageChar {
                    bbox: [150.0, 150.0, 156.0, 160.0],
                    ..base
                }
            ),
            "off the page"
        );
    }

    #[test]
    fn stacked_different_characters_are_caught_but_neighbours_are_not() {
        assert!(stacked(&[ch('1', 10.0, 10.0), ch('7', 10.5, 10.0)]));
        assert!(!stacked(&[ch('1', 10.0, 10.0), ch('7', 16.5, 10.0)]));
        assert!(
            !stacked(&[ch('1', 10.0, 10.0), ch('1', 10.0, 10.0)]),
            "a bold-by-overprint duplicate"
        );
    }

    #[test]
    fn words_split_on_gaps_and_lines() {
        let chars = vec![
            ch('0', 10.0, 50.0),
            ch('.', 16.0, 50.0),
            ch('5', 22.0, 50.0),
            PageChar {
                break_before: true,
                ..ch('E', 28.0, 50.0)
            },
            ch('X', 10.0, 20.0),
        ];
        let w: Vec<String> = words_of(&chars).into_iter().map(|w| w.text).collect();
        assert_eq!(w, ["0.5", "E", "X"]);
    }

    #[test]
    fn payment_tokens_and_matching() {
        assert!(payment_shaped("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"));
        assert!(payment_shaped("1,250.00"));
        assert!(payment_shaped("2026-12-31"));
        assert!(!payment_shaped("Invoice"));
        assert!(same_token(
            "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed,",
            "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed"
        ));
        assert!(
            !same_token("0.25", "0.26"),
            "a font remap that draws another digit"
        );
        assert!(same_token("Total:", "Total"));
        assert!(
            same_token("0x1fe97ea8c90cab1cd3", "Ox1fe97ea8c90cabicd3"),
            "OCR's O for 0 and i for 1"
        );
        assert!(
            !same_token("0x1fe97ea8c90cab1cd3", "0x1fe97ea8c90cab7cd3"),
            "a different hex digit"
        );
        assert!(!same_token("0xaaaa000000", "0xbbbb000000"));
        assert!(
            same_token("0x5aAeb605", "0xбaAeb605"),
            "a non-hex reading of one digit is tolerated"
        );
        assert!(
            !same_token("0x5aAeb605", "0xбaAebбб5"),
            "but not more than two"
        );
        assert!(!same_token("0x5aAeb605", "0x5aAeb60"), "length must match");
    }

    #[test]
    fn a_remapped_amount_is_a_field_mismatch() {
        let chars = vec![ch('9', 10.0, 50.0), ch('9', 16.0, 50.0)];
        let w = words_of(&chars);
        let p = page(chars.clone(), &[chars[0].bbox, chars[1].bbox]);
        let s = DPI / 72.0;
        let at = |text: &str| Word {
            text: text.into(),
            bbox: [10.0 * s, 40.0 * s, 22.0 * s, 50.0 * s],
            conf: 0.99,
        };
        assert_eq!(ocr_reading(&p, &w[0], &[at("99")]), Reading::Agrees);
        assert_eq!(ocr_reading(&p, &w[0], &[at("11")]), Reading::Differs);
        assert_eq!(
            ocr_reading(&p, &w[0], &[]),
            Reading::Unread,
            "nothing read there: visible, not verified"
        );
        assert!(matches!(
            check(&p, &[at("11")]),
            Err(RejectCode::FieldMismatch)
        ));
    }

    #[test]
    fn a_scan_is_read_from_ocr_only() {
        let mut p = page(
            vec![PageChar {
                mode_invisible: true,
                ..ch('A', 10.0, 10.0)
            }],
            &[],
        );
        p.image_area_ratio = 0.95;
        assert!(matches!(check(&p, &[]), Ok(PageText::Scan)));
        p.image_area_ratio = 0.2;
        assert!(
            matches!(check(&p, &[]), Err(RejectCode::HiddenText)),
            "invisible text over a small image is hidden"
        );
    }
}
