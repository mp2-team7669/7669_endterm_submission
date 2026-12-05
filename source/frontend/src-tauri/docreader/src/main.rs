// @pipeline documents
//! paws-docreader (spec §3): one PDF on stdin → one JSON object on stdout (`paws_doclaunch::HelperOutput`).
//! Order, and nothing is skipped: find and verify the pinned resources → bind PDFium → enter the sandbox → prove it
//! (`self_check`) → only then read stdin → D1 … D9. Every failure is a rejection code; a document is never passed
//! partly. No arguments change behaviour: the release build refuses any argument.
//!
//! Exit codes: 0 a result or a rejection was written; 2 the sandbox couldn't be proven; 64 arguments given.

mod crop;
mod fields;
mod ocr;
mod page;
mod pdf;
mod qr;
mod resources;
mod sandbox;
mod structure;
mod visibility;

use std::{
    io::{Read, Write},
    process::ExitCode,
};

use paws_doclaunch::{
    Accepted, Chain, Crops, DocumentExtraction, Field, FieldSource, Fields, HelperOutput, Kind,
    MAX_PDF_BYTES, MAX_SCAN_BYTES, MAX_SCAN_LINES, Qr, RejectCode, Stage, valid_payee,
    validate_extraction,
};
use sha2::{Digest, Sha256};

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let (output, code) = match mode(&args) {
        Some(mode) => run(mode),
        None => (
            HelperOutput::rejected(RejectCode::HelperFailed, vec![]).to_json(),
            64,
        ),
    };
    let mut stdout = std::io::stdout().lock();
    let _ = stdout.write_all(output.as_bytes());
    let _ = stdout.flush();
    ExitCode::from(code)
}

/// Test builds only (feature `test-hooks`): this exact stdin makes the helper report what its sandbox blocks
/// instead of reading a PDF, so the probe runs through the real launch path (the AppContainer on Windows).
#[cfg(feature = "test-hooks")]
const PROBE_INPUT: &[u8] = b"PAWS-SANDBOX-PROBE";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Normal,
    #[cfg(feature = "test-hooks")]
    NoSandbox,
}

impl Mode {
    fn skips_sandbox(self) -> bool {
        match self {
            Self::Normal => false,
            #[cfg(feature = "test-hooks")]
            Self::NoSandbox => true,
        }
    }
}

fn mode(args: &[String]) -> Option<Mode> {
    match args {
        [] => Some(Mode::Normal),
        #[cfg(feature = "test-hooks")]
        [a] if a == "--no-sandbox" => Some(Mode::NoSandbox),
        _ => None,
    }
}

fn log(event: &str) {
    // Codes and stage names only (spec hard rule 10): never document text, values or paths.
    let _ = writeln!(std::io::stderr(), "[docreader] {event}");
}

