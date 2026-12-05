//! Harness for wallet-name-case-overwrite, Rust wallet core (main and other commits after e80ba165).
//!
//! Compiled as module `paws_harness::wallet_name_case_overwrite` of paws-wallet-core, the crate that
//! ../../_rust-wallet-core/make-core.mjs builds from the checkout's own Rust files. It goes through the app's own
//! command code, `commands::wallet::manage`, which the `backend_call` Tauri command runs for the wallet screens:
//!   1. "wallet.create" name "main", PIN 1234
//!   2. "wallet.create" name "Main", PIN 5678   (the attack: same name but for case)
//!   3. "wallet.unlock" name "main", PIN 1234   (is main's key still main's?)
//! Before and after step 2 it lists the profile's wallet-keys folder with each file's SHA-256, so a replaced key file
//! shows. The profile root must be on the case-insensitive filesystem under test.
//!
//! Usage: paws-repro wallet-name-case-overwrite <empty dir on the case-insensitive fs>
//! Output: one JSON object per line.
use std::path::{Path, PathBuf};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use crate::commands::wallet::manage;
use crate::storage::Storage;

fn emit(v: Value) {
    println!("{v}");
}

fn find_dir(root: &Path, name: &str) -> Option<PathBuf> {
    for e in std::fs::read_dir(root).ok()?.flatten() {
        let p = e.path();
        if p.is_dir() {
            if p.file_name().is_some_and(|n| n == name) {
                return Some(p);
            }
            if let Some(found) = find_dir(&p, name) {
                return Some(found);
            }
        }
    }
    None
}

fn listing(root: &Path) -> Value {
    let Some(dir) = find_dir(root, "wallet-keys") else { return json!(null) };
    let mut files: Vec<Value> = std::fs::read_dir(&dir)
        .map(|it| {
            it.flatten()
                .map(|e| {
                    let bytes = std::fs::read(e.path()).unwrap_or_default();
                    json!({ "file": e.file_name().to_string_lossy(), "sha256": hex::encode(Sha256::digest(&bytes)) })
                })
                .collect()
        })
        .unwrap_or_default();
    files.sort_by(|a, b| a["file"].as_str().cmp(&b["file"].as_str()));
    json!({ "dir": dir.to_string_lossy(), "files": files })
}

fn address(v: &Value) -> Value {
    v["accounts"][0]["address"].clone()
}

pub fn main() {
    let Some(root) = std::env::args().nth(2) else {
        eprintln!("usage: paws-repro wallet-name-case-overwrite <empty dir on the case-insensitive fs>");
        std::process::exit(2);
    };
    let root = PathBuf::from(root);
    let profiles = root.join("profiles");
    tauri::async_runtime::block_on(async move {
        // A throwaway device profile in the temp dir: never the app's real data folder.
        let storage = Storage::new(profiles.clone());
        if let Err(e) = storage
            .create_profile("audit".into(), Zeroizing::new("audit-only device password".into()))
            .await
        {
            emit(json!({ "step": "profile", "ok": false, "error": e.to_string() }));
            std::process::exit(2);
        }
        let step = |name: &str, r: &Result<Value, crate::error::AppError>| match r {
            Ok(v) => json!({ "step": name, "ok": true, "address": address(v) }),
            Err(e) => json!({ "step": name, "ok": false, "error": e.to_string() }),
        };
        let r = manage(&storage, "wallet.create".into(), json!({ "name": "main", "passphrase": "1234" })).await;
        emit(step("create main (PIN 1234)", &r));
        if r.is_err() {
            std::process::exit(2);
        }
        emit(json!({ "step": "files before", "listing": listing(&profiles) }));
        let r = manage(&storage, "wallet.create".into(), json!({ "name": "Main", "passphrase": "5678" })).await;
        emit(step("create Main (PIN 5678)", &r));
        emit(json!({ "step": "files after", "listing": listing(&profiles) }));
        let _ = manage(&storage, "wallet.lock".into(), json!({ "name": "main" })).await;
        let r = manage(&storage, "wallet.unlock".into(), json!({ "name": "main", "passphrase": "1234" })).await;
        emit(step("unlock main (PIN 1234)", &r));
        let r = manage(&storage, "wallet.list".into(), json!({})).await;
        emit(json!({ "step": "wallet.list", "result": r.map_err(|e| e.to_string()).unwrap_or_else(|e| json!(e)) }));
    });
}
