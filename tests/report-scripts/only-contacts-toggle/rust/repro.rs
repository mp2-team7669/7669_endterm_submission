//! Harness for only-contacts-toggle, Rust wallet core (main; the setting is enforced from 354fc4d0).
//!
//! Compiled as module `paws_harness::only_contacts_toggle` of paws-wallet-core, the crate that
//! ../../_rust-wallet-core/make-core.mjs builds from the checkout's own Rust files. It calls the app's own code:
//!   * `commands::wallet::manage` "wallet.import" (a throwaway wallet from the public Hardhat test phrase)
//!   * `Storage::add_contact` (one saved contact, Bob)
//!   * `Storage::safety_prefs_set("only_contacts", true, …, "settings")`: what the Settings switch saves
//!   * `commands::wallet::check_recipient(storage, wallet, to)`: the check that `backend_call` runs for every
//!     "send.prepare" (commands/backend.rs) and that commands/schedules.rs runs for scheduled payments, before
//!     anything reaches Node. An Err here means the send is refused.
//!
//! Usage: paws-repro only-contacts-toggle <empty temp dir> <stranger address>
//! Output: one JSON object per line.
use serde_json::{Value, json};
use zeroize::Zeroizing;

use crate::commands::wallet::{check_recipient, manage};
use crate::storage::{Storage, safety_preferences};

const PHRASE: &str = "test test test test test test test test test test test junk";
const BOB: &str = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

fn emit(v: Value) {
    println!("{v}");
}

pub fn main() {
    let args: Vec<String> = std::env::args().skip(2).collect();
    let (Some(root), Some(stranger)) = (args.first(), args.get(1)) else {
        eprintln!("usage: paws-repro only-contacts-toggle <empty temp dir> <stranger address>");
        std::process::exit(2);
    };
    let root = std::path::PathBuf::from(root);
    let stranger = stranger.clone();
    tauri::async_runtime::block_on(async move {
        let fail = |step: &str, e: String| -> ! {
            emit(json!({ "step": step, "ok": false, "error": e }));
            std::process::exit(2)
        };
        let storage = Storage::new(root.join("profiles"));
        if let Err(e) = storage.create_profile("audit".into(), Zeroizing::new("audit-only device password".into())).await {
            fail("profile", e.to_string());
        }
        let own = match manage(&storage, "wallet.import".into(), json!({ "name": "main", "passphrase": "1234", "mnemonic": PHRASE })).await {
            Ok(v) => v["accounts"][0]["address"].as_str().unwrap_or_default().to_owned(),
            Err(e) => fail("wallet.import", e.to_string()),
        };
        emit(json!({ "step": "wallet.import main", "ok": true, "own_account": own }));
        let bob: [u8; 20] = BOB.parse::<alloy_primitives::Address>().unwrap().into();
        match storage.add_contact("Bob", bob, "eip155:11155111").await {
            Ok(c) => emit(json!({ "step": "add_contact Bob", "ok": true, "contact": c })),
            Err(e) => fail("add_contact", e.to_string()),
        }
        let check = |label: &'static str, to: String| {
            let storage = &storage;
            async move {
                let r = check_recipient(storage, "main", &to).await;
                emit(json!({
                    "check": label, "to": to, "only_contacts": storage.only_contacts().await.ok(),
                    "result": match &r { Ok(()) => "allowed".to_owned(), Err(e) => format!("refused: {e}") },
                }));
                r.is_ok()
            }
        };
        let before = check("stranger, setting off (control)", stranger.clone()).await;
        let (v, canon) = safety_preferences::value("only_contacts", "true").unwrap_or_else(|e| fail("value", e.to_string()));
        if let Err(e) = storage.safety_prefs_set("only_contacts", v, &canon, "settings").await {
            fail("safety_prefs_set", format!("{e:?}"));
        }
        emit(json!({ "step": "turn on only_contacts (as the Settings switch does)", "ok": true }));
        let attack = check("stranger, setting ON (attack)", stranger.clone()).await;
        let contact = check("saved contact Bob, setting ON (control)", BOB.to_owned()).await;
        let mine = check("own account, setting ON (control)", own.clone()).await;
        emit(json!({ "summary": { "stranger_off": before, "stranger_on": attack, "bob_on": contact, "own_on": mine } }));
    });
}
