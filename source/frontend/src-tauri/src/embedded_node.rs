//! The Node sidecar on Android: nodejs-mobile's `libnode.so` (Node 18) runs `phone-bridge/bridge.mjs`
//! (built by scripts/build-phone-bridge.mjs) on its own thread inside the app, because a phone cannot spawn
//! `node`. The protocol is the desktop one (one JSON object per line) over a pipe pair whose file descriptors
//! the bridge reads from `PAWS_BRIDGE_IN_FD` / `PAWS_BRIDGE_OUT_FD`. Node starts at most once per process.
//!
//! The bridge files are part of the frontend assets (`phone-bridge/`, listed in `files.json` with a version);
//! they are written to the app data folder on first use and again when the version changes.
use std::ffi::{CString, c_char, c_int};
use std::fs;
use std::io::{PipeReader, PipeWriter};
use std::os::fd::IntoRawFd;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;
use tauri::{AppHandle, Manager};

#[link(name = "node")]
unsafe extern "C" {
    /// `int node::Start(int argc, char* argv[])`, exported by nodejs-mobile's libnode.so.
    #[link_name = "_ZN4node5StartEiPPc"]
    fn node_start(argc: c_int, argv: *mut *mut c_char) -> c_int;
}

#[derive(Deserialize)]
struct Manifest {
    version: String,
    files: Vec<String>,
}

static STARTED: OnceLock<()> = OnceLock::new();

/// Copies the bridge out of the app's assets into `<data>/phone-bridge` unless that version is already there.
fn extract(app: &AppHandle, data: &Path) -> Result<PathBuf, String> {
    let assets = app.asset_resolver();
    let read = |path: &str| {
        assets
            .get(format!("phone-bridge/{path}"))
            .map(|asset| asset.bytes)
            .ok_or_else(|| format!("phone-bridge/{path} is missing from the app"))
    };
    let dir = data.join("phone-bridge");
    let manifest: Manifest = match read("files.json") {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string())?,
        // `tauri android dev` serves the UI from the dev server and packs no assets: a debug build keeps the bridge
        // an earlier installed build already extracted (same app id and signing key, so the data survives).
        Err(_) if cfg!(debug_assertions) && dir.join("bridge.mjs").is_file() => return Ok(dir),
        Err(e) => return Err(e),
    };
    let stamp = dir.join(".version");
    if fs::read_to_string(&stamp).ok().as_deref() == Some(manifest.version.as_str()) {
        return Ok(dir);
    }
    for file in &manifest.files {
        // Paths come from our own build manifest; refuse anything that could leave the folder anyway.
        if file
            .split('/')
            .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return Err(format!("bad bridge path {file}"));
        }
        let target = dir.join(file);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
        fs::write(&target, read(file)?).map_err(|e| e.to_string())?;
    }
    fs::write(&stamp, &manifest.version).map_err(|e| e.to_string())?;
    Ok(dir)
}

/// The folder this app's native libraries were extracted to (where libfrontend_lib.so is mapped from).
fn native_lib_dir() -> Option<PathBuf> {
    let maps = fs::read_to_string("/proc/self/maps").ok()?;
    maps.lines()
        .filter_map(|line| line.split_whitespace().last())
        .find(|path| path.ends_with("/libfrontend_lib.so"))
        .and_then(|path| Path::new(path).parent().map(Path::to_path_buf))
}

/// The guard and judge weights ship as native libraries (scripts/prepare-android.mjs) and are linked into the bridge's
/// models folder, where `cli/paws/context.ts` looks: (library, model folder).
const MODEL_LIBS: [(&str, &str); 3] = [
    ("libguard_model.so", "prompt-guard-deberta-xsmall"),
    ("libtool_guard_model.so", "tool-guard-deberta-xsmall"),
    ("libjudge_model.so", "tinydeberta-align"),
];

/// Every miss is logged: a model left out here makes that security check report itself as off on the phone.
fn link_model_weights(bridge: &Path) {
    // Packed but not extracted (an APK built without `useLegacyPackaging`, scripts/prepare-android.mjs): the libraries
    // are mapped from inside base.apk, so there is no folder to link the weights from.
    let Some(libs) = native_lib_dir() else {
        eprintln!("[paws] native libraries are not extracted: Prompt Guard, Tool Guard and the alignment judge are off");
        return;
    };
    for (lib, folder) in MODEL_LIBS {
        let weights = libs.join(lib);
        if !weights.is_file() {
            eprintln!("[paws] {lib} is not in this build: models/{folder} has no weights");
            continue;
        }
        let dir = bridge.join("models").join(folder).join("onnx");
        let link = dir.join("model.onnx");
        let _ = fs::create_dir_all(&dir);
        let _ = fs::remove_file(&link);
        if let Err(e) = std::os::unix::fs::symlink(&weights, &link) {
            eprintln!("[paws] could not link {lib}: {e}");
        }
    }
}

