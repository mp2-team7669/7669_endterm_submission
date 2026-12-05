// @pipeline sign
use super::*;
use std::fs;
use std::sync::Arc;

const PIN: &str = "1234";
const PASSWORD: &str = "only a test password";
const PHRASE: &str = "test test test test test test test test test test test junk";

#[test]
fn rust_only_cutover_reuses_the_existing_profile_and_keeps_old_files() {
    tauri::async_runtime::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let profiles = root.path().join("profiles");
        let old = root.path().join("ows-vault/wallets/previous.locked");
        let sentinel = b"old wallet data";
        fs::create_dir_all(old.parent().unwrap()).unwrap();
        fs::write(&old, sentinel).unwrap();
        let existing = Storage::new(profiles.clone());
        existing
            .create_profile("device".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        existing.lock().await.unwrap();

        let storage = Storage::new(profiles.clone());
        let call = |method: &str, params: Value| manage(&storage, method.into(), params);
        assert_eq!(call("wallet.list", json!({})).await.unwrap(), json!([]));
        storage
            .unlock("device".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        assert_eq!(call("wallet.list", json!({})).await.unwrap(), json!([]));
        let created = call("wallet.create", json!({"name": "new", "passphrase": PIN}))
            .await
            .unwrap();
        // The abandoned OWS file cannot reserve a name or supply a key.
        let imported = call(
            "wallet.import",
            json!({"name": "previous", "passphrase": PIN, "mnemonic": PHRASE}),
        )
        .await
        .unwrap();
        storage.lock().await.unwrap();

        let restarted = Storage::new(profiles);
        restarted
            .unlock("device".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        for (name, expected) in [("new", created), ("previous", imported)] {
            let reopened = manage(
                &restarted,
                "wallet.unlock".into(),
                json!({"name": name, "passphrase": PIN}),
            )
            .await
            .unwrap();
            assert_eq!(reopened, expected);
        }
        assert_eq!(fs::read(old).unwrap(), sentinel);
    });
}

#[test]
fn wallet_management_discovers_and_reopens_the_same_profile_after_restart() {
    tauri::async_runtime::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let profiles = root.path().join("profiles");
        let first = Arc::new(Storage::new(profiles.clone()));
        first
            .create_profile("device".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        let call = |method: &str, params: Value| manage(&first, method.into(), params);
        let original = call(
            "wallet.import",
            json!({"name": "main", "passphrase": PIN, "mnemonic": PHRASE}),
        )
        .await
        .unwrap();
        assert!(
            call(
                "wallet.unlock",
                json!({"name": "main", "passphrase": "9999"})
            )
            .await
            .is_err()
        );
        let storage = Arc::clone(&first);
        let add_savings = tauri::async_runtime::spawn(async move {
            manage(
                &storage,
                "wallet.addAccount".into(),
                json!({"name": "main", "label": "Savings"}),
            )
            .await
        });
        call(
            "wallet.addAccount",
            json!({"name": "main", "label": "Personal"}),
        )
        .await
        .unwrap();
        add_savings.await.unwrap().unwrap();
        let expected = call("wallet.accounts", json!({"name": "main"}))
            .await
            .unwrap();
        let accounts = expected["accounts"].as_array().unwrap();
        assert_eq!(
            accounts.len(),
            original["accounts"].as_array().unwrap().len() + 2
        );
        assert!(accounts.iter().any(|account| account["name"] == "Personal"));
        assert!(accounts.iter().any(|account| account["name"] == "Savings"));
        first.lock().await.unwrap();

        let restarted = Storage::new(profiles);
        let call = |method: &str, params: Value| manage(&restarted, method.into(), params);
        assert_eq!(
            call("wallet.list", json!({})).await.unwrap(),
            json!([{ "name": "main", "unlocked": false }])
        );
        assert!(
            call("wallet.accounts", json!({"name": "main"}))
                .await
                .is_err()
        );
        restarted
            .unlock("device".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        assert_eq!(
            call("wallet.unlock", json!({"name": "main", "passphrase": PIN}))
                .await
                .unwrap(),
            expected
        );
    });
}

#[test]
fn batches_come_from_the_agent_account_for_phrase_and_private_key_wallets() {
    tauri::async_runtime::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::new(root.path().join("profiles"));
        storage
            .create_profile("device".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        let call = |method: &str, params: Value| manage(&storage, method.into(), params);
        let vectors: Value =
            serde_json::from_str(include_str!("../../signing/account_vectors.json")).unwrap();
        let agent_of = |i: usize| -> alloy_primitives::Address {
            vectors["cases"][i]["agent"]
                .as_str()
                .unwrap()
                .parse()
                .unwrap()
        };
        let phrase = call(
            "wallet.import",
            json!({"name": "w", "passphrase": PIN, "mnemonic": PHRASE}),
        )
        .await
        .unwrap();
        // the wallet view shows the agent's address; it is not one of the user's own accounts
        assert_eq!(phrase["agent"], agent_of(0).to_checksum(None));
        assert_eq!(phrase["accounts"].as_array().unwrap().len(), 1);
        assert_eq!(agent_account(&storage, "w").await.unwrap(), agent_of(0));

        // a private-key wallet gets one too, from the HKDF root of its key
        call(
            "wallet.import",
            json!({"name": "pk", "passphrase": PIN, "privateKey": "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80"}), // gitleaks:allow (anvil public test key)
        )
        .await
        .unwrap();
        assert_eq!(agent_account(&storage, "pk").await.unwrap(), agent_of(1));

        // a locked wallet is refused
        call("wallet.lock", json!({"name": "w"})).await.unwrap();
        assert!(agent_account(&storage, "w").await.is_err());
    });
}

