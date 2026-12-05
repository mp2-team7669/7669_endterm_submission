// @pipeline documents
//! The one way a document enters the app (spec §2, D10). The webview can only ask Rust to open the native file
//! dialog (`document_pick(session_id)`: no path, bytes, base64 or JSON parameter); Rust reads the chosen file, runs
//! the sandboxed helper (`paws-docreader`, through `paws_doclaunch`), has the bridge scan the document's text
//! (`internal.document.scan`, native only), and keeps the extraction here under a random, single-use,
//! session-bound handle that expires. The agent takes it once by handle (`documents_take`); Rust then keeps it under
//! its `docKey` (the handle's sha256) so a payment drafted from it can be bound to its payee (spec §2.2.10).

use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use paws_doclaunch::{
    Crops, DocumentExtraction, Fields, HELPER_TIMEOUT, HelperOutput, LineItem, MAX_PDF_BYTES,
    RejectCode, parse_helper_output, run_helper,
};
use rand_core::{OsRng, RngCore};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tauri::{Emitter, Manager};
use tauri_plugin_dialog::DialogExt;
use zeroize::Zeroize;

use crate::{commands::backend::Backend, error::AppError};

/// A handle not taken within this time is dropped (spec §2.2.5).
const HANDLE_TTL: Duration = Duration::from_secs(10 * 60);
/// The bridge scan (Prompt Guard over up to 2,000 lines) gets this long; no answer → `doc.scan_unavailable`.
const SCAN_TIMEOUT: Duration = Duration::from_secs(60);

/// What the webview may show about a picked document: the typed fields and the crops. Never document text or a path.
#[derive(Debug, Clone, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct DocumentCard {
    pub fields: Fields,
    pub line_items: Vec<LineItem>,
    pub crops: Crops,
    pub scan: bool,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum PickResult {
    Picked {
        handle: String,
        card: Box<DocumentCard>,
    },
    Rejected {
        code: RejectCode,
    },
    /// The user closed the dialog without choosing a file.
    Cancelled,
    /// A dialog is already open (one at a time, spec §2.2.8).
    Busy,
}

/// The extraction, handed to the agent once, with the key Rust keeps it under.
#[derive(Debug, PartialEq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct TakenDocument {
    pub doc_key: String,
    pub extraction: DocumentExtraction,
}

#[derive(Debug)]
struct Pending {
    session: String,
    extraction: DocumentExtraction,
    created: Instant,
}

/// A taken document, kept for the session so payments drafted from it can be checked against its payee.
#[derive(Debug)]
pub struct DocumentRecord {
    pub session: String,
    pub extraction: DocumentExtraction,
}

/// Handles and records. Pure (no Tauri), so the rules are unit-tested.
#[derive(Debug, Default)]
struct Store {
    pending: HashMap<String, Pending>,
    records: HashMap<String, DocumentRecord>,
}

#[derive(Debug, PartialEq, Eq)]
enum TakeError {
    /// Unknown, already taken, expired, or from another session: the agent can't tell which, and doesn't need to.
    Invalid,
}

fn doc_key(handle: &str) -> String {
    hex::encode(Sha256::digest(handle.as_bytes()))
}

