//! D1, the byte-level half (spec §3.1): what a strict reader checks before PDFium sees the file. A PDF that needs
//! repair, carries active content, hides another format, or inflates past the cap is refused whole.
//!
//! - header `%PDF-1.0`…`%PDF-1.7` or `%PDF-2.0`; only whitespace after the last `%%EOF`;
//! - `startxref` points at a cross-reference section (a table or an xref stream), every `/Prev` section too, and
//!   every in-use entry points at its own `N G obj` (no repair needed; incremental updates allowed);
//! - no `/Encrypt`, JavaScript, `/OpenAction`, `/AA`, `/Launch`, remote/embedded go-to, `/SubmitForm`,
//!   `/ImportData`, `/RichMedia`, embedded files or XFA, in the file or inside object streams (names decoded `#xx`);
//! - stream filters only FlateDecode (inflated and scanned), DCT, JPX or CCITT; FlateDecode output capped in total;
//! - no other format's signature in the file or an inflated stream: ZIP (local header + end record), a PE (`MZ`
//!   with its `PE\0\0` header), ELF, `<html`, `<script`.

use paws_doclaunch::RejectCode;

/// Total inflated bytes across all streams (decompression bombs → `doc.too_large`).
const MAX_INFLATED: usize = 64 * 1024 * 1024;
const MAX_OBJECTS: usize = 20_000;
const MAX_XREF_SECTIONS: usize = 32;

const FORBIDDEN_NAMES: &[&[u8]] = &[
    b"Encrypt",
    b"JS",
    b"JavaScript",
    b"OpenAction",
    b"AA",
    b"Launch",
    b"GoToR",
    b"GoToE",
    b"SubmitForm",
    b"ImportData",
    b"RichMedia",
    b"EmbeddedFile",
    b"EmbeddedFiles",
    b"XFA",
];

pub fn check(bytes: &[u8]) -> Result<(), RejectCode> {
    header(bytes)?;
    let eof = trailing(bytes)?;
    let streams = streams(bytes)?;
    let mut inflated_total = 0usize;
    let mut decoded: Vec<Vec<u8>> = Vec::new();
    for s in &streams {
        let (bytes, image) = decode(s, MAX_INFLATED - inflated_total)?;
        if s.filter.flate {
            inflated_total += bytes.len();
        }
        if image {
            if has_foreign_signature(&bytes) {
                return Err(RejectCode::Polyglot);
            }
        } else {
            decoded.push(bytes);
        }
    }
    // Names and signatures: everything outside streams, and every stream we could decode.
    let outside = outside_streams(bytes, &streams);
    for region in outside
        .iter()
        .copied()
        .chain(decoded.iter().map(Vec::as_slice))
    {
        if has_forbidden_name(region) {
            return Err(RejectCode::UnsafeStructure);
        }
        if has_foreign_signature(region) {
            return Err(RejectCode::Polyglot);
        }
    }
    if count_objects(bytes) > MAX_OBJECTS {
        return Err(RejectCode::UnsafeStructure);
    }
    xref(bytes, eof)
}

fn header(b: &[u8]) -> Result<(), RejectCode> {
    if !b.starts_with(b"%PDF-") {
        return Err(RejectCode::NotPdf);
    }
    let v = b.get(5..8).ok_or(RejectCode::UnsafeStructure)?;
    let ok_version = matches!(v, [b'1', b'.', b'0'..=b'7']) || v == b"2.0";
    let ends = b.get(8).is_some_and(|c| matches!(c, b'\r' | b'\n' | b' '));
    if ok_version && ends {
        Ok(())
    } else {
        Err(RejectCode::UnsafeStructure)
    }
}

fn is_ws(c: u8) -> bool {
    matches!(c, b' ' | b'\t' | b'\r' | b'\n' | b'\x0c' | b'\0')
}

fn is_delim(c: u8) -> bool {
    is_ws(c)
        || matches!(
            c,
            b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
        )
}

fn rfind(hay: &[u8], needle: &[u8]) -> Option<usize> {
    hay.windows(needle.len()).rposition(|w| w == needle)
}

fn find_from(hay: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    hay.get(from..)?
        .windows(needle.len())
        .position(|w| w == needle)
        .map(|p| p + from)
}