#[test]
fn the_agent_account_sends_and_swaps_but_never_revokes_its_own_delegation() {
    tauri::async_runtime::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::new(root.path().join("profiles"));
        storage
            .create_profile("device".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        let view = manage(
            &storage,
            "wallet.import".into(),
            json!({"name": "w", "passphrase": PIN, "mnemonic": PHRASE}),
        )
        .await
        .unwrap();
        let primary = view["accounts"][0]["address"].as_str().unwrap().to_owned();
        let agent = view["agent"].as_str().unwrap().to_owned();
        let st = &storage;
        let check = |from: &str| {
            let params = json!({ "wallet": "w", "from": from });
            async move { check_sender(st, &params).await }
        };

        // Normal sends and swaps accept a main account and the agent account.
        check_sender_or_agent(&storage, &json!({ "wallet": "w", "from": primary }))
            .await
            .unwrap();
        check_sender_or_agent(&storage, &json!({ "wallet": "w", "from": agent }))
            .await
            .unwrap();
        // Operations that retain the narrower check still refuse the agent account.
        let refused = check(&agent).await.unwrap_err().to_string();
        assert!(refused.contains(AGENT_NOT_SENDER), "{refused}");
        // Any other address, and a missing or malformed sender, is refused.
        let stranger = check("0x70997970C51812dc3A010C7d01b50e0d17dc79C8")
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(stranger, "That account isn't in this wallet.");
        assert!(
            check_sender(&storage, &json!({ "wallet": "w" }))
                .await
                .is_err()
        );
        assert!(check("0x12").await.is_err());
        // an account added later is a sender too
        let added = manage(&storage, "wallet.addAccount".into(), json!({"name": "w"}))
            .await
            .unwrap();
        let second = added["accounts"][1]["address"].as_str().unwrap().to_owned();
        check(&second).await.unwrap();
    });
}

#[test]
fn main_delegation_status_names_the_delegate() {
    assert_eq!(delegation_status("0x"), json!({ "status": "plain" }));
    assert_eq!(delegation_status(""), json!({ "status": "plain" }));
    assert_eq!(
        delegation_status("0xEF010063c0c19a282a1b52b07dd5a65b58948a07dae32b"),
        json!({ "status": "delegated", "delegate": "0x63c0c19a282a1B52b07dD5a65b58948A07DAE32B" })
    );
    for other in [
        "0x6080604052",
        "0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b00",
        "0xef0100zz",
    ] {
        assert_eq!(
            delegation_status(other),
            json!({ "status": "code" }),
            "{other}"
        );
    }
}

#[test]
fn only_contacts_refuses_strangers_and_allows_contacts_and_own_accounts() {
    tauri::async_runtime::block_on(async {
        let root = tempfile::tempdir().unwrap();
        let storage = Storage::new(root.path().join("profiles"));
        storage
            .create_profile("device".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        manage(
            &storage,
            "wallet.import".into(),
            json!({"name": "main", "passphrase": PIN, "mnemonic": PHRASE}),
        )
        .await
        .unwrap();
        let own = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
        let bob = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
        let stranger = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
        storage
            .add_contact(
                "Bob",
                bob.parse::<alloy_primitives::Address>().unwrap().into(),
                "eip155:11155111",
            )
            .await
            .unwrap();
        // off (the default): anyone
        assert!(check_recipient(&storage, "main", stranger).await.is_ok());
        let (v, canon) =
            crate::storage::safety_preferences::value("only_contacts", "true").unwrap();
        storage
            .safety_prefs_set("only_contacts", v, &canon, "settings")
            .await
            .unwrap();
        assert!(check_recipient(&storage, "main", stranger).await.is_err());
        assert!(
            check_recipient(&storage, "main", "alice.eth")
                .await
                .is_err()
        );
        assert!(check_recipient(&storage, "main", bob).await.is_ok());
        assert!(check_recipient(&storage, "main", own).await.is_ok());
    });
}