fn valid_handle(h: &str) -> bool {
    h.len() == 64 && h.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Session ids come from the webview: short, plain, nothing that could be a path.
fn valid_session(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

impl Store {
    /// Stores a checked extraction under a fresh 32-byte random handle; a session keeps at most one outstanding
    /// handle (a new pick drops the old one).
    fn insert(&mut self, session: &str, extraction: DocumentExtraction, now: Instant) -> String {
        self.pending
            .retain(|_, p| p.session != session && now.duration_since(p.created) < HANDLE_TTL);
        let mut raw = [0u8; 32];
        OsRng.fill_bytes(&mut raw);
        let handle = hex::encode(raw);
        raw.zeroize();
        self.pending.insert(
            handle.clone(),
            Pending {
                session: session.to_owned(),
                extraction,
                created: now,
            },
        );
        handle
    }

    fn take(
        &mut self,
        handle: &str,
        session: &str,
        now: Instant,
    ) -> Result<TakenDocument, TakeError> {
        if !valid_handle(handle) {
            return Err(TakeError::Invalid);
        }
        let ok = self
            .pending
            .get(handle)
            .is_some_and(|p| p.session == session && now.duration_since(p.created) < HANDLE_TTL);
        if !ok {
            // A wrong session doesn't consume the handle (its owner can still take it); an expired one goes.
            self.pending
                .retain(|_, p| now.duration_since(p.created) < HANDLE_TTL);
            return Err(TakeError::Invalid);
        }
        let p = self.pending.remove(handle).ok_or(TakeError::Invalid)?;
        let key = doc_key(handle);
        self.records.insert(
            key.clone(),
            DocumentRecord {
                session: p.session,
                extraction: p.extraction.clone(),
            },
        );
        Ok(TakenDocument {
            doc_key: key,
            extraction: p.extraction,
        })
    }

    /// Dismiss: the outstanding handle and the record kept under its key both go.
    fn dismiss(&mut self, handle: &str) {
        self.pending.remove(handle);
        self.records.remove(&doc_key(handle));
    }
}

/// App state: the store, the one-dialog-at-a-time flag, and the prepared sends bound to a document.
#[derive(Default)]
pub struct Documents {
    store: Mutex<Store>,
    picking: AtomicBool,
    /// A file dragged onto the window, kept until the chat asks for it (`document_take_drop`) or `DROP_TTL` passes.
    dropped: Mutex<Option<(Dropped, Instant)>>,
    /// send.prepare id → the docKey it was checked against (send.sign must match).
    prepared: Mutex<HashMap<String, String>>,
}

/// What a payment drafted from a document carries to Rust (spec §2.2.10). Strict.
#[derive(Debug, serde::Deserialize, specta::Type)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct DocumentPayment {
    session_id: String,
    doc_key: String,
}

impl DocumentPayment {
    /// The binding's session and docKey, checked for shape (the same rules as handles and session ids).
    pub fn parts(&self) -> Result<(&str, &str), AppError> {
        if valid_session(&self.session_id) && valid_handle(&self.doc_key) {
            Ok((&self.session_id, &self.doc_key))
        } else {
            Err(payee_mismatch())
        }
    }
}

fn payee_mismatch() -> AppError {
    AppError::Backend("doc.payee_mismatch".into())
}

impl Documents {
    /// Takes `document` out of a payment's params (Node never sees it). `None`: not a document payment.
    pub fn take_payment(params: &mut Value) -> Result<Option<(String, String)>, AppError> {
        let Some(raw) = params.as_object_mut().and_then(|o| o.remove("document")) else {
            return Ok(None);
        };
        let p: DocumentPayment = serde_json::from_value(raw).map_err(|_| payee_mismatch())?;
        if !valid_session(&p.session_id) || !valid_handle(&p.doc_key) {
            return Err(payee_mismatch());
        }
        Ok(Some((p.session_id, p.doc_key)))
    }

    /// A payment from a document goes only to its stored payee (an ENS payee is resolved through the bridge first).
    /// Used by backend_call (send.prepare) and create_schedule.
    pub async fn check_recipient(
        &self,
        backend: &Backend,
        session: &str,
        key: &str,
        recipient: &str,
    ) -> Result<(), AppError> {
        let payee = self.payee_for(session, key)?;
        let target = if payee.starts_with("0x") {
            payee
        } else {
            let r = backend
                .call("network.resolveEns", json!({ "name": payee }))
                .await?;
            r.as_str()
                .or_else(|| r.get("address").and_then(Value::as_str))
                .map(str::to_owned)
                .ok_or_else(payee_mismatch)?
        };
        if recipient.trim().eq_ignore_ascii_case(&target) {
            Ok(())
        } else {
            Err(payee_mismatch())
        }
    }

    /// The stored payee a document payment must go to; an unknown document is refused, and so is one PAWS can't pay
    /// (another network or currency, goal 261201-doc-networks): it is never prepared, signed (a sign needs a prepare
    /// that passed here) or scheduled, whatever the webview relays.
    pub fn payee_for(&self, session: &str, key: &str) -> Result<String, AppError> {
        let store = self.store.lock().map_err(|_| payee_mismatch())?;
        let record = store
            .records
            .get(key)
            .filter(|r| r.session == session)
            .ok_or_else(payee_mismatch)?;
        if !paws_doclaunch::payable(&record.extraction.fields) {
            return Err(AppError::Backend("doc.not_payable".into()));
        }
        Ok(record.extraction.fields.payee_address.value.clone())
    }

    /// A send.prepare that passed the payee check: its send.sign must carry the same document.
    pub fn remember_prepared(&self, id: &str, key: &str) {
        if let Ok(mut p) = self.prepared.lock() {
            p.insert(id.to_owned(), key.to_owned());
        }
    }

    pub fn prepared_with(&self, id: &str, key: &str) -> bool {
        self.prepared
            .lock()
            .ok()
            .and_then(|p| p.get(id).cloned())
            .is_some_and(|k| k == key)
    }
}

/// Clears the busy flag however the pick ends.
struct PickingGuard<'a>(&'a AtomicBool);
impl Drop for PickingGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