/// The offset of the last `%%EOF`; anything but whitespace after it is refused (another format → polyglot).
fn trailing(b: &[u8]) -> Result<usize, RejectCode> {
    let eof = rfind(b, b"%%EOF").ok_or(RejectCode::UnsafeStructure)?;
    let rest = &b[eof + 5..];
    if rest.iter().all(|c| is_ws(*c)) {
        Ok(eof)
    } else if has_foreign_signature(rest) || rest.starts_with(b"PK") {
        Err(RejectCode::Polyglot)
    } else {
        Err(RejectCode::UnsafeStructure)
    }
}

/// A stream's filter chain, in order: any number of text encodings (ASCII85, ASCIIHex, which ReportLab and others
/// put first), then at most one FlateDecode, then at most one image codec (iLovePDF writes Flate over DCT). Anything
/// else is refused.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Filter {
    text: Vec<TextCodec>,
    flate: bool,
    image: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TextCodec {
    Ascii85,
    AsciiHex,
}

struct Stream<'a> {
    /// `[keyword start, endstream end)` in the file.
    span: (usize, usize),
    dict: &'a [u8],
    data: &'a [u8],
    filter: Filter,
}

fn streams(b: &[u8]) -> Result<Vec<Stream<'_>>, RejectCode> {
    let mut out = Vec::new();
    let mut pos = 0;
    while let Some(k) = find_from(b, b"stream", pos) {
        match stream_at(b, k)? {
            Some(s) => {
                pos = s.span.1;
                out.push(s);
            }
            None => pos = k + 6,
        }
    }
    Ok(out)
}

/// The stream whose `stream` keyword starts at `k`, or `None` when those bytes aren't the keyword.
fn stream_at(b: &[u8], k: usize) -> Result<Option<Stream<'_>>, RejectCode> {
    let is_keyword = (k == 0 || is_delim(b[k - 1]))
        && !b[..k].ends_with(b"end")
        && matches!(b.get(k + 6), Some(b'\r' | b'\n'));
    if !is_keyword {
        return Ok(None);
    }
    let mut start = k + 6;
    if b.get(start) == Some(&b'\r') {
        start += 1;
    }
    if b.get(start) == Some(&b'\n') {
        start += 1;
    }
    let end = find_from(b, b"endstream", start).ok_or(RejectCode::UnsafeStructure)?;
    let dict = dict_before(b, k).ok_or(RejectCode::UnsafeStructure)?;
    // The data is the stream's own direct /Length when it fits before endstream; otherwise strip only the one
    // end-of-line marker before endstream (stripping every CR/LF would cut compressed data that ends in 0x0A).
    let direct_len = value_after(dict, b"Length")
        .filter(|v| !v.windows(2).any(|w| w == b" R"))
        .and_then(parse_uint)
        .and_then(|(n, _)| usize::try_from(n).ok())
        .filter(|n| start + n <= end);
    let data_end = match direct_len {
        Some(n) => start + n,
        None if b[..end].ends_with(b"\r\n") && end >= start + 2 => end - 2,
        None if matches!(b.get(end.wrapping_sub(1)), Some(b'\n' | b'\r')) && end > start => end - 1,
        None => end,
    };
    Ok(Some(Stream {
        span: (k, end + 9),
        dict,
        data: &b[start..data_end],
        filter: filter_of(dict)?,
    }))
}

/// The dictionary that ends right before a `stream` keyword.
fn dict_before(b: &[u8], k: usize) -> Option<&[u8]> {
    let close = rfind(&b[..k], b">>")?;
    if !b[close + 2..k].iter().all(|c| is_ws(*c)) {
        return None;
    }
    // Walk back to the matching "<<".
    let mut depth = 0usize;
    let mut i = close + 2;
    while i >= 2 {
        let w = &b[i - 2..i];
        if w == b">>" {
            depth += 1;
            i -= 2;
        } else if w == b"<<" {
            depth -= 1;
            i -= 2;
            if depth == 0 {
                return Some(&b[i..close + 2]);
            }
        } else {
            i -= 1;
        }
    }
    None
}

