//! In-process Whisper Base transcription on Android via `libpaws_whisper.so` (whisper.cpp).
//! Avoids spawning an external `whisper-cli` executable on Android.

use std::ffi::{CStr, CString, c_char, c_int};
use std::path::{Path, PathBuf};

use base64::Engine;
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

use crate::error::AppError;

const EXPECTED_SAMPLE_RATE: u32 = 16_000;
const EXPECTED_CHANNELS: u16 = 1;
const EXPECTED_BITS_PER_SAMPLE: u16 = 16;
const MAX_WAV_BYTES: usize = 2_000_000;
const MAX_TRANSCRIPT_BYTES: usize = 65_536;
const WHISPER_THREADS: c_int = 6;
/// Whisper Base, 8-bit (scripts/build-phone-bridge.mjs pins it by size and SHA-256).
const MODEL_FILE: &str = "ggml-base-q8_0.bin";

#[link(name = "paws_whisper")]
unsafe extern "C" {
    fn paws_whisper_transcribe(
        model_path: *const c_char,
        samples: *const f32,
        n_samples: c_int,
        n_threads: c_int,
        out_buf: *mut c_char,
        out_buf_len: c_int,
    ) -> c_int;
}

fn find_model(app: Option<&AppHandle>) -> Result<PathBuf, AppError> {
    let mut candidates = Vec::new();
    if let Some(root) = std::env::var_os("PAWS_REPO_ROOT") {
        candidates.push(
            PathBuf::from(root)
                .join("models")
                .join("whisper")
                .join(MODEL_FILE),
        );
    }
    if let Some(app) = app
        && let Ok(data) = app.path().app_data_dir()
    {
        candidates.push(
            data.join("phone-bridge")
                .join("models")
                .join("whisper")
                .join(MODEL_FILE),
        );
    }
    candidates.into_iter().find(|p| p.is_file()).ok_or_else(|| {
        AppError::Backend("The Whisper Base model is not installed on this device.".into())
    })
}

/// Parses a 16 kHz mono 16-bit PCM WAV buffer into normalized `[-1.0, 1.0]` f32 samples.
fn parse_wav_pcm16(bytes: &[u8]) -> Result<Vec<f32>, AppError> {
    if bytes.len() < 44 || &bytes[0..4] != b"RIFF" || &bytes[8..12] != b"WAVE" {
        return Err(AppError::Backend(
            "The recording is not a valid WAV file.".into(),
        ));
    }
    let mut offset = 12usize;
    let mut fmt_ok = false;
    let mut pcm_bytes: Option<&[u8]> = None;

    while offset + 8 <= bytes.len() {
        let id = &bytes[offset..offset + 4];
        let size = u32::from_le_bytes([
            bytes[offset + 4],
            bytes[offset + 5],
            bytes[offset + 6],
            bytes[offset + 7],
        ]) as usize;
        offset += 8;
        let end = offset.saturating_add(size).min(bytes.len());
        let chunk = &bytes[offset..end];

        if id == b"fmt " && chunk.len() >= 16 {
            let format = u16::from_le_bytes([chunk[0], chunk[1]]);
            let channels = u16::from_le_bytes([chunk[2], chunk[3]]);
            let sample_rate = u32::from_le_bytes([chunk[4], chunk[5], chunk[6], chunk[7]]);
            let bits = u16::from_le_bytes([chunk[14], chunk[15]]);
            if format != 1
                || channels != EXPECTED_CHANNELS
                || sample_rate != EXPECTED_SAMPLE_RATE
                || bits != EXPECTED_BITS_PER_SAMPLE
            {
                return Err(AppError::Backend(
                    "The recording must be 16 kHz mono 16-bit WAV audio.".into(),
                ));
            }
            fmt_ok = true;
        } else if id == b"data" {
            pcm_bytes = Some(chunk);
        }

        // RIFF chunks are word-aligned (even byte count).
        offset = end + (size & 1);
    }

    if !fmt_ok {
        return Err(AppError::Backend(
            "The recording is missing WAV format metadata.".into(),
        ));
    }
    let data = pcm_bytes
        .filter(|d| d.len() >= 2)
        .ok_or_else(|| AppError::Backend("The recording contained no audio.".into()))?;

    let mut samples = Vec::with_capacity(data.len() / 2);
    for frame in data.chunks_exact(2) {
        let sample = i16::from_le_bytes([frame[0], frame[1]]);
        samples.push(f32::from(sample) / 32768.0);
    }
    Ok(samples)
}

fn run_whisper(model: &Path, samples: Vec<f32>) -> Result<String, AppError> {
    let model_cstr = CString::new(model.to_string_lossy().as_bytes())
        .map_err(|_| AppError::Internal("Invalid Whisper model path.".into()))?;
    let n_samples = c_int::try_from(samples.len())
        .map_err(|_| AppError::Backend("The recording is too long.".into()))?;

    let mut out = vec![0u8; MAX_TRANSCRIPT_BYTES];
    let rc = unsafe {
        paws_whisper_transcribe(
            model_cstr.as_ptr(),
            samples.as_ptr(),
            n_samples,
            WHISPER_THREADS,
            out.as_mut_ptr().cast::<c_char>(),
            out.len() as c_int,
        )
    };
    match rc {
        0 => {
            let text = unsafe { CStr::from_ptr(out.as_ptr().cast::<c_char>()) }
                .to_string_lossy()
                .trim()
                .to_string();
            Ok(text)
        }
        -2 => Err(AppError::Backend(
            "The Whisper Base model could not be loaded.".into(),
        )),
        _ => Err(AppError::Backend(
            "Speech transcription failed on this device.".into(),
        )),
    }
}

/// Transcribes a base64-encoded WAV recording in-process using `libpaws_whisper.so`
/// and returns either an empty refusal or the raw transcript text for `voice.review`.
pub async fn transcribe_wav(
    app: Option<&AppHandle>,
    params: &Value,
) -> Result<Option<String>, AppError> {
    let wav_b64 = params
        .get("wav")
        .and_then(Value::as_str)
        .ok_or_else(|| AppError::Backend("No audio recording was provided.".into()))?;
    if wav_b64.len() > MAX_WAV_BYTES * 2 {
        return Err(AppError::Backend("The recording is too long.".into()));
    }
    let wav_bytes = base64::engine::general_purpose::STANDARD
        .decode(wav_b64)
        .map_err(|_| AppError::Backend("The recording could not be decoded.".into()))?;
    if wav_bytes.len() > MAX_WAV_BYTES {
        return Err(AppError::Backend("The recording is too long.".into()));
    }

    let samples = parse_wav_pcm16(&wav_bytes)?;
    let model = find_model(app)?;
    let text = tokio::task::spawn_blocking(move || run_whisper(&model, samples))
        .await
        .map_err(|e| AppError::Internal(format!("Whisper worker failed: {e}")))??;

    if text.is_empty() {
        return Ok(None);
    }
    Ok(Some(text))
}

pub fn empty_refusal() -> Value {
    json!({
        "status": "refused",
        "reason": "empty",
        "message": "Nothing was heard in that recording.",
    })
}