/// D0 intake: a regular file (no symlink), ≤ 5 MB, `%PDF-` at byte 0, read once into memory.
fn intake(path: &Path) -> Result<Vec<u8>, RejectCode> {
    let meta = std::fs::symlink_metadata(path).map_err(|_| RejectCode::NotPdf)?;
    if !meta.file_type().is_file() {
        return Err(RejectCode::NotPdf);
    }
    if meta.len() > MAX_PDF_BYTES as u64 {
        return Err(RejectCode::TooLarge);
    }
    let file = std::fs::File::open(path).map_err(|_| RejectCode::NotPdf)?;
    // The file could have been swapped between the check and the open: check what we actually opened.
    let opened = file.metadata().map_err(|_| RejectCode::NotPdf)?;
    if !opened.is_file() {
        return Err(RejectCode::NotPdf);
    }
    let mut bytes = Vec::new();
    file.take(MAX_PDF_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| RejectCode::NotPdf)?;
    if bytes.len() > MAX_PDF_BYTES {
        bytes.zeroize();
        return Err(RejectCode::TooLarge);
    }
    if !bytes.starts_with(b"%PDF-") {
        bytes.zeroize();
        return Err(RejectCode::NotPdf);
    }
    Ok(bytes)
}

/// What was dragged onto the window: one file to check; several (refused: one invoice at a time); or no file path at
/// all (a macOS file promise, e.g. straight out of Mail, or a Windows virtual file, e.g. an Outlook attachment).
enum Dropped {
    One(PathBuf),
    Many,
    NoPath,
}

/// How long a dropped file waits for the chat to ask for it.
const DROP_TTL: Duration = Duration::from_secs(10);
/// A file was dropped on the window (no payload: the path stays in Rust).
pub const DROPPED_EVENT: &str = "documents:dropped";
/// Something is being dragged over the window (`true`) or left it (`false`), for the chat's drop hint.
pub const DRAG_EVENT: &str = "documents:drag";

/// Tauri's native drag and drop (`dragDropEnabled`), registered in `lib.rs`: the OS gives Rust the paths; the webview
/// is told only that a drag is over it and that a file was dropped. Only the latest drop is kept.
pub fn on_drag_drop(app: &tauri::AppHandle, event: &tauri::DragDropEvent) {
    match event {
        tauri::DragDropEvent::Enter { .. } => {
            let _ = app.emit(DRAG_EVENT, true);
        }
        tauri::DragDropEvent::Leave => {
            let _ = app.emit(DRAG_EVENT, false);
        }
        tauri::DragDropEvent::Drop { paths, .. } => {
            let _ = app.emit(DRAG_EVENT, false);
            let dropped = match paths.as_slice() {
                [one] => Dropped::One(one.clone()),
                [] => Dropped::NoPath,
                _ => Dropped::Many,
            };
            if let Ok(mut slot) = app.state::<Documents>().dropped.lock() {
                *slot = Some((dropped, Instant::now()));
            }
            let _ = app.emit(DROPPED_EVENT, ());
        }
        _ => {}
    }
}

/// Emitted once a file was chosen in the dialog and its checks start (the webview shows "Checking the invoice…").
pub const CHECKING_EVENT: &str = "documents:checking";