fn run(mode: Mode) -> (String, u8) {
    let reject = |code| (HelperOutput::rejected(code, vec![]).to_json(), 0);
    let Ok(resources) = resources::locate() else {
        log("resources not found");
        return reject(RejectCode::HelperFailed);
    };
    let pdfium = match resources::verified_pdfium(&resources) {
        Ok(lib) => match pdf::bind(&lib) {
            Ok(p) => p,
            Err(_) => {
                log("pdfium bind failed");
                return reject(RejectCode::HelperFailed);
            }
        },
        Err(e) => {
            log(&format!("pdfium check failed: {e:?}"));
            return reject(RejectCode::HelperFailed);
        }
    };

    // OCR models: checked against their pins and read into memory now; the sandbox forbids opening them later.
    let ocr = match ocr::Ocria::load(&resources) {
        Ok(o) => o,
        Err(e) => {
            log(&format!("ocr models check failed: {e:?}"));
            return reject(RejectCode::HelperFailed);
        }
    };

    if !mode.skips_sandbox()
        && let Err(e) = sandbox::enter_sandbox(&resources)
    {
        log(&format!("sandbox not applied: {e:?}"));
        return (
            HelperOutput::rejected(RejectCode::SandboxUnavailable, vec![]).to_json(),
            2,
        );
    }
    if let Err(e) = sandbox::self_check(&resources) {
        log(&format!("sandbox not proven: {e:?}"));
        return (
            HelperOutput::rejected(RejectCode::SandboxUnavailable, vec![]).to_json(),
            2,
        );
    }

    let mut bytes = Vec::new();
    if std::io::stdin()
        .lock()
        .take(MAX_PDF_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .is_err()
    {
        return reject(RejectCode::HelperFailed);
    }
    #[cfg(feature = "test-hooks")]
    if bytes == PROBE_INPUT {
        return (sandbox::probe(&resources), 0);
    }
    let started = std::time::Instant::now();
    let out = process(&pdfium, &ocr, &bytes);
    let code = match &out {
        HelperOutput::Rejected(r) => r.code.to_string(),
        HelperOutput::Accepted(_) => "accepted".into(),
    };
    log(&format!("{code} in {} ms", started.elapsed().as_millis()));
    (out.to_json(), 0)
}

fn process(
    pdfium: &pdfium_render::prelude::Pdfium,
    ocr: &dyn ocr::Ocr,
    bytes: &[u8],
) -> HelperOutput {
    if bytes.len() > MAX_PDF_BYTES {
        return HelperOutput::rejected(RejectCode::TooLarge, vec![]);
    }
    let mut stages = Vec::new();
    if let Err(code) =
        structure::check(bytes).and_then(|()| pdf::open_strict(pdfium, bytes).map(|_| ()))
    {
        return HelperOutput::rejected(code, stages);
    }
    stages.push(Stage::D1);
    let read = match page::read(pdfium, bytes) {
        Ok(r) => r,
        Err(code) => return HelperOutput::rejected(code, stages),
    };
    stages.extend([Stage::D2, Stage::D3]);
    let mut words = Vec::with_capacity(read.pages.len());
    for p in &read.pages {
        let rgb: Vec<u8> = p
            .a_bgra
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|px| [px[2], px[1], px[0]])
            .collect();
        match ocr.words(&rgb, p.a.width as u32, p.a.height as u32) {
            Ok(w) => words.push(w),
            Err(()) => return HelperOutput::rejected(RejectCode::OcrFailed, stages),
        }
    }
    stages.push(Stage::D4);
    let mut texts = Vec::with_capacity(read.pages.len());
    for (p, w) in read.pages.iter().zip(&words) {
        match visibility::check(p, w) {
            Ok(t) => texts.push(t),
            Err(code) => return HelperOutput::rejected(code, stages),
        }
    }
    let scan = texts
        .iter()
        .all(|t| matches!(t, visibility::PageText::Scan));
    stages.push(if scan { Stage::D5Scan } else { Stage::D5 });

    // D6: tokens (visible text-layer words, or OCR on a scanned page) → lines and cells, per page.
    let s = page::DPI / 72.0;
    let mut pages_lines = Vec::with_capacity(read.pages.len());
    let mut scan_texts: Vec<String> = read.extra_texts.clone();
    for ((p, text), w) in read.pages.iter().zip(&texts).zip(&words) {
        let ocr_toks: Vec<fields::Tok> = w
            .iter()
            .map(|o| fields::Tok {
                text: o.text.clone(),
                bbox: o.bbox.map(|v| v / s),
                page: p.number,
                verified: true,
                source: FieldSource::Ocr,
            })
            .collect();
        let toks = match text {
            visibility::PageText::Scan => ocr_toks
                .iter()
                .map(|t| fields::Tok {
                    text: fields::scan_token(&t.text),
                    ..t.clone()
                })
                .collect(),
            visibility::PageText::Text(tw) => tw
                .iter()
                .map(|t| fields::Tok {
                    text: t.text.clone(),
                    bbox: [
                        t.bbox[0],
                        p.height_pt - t.bbox[3],
                        t.bbox[2],
                        p.height_pt - t.bbox[1],
                    ],
                    page: p.number,
                    verified: t.verified,
                    source: FieldSource::TextOcr,
                })
                .collect(),
        };
        let lines = fields::lines_of(toks);
        // Every line of every text source goes to the attack scan (D7): the text layer and OCR.
        scan_texts.extend(lines.iter().map(fields::Line::text));
        if matches!(text, visibility::PageText::Text(_)) {
            scan_texts.extend(fields::lines_of(ocr_toks).iter().map(fields::Line::text));
        }
        pages_lines.push(lines);
    }
    stages.push(Stage::D6);

    // D8 + D9.
    let mut e = match fields::extract(&pages_lines) {
        Ok(e) => e,
        Err(code) => return HelperOutput::rejected(code, stages),
    };
    stages.push(Stage::D8);

    // QR: a payment QR must agree with the printed payee and amount; it may supply the payee.
    let mut qr_present = false;
    for p in &read.pages {
        for (payload, page_no, bbox) in qr::decode(p.number, &p.a) {
            scan_texts.push(payload.clone());
            let Some(pay) = qr::parse(&payload, page_no, bbox) else {
                continue;
            };
            qr_present = true;
            // The QR's chain id names a network: it must be the printed one, or it supplies it (goal 261201-doc-networks).
            if let Some(id) = pay.chain_id {
                let network = Chain::from_chain_id(id);
                match &e.chain {
                    Some(printed) if printed.value != network => {
                        return HelperOutput::rejected(RejectCode::QrMismatch, stages);
                    }
                    Some(_) => {}
                    None => {
                        e.chain = Some(Field {
                            value: network,
                            page: pay.page,
                            bbox: pay.bbox.map(f64::from),
                            source: FieldSource::Ocr,
                        });
                    }
                }
            }
            let agrees_payee = e
                .payee
                .as_ref()
                .is_none_or(|f| f.value.eq_ignore_ascii_case(&pay.address));
            let agrees_amount = pay.value_wei.is_none_or(|wei| {
                e.token.as_ref().is_some_and(|t| t.value == "ETH")
                    && qr::eth_to_wei(&e.amount.value) == Some(wei)
            });
            // a token transfer QR backs only a token invoice, never an ETH or fiat amount
            let agrees_unit =
                !pay.token_transfer || e.token.as_ref().is_some_and(|t| t.value != "ETH");
            if !agrees_payee || !agrees_amount || !agrees_unit {
                return HelperOutput::rejected(RejectCode::QrMismatch, stages);
            }
            if e.payee.is_none() {
                if !valid_payee(&pay.address) {
                    return HelperOutput::rejected(RejectCode::InvalidField, stages);
                }
                e.payee = Some(Field {
                    value: pay.address.clone(),
                    page: pay.page,
                    bbox: pay.bbox.map(f64::from),
                    source: FieldSource::Ocr,
                });
            }
        }
    }
    let Some(payee) = e.payee.take() else {
        return HelperOutput::rejected(RejectCode::NotInvoice, stages);
    };
    stages.push(Stage::D9);

    if scan_texts.len() > MAX_SCAN_LINES
        || scan_texts.iter().map(String::len).sum::<usize>() > MAX_SCAN_BYTES
    {
        return HelperOutput::rejected(RejectCode::TooLarge, stages);
    }
    let crop_of = |f: &Field<String>| {
        let page = read.pages.iter().find(|p| p.number == f.page)?;
        crop::crop(&page.a, f.bbox.map(|v| v as f32))
    };
    let extraction = DocumentExtraction {
        ok: true,
        version: 1,
        sha256: hex::encode(Sha256::digest(bytes)),
        kind: Kind::Invoice,
        scan,
        stages,
        crops: Crops {
            address: crop_of(&payee),
            amount: crop_of(&e.amount),
        },
        fields: Fields {
            payee_address: payee,
            amount: e.amount,
            token: e.token,
            fiat: e.fiat,
            chain: e.chain,
            due_date: e.due_date,
            invoice_no: e.invoice_no,
            payee_name: e.payee_name,
        },
        arithmetic: e.arithmetic,
        qr: Qr {
            present: qr_present,
            agrees: qr_present.then_some(true),
        },
        line_items: e.line_items,
    };
    // The same rules Rust and the harness apply: a result that breaks one never leaves the helper.
    if let Err(code) = validate_extraction(&extraction, &extraction.sha256) {
        return HelperOutput::rejected(code, extraction.stages);
    }
    HelperOutput::Accepted(Box::new(Accepted {
        ok: true,
        extraction,
        scan_texts,
    }))
}