/// Starts the bridge and returns (requests in, replies out). Fails if Node already ran in this process.
pub fn start(app: &AppHandle) -> Result<(PipeWriter, PipeReader), String> {
    if STARTED.set(()).is_err() {
        return Err("The backend stopped. Restart PAWS to start it again.".into());
    }
    let data = app.path().app_data_dir().map_err(|e| e.to_string())?;
    let dir = extract(app, &data)?;
    link_model_weights(&dir);
    // pipe() is (read end, write end). Node reads requests from `to_node` and writes replies into `replies`.
    let (to_node, requests) = std::io::pipe().map_err(|e| e.to_string())?;
    let (from_node, replies) = std::io::pipe().map_err(|e| e.to_string())?;

    // SAFETY: set before Node's thread starts, while no other thread of ours reads the environment.
    unsafe {
        let base = data.to_string_lossy();
        std::env::set_var("PAWS_BRIDGE_IN_FD", to_node.into_raw_fd().to_string());
        std::env::set_var("PAWS_BRIDGE_OUT_FD", replies.into_raw_fd().to_string());
        std::env::set_var("PAWS_BROKER_MANAGED", "1");
        // The bridge folder is laid out like a checkout (backend/assets/config/paws.security.json with the attestation
        // pins, models/): without this the bridge looks for them relative to its own path and finds none.
        std::env::set_var("PAWS_REPO_ROOT", &dir);
        std::env::set_var(
            "PAWS_BROKER_DEV",
            if cfg!(debug_assertions) { "1" } else { "0" },
        );
        // Node's appDataDir() on Android is $XDG_DATA_HOME/com.paws.frontend; keep everything in Tauri's folder.
        std::env::set_var("HOME", &*base);
        std::env::set_var("TMPDIR", format!("{base}/tmp"));
        // os.tmpdir() answered /tmp inside nodejs-mobile (an app can't write there); voice recordings go here.
        std::env::set_var("PAWS_VOICE_TMPDIR", format!("{base}/tmp"));
        std::env::set_var("PAWS_TX_DIR", format!("{base}/ows-vault"));
        std::env::set_var("PAWS_TOR_DIR", format!("{base}/tor-cache"));
        if let Some(parent) = data.parent() {
            std::env::set_var("XDG_DATA_HOME", parent);
        }
    }
    let _ = fs::create_dir_all(data.join("tmp"));

    let script = dir.join("bridge.mjs");
    std::thread::Builder::new()
        .name("paws-node".into())
        .stack_size(8 * 1024 * 1024)
        .spawn(move || run_node(&script))
        .map_err(|e| e.to_string())?;
    Ok((requests, from_node))
}

/// Runs Node to completion. nodejs-mobile expects argv's strings in one contiguous buffer.
fn run_node(script: &Path) {
    let args = [
        CString::new("node").unwrap_or_default(),
        CString::new(script.to_string_lossy().as_bytes()).unwrap_or_default(),
    ];
    let mut buffer: Vec<u8> = args
        .iter()
        .flat_map(|a| a.as_bytes_with_nul().iter().copied())
        .collect();
    let mut argv: Vec<*mut c_char> = Vec::with_capacity(args.len() + 1);
    let mut offset = 0;
    for arg in &args {
        argv.push(buffer[offset..].as_mut_ptr().cast());
        offset += arg.as_bytes_with_nul().len();
    }
    argv.push(std::ptr::null_mut());
    // SAFETY: argv points into `buffer`, which outlives the call; Node owns this thread until it returns.
    let code = unsafe { node_start(args.len() as c_int, argv.as_mut_ptr()) };
    eprintln!("[paws] embedded Node exited with code {code}");
    // Node cannot start twice in a process (STARTED) and its teardown leaves shared state that aborts the app when
    // this thread goes on to exit. Park instead: the bridge is gone, and every call fails with "The backend stopped"
    // (the closed reply pipe) while the UI stays up.
    loop {
        std::thread::park();
    }
}