/// The bundled helper sits next to the app's executable (Tauri `externalBin`). Debug builds also find the one
/// `scripts/bundle-docreader.mjs --dev` (run by `pnpm dev`) set up in `docreader/target/debug`: on macOS inside its
/// signed dev `.app`, since an unsigned helper has no App Sandbox and refuses every document.
fn helper_path() -> Option<PathBuf> {
    let name = format!("paws-docreader{}", std::env::consts::EXE_SUFFIX);
    let beside = std::env::current_exe().ok()?.parent()?.join(&name);
    if beside.is_file() {
        return Some(beside);
    }
    #[cfg(debug_assertions)]
    {
        let debug = Path::new(env!("CARGO_MANIFEST_DIR")).join("docreader/target/debug");
        let dev = if cfg!(target_os = "macos") {
            debug.join("PAWSDocreader.app/Contents/MacOS").join(&name)
        } else {
            debug.join(&name)
        };
        if dev.is_file() {
            return Some(dev);
        }
    }
    None
}

/// Helper → checked extraction → bridge scan. Every failure is a code; nothing partial is kept.
fn check_document(backend: &Backend, mut bytes: Vec<u8>) -> Result<DocumentExtraction, RejectCode> {
    let sha = hex::encode(Sha256::digest(&bytes));
    let started = Instant::now();
    let Some(exe) = helper_path() else {
        bytes.zeroize();
        eprintln!(
            "[documents] no paws-docreader helper found (pnpm dev: node scripts/bundle-docreader.mjs --dev)"
        );
        return Err(RejectCode::HelperFailed);
    };
    let run = run_helper(&exe, &bytes, HELPER_TIMEOUT);
    bytes.zeroize();
    let run = run.map_err(|e| {
        eprintln!("[documents] {} {e:?} ({})", &sha[..12], exe.display());
        e.code()
    })?;
    let output = parse_helper_output(&run.stdout, &sha);
    let mut stdout = run.stdout;
    stdout.zeroize();
    let accepted = match output? {
        HelperOutput::Rejected(r) => {
            eprintln!(
                "[documents] {} rejected {} after {:?}",
                &sha[..12],
                r.code,
                r.stages
            );
            return Err(r.code);
        }
        HelperOutput::Accepted(a) => a,
    };
    let paws_doclaunch::Accepted {
        extraction,
        mut scan_texts,
        ..
    } = *accepted;
    let scan = backend.call_internal(
        "internal.document.scan",
        json!({ "texts": scan_texts }),
        SCAN_TIMEOUT,
    );
    scan_texts.iter_mut().for_each(|t| t.zeroize());
    let verdict = scan_verdict(scan.ok().as_ref());
    eprintln!(
        "[documents] {} scan {} in {} ms",
        &sha[..12],
        verdict.err().map_or("passed".into(), |c| c.to_string()),
        started.elapsed().as_millis()
    );
    verdict.map(|()| extraction)
}

/// The bridge answers `{ ok: true }` or `{ ok: false, code }`; anything else (no answer, no Prompt Guard, a code we
/// don't know) fails closed (D12).
fn scan_verdict(reply: Option<&Value>) -> Result<(), RejectCode> {
    let Some(reply) = reply else {
        return Err(RejectCode::ScanUnavailable);
    };
    match reply.get("ok") {
        Some(Value::Bool(true)) if reply.as_object().is_some_and(|o| o.len() == 1) => Ok(()),
        Some(Value::Bool(false)) => match reply
            .get("code")
            .cloned()
            .map(serde_json::from_value::<RejectCode>)
        {
            Some(Ok(
                code @ (RejectCode::Injection | RejectCode::Secret | RejectCode::ScanUnavailable),
            )) => Err(code),
            _ => Err(RejectCode::ScanUnavailable),
        },
        _ => Err(RejectCode::ScanUnavailable),
    }
}

