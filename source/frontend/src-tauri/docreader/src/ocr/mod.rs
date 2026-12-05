//! D4 OCR (spec §3.2, D14): OCRia-nano-1 behind a small trait, run on render A only (an image, never the PDF, so
//! OCR can't be merged with the text layer it is checking). The pipeline is liteparse's OCRia code, vendored in
//! `ocria/` and run on tract (pure Rust). Every model file is checked against its pin in `assets.json` and read into
//! memory before the sandbox goes on; nothing is opened afterwards.

#[cfg(feature = "ocr")]
mod ocria;

use std::path::Path;

use crate::resources::{ResourceError, pinned_ocr_files};

/// One OCR line, as the vendored engine reports it: text, box in render-A pixels (left, top, right, bottom),
/// confidence 0–1.
#[cfg(feature = "ocr")]
#[derive(Debug, Clone)]
pub struct OcrResult {
    pub text: String,
    pub bbox: [f32; 4],
    pub confidence: f32,
    /// Measured word boxes in reading order (used when their count matches the text's words).
    pub words: Vec<OcrWord>,
    #[expect(
        dead_code,
        reason = "set by the vendored engine; D5 reads boxes, not the rotated quad"
    )]
    pub polygon: Option<[[f32; 2]; 4]>,
    #[expect(
        dead_code,
        reason = "set by the vendored engine; invoices are read upright"
    )]
    pub rotation: Option<f32>,
    #[expect(
        dead_code,
        reason = "set by the vendored engine; faint tokens already need confidence 0.9"
    )]
    pub faint: bool,
}

#[cfg(feature = "ocr")]
#[derive(Debug, Clone)]
pub struct OcrWord {
    pub text: String,
    pub bbox: [f32; 4],
}

/// A word with its box (render-A pixels) and the confidence of its line.
#[derive(Debug, Clone, PartialEq)]
pub struct Word {
    pub text: String,
    pub bbox: [f32; 4],
    pub conf: f32,
}

/// The OCR engine seam (spec §3.2). OCRia-nano-1 is the only implementation shipped.
pub trait Ocr {
    /// Words on one page image (RGB, row-major).
    fn words(&self, rgb: &[u8], width: u32, height: u32) -> Result<Vec<Word>, ()>;
}

pub struct Ocria(#[cfg(feature = "ocr")] ocria::OcriaEngine);

impl Ocria {
    /// Reads and checks every pinned model file under `resources/ocria-nano-1`, then builds the engine.
    pub fn load(resources: &Path) -> Result<Self, ResourceError> {
        let files = pinned_ocr_files(resources)?;
        #[cfg(feature = "ocr")]
        {
            let get = |name: &str| {
                files
                    .iter()
                    .find(|(n, _)| n == name)
                    .map(|(_, b)| b.clone())
            };
            let rec = |group: &str| -> Option<ocria::RecModel> {
                Some(ocria::RecModel {
                    onnx: get(&format!("rec_{group}.onnx"))?,
                    charset: get(&format!("rec_{group}.charset.json"))?,
                    meta: get(&format!("rec_{group}.meta.json")),
                })
            };
            let models = ocria::OcriaModels {
                det: get("det.onnx").ok_or(ResourceError::Pins)?,
                det_meta: get("det.meta.json"),
                router: get("router.onnx").ok_or(ResourceError::Pins)?,
                // Latin only: invoice fields are ASCII, and the other recognisers turn a "5" into a Cyrillic "б".
                // Groups without a recogniser fall back to the Latin one (the vendored engine's own rule).
                latin: rec("latin").ok_or(ResourceError::Pins)?,
                cjk: None,
                rtl: None,
                world: None,
            };
            ocria::OcriaEngine::from_models(&models, ocria::OcriaOptions::default())
                .map(Self)
                .map_err(|_| ResourceError::Pins)
        }
        #[cfg(not(feature = "ocr"))]
        {
            drop(files);
            Err(ResourceError::NoOcr)
        }
    }
}

impl Ocr for Ocria {
    #[cfg(feature = "ocr")]
    fn words(&self, rgb: &[u8], width: u32, height: u32) -> Result<Vec<Word>, ()> {
        let lines = self.0.run(rgb, width, height).map_err(|_| ())?;
        let mut out = Vec::new();
        for line in lines {
            if !line.words.is_empty() && line.words.len() == line.text.split_whitespace().count() {
                out.extend(line.words.iter().map(|w| Word {
                    text: w.text.clone(),
                    bbox: w.bbox,
                    conf: line.confidence,
                }));
            } else {
                out.push(Word {
                    text: line.text.clone(),
                    bbox: line.bbox,
                    conf: line.confidence,
                });
            }
        }
        Ok(out)
    }

    #[cfg(not(feature = "ocr"))]
    fn words(&self, _rgb: &[u8], _width: u32, _height: u32) -> Result<Vec<Word>, ()> {
        Err(())
    }
}