fn filter_of(dict: &[u8]) -> Result<Filter, RejectCode> {
    let mut f = Filter {
        text: Vec::new(),
        flate: false,
        image: false,
    };
    let Some(v) = value_after(dict, b"Filter") else {
        return Ok(f);
    };
    let names = names_in(v);
    if names.is_empty() || names.len() > 4 {
        return Err(RejectCode::UnsafeStructure);
    }
    for name in &names {
        let text_ok = !f.flate && !f.image;
        match name.as_slice() {
            b"ASCII85Decode" | b"A85" if text_ok => f.text.push(TextCodec::Ascii85),
            b"ASCIIHexDecode" | b"AHx" if text_ok => f.text.push(TextCodec::AsciiHex),
            b"FlateDecode" | b"Fl" if !f.flate && !f.image => f.flate = true,
            b"DCTDecode" | b"DCT" | b"JPXDecode" | b"CCITTFaxDecode" | b"CCF" if !f.image => {
                f.image = true
            }
            _ => return Err(RejectCode::UnsafeStructure),
        }
    }
    Ok(f)
}

/// The stream's bytes after every filter we decode, and whether what's left is image data.
fn decode(s: &Stream<'_>, budget: usize) -> Result<(Vec<u8>, bool), RejectCode> {
    let mut data = s.data.to_vec();
    for codec in &s.filter.text {
        data = match codec {
            TextCodec::Ascii85 => ascii85(&data)?,
            TextCodec::AsciiHex => ascii_hex(&data)?,
        };
    }
    if s.filter.flate {
        data = inflate(&data, budget)?;
    }
    Ok((data, s.filter.image))
}

fn ascii_hex(data: &[u8]) -> Result<Vec<u8>, RejectCode> {
    let mut out = Vec::with_capacity(data.len() / 2);
    let mut high: Option<u8> = None;
    for &c in data {
        if is_ws(c) {
            continue;
        }
        if c == b'>' {
            break;
        }
        let v = hex_val(Some(&c)).ok_or(RejectCode::UnsafeStructure)?;
        match high.take() {
            Some(h) => out.push(h << 4 | v),
            None => high = Some(v),
        }
    }
    if let Some(h) = high {
        out.push(h << 4);
    }
    Ok(out)
}

fn ascii85(data: &[u8]) -> Result<Vec<u8>, RejectCode> {
    let bad = RejectCode::UnsafeStructure;
    let body = data.strip_prefix(b"<~").unwrap_or(data);
    let mut out = Vec::with_capacity(body.len() * 4 / 5);
    let mut group = [0u8; 5];
    let mut n = 0;
    let mut i = 0;
    while i < body.len() {
        let c = body[i];
        i += 1;
        if is_ws(c) {
            continue;
        }
        if c == b'~' {
            if body.get(i) != Some(&b'>') {
                return Err(bad);
            }
            break;
        }
        if c == b'z' && n == 0 {
            out.extend_from_slice(&[0; 4]);
            continue;
        }
        if !(b'!'..=b'u').contains(&c) {
            return Err(bad);
        }
        group[n] = c - b'!';
        n += 1;
        if n == 5 {
            let v = group
                .iter()
                .try_fold(0u32, |acc, d| acc.checked_mul(85)?.checked_add(*d as u32))
                .ok_or(bad)?;
            out.extend_from_slice(&v.to_be_bytes());
            n = 0;
        }
    }
    if n == 1 {
        return Err(bad);
    }
    if n > 1 {
        for g in group.iter_mut().skip(n) {
            *g = 84;
        }
        let v = group
            .iter()
            .try_fold(0u32, |acc, d| acc.checked_mul(85)?.checked_add(*d as u32))
            .ok_or(bad)?;
        out.extend_from_slice(&v.to_be_bytes()[..n - 1]);
    }
    Ok(out)
}

/// The raw text of a key's value inside a dictionary: up to the next key at the same level (good enough for the
/// names, numbers and arrays these checks read).
fn value_after<'a>(dict: &'a [u8], key: &[u8]) -> Option<&'a [u8]> {
    let mut pos = 0;
    while let Some(i) = find_from(dict, b"/", pos) {
        let name_end = i
            + 1
            + dict[i + 1..]
                .iter()
                .position(|c| is_delim(*c))
                .unwrap_or(dict.len() - i - 1);
        if decode_name(&dict[i + 1..name_end]) == key {
            let rest = &dict[name_end..];
            let rest = &rest[rest.iter().position(|c| !is_ws(*c)).unwrap_or(rest.len())..];
            let len = if rest.starts_with(b"[") {
                rest.iter()
                    .position(|c| *c == b']')
                    .map_or(rest.len(), |p| p + 1)
            } else if rest.starts_with(b"/") {
                1 + rest[1..]
                    .iter()
                    .position(|c| is_delim(*c))
                    .unwrap_or(rest.len() - 1)
            } else {
                rest.iter()
                    .position(|c| *c == b'/' || *c == b'>')
                    .unwrap_or(rest.len())
            };
            return Some(&rest[..len]);
        }
        pos = name_end;
    }
    None
}