/// Opens the native PDF dialog (Rust, not JS), checks the chosen file and returns a handle and the display card.
#[tauri::command]
#[specta::specta]
pub async fn document_pick(
    app: tauri::AppHandle,
    documents: tauri::State<'_, Documents>,
    session_id: String,
) -> Result<PickResult, AppError> {
    if !valid_session(&session_id) {
        return Err(AppError::Backend("invalid session".into()));
    }
    if documents.picking.swap(true, Ordering::SeqCst) {
        return Ok(PickResult::Busy);
    }
    let _guard = PickingGuard(&documents.picking);
    let dialog_app = app.clone();
    let picked = tauri::async_runtime::spawn_blocking(move || {
        dialog_app
            .dialog()
            .file()
            .add_filter("PDF invoice", &["pdf"])
            .blocking_pick_file()
    })
    .await
    .map_err(|_| AppError::Internal("the file dialog failed".into()))?;
    let Some(path) = picked.and_then(|p| p.into_path().ok()) else {
        return Ok(PickResult::Cancelled);
    };
    check_path(app, &documents, &session_id, path).await
}

/// The second way in (D10 widened): a file dragged onto the window. Rust got its path from the OS
/// (`on_drag_drop`); the webview only asks for it to be checked for its chat and never sends a path. Same intake,
/// helper, scan and handle as `document_pick`.
#[tauri::command]
#[specta::specta]
pub async fn document_take_drop(
    app: tauri::AppHandle,
    documents: tauri::State<'_, Documents>,
    session_id: String,
) -> Result<PickResult, AppError> {
    if !valid_session(&session_id) {
        return Err(AppError::Backend("invalid session".into()));
    }
    if documents.picking.swap(true, Ordering::SeqCst) {
        return Ok(PickResult::Busy);
    }
    let _guard = PickingGuard(&documents.picking);
    let dropped = documents
        .dropped
        .lock()
        .map_err(|_| AppError::Internal("dropped file".into()))?
        .take();
    match claim_drop(dropped, Instant::now()) {
        Ok(Some(path)) => check_path(app, &documents, &session_id, path).await,
        Ok(None) => Ok(PickResult::Cancelled),
        Err(code) => Ok(PickResult::Rejected { code }),
    }
}

/// The file a drop left for the chat: none if nothing was dropped or it waited longer than `DROP_TTL`; refused if
/// several files were dropped together.
fn claim_drop(
    dropped: Option<(Dropped, Instant)>,
    now: Instant,
) -> Result<Option<PathBuf>, RejectCode> {
    match dropped {
        Some((_, at)) if now.saturating_duration_since(at) > DROP_TTL => Ok(None),
        Some((Dropped::One(path), _)) => Ok(Some(path)),
        Some((Dropped::Many, _)) => Err(RejectCode::OneFile),
        Some((Dropped::NoPath, _)) => Err(RejectCode::DropUnreadable),
        None => Ok(None),
    }
}

/// A chosen file (dialog or drop) → intake → helper → bridge scan → a handle for this session.
async fn check_path(
    app: tauri::AppHandle,
    documents: &Documents,
    session_id: &str,
    path: PathBuf,
) -> Result<PickResult, AppError> {
    // Only now is there a file to check: the chip says "Checking the invoice…" from here, not while the dialog is open.
    let _ = app.emit(CHECKING_EVENT, ());
    let checked = tauri::async_runtime::spawn_blocking(move || {
        let bytes = intake(&path)?;
        check_document(&app.state::<Backend>(), bytes)
    })
    .await
    .map_err(|_| AppError::Internal("the document check failed".into()))?;
    match checked {
        Ok(extraction) => {
            let card = Box::new(DocumentCard {
                fields: extraction.fields.clone(),
                line_items: extraction.line_items.clone(),
                crops: extraction.crops.clone(),
                scan: extraction.scan,
            });
            let mut store = documents
                .store
                .lock()
                .map_err(|_| AppError::Internal("document store".into()))?;
            let handle = store.insert(session_id, extraction, Instant::now());
            Ok(PickResult::Picked { handle, card })
        }
        Err(code) => Ok(PickResult::Rejected { code }),
    }
}

