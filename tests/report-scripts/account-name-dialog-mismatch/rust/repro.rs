//! Harness for account-name-dialog-mismatch, Rust wallet core (main and other commits after e80ba165).
//!
//! Compiled as module `paws_harness::account_name_dialog_mismatch` of paws-wallet-core, the crate that
//! ../../_rust-wallet-core/make-core.mjs builds from the checkout's own Rust files. It goes through the app's own
//! command code: `commands::wallet::manage` ("wallet.create", then "wallet.addAccount" with each label), which is
//! what the `backend_call` Tauri command runs for the Accounts screen's "Add account" dialog. The label check inside
//! is `wallet::store::validate_label`.
//!
//! Usage: paws-repro account-name-dialog-mismatch <empty temp dir> <JSON array of labels>
//! Output: one JSON object per line.
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::commands::wallet::manage;
use crate::storage::Storage;

fn emit(v: Value) {
    println!("{v}");
}

pub fn main() {
    let args: Vec<String> = std::env::args().skip(2).collect();
    let (Some(root), Some(labels)) = (args.first(), args.get(1)) else {
        eprintln!("usage: paws-repro account-name-dialog-mismatch <empty temp dir> <JSON array of labels>");
        std::process::exit(2);
    };
    let root = std::path::PathBuf::from(root);
    let labels: Vec<String> = serde_json::from_str(labels).expect("labels must be a JSON array of strings");
    tauri::async_runtime::block_on(async move {
        // A throwaway device profile in the temp dir: never the app's real data folder.
        let storage = Storage::new(root.join("profiles"));
        if let Err(e) = storage
            .create_profile("audit".into(), Zeroizing::new("audit-only device password".into()))
            .await
        {
            emit(json!({ "step": "profile", "ok": false, "error": e.to_string() }));
            std::process::exit(2);
        }
        match manage(&storage, "wallet.create".into(), json!({ "name": "audit", "passphrase": "1234" })).await {
            Ok(v) => emit(json!({ "step": "wallet.create", "ok": true, "wallet": v })),
            Err(e) => {
                emit(json!({ "step": "wallet.create", "ok": false, "error": e.to_string() }));
                std::process::exit(2);
            }
        }
        for label in labels {
            let r = manage(&storage, "wallet.addAccount".into(), json!({ "name": "audit", "label": label })).await;
            match r {
                Ok(v) => {
                    let added = v["accounts"].as_array().and_then(|a| a.last()).cloned();
                    emit(json!({ "label": label, "accepted": true, "added": added }))
                }
                Err(e) => emit(json!({ "label": label, "accepted": false, "error": e.to_string() })),
            }
        }
    });
}