fn names_in(v: &[u8]) -> Vec<Vec<u8>> {
    let mut out = Vec::new();
    let mut i = 0;
    while i < v.len() {
        if v[i] == b'/' {
            let end = i
                + 1
                + v[i + 1..]
                    .iter()
                    .position(|c| is_delim(*c))
                    .unwrap_or(v.len() - i - 1);
            out.push(decode_name(&v[i + 1..end]));
            i = end;
        } else {
            i += 1;
        }
    }
    out
}

fn decode_name(raw: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(raw.len());
    let mut i = 0;
    while i < raw.len() {
        if raw[i] == b'#'
            && let (Some(h), Some(l)) = (hex_val(raw.get(i + 1)), hex_val(raw.get(i + 2)))
        {
            out.push(h << 4 | l);
            i += 3;
            continue;
        }
        out.push(raw[i]);
        i += 1;
    }
    out
}

fn hex_val(c: Option<&u8>) -> Option<u8> {
    match c? {
        c @ b'0'..=b'9' => Some(c - b'0'),
        c @ b'a'..=b'f' => Some(c - b'a' + 10),
        c @ b'A'..=b'F' => Some(c - b'A' + 10),
        _ => None,
    }
}

fn has_forbidden_name(region: &[u8]) -> bool {
    names_in(region)
        .iter()
        .any(|n| FORBIDDEN_NAMES.contains(&n.as_slice()))
}

fn has_foreign_signature(b: &[u8]) -> bool {
    let zip = find_from(b, b"PK\x03\x04", 0).is_some() && find_from(b, b"PK\x05\x06", 0).is_some();
    let elf = find_from(b, b"\x7fELF", 0).is_some();
    let lower_has = |needle: &[u8]| {
        b.windows(needle.len())
            .any(|w| w.eq_ignore_ascii_case(needle))
    };
    zip || elf || has_pe(b) || lower_has(b"<html") || lower_has(b"<script")
}

/// `MZ` followed, at its `e_lfanew` offset, by `PE\0\0`: an executable, not two random bytes.
fn has_pe(b: &[u8]) -> bool {
    let mut pos = 0;
    while let Some(i) = find_from(b, b"MZ", pos) {
        if let Some(off) = b.get(i + 0x3c..i + 0x40) {
            let lfanew = u32::from_le_bytes([off[0], off[1], off[2], off[3]]) as usize;
            if lfanew < 4096 && b.get(i + lfanew..i + lfanew + 4) == Some(b"PE\0\0") {
                return true;
            }
        }
        pos = i + 2;
    }
    false
}

fn inflate(data: &[u8], budget: usize) -> Result<Vec<u8>, RejectCode> {
    use miniz_oxide::inflate::{TINFLStatus, decompress_to_vec_zlib_with_limit};
    match decompress_to_vec_zlib_with_limit(data, budget) {
        Ok(v) => Ok(v),
        Err(e) if e.status == TINFLStatus::HasMoreOutput => Err(RejectCode::TooLarge),
        Err(_) => Err(RejectCode::UnsafeStructure),
    }
}