/// Hands the extraction to the agent once (single use, same session, not expired). Any failure is one fixed error.
#[tauri::command]
#[specta::specta]
pub fn documents_take(
    documents: tauri::State<'_, Documents>,
    handle: String,
    session_id: String,
) -> Result<TakenDocument, AppError> {
    let mut store = documents
        .store
        .lock()
        .map_err(|_| AppError::Internal("document store".into()))?;
    store
        .take(&handle, &session_id, Instant::now())
        .map_err(|_| AppError::Backend("doc.handle_invalid".into()))
}

/// The user dismissed the document: its handle and the record kept for payments go.
#[tauri::command]
#[specta::specta]
pub fn documents_dismiss(
    documents: tauri::State<'_, Documents>,
    handle: String,
) -> Result<(), AppError> {
    if !valid_handle(&handle) {
        return Err(AppError::Backend("doc.handle_invalid".into()));
    }
    documents
        .store
        .lock()
        .map_err(|_| AppError::Internal("document store".into()))?
        .dismiss(&handle);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use paws_doclaunch::{Arithmetic, Chain, Fiat, Field, FieldSource, Kind, Qr, STAGES_TEXT};

    #[test]
    fn a_drop_is_claimed_once_in_time_and_only_as_one_file() {
        let now = Instant::now();
        let file = || PathBuf::from("invoice.pdf");
        assert_eq!(
            claim_drop(Some((Dropped::One(file()), now)), now),
            Ok(Some(file()))
        );
        assert_eq!(
            claim_drop(Some((Dropped::Many, now)), now),
            Err(RejectCode::OneFile),
            "several files at once: one invoice at a time"
        );
        let late = now + DROP_TTL + Duration::from_secs(1);
        assert_eq!(
            claim_drop(Some((Dropped::One(file()), now)), late),
            Ok(None),
            "a drop the chat didn't ask for in time is forgotten"
        );
        assert_eq!(claim_drop(Some((Dropped::Many, now)), late), Ok(None));
        assert_eq!(
            claim_drop(Some((Dropped::NoPath, now)), now),
            Err(RejectCode::DropUnreadable),
            "a file promise or virtual file: save it first"
        );
        assert_eq!(claim_drop(None, now), Ok(None), "nothing dropped");
    }

    fn extraction() -> DocumentExtraction {
        let f = |v: &str| Field {
            value: v.to_owned(),
            page: 1,
            bbox: [0.0, 0.0, 1.0, 1.0],
            source: FieldSource::TextOcr,
        };
        DocumentExtraction {
            ok: true,
            version: 1,
            sha256: "a".repeat(64),
            kind: Kind::Invoice,
            scan: false,
            stages: STAGES_TEXT.to_vec(),
            fields: Fields {
                payee_address: f("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"),
                amount: f("0.25"),
                token: Some(f("ETH")),
                fiat: None,
                chain: None,
                due_date: None,
                invoice_no: None,
                payee_name: None,
            },
            arithmetic: Arithmetic::Absent,
            qr: Qr {
                present: false,
                agrees: None,
            },
            line_items: vec![],
            crops: Crops {
                address: None,
                amount: None,
            },
        }
    }

    #[test]
    fn handles_are_random_hex_and_one_per_session() {
        let mut s = Store::default();
        let now = Instant::now();
        let a = s.insert("s1", extraction(), now);
        let b = s.insert("s1", extraction(), now);
        assert!(valid_handle(&a) && valid_handle(&b));
        assert_ne!(a, b);
        assert_eq!(
            s.take(&a, "s1", now),
            Err(TakeError::Invalid),
            "a new pick drops the old handle"
        );
        assert!(s.take(&b, "s1", now).is_ok());
        let c = s.insert("s2", extraction(), now);
        assert!(s.pending.contains_key(&c));
    }

    #[test]
    fn a_handle_is_single_use_session_bound_and_expires() {
        let mut s = Store::default();
        let now = Instant::now();
        let h = s.insert("s1", extraction(), now);
        assert_eq!(
            s.take(&h, "s2", now),
            Err(TakeError::Invalid),
            "another session"
        );
        let taken = s.take(&h, "s1", now).expect("owner takes it");
        assert_eq!(taken.doc_key, doc_key(&h));
        assert_eq!(s.take(&h, "s1", now), Err(TakeError::Invalid), "single use");
        let old = s.insert("s3", extraction(), now);
        assert_eq!(
            s.take(&old, "s3", now + HANDLE_TTL),
            Err(TakeError::Invalid),
            "expired"
        );
        assert!(!s.pending.contains_key(&old));
        for forged in ["", "zz", &"A".repeat(64), &"0".repeat(63), "../etc/passwd"] {
            assert_eq!(
                s.take(forged, "s1", now),
                Err(TakeError::Invalid),
                "{forged}"
            );
        }
    }

    #[test]
    fn the_taken_record_binds_the_payee_to_its_session_until_dismissed() {
        let docs = Documents::default();
        let now = Instant::now();
        let h = docs.store.lock().unwrap().insert("s1", extraction(), now);
        let key = docs
            .store
            .lock()
            .unwrap()
            .take(&h, "s1", now)
            .unwrap()
            .doc_key;
        assert_eq!(
            docs.payee_for("s1", &key).ok().as_deref(),
            Some("0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed")
        );
        assert!(docs.payee_for("s2", &key).is_err());
        assert!(docs.payee_for("s1", &"0".repeat(64)).is_err());
        docs.store.lock().unwrap().dismiss(&h);
        assert!(docs.payee_for("s1", &key).is_err());
    }

    #[test]
    fn session_ids_are_plain() {
        assert!(valid_session("chat-1_abc"));
        for bad in ["", "a/b", "..", "a b", &"x".repeat(129), "{\"json\":1}"] {
            assert!(!valid_session(bad), "{bad}");
        }
    }

    #[test]
    fn intake_refuses_non_pdfs_symlinks_and_big_files() {
        let dir = tempfile::tempdir().unwrap();
        let pdf = dir.path().join("a.pdf");
        std::fs::write(&pdf, b"%PDF-1.7\n...").unwrap();
        assert!(intake(&pdf).is_ok());
        let exe = dir.path().join("b.pdf");
        std::fs::write(&exe, b"MZ\x90\x00").unwrap();
        assert_eq!(intake(&exe), Err(RejectCode::NotPdf));
        let big = dir.path().join("c.pdf");
        let mut data = b"%PDF-1.7\n".to_vec();
        data.resize(MAX_PDF_BYTES + 1, b' ');
        std::fs::write(&big, data).unwrap();
        assert_eq!(intake(&big), Err(RejectCode::TooLarge));
        assert_eq!(intake(dir.path()), Err(RejectCode::NotPdf));
        #[cfg(unix)]
        {
            let link = dir.path().join("d.pdf");
            std::os::unix::fs::symlink(&pdf, &link).unwrap();
            assert_eq!(intake(&link), Err(RejectCode::NotPdf));
        }
    }

    #[test]
    fn the_scan_fails_closed() {
        assert_eq!(scan_verdict(Some(&json!({ "ok": true }))), Ok(()));
        assert_eq!(
            scan_verdict(Some(&json!({ "ok": false, "code": "doc.injection" }))),
            Err(RejectCode::Injection)
        );
        assert_eq!(
            scan_verdict(Some(&json!({ "ok": false, "code": "doc.secret" }))),
            Err(RejectCode::Secret)
        );
        for bad in [
            json!(null),
            json!({}),
            json!({ "ok": "true" }),
            json!({ "ok": true, "extra": 1 }),
            json!({ "ok": false, "code": "doc.made_up" }),
        ] {
            assert_eq!(
                scan_verdict(Some(&bad)),
                Err(RejectCode::ScanUnavailable),
                "{bad}"
            );
        }
        assert_eq!(
            scan_verdict(None),
            Err(RejectCode::ScanUnavailable),
            "no bridge / no Prompt Guard"
        );
    }

    #[test]
    fn a_document_payment_is_bound_to_its_stored_payee() {
        let docs = Documents::default();
        let now = Instant::now();
        let h = docs.store.lock().unwrap().insert("s1", extraction(), now);
        let key = docs
            .store
            .lock()
            .unwrap()
            .take(&h, "s1", now)
            .unwrap()
            .doc_key;
        let mut params = json!({ "to": "0xabc", "document": { "sessionId": "s1", "docKey": key } });
        let taken = Documents::take_payment(&mut params).unwrap().unwrap();
        assert!(params.get("document").is_none(), "Node never sees it");
        assert_eq!(
            docs.payee_for(&taken.0, &taken.1).unwrap(),
            "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
        );
        assert!(docs.payee_for("s2", &key).is_err(), "another session");
        // an invoice PAWS can't pay is refused before the payee is even compared (goal 261201-doc-networks)
        let cases: [fn(&mut DocumentExtraction); 3] = [
            |e: &mut DocumentExtraction| {
                e.fields.chain = Some(Field {
                    value: Chain::Ethereum,
                    page: 1,
                    bbox: [0.0, 0.0, 1.0, 1.0],
                    source: FieldSource::TextOcr,
                });
            },
            |e: &mut DocumentExtraction| e.fields.token.as_mut().unwrap().value = "USDC".into(),
            |e: &mut DocumentExtraction| {
                e.fields.token = None;
                e.fields.fiat = Some(Field {
                    value: Fiat::Eur,
                    page: 1,
                    bbox: [0.0, 0.0, 1.0, 1.0],
                    source: FieldSource::TextOcr,
                });
            },
        ];
        for unpayable in cases {
            let mut e = extraction();
            unpayable(&mut e);
            let h = docs.store.lock().unwrap().insert("s1", e, now);
            let k = docs
                .store
                .lock()
                .unwrap()
                .take(&h, "s1", now)
                .unwrap()
                .doc_key;
            match docs.payee_for("s1", &k) {
                Err(AppError::Backend(code)) => assert_eq!(code, "doc.not_payable"),
                other => panic!("expected doc.not_payable, got {other:?}"),
            }
        }
        assert!(
            docs.payee_for("s1", &"0".repeat(64)).is_err(),
            "unknown docKey"
        );
        for bad in [
            json!({ "document": { "sessionId": "s1" } }),
            json!({ "document": { "sessionId": "s1", "docKey": key, "x": 1 } }),
            json!({ "document": "x" }),
        ] {
            let mut p = bad;
            assert!(Documents::take_payment(&mut p).is_err());
        }
        assert_eq!(
            Documents::take_payment(&mut json!({ "to": "0xabc" })).unwrap(),
            None
        );
        docs.remember_prepared("p1", &key);
        assert!(docs.prepared_with("p1", &key));
        assert!(!docs.prepared_with("p1", &"0".repeat(64)));
        assert!(!docs.prepared_with("p2", &key));
    }

    #[test]
    fn a_schedule_or_send_from_a_document_goes_only_to_its_payee() {
        let docs = Documents::default();
        let backend = Backend::default();
        let now = Instant::now();
        let h = docs.store.lock().unwrap().insert("s1", extraction(), now);
        let key = docs
            .store
            .lock()
            .unwrap()
            .take(&h, "s1", now)
            .unwrap()
            .doc_key;
        let check = |session: &str, key: &str, to: &str| {
            tauri::async_runtime::block_on(docs.check_recipient(&backend, session, key, to))
        };
        assert!(
            check("s1", &key, "0x5aaeb6053f3e94c9b9a09f33669435e7ef1beaed").is_ok(),
            "case doesn't matter"
        );
        assert!(
            check("s1", &key, "0xfB6916095ca1df60bB79Ce92cE3Ea74c37c5d359").is_err(),
            "another address"
        );
        assert!(
            check("s2", &key, "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed").is_err(),
            "another session"
        );
        assert!(
            check(
                "s1",
                &"0".repeat(64),
                "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed"
            )
            .is_err(),
            "unknown docKey"
        );
        let bad: DocumentPayment =
            serde_json::from_value(json!({ "sessionId": "../x", "docKey": key })).unwrap();
        assert!(bad.parts().is_err(), "a malformed binding is refused");
        assert!(
            serde_json::from_value::<DocumentPayment>(
                json!({ "sessionId": "s1", "docKey": key, "to": "x" })
            )
            .is_err(),
            "strict"
        );
    }

    #[test]
    fn the_webview_cannot_call_the_scan() {
        assert!(!super::super::network::public_method(
            "internal.document.scan"
        ));
        assert!(!"internal.document.scan".starts_with("wallet."));
    }
}
