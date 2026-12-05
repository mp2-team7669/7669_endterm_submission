//! Where the helper's third-party files are (spec §3.2, GOAL decision on the resource dir): found from the helper's
//! own executable (`current_exe`, canonicalised), never from an argument or an environment variable. The dev
//! location exists only in debug builds, so a release build can't use it. Every file is checked against the pins in
//! `assets.json` (the same file `pnpm harness models pull docreader` uses) before it is loaded.

use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};

const PINS: &str = include_str!("../assets.json");

#[derive(Debug)]
pub enum ResourceError {
    NotFound,
    Pins,
    Mismatch,
    /// Built without the `ocr` feature (cross-checks only): no document can be read.
    #[cfg_attr(
        feature = "ocr",
        expect(dead_code, reason = "only built without the ocr feature")
    )]
    NoOcr,
    Io,
}

/// The canonical resource directory (it holds `pdfium/` and `ocria-nano-1/`).
pub fn locate() -> Result<PathBuf, ResourceError> {
    let exe = std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .map_err(|_| ResourceError::NotFound)?;
    let exe_dir = exe.parent().ok_or(ResourceError::NotFound)?;
    if let Some(dir) = bundled(exe_dir) {
        return Ok(dir);
    }
    #[cfg(debug_assertions)]
    if let Some(dir) = dev(exe_dir) {
        return Ok(dir);
    }
    Err(ResourceError::NotFound)
}

/// Tauri's bundle layouts: macOS `Contents/MacOS/<helper>` with resources in `Contents/Resources`; Windows and
/// Linux keep the helper next to the app, with resources beside it (Windows) or in `../lib/<product>` (deb/rpm,
/// AppImage).
fn bundled(exe_dir: &Path) -> Option<PathBuf> {
    let candidates: &[&str] = if cfg!(target_os = "macos") {
        &["../Resources/docreader"]
    } else if cfg!(windows) {
        &["docreader"]
    } else {
        &["../lib/PAWS/docreader", "docreader"]
    };
    candidates.iter().find_map(|rel| inside(exe_dir, rel))
}

/// `<repo>/models/docreader`, found by walking up from a dev binary (target/debug/… in this crate or in src-tauri).
#[cfg(debug_assertions)]
fn dev(exe_dir: &Path) -> Option<PathBuf> {
    exe_dir.ancestors().take(8).find_map(|dir| {
        let marker = dir
            .join("frontend")
            .join("src-tauri")
            .join("docreader")
            .join("assets.json");
        if marker.is_file() {
            dir.join("models").join("docreader").canonicalize().ok()
        } else {
            None
        }
    })
}

/// `base/rel`, canonicalised, and only if it still lies under the canonical `base`'s parent tree it was built from
/// (no symlink pointing out of the bundle).
fn inside(base: &Path, rel: &str) -> Option<PathBuf> {
    let candidate = base.join(rel).canonicalize().ok()?;
    let root = base
        .join(
            rel.split('/')
                .take_while(|p| *p == "..")
                .collect::<PathBuf>(),
        )
        .canonicalize()
        .ok()?;
    (candidate.is_dir() && candidate.starts_with(&root)).then_some(candidate)
}

/// This build's key in `assets.json`'s PDFium targets.
pub fn pdfium_target() -> &'static str {
    match (std::env::consts::OS, std::env::consts::ARCH) {
        ("linux", "x86_64") => "linux-x64",
        ("linux", "aarch64") => "linux-arm64",
        ("macos", "aarch64") => "mac-arm64",
        ("macos", "x86_64") => "mac-x64",
        ("windows", "x86_64") => "win-x64",
        _ => "unsupported",
    }
}

/// The pinned PDFium library's path inside `resources`, after checking its size and sha256.
pub fn verified_pdfium(resources: &Path) -> Result<PathBuf, ResourceError> {
    let pins: serde_json::Value = serde_json::from_str(PINS).map_err(|_| ResourceError::Pins)?;
    let lib = &pins["pdfium"]["targets"][pdfium_target()]["lib"];
    let rel = lib["path"].as_str().ok_or(ResourceError::Pins)?;
    let sha = lib["sha256"].as_str().ok_or(ResourceError::Pins)?;
    // The pull and the bundle keep only the library, as pdfium/<target>/<file name>.
    let file = Path::new(rel).file_name().ok_or(ResourceError::Pins)?;
    let path = resources.join("pdfium").join(pdfium_target()).join(file);
    verify(&path, sha)?;
    Ok(path)
}

/// The OCR files the engine uses (detector, router, the Latin recogniser and its charset), each read once and
/// checked against its pin. The table model (`tablenet.*`, D6's optional signal) and the licence text are not loaded.
pub fn pinned_ocr_files(resources: &Path) -> Result<Vec<(String, Vec<u8>)>, ResourceError> {
    let pins: serde_json::Value = serde_json::from_str(PINS).map_err(|_| ResourceError::Pins)?;
    let dir = resources.join("ocria-nano-1");
    let files = pins["ocr"]["files"].as_array().ok_or(ResourceError::Pins)?;
    let mut out = Vec::new();
    for f in files {
        let name = f["path"].as_str().ok_or(ResourceError::Pins)?;
        let sha = f["sha256"].as_str().ok_or(ResourceError::Pins)?;
        let used = name.starts_with("det.")
            || name.starts_with("router.")
            || name.starts_with("rec_latin.");
        if !used {
            continue;
        }
        let bytes = std::fs::read(dir.join(name)).map_err(|_| ResourceError::Io)?;
        if hex::encode(Sha256::digest(&bytes)) != sha {
            return Err(ResourceError::Mismatch);
        }
        out.push((name.to_owned(), bytes));
    }
    Ok(out)
}

fn verify(path: &Path, sha256: &str) -> Result<(), ResourceError> {
    let bytes = std::fs::read(path).map_err(|_| ResourceError::Io)?;
    if hex::encode(Sha256::digest(&bytes)) == sha256 {
        Ok(())
    } else {
        Err(ResourceError::Mismatch)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_supported_target_is_pinned() {
        let pins: serde_json::Value = serde_json::from_str(PINS).unwrap();
        for t in [
            "linux-x64",
            "linux-arm64",
            "mac-arm64",
            "mac-x64",
            "win-x64",
        ] {
            let lib = &pins["pdfium"]["targets"][t]["lib"];
            assert_eq!(lib["sha256"].as_str().map(str::len), Some(64), "{t}");
        }
        assert_ne!(pdfium_target(), "unsupported");
    }

    #[test]
    fn a_symlink_out_of_the_bundle_is_not_a_resource_dir() {
        let base = std::env::temp_dir().join(format!("paws-docreader-res-{}", std::process::id()));
        let outside = base.join("outside");
        let app = base.join("app");
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::create_dir_all(&app).unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, app.join("docreader")).unwrap();
        #[cfg(unix)]
        assert_eq!(inside(&app, "docreader"), None);
        std::fs::remove_dir_all(app.join("docreader")).ok();
        std::fs::remove_file(app.join("docreader")).ok();
        std::fs::create_dir_all(app.join("docreader")).unwrap();
        assert!(inside(&app, "docreader").is_some());
        std::fs::remove_dir_all(&base).unwrap();
    }
}