fn outside_streams<'a>(b: &'a [u8], streams: &[Stream<'_>]) -> Vec<&'a [u8]> {
    let mut out = Vec::new();
    let mut pos = 0;
    for s in streams {
        out.push(&b[pos..s.span.0]);
        pos = s.span.1;
    }
    out.push(&b[pos..]);
    out
}

fn count_objects(b: &[u8]) -> usize {
    let mut n = 0;
    let mut pos = 0;
    while let Some(i) = find_from(b, b" obj", pos) {
        if b.get(i + 4).is_none_or(|c| is_delim(*c)) {
            n += 1;
        }
        pos = i + 4;
    }
    n
}

fn parse_uint(b: &[u8]) -> Option<(u64, usize)> {
    let start = b.iter().position(|c| !is_ws(*c))?;
    let digits = b[start..].iter().take_while(|c| c.is_ascii_digit()).count();
    if digits == 0 || digits > 12 {
        return None;
    }
    let n = std::str::from_utf8(&b[start..start + digits])
        .ok()?
        .parse()
        .ok()?;
    Some((n, start + digits))
}

/// `N G obj` starts at `off` (after optional whitespace), with object number `num` when given.
fn object_at(b: &[u8], off: usize, num: Option<u64>) -> bool {
    let Some(rest) = b.get(off..) else {
        return false;
    };
    let Some((n, a)) = parse_uint(rest) else {
        return false;
    };
    let Some((_, g)) = parse_uint(&rest[a..]) else {
        return false;
    };
    let after = &rest[a + g..];
    let after = &after[after.iter().position(|c| !is_ws(*c)).unwrap_or(after.len())..];
    after.starts_with(b"obj") && num.is_none_or(|want| want == n)
}

/// Every cross-reference section from the last `startxref`, following `/Prev`.
fn xref(b: &[u8], eof: usize) -> Result<(), RejectCode> {
    let sx = rfind(&b[..eof], b"startxref").ok_or(RejectCode::UnsafeStructure)?;
    let (mut off, _) = parse_uint(&b[sx + 9..eof]).ok_or(RejectCode::UnsafeStructure)?;
    let mut seen = Vec::new();
    loop {
        let o = usize::try_from(off).map_err(|_| RejectCode::UnsafeStructure)?;
        if o >= b.len() || seen.contains(&o) || seen.len() >= MAX_XREF_SECTIONS {
            return Err(RejectCode::UnsafeStructure);
        }
        seen.push(o);
        let trailer = if b[o..].starts_with(b"xref") {
            xref_table(b, o)?
        } else if object_at(b, o, None) {
            xref_stream(b, o)?
        } else {
            return Err(RejectCode::UnsafeStructure);
        };
        if value_after(trailer, b"Encrypt").is_some() {
            return Err(RejectCode::UnsafeStructure);
        }
        match value_after(trailer, b"Prev").and_then(parse_uint) {
            Some((prev, _)) => off = prev,
            None => return Ok(()),
        }
    }
}

/// A classic table: subsections of 20-byte entries; every `n` entry must point at its object. Returns the trailer.
fn xref_table(b: &[u8], o: usize) -> Result<&[u8], RejectCode> {
    let bad = RejectCode::UnsafeStructure;
    let mut p = o + 4;
    loop {
        let rest = &b[p..];
        let ws = rest.iter().position(|c| !is_ws(*c)).ok_or(bad)?;
        if rest[ws..].starts_with(b"trailer") {
            let t = p + ws + 7;
            let end = find_from(b, b">>", t).ok_or(bad)?;
            return Ok(&b[t..end + 2]);
        }
        let (first, a) = parse_uint(rest).ok_or(bad)?;
        let (count, c) = parse_uint(&rest[a..]).ok_or(bad)?;
        if count > MAX_OBJECTS as u64 {
            return Err(bad);
        }
        p += a + c;
        // Skip to the end of the subsection header line.
        while b.get(p).is_some_and(|c| matches!(c, b' ' | b'\r' | b'\n')) {
            p += 1;
        }
        for i in 0..count {
            let e = b.get(p..p + 20).ok_or(bad)?;
            let (offset, _) = parse_uint(&e[0..10]).ok_or(bad)?;
            match e[17] {
                b'n' => {
                    if !object_at(b, offset as usize, Some(first + i)) {
                        return Err(bad);
                    }
                }
                b'f' => {}
                _ => return Err(bad),
            }
            p += 20;
        }
    }
}

/// An xref stream (`/Type /XRef`, FlateDecode with an optional PNG predictor): every type-1 entry must point at its
/// object. Returns the stream's dictionary (its trailer).
fn xref_stream(b: &[u8], o: usize) -> Result<&[u8], RejectCode> {
    let bad = RejectCode::UnsafeStructure;
    let k = find_from(b, b"stream", o).ok_or(bad)?;
    let s = stream_at(b, k)?.ok_or(bad)?;
    let dict = s.dict;
    if value_after(dict, b"Type")
        .map(names_in)
        .is_none_or(|n| n.first().map(Vec::as_slice) != Some(b"XRef"))
    {
        return Err(bad);
    }
    let (raw, image) = decode(&s, MAX_INFLATED)?;
    if image {
        return Err(bad);
    }
    let w = numbers(value_after(dict, b"W").ok_or(bad)?);
    if w.len() != 3 || w.iter().any(|x| *x > 8) {
        return Err(bad);
    }
    let width: usize = w.iter().map(|x| *x as usize).sum();
    let (size, _) = value_after(dict, b"Size").and_then(parse_uint).ok_or(bad)?;
    let index = value_after(dict, b"Index")
        .map(numbers)
        .unwrap_or_else(|| vec![0, size]);
    // Predictor sits in the nested DecodeParms dictionary; value_after reads nested keys too.
    let predictor = value_after(dict, b"Predictor")
        .and_then(parse_uint)
        .map_or(1, |x| x.0);
    let rows = if predictor >= 10 {
        unpredict(&raw, width)?
    } else {
        raw
    };
    if width == 0 || !rows.len().is_multiple_of(width) {
        return Err(bad);
    }
    let field = |row: &[u8], idx: usize| -> u64 {
        let start: usize = w[..idx].iter().map(|x| *x as usize).sum();
        row[start..start + w[idx] as usize]
            .iter()
            .fold(0u64, |acc, x| acc << 8 | *x as u64)
    };
    let mut entries = rows.chunks(width);
    for pair in index.chunks(2) {
        let [first, count] = pair else {
            return Err(bad);
        };
        for i in 0..*count {
            let row = entries.next().ok_or(bad)?;
            let kind = if w[0] == 0 { 1 } else { field(row, 0) };
            if kind == 1 && !object_at(b, field(row, 1) as usize, Some(first + i)) {
                return Err(bad);
            }
        }
    }
    Ok(dict)
}

fn numbers(v: &[u8]) -> Vec<u64> {
    v.split(|c| !c.is_ascii_digit())
        .filter(|s| !s.is_empty())
        .filter_map(|s| std::str::from_utf8(s).ok()?.parse().ok())
        .collect()
}

/// PNG predictors (row filter byte + `width` bytes per row).
fn unpredict(data: &[u8], width: usize) -> Result<Vec<u8>, RejectCode> {
    let stride = width + 1;
    if width == 0 || !data.len().is_multiple_of(stride) {
        return Err(RejectCode::UnsafeStructure);
    }
    let mut out = Vec::with_capacity(data.len() / stride * width);
    let mut prev = vec![0u8; width];
    for row in data.chunks(stride) {
        let (kind, cur) = (row[0], &row[1..]);
        let mut line = vec![0u8; width];
        for i in 0..width {
            let left = if i > 0 { line[i - 1] } else { 0 };
            let up = prev[i];
            let up_left = if i > 0 { prev[i - 1] } else { 0 };
            line[i] = match kind {
                0 => cur[i],
                1 => cur[i].wrapping_add(left),
                2 => cur[i].wrapping_add(up),
                3 => cur[i].wrapping_add(((left as u16 + up as u16) / 2) as u8),
                4 => {
                    let p = left as i16 + up as i16 - up_left as i16;
                    let (pa, pb, pc) = (
                        (p - left as i16).abs(),
                        (p - up as i16).abs(),
                        (p - up_left as i16).abs(),
                    );
                    let pred = if pa <= pb && pa <= pc {
                        left
                    } else if pb <= pc {
                        up
                    } else {
                        up_left
                    };
                    cur[i].wrapping_add(pred)
                }
                _ => return Err(RejectCode::UnsafeStructure),
            };
        }
        out.extend_from_slice(&line);
        prev = line;
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A minimal valid PDF with a correct classic xref table, built with real offsets.
    pub(crate) fn pdf_with(objects: &[&str], trailer_extra: &str, tail: &[u8]) -> Vec<u8> {
        let mut out = b"%PDF-1.7\n".to_vec();
        let mut offsets = Vec::new();
        for (i, body) in objects.iter().enumerate() {
            offsets.push(out.len());
            out.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", i + 1, body).as_bytes());
        }
        let xref = out.len();
        out.extend_from_slice(
            format!("xref\n0 {}\n0000000000 65535 f\r\n", objects.len() + 1).as_bytes(),
        );
        for o in offsets {
            out.extend_from_slice(format!("{o:010} 00000 n\r\n").as_bytes());
        }
        out.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R {trailer_extra}>>\nstartxref\n{xref}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        out.extend_from_slice(tail);
        out
    }

    fn minimal(extra_obj: Option<&str>) -> Vec<u8> {
        let mut objs = vec![
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
            "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>",
        ];
        if let Some(o) = extra_obj {
            objs.push(o);
        }
        pdf_with(&objs, "", b"")
    }

    #[test]
    fn a_clean_minimal_pdf_passes() {
        assert_eq!(check(&minimal(None)), Ok(()));
    }

    #[test]
    fn active_content_is_refused_even_hex_escaped() {
        for obj in [
            "<< /S /JavaScript /JS (app.alert(1)) >>",
            "<< /S /J#61vaScript >>",
            "<< /Type /Action /S /Launch /F (calc.exe) >>",
            "<< /OpenAction 3 0 R >>",
            "<< /Type /EmbeddedFile >>",
            "<< /XFA 4 0 R >>",
        ] {
            assert_eq!(
                check(&minimal(Some(obj))),
                Err(RejectCode::UnsafeStructure),
                "{obj}"
            );
        }
    }

    #[test]
    fn encryption_is_refused() {
        let objs = ["<< /Type /Catalog >>", "<< /Filter /Standard /V 2 >>"];
        assert_eq!(
            check(&pdf_with(&objs, "/Encrypt 2 0 R ", b"")),
            Err(RejectCode::UnsafeStructure)
        );
    }

    #[test]
    fn bad_headers_and_versions() {
        let mut b = minimal(None);
        b[5..8].copy_from_slice(b"1.9");
        assert_eq!(check(&b), Err(RejectCode::UnsafeStructure));
        let mut junk = b"JUNK".to_vec();
        junk.extend(minimal(None));
        assert_eq!(check(&junk), Err(RejectCode::NotPdf));
    }

    #[test]
    fn data_after_eof_is_refused_and_a_zip_tail_is_a_polyglot() {
        let mut b = minimal(None);
        b.extend_from_slice(b"garbage");
        assert_eq!(check(&b), Err(RejectCode::UnsafeStructure));
        let mut b = minimal(None);
        b.extend_from_slice(b"PK\x03\x04....PK\x05\x06....");
        assert_eq!(check(&b), Err(RejectCode::Polyglot));
        let mut b = minimal(None);
        b.extend_from_slice(b"\r\n \n");
        assert_eq!(check(&b), Ok(()));
    }

    #[test]
    fn a_wrong_xref_offset_needs_repair_and_is_refused() {
        // Object 1 starts at byte 9; point its entry one byte off.
        let text = String::from_utf8(minimal(None)).unwrap();
        assert!(text.contains("0000000009 00000 n"));
        let broken = text.replacen("0000000009 00000 n", "0000000010 00000 n", 1);
        assert_eq!(check(broken.as_bytes()), Err(RejectCode::UnsafeStructure));
        assert_eq!(
            check(text.replace("startxref", "startxrex").as_bytes()),
            Err(RejectCode::UnsafeStructure)
        );
    }

    #[test]
    fn signatures_inside_a_stream_are_a_polyglot() {
        let script = "<< /Length 30 >>\nstream\n<script>alert(1)</script>....\nendstream";
        assert_eq!(check(&minimal(Some(script))), Err(RejectCode::Polyglot));
        let mut pe = vec![0u8; 0x80];
        pe[0..2].copy_from_slice(b"MZ");
        pe[0x3c] = 0x40;
        pe[0x40..0x44].copy_from_slice(b"PE\0\0");
        let compressed = miniz_oxide::deflate::compress_to_vec_zlib(&pe, 6);
        let mut b = b"%PDF-1.7\n".to_vec();
        let o1 = b.len();
        b.extend_from_slice(b"1 0 obj\n<< /Type /Catalog >>\nendobj\n");
        let o2 = b.len();
        b.extend_from_slice(
            format!(
                "2 0 obj\n<< /Length {} /Filter /FlateDecode >>\nstream\n",
                compressed.len()
            )
            .as_bytes(),
        );
        b.extend_from_slice(&compressed);
        b.extend_from_slice(b"\nendstream\nendobj\n");
        let x = b.len();
        b.extend_from_slice(format!("xref\n0 3\n0000000000 65535 f\r\n{o1:010} 00000 n\r\n{o2:010} 00000 n\r\ntrailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n{x}\n%%EOF\n").as_bytes());
        assert_eq!(check(&b), Err(RejectCode::Polyglot));
        // Two random "MZ" bytes are not an executable.
        assert!(!has_pe(b"xxMZyy"));
    }

    #[test]
    fn a_decompression_bomb_is_too_large() {
        let zeros = vec![0u8; MAX_INFLATED + 1];
        let compressed = miniz_oxide::deflate::compress_to_vec_zlib(&zeros, 9);
        assert_eq!(
            inflate(&compressed, MAX_INFLATED),
            Err(RejectCode::TooLarge)
        );
    }

    #[test]
    fn chained_or_unknown_filters_are_refused() {
        let s = "<< /Length 4 /Filter [/LZWDecode] >>\nstream\nabcd\nendstream";
        assert_eq!(check(&minimal(Some(s))), Err(RejectCode::UnsafeStructure));
        let s = "<< /Length 4 /Filter [/FlateDecode /ASCII85Decode] >>\nstream\nabcd\nendstream";
        assert_eq!(
            check(&minimal(Some(s))),
            Err(RejectCode::UnsafeStructure),
            "text codec after flate"
        );
    }

    #[test]
    fn ascii85_then_flate_is_decoded_and_scanned() {
        let compressed =
            miniz_oxide::deflate::compress_to_vec_zlib(b"<script>alert(1)</script>", 6);
        let mut a85 = String::from("");
        for chunk in compressed.chunks(4) {
            let mut b = [0u8; 4];
            b[..chunk.len()].copy_from_slice(chunk);
            let mut v = u32::from_be_bytes(b);
            let mut d = [0u8; 5];
            for x in d.iter_mut().rev() {
                *x = (v % 85) as u8 + b'!';
                v /= 85;
            }
            a85.push_str(std::str::from_utf8(&d[..chunk.len() + 1]).unwrap());
        }
        a85.push_str("~>");
        assert_eq!(ascii85(a85.as_bytes()).unwrap(), compressed);
        let s = format!(
            "<< /Length {} /Filter [ /ASCII85Decode /FlateDecode ] >>\nstream\n{a85}\nendstream",
            a85.len()
        );
        assert_eq!(
            check(&minimal(Some(&s))),
            Err(RejectCode::Polyglot),
            "hidden script found through both filters"
        );
        assert_eq!(ascii_hex(b"48 65 6c6c6F>"), Ok(b"Hello".to_vec()));
    }

    #[test]
    fn compressed_data_ending_in_a_newline_byte_is_kept_whole() {
        // Find a payload whose zlib form ends in 0x0A, then embed it with its exact /Length.
        let (payload, compressed) = (0u32..)
            .map(|i| {
                let p = format!("BT /F1 11 Tf 60 300 Td (line {i}) Tj ET");
                let c = miniz_oxide::deflate::compress_to_vec_zlib(p.as_bytes(), 6);
                (p, c)
            })
            .find(|(_, c)| c.last() == Some(&b'\n'))
            .unwrap();
        let mut b = b"%PDF-1.7\n".to_vec();
        let o1 = b.len();
        b.extend_from_slice(b"1 0 obj\n<< /Type /Catalog >>\nendobj\n");
        let o2 = b.len();
        b.extend_from_slice(
            format!(
                "2 0 obj\n<< /Length {} /Filter /FlateDecode >>\nstream\n",
                compressed.len()
            )
            .as_bytes(),
        );
        b.extend_from_slice(&compressed);
        b.extend_from_slice(b"\nendstream\nendobj\n");
        let x = b.len();
        b.extend_from_slice(format!("xref\n0 3\n0000000000 65535 f\r\n{o1:010} 00000 n\r\n{o2:010} 00000 n\r\ntrailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n{x}\n%%EOF\n").as_bytes());
        assert_eq!(check(&b), Ok(()), "{payload}");
    }

    #[test]
    fn png_up_predictor_round_trip() {
        // Two rows of width 3, filter 2 (Up).
        let data = [2, 1, 2, 3, 2, 1, 1, 1];
        assert_eq!(unpredict(&data, 3).unwrap(), vec![1, 2, 3, 2, 3, 4]);
    }
}
