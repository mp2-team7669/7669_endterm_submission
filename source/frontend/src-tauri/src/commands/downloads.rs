//! Files the Signings page saves (the original and its .sig.txt): written to the user's Downloads
//! folder, then opened or shown in their folder on request.
//!
//! The bytes come base64-encoded (a JSON array of numbers would be several times larger). Only
//! paths saved here in this session can be opened or shown, so the webview cannot use these
//! commands on any other path. Only PDFs are opened; anything else (programs, scripts, shortcuts,
//! registry files, ...) is only shown in its folder, since opening it could run it.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use base64::Engine;
use tauri::{AppHandle, Manager, State};
use tauri_plugin_opener::OpenerExt;

use crate::error::AppError;

const MAX_BYTES: usize = 100 * 1024 * 1024;
/// The only type opened with its default app. An allowlist, because the OS has more "opens = runs"
/// types (.reg, .url, .terminal, .desktop, ...) than any deny-list keeps up with.
const SAFE_TO_OPEN: &[&str] = &["pdf"];

#[derive(Default)]
pub struct Downloads(Mutex<HashSet<PathBuf>>);

#[derive(serde::Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct SavedFile {
    /// Full path of the saved file.
    pub path: String,
    /// The name it was saved under (" (1)" added when the name was taken).
    pub name: String,
    pub folder: String,
    /// False for anything but a PDF: only "Show in folder" is offered.
    pub can_open: bool,
}

/// Saves `data_base64` to Downloads as `name`, never overwriting an existing file.
#[tauri::command]
#[specta::specta]
pub fn save_download(
    app: AppHandle,
    downloads: State<'_, Downloads>,
    name: String,
    data_base64: String,
) -> Result<SavedFile, AppError> {
    if data_base64.len() > MAX_BYTES / 3 * 4 + 4 {
        return Err(AppError::Internal("that file is too large to save".into()));
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data_base64.as_bytes())
        .map_err(|_| AppError::Internal("the file's contents are not valid base64".into()))?;
    let name = safe_name(&name)
        .ok_or_else(|| AppError::Internal("that file name can't be used".into()))?;
    let folder = app
        .path()
        .download_dir()
        .map_err(|e| AppError::Internal(format!("no Downloads folder: {e}")))?;
    let path = write_new(&folder, &name, &bytes)?;
    downloads
        .0
        .lock()
        .map_err(|_| AppError::Internal("downloads lock poisoned".into()))?
        .insert(path.clone());
    Ok(SavedFile {
        name: path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or(name),
        folder: folder.to_string_lossy().into_owned(),
        can_open: can_open(&path),
        path: path.to_string_lossy().into_owned(),
    })
}

/// Opens a file saved by `save_download` with its default app.
#[tauri::command]
#[specta::specta]
pub fn open_download(
    app: AppHandle,
    downloads: State<'_, Downloads>,
    path: String,
) -> Result<(), AppError> {
    let path = saved(&downloads, &path)?;
    if !can_open(&path) {
        return Err(AppError::Internal(
            "only PDFs are opened from here; use Show in folder".into(),
        ));
    }
    app.opener()
        .open_path(path.to_string_lossy(), None::<&str>)
        .map_err(|e| AppError::Internal(e.to_string()))
}

/// Shows a file saved by `save_download` selected in its folder.
#[tauri::command]
#[specta::specta]
pub fn show_download(
    app: AppHandle,
    downloads: State<'_, Downloads>,
    path: String,
) -> Result<(), AppError> {
    let path = saved(&downloads, &path)?;
    app.opener()
        .reveal_item_in_dir(&path)
        .map_err(|e| AppError::Internal(e.to_string()))
}

fn saved(downloads: &Downloads, path: &str) -> Result<PathBuf, AppError> {
    let path = PathBuf::from(path);
    let known = downloads
        .0
        .lock()
        .map_err(|_| AppError::Internal("downloads lock poisoned".into()))?
        .contains(&path);
    if known {
        Ok(path)
    } else {
        Err(AppError::Internal(
            "only files saved from this page can be opened".into(),
        ))
    }
}

fn can_open(path: &Path) -> bool {
    let ext = path
        .extension()
        .map(|e| e.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    SAFE_TO_OPEN.contains(&ext.as_str())
}

/// A bare file name: no folders, no hidden or reserved characters, not empty, not "." or "..".
fn safe_name(name: &str) -> Option<String> {
    let name = name.trim().trim_end_matches(['.', ' ']);
    let bad = |c: char| {
        c.is_control()
            || matches!(c, '/' | '\\' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            || is_hidden(c)
    };
    if name.is_empty()
        || name.chars().count() > 200
        || name.chars().any(bad)
        || name.starts_with('.')
    {
        return None;
    }
    Some(name.to_string())
}

/// Zero-width and bidi characters: a name must look like what it is.
fn is_hidden(c: char) -> bool {
    matches!(c, '\u{00AD}' | '\u{200B}'..='\u{200F}' | '\u{202A}'..='\u{202E}' | '\u{2060}'..='\u{2064}' | '\u{2066}'..='\u{2069}' | '\u{FEFF}')
}

/// Writes to `folder/name`, or `name (1).ext`, `name (2).ext`… if taken. `create_new` so an
/// existing file is never replaced, even one created between the check and the write.
fn write_new(folder: &Path, name: &str, bytes: &[u8]) -> Result<PathBuf, AppError> {
    use std::io::Write;
    let (stem, ext) = match name.rsplit_once('.') {
        Some((s, e)) if !s.is_empty() => (s, format!(".{e}")),
        _ => (name, String::new()),
    };
    for n in 0..1000 {
        let candidate = if n == 0 {
            folder.join(name)
        } else {
            folder.join(format!("{stem} ({n}){ext}"))
        };
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
        {
            Ok(mut f) => {
                f.write_all(bytes)
                    .map_err(|e| AppError::Internal(format!("couldn't save the file: {e}")))?;
                return Ok(candidate);
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(AppError::Internal(format!("couldn't save the file: {e}"))),
        }
    }
    Err(AppError::Internal(
        "too many files with that name in Downloads".into(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_stay_inside_the_folder() {
        assert_eq!(safe_name("report.pdf").as_deref(), Some("report.pdf"));
        assert_eq!(
            safe_name("report.pdf.sig.txt").as_deref(),
            Some("report.pdf.sig.txt")
        );
        for bad in [
            "",
            "..",
            ".hidden",
            "../x.txt",
            "a\\b.txt",
            "C:x.txt",
            "a\u{202E}fdp.exe",
            "a\nb",
        ] {
            assert_eq!(safe_name(bad), None, "{bad:?}");
        }
    }

    #[test]
    fn never_overwrites() {
        let dir = std::env::temp_dir().join(format!("paws-dl-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = write_new(&dir, "a.txt", b"1").unwrap();
        let b = write_new(&dir, "a.txt", b"2").unwrap();
        assert_eq!(b.file_name().unwrap(), "a (1).txt");
        assert_eq!(std::fs::read(&a).unwrap(), b"1");
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn only_pdfs_are_opened() {
        for ok in ["a.pdf", "a.PDF"] {
            assert!(can_open(Path::new(ok)), "{ok}");
        }
        for no in [
            "a.EXE",
            "a.ps1",
            "a.reg",
            "a.url",
            "a.terminal",
            "a.desktop",
            "a.webloc",
            "a.library-ms",
            "a.html",
            "a.svg",
            "a.pdf.lnk",
            "a.sig.txt",
            "a.png",
            "noext",
        ] {
            assert!(!can_open(Path::new(no)), "{no}");
        }
    }
}
