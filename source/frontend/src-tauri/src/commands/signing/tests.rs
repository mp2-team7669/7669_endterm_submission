// @pipeline sign
use super::*;
use crate::signing::policy_check::DEFAULT_MAX_PER_TX_WEI;
use crate::storage::Storage;

const PIN: &str = "1234";
const ANVIL_0: &str = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const TO: &str = "0x52908400098527886E0F7030069857D2E4169EE7";

#[test]
fn only_a_lower_limit_is_set_with_the_pin_alone() {
    let old = Policy::default();
    let with = |max: U256, fee: U256| Policy {
        max_per_tx_wei: max,
        max_fee_per_tx_wei: fee,
        ..Policy::default()
    };
    let one = U256::from(1u8);
    assert!(!raises(&old, &old));
    assert!(!raises(
        &old,
        &with(old.max_per_tx_wei - one, old.max_fee_per_tx_wei)
    ));
    assert!(!raises(
        &old,
        &with(old.max_per_tx_wei, old.max_fee_per_tx_wei - one)
    ));
    assert!(raises(
        &old,
        &with(old.max_per_tx_wei + one, old.max_fee_per_tx_wei)
    ));
    assert!(raises(
        &old,
        &with(old.max_per_tx_wei, old.max_fee_per_tx_wei + one)
    ));
}

#[test]
fn wallet_names_stay_valid_file_names() {
    for ok in ["main", "a.b-c_1", "W"] {
        assert!(wallet_name(ok).is_ok(), "{ok}");
    }
    let long = "x".repeat(65);
    for bad in ["", ".", "..", "a/b", "a\\b", "a b", long.as_str()] {
        assert!(wallet_name(bad).is_err(), "{bad:?}");
    }
}

const PROFILE: [u8; 32] = [5; 32];
const PHRASE: &str = "test test test test test test test test test test test junk";

/// A temporary vault holding wallet "main" (anvil's phrase), as the app's commands see it.
fn vault() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    store::import(
        dir.path(),
        &PROFILE,
        "main",
        PIN,
        store::ImportSecret::Phrase(Zeroizing::new(PHRASE.into())),
    )
    .unwrap();
    dir
}

fn phrase() -> secrets::Secret {
    secrets::Secret::Mnemonic(Zeroizing::new(PHRASE.into()))
}

/// Signs `policy` as the wallet's `seq`th and records `seq`, as wallet_policy_set does.
fn set(dir: &Path, policy: &Policy, seq: u64, account: u32) {
    let file = policy_check::sign(
        "main",
        policy,
        seq,
        &sign::signer(&phrase(), account).unwrap(),
    )
    .unwrap();
    write_policy(dir, "main", &file).unwrap();
    store::set_policy_seq(dir, &PROFILE, "main", seq).unwrap();
}

#[test]
fn the_policy_file_is_used_only_when_this_wallet_signed_it() {
    let dir = vault();
    let owner: Address = ANVIL_0.parse().unwrap();
    assert_eq!(
        read_policy(dir.path(), &PROFILE, "main", owner),
        Ok(Policy::default())
    );

    let raised = Policy {
        max_per_tx_wei: U256::from(DEFAULT_MAX_PER_TX_WEI) * U256::from(10u8),
        ..Policy::default()
    };
    set(dir.path(), &raised, 1, 0);
    assert_eq!(
        read_policy(dir.path(), &PROFILE, "main", owner),
        Ok(raised.clone())
    );

    // signed by another account of the same phrase: refused, not ignored (no silent fall-back)
    set(dir.path(), &raised, 2, 3);
    assert_eq!(
        read_policy(dir.path(), &PROFILE, "main", owner),
        Err(PolicyError::BadSignature)
    );

    std::fs::write(policy_path(dir.path(), "main"), b"{}").unwrap();
    assert_eq!(
        read_policy(dir.path(), &PROFILE, "main", owner),
        Err(PolicyError::Corrupt)
    );
}

#[test]
fn an_older_or_deleted_policy_file_is_refused_once_a_limit_was_set() {
    let dir = vault();
    let owner: Address = ANVIL_0.parse().unwrap();
    let path = policy_path(dir.path(), "main");
    let loose = Policy {
        max_per_tx_wei: U256::from(DEFAULT_MAX_PER_TX_WEI) * U256::from(50u8),
        ..Policy::default()
    };
    let tight = Policy {
        max_per_tx_wei: U256::from(DEFAULT_MAX_PER_TX_WEI) / U256::from(2u8),
        ..Policy::default()
    };
    set(dir.path(), &loose, 1, 0);
    let old = std::fs::read(&path).unwrap();
    set(dir.path(), &tight, 2, 0);
    assert_eq!(read_policy(dir.path(), &PROFILE, "main", owner), Ok(tight));

    std::fs::write(&path, &old).unwrap();
    assert_eq!(
        read_policy(dir.path(), &PROFILE, "main", owner),
        Err(PolicyError::RolledBack)
    );
    std::fs::remove_file(&path).unwrap();
    assert_eq!(
        read_policy(dir.path(), &PROFILE, "main", owner),
        Err(PolicyError::RolledBack)
    );
}

#[test]
fn legacy_compatibility_recognizes_a_prior_key_at_a_policy_path() {
    let dir = vault();
    let owner = ANVIL_0.parse().unwrap();
    let entry = secrets::seal(&phrase(), ANVIL_0, &PROFILE, PIN).unwrap();
    let path = policy_path(dir.path(), "main");
    secrets::write(&path, &entry).unwrap();
    let original = std::fs::read(&path).unwrap();
    assert_eq!(
        read_policy(dir.path(), &PROFILE, "main", owner),
        Ok(Policy::default())
    );

    let raised = Policy {
        max_per_tx_wei: U256::from(DEFAULT_MAX_PER_TX_WEI) * U256::from(10u8),
        ..Policy::default()
    };
    set(dir.path(), &raised, 1, 0);
    let prior = store::existing_key_path(dir.path(), "main.policy").unwrap();
    assert_eq!(std::fs::read(prior).unwrap(), original);
    assert_eq!(read_policy(dir.path(), &PROFILE, "main", owner), Ok(raised));
}

#[test]
fn swap_approval_pairs_the_swap_until_signed_and_refuses_missing_or_tampered_pairs() {
    use alloy_consensus::SignableTransaction;
    use alloy_sol_types::SolCall;

    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::new(dir.path().join("profiles"));
    let backend = Backend::default();

    let v: serde_json::Value =
        serde_json::from_str(include_str!("../../signing/fixtures/swaps.json")).unwrap();
    let deadline = v["deadline"].as_u64().unwrap();
    let now_s = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    // Fixture deadlines expire 20 minutes from fixture generation; shift ReviewStore clock to match
    // ONLY if fixture wasn't built with a future deadline. Wait: swap_check::check compares against
    // `now_ms / 1000`, so build fresh calldata with `now_s + 1200` if needed? Look: swap_check uses
    // the real clock in review_prepared / sign_send! So re-encode the exact fixture swap with future
    // deadline `now_s + 600` (inside 25m window).
    let fresh_deadline = U256::from(now_s + 600);
    let usdc: Address = v["approve"]["to"].as_str().unwrap().parse().unwrap();
    let v3_router: Address = v["v3_usdc_dai_to_eth"]["to"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let agent: Address = "0xB22b4ccA89521fF56015f9f887A1430C203fA80f"
        .parse()
        .unwrap();
    let dai: Address = "0xFF34B3d4Aee8ddCd6F9AFFFB6Fe49bD371b8a357"
        .parse()
        .unwrap();

    let inner = crate::signing::swap_check::exactInputSingleCall {
        params: crate::signing::swap_check::ExactInputSingleParams {
            tokenIn: usdc,
            tokenOut: dai,
            fee: alloy_primitives::aliases::U24::from(3000u32),
            recipient: agent,
            amountIn: U256::from(7_000_000u64),
            amountOutMinimum: U256::from(1u64),
            sqrtPriceLimitX96: alloy_primitives::U160::ZERO,
        },
    }
    .abi_encode();
    let swap_data = crate::signing::swap_check::multicallCall {
        deadline: fresh_deadline,
        data: vec![inner.clone().into()],
    }
    .abi_encode();
    let alt_swap_data = crate::signing::swap_check::multicallCall {
        deadline: fresh_deadline + U256::from(1u64),
        data: vec![inner.into()],
    }
    .abi_encode();
    let approve_data = crate::signing::swap_check::approveCall {
        spender: v3_router,
        amount: U256::from(7_000_000u64),
    }
    .abi_encode();
    let _ = deadline;

    let build_tx = |to: Address, data: Vec<u8>, value: U256| {
        let tx = alloy_consensus::TxEip1559 {
            chain_id: 11_155_111,
            nonce: 1,
            gas_limit: 200_000,
            max_fee_per_gas: 2_000_000_000,
            max_priority_fee_per_gas: 1_000_000_000,
            to: alloy_primitives::TxKind::Call(to),
            value,
            access_list: Default::default(),
            input: data.into(),
        };
        (tx.encoded_for_signing(), tx.signature_hash())
    };
    let future_exp = (now_s + 120) * 1000;
    let swap_id = "pair-test-1";

    tauri::async_runtime::block_on(async {
        storage
            .create_profile("p".into(), Zeroizing::new("test-only correct horse".into()))
            .await
            .unwrap();
        crate::commands::wallet::manage(
            &storage,
            "wallet.import".into(),
            json!({ "name": "pairw", "passphrase": PIN, "mnemonic": "test test test test test test test test test test test junk" }),
        )
        .await
        .unwrap();

        let (swap_u, swap_d) = build_tx(v3_router, swap_data.clone(), U256::ZERO);
        let mk_swap = || Prepared {
            unsigned: swap_u.clone(),
            digest: swap_d,
            from: agent,
            expires_at_ms: future_exp,
            paired_swap: None,
        };

        // 1. Token-in swap with no remembered pair in this session (e.g. after a restart) is refused.
        assert!(
            review_prepared(
                &backend,
                &storage,
                "pairw",
                swap_id,
                Some("swap"),
                mk_swap(),
                Purpose::Swap(SwapStep::Swap),
                None,
            )
            .await
            .is_err()
        );

        // 2. Approve is reviewed + signed -> remembers the paired swap under `(pairw, agent, swap_id)`.
        let (app_u, app_d) = build_tx(usdc, approve_data, U256::ZERO);
        let pair = PairedSwap {
            to: v3_router,
            data: swap_data.clone(),
            value: U256::ZERO,
        };
        let rev_app = review_prepared(
            &backend,
            &storage,
            "pairw",
            swap_id,
            Some("approve"),
            Prepared {
                unsigned: app_u,
                digest: app_d,
                from: agent,
                expires_at_ms: future_exp,
                paired_swap: Some(pair),
            },
            Purpose::Swap(SwapStep::Approve),
            None,
        )
        .await
        .unwrap();
        assert!(rev_app.signable);
        let entry = crate::signing::review::global_store()
            .get_send_swap(app_d, now_ms() as u64)
            .unwrap();
        sign_reviewed_send_swap(&storage, entry, Zeroizing::new(PIN.to_owned()))
            .await
            .unwrap();

        // 3. Another swap id or a 1-second-different deadline is refused at review.
        assert!(
            review_prepared(
                &backend,
                &storage,
                "pairw",
                "other-id",
                Some("swap"),
                mk_swap(),
                Purpose::Swap(SwapStep::Swap),
                None,
            )
            .await
            .is_err()
        );
        let (alt_u, alt_d) = build_tx(v3_router, alt_swap_data, U256::ZERO);
        assert!(
            review_prepared(
                &backend,
                &storage,
                "pairw",
                swap_id,
                Some("swap"),
                Prepared {
                    unsigned: alt_u,
                    digest: alt_d,
                    from: agent,
                    expires_at_ms: future_exp,
                    paired_swap: None,
                },
                Purpose::Swap(SwapStep::Swap),
                None,
            )
            .await
            .is_err()
        );

        // 4. Matching swap is reviewed, survives a wrong PIN, signs once, and then the pair is gone.
        let rev_swap = review_prepared(
            &backend,
            &storage,
            "pairw",
            swap_id,
            Some("swap"),
            mk_swap(),
            Purpose::Swap(SwapStep::Swap),
            None,
        )
        .await
        .unwrap();
        assert!(rev_swap.signable);
        let entry = crate::signing::review::global_store()
            .get_send_swap(swap_d, now_ms() as u64)
            .unwrap();
        assert!(
            sign_reviewed_send_swap(&storage, entry.clone(), Zeroizing::new("9999".to_owned()))
                .await
                .is_err()
        );
        sign_reviewed_send_swap(&storage, entry, Zeroizing::new(PIN.to_owned()))
            .await
            .unwrap();
        assert!(
            review_prepared(
                &backend,
                &storage,
                "pairw",
                swap_id,
                Some("swap"),
                mk_swap(),
                Purpose::Swap(SwapStep::Swap),
                None,
            )
            .await
            .is_err()
        );

        // 5. The ledger holds what was shown, signed and refused, in order, each signature anchored
        // by the phrase's ledger key. Refused reviews show nothing, so they record nothing.
        let export = storage.ledger_export().await.unwrap();
        let kinds: Vec<_> = export.entries.iter().map(|e| e.kind.as_str()).collect();
        assert_eq!(
            kinds,
            [
                "review", "signed", "anchor", "review", "refused", "signed", "anchor"
            ]
        );
        let body = |i: usize| &export.entries[i].body;
        let hex = |d: B256| format!("{d:#x}");
        assert_eq!(body(0)["review"]["digest"], json!(rev_app.digest));
        assert_eq!(body(1)["purpose"], json!("swap_approve"));
        assert_eq!(body(1)["digest"], json!(hex(app_d)));
        assert_eq!(body(3)["review"]["digest"], json!(rev_swap.digest));
        assert_eq!(body(4)["digest"], json!(hex(swap_d)));
        assert_eq!(body(4)["reason"], json!("Wrong PIN for this wallet."));
        assert_eq!(body(5)["purpose"], json!("swap"));
        assert_eq!(body(5)["digest"], json!(hex(swap_d)));
        assert!(body(5)["txHash"].as_str().is_some());
        let phrase = crate::secrets::Secret::Mnemonic(Zeroizing::new(
            "test test test test test test test test test test test junk".into(),
        ));
        let ledger_key = crate::signing::sign::ledger(&phrase).unwrap().address();
        assert!(export.verify.ok, "{:?}", export.verify);
        assert_eq!(export.verify.signers, vec![ledger_key]);
        assert!(export.verify.unanchored.is_empty());
        let text = serde_json::to_string(&export.entries).unwrap();
        assert!(!text.contains("junk") && !text.contains(&format!("\"{PIN}\"")));
    });
}

/// The whole app send path, offline: the real Node bridge (send.prepare / send.broadcast) against
/// Anvil with Sepolia's chain id, a wallet imported through Rust's normal management dispatcher,
/// and the real Node bridge. Needs node, anvil and cast.
#[test]
#[ignore = "needs node, anvil and cast"]
fn end_to_end_send_through_the_real_bridge_on_anvil() {
    use std::process::{Command, Stdio};
    struct Kill(std::process::Child);
    impl Drop for Kill {
        fn drop(&mut self) {
            self.0.kill().ok();
            self.0.wait().ok();
        }
    }
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let rpc = format!("http://127.0.0.1:{port}");
    let _anvil = Kill(
        Command::new("anvil")
            .args([
                "--chain-id",
                "11155111",
                "--port",
                &port.to_string(),
                "--silent",
            ])
            .stdout(Stdio::null())
            .spawn()
            .expect("anvil on PATH"),
    );
    for _ in 0..50 {
        if Command::new("cast")
            .args(["chain-id", "--rpc-url", &rpc])
            .output()
            .is_ok_and(|o| o.status.success())
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    let test_dir = tempfile::tempdir().unwrap();
    // SAFETY: run this ignored test on its own, by name. The bridge inherits the test environment.
    unsafe {
        for var in ["SEPOLIA_RPC_URL", "HELIOS_RPC_URL", "LOCAL_RPC_URL"] {
            std::env::set_var(var, &rpc);
        }
        std::env::set_var("PAWS_RPC_TRANSPORT", "TOR");
        std::env::set_var("PAWS_TX_DIR", test_dir.path().join("transactions"));
    }
    let storage = Storage::new(test_dir.path().join("profiles"));
    let backend = Backend::default();

    tauri::async_runtime::block_on(async {
        storage
            .create_profile(
                "alice".into(),
                Zeroizing::new("test-only correct horse battery staple".into()),
            )
            .await
            .unwrap();
        let wallet = crate::commands::wallet::manage(
            &storage,
            "wallet.import".into(),
            json!({ "name": "phrase", "passphrase": PIN, "mnemonic": "test test test test test test test test test test test junk" }),
        ).await.unwrap();
        assert_eq!(wallet["accounts"][0]["address"], ANVIL_0);
        let send = json!({ "wallet": "phrase", "from": ANVIL_0, "to": TO, "amount": "0.005" });
        crate::commands::wallet::check_sender(&storage, &send)
            .await
            .unwrap();
        assert!(
            crate::commands::wallet::check_sender(
                &storage,
                &json!({ "wallet": "phrase", "from": TO })
            )
            .await
            .is_err()
        );
        let prepare = |amount: &'static str| {
            backend.call(
                "send.prepare",
                json!({ "wallet": "phrase", "from": ANVIL_0, "to": TO, "amount": amount }),
            )
        };
        let (b, st) = (&backend, &storage);
        let review = |id: &str| {
            let id = id.to_owned();
            async move { review_send_inner(b, st, "phrase", &id, None).await.unwrap() }
        };
        let sign = |id: &str, digest: &str, pin: &str| {
            let params = json!({ "wallet": "phrase", "id": id, "digest": digest, "pin": pin });
            async move { sign_prepared_send(b, st, &params).await }
        };

        // over the default 0.01 ETH limit: blocked by review and refused if sign is called directly
        let big = prepare("0.05").await.unwrap();
        let big_id = big["id"].as_str().unwrap();
        let big_review = review(big_id).await;
        assert!(!big_review.signable);
        assert!(
            big_review
                .block_reasons
                .iter()
                .any(|r| r.contains("over your limit of 0.01 ETH")),
            "{:?}",
            big_review.block_reasons
        );
        assert!(sign(big_id, &big_review.digest, PIN).await.is_err());

        let p = prepare("0.005").await.unwrap();
        let id = p["id"].as_str().unwrap();
        // Signing without reviewing first is refused
        assert!(sign(id, &format!("{:#x}", B256::ZERO), PIN).await.is_err());
        let rev = review(id).await;
        assert!(rev.signable);
        // Wrong PIN fails without consuming the review, so retry succeeds within the window
        let e = sign(id, &rev.digest, "9999").await.unwrap_err().to_string();
        assert!(e.contains("Wrong PIN"), "{e}");

        let signed = sign(id, &rev.digest, PIN).await.unwrap();
        assert_eq!(
            signed["from"].as_str().unwrap().to_lowercase(),
            ANVIL_0.to_lowercase()
        );
        assert!(
            storage
                .wallet_key_dir()
                .await
                .unwrap()
                .join("phrase.json")
                .exists(),
            "Rust-only wallet is still present"
        );
        // the same reviewed digest can't be signed twice
        assert!(sign(id, &rev.digest, PIN).await.is_err());

        let sent = backend
            .call("send.broadcast", json!({ "id": id }))
            .await
            .unwrap();
        let hash = signed["hash"].as_str().unwrap();
        assert_eq!(sent["hash"].as_str(), Some(hash), "{sent}");
        let out = Command::new("cast")
            .args(["receipt", hash, "status", "--rpc-url", &rpc])
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "1 (success)");

        // The same wallet signs off-chain through Rust. The real sidecar still owns the pause.
        let request = || {
            json!({
                "wallet": "phrase", "address": ANVIL_0, "pin": PIN,
                "request": { "kind": "text", "text": "Reviewed off-chain message." }
            })
        };
        let mut approved = request();
        let message = sign_message(&backend, &storage, &mut approved)
            .await
            .unwrap();
        assert!(
            approved.is_null(),
            "credentials were taken out of the request"
        );
        let signature: alloy_primitives::Signature =
            message["signature"].as_str().unwrap().parse().unwrap();
        assert_eq!(
            signature
                .recover_address_from_msg(b"Reviewed off-chain message.")
                .unwrap()
                .to_checksum(None),
            ANVIL_0
        );

        backend
            .call("setPaused", json!({ "paused": true }))
            .await
            .unwrap();
        assert!(
            sign_message(&backend, &storage, &mut request())
                .await
                .unwrap_err()
                .to_string()
                .contains("signing is paused")
        );

        // The ledger ties it together: the review shown, the wrong PIN refused, the send signed
        // with that review's digest and the hash Anvil mined, the message (its hash only), each
        // signature anchored by the phrase's ledger key.
        let export = storage.ledger_export().await.unwrap();
        let find = |kind: &str, key: &str, value: &Value| {
            export
                .entries
                .iter()
                .find(|e| e.kind == kind && &e.body[key] == value)
                .map(|e| e.body.clone())
        };
        let shown = find("review", "review", &Value::Null);
        assert!(shown.is_none(), "every review entry carries the review");
        assert!(
            export
                .entries
                .iter()
                .any(|e| e.kind == "review" && e.body["review"]["digest"] == json!(rev.digest))
        );
        let refused = find("refused", "digest", &json!(rev.digest)).expect("wrong PIN recorded");
        assert_eq!(refused["reason"], json!("Wrong PIN for this wallet."));
        let sent = find("signed", "digest", &json!(rev.digest)).expect("send recorded");
        assert_eq!(sent["purpose"], json!("send"));
        assert_eq!(sent["txHash"], json!(hash));
        let msg = find("signed", "purpose", &json!("message")).expect("message recorded");
        assert!(msg["messageHash"].as_str().is_some());
        assert!(
            !serde_json::to_string(&export.entries)
                .unwrap()
                .contains("Reviewed off-chain")
        );
        let phrase = crate::secrets::Secret::Mnemonic(Zeroizing::new(
            "test test test test test test test test test test test junk".into(),
        ));
        assert!(export.verify.ok, "{:?}", export.verify);
        assert_eq!(
            export.verify.signers,
            vec![crate::signing::sign::ledger(&phrase).unwrap().address()]
        );
        assert!(export.verify.unanchored.is_empty(), "{:?}", export.verify);
    });
}

/// Opens a funded Rust test wallet in an existing test device profile. Confirm the first account
/// address before preparing any live transaction.
/// The funded Rust test wallet's name: PAWS_TEST_WALLET, or `sepolia-test`.
fn test_wallet() -> String {
    std::env::var("PAWS_TEST_WALLET").unwrap_or_else(|_| "sepolia-test".into())
}

async fn funded_sepolia_wallet() -> (Storage, String, Zeroizing<String>) {
    let profiles = std::env::var_os("PAWS_TEST_PROFILES_DIR").expect("PAWS_TEST_PROFILES_DIR");
    let password = Zeroizing::new(
        std::env::var("PAWS_TEST_DEVICE_PASSWORD").expect("PAWS_TEST_DEVICE_PASSWORD"),
    );
    let pin = Zeroizing::new(std::env::var("PAWS_TEST_PIN").expect("PAWS_TEST_PIN"));
    let expected: Address = std::env::var("PAWS_TEST_FROM")
        .expect("PAWS_TEST_FROM")
        .parse()
        .expect("PAWS_TEST_FROM must be an address");
    let storage = Storage::new(PathBuf::from(profiles));
    storage.unlock("device".into(), password).await.unwrap();
    let wallet = crate::commands::wallet::manage(
        &storage,
        "wallet.unlock".into(),
        json!({"name": test_wallet(), "passphrase": pin.as_str()}),
    )
    .await
    .unwrap();
    let from = wallet["accounts"][0]["address"].as_str().unwrap();
    assert_eq!(from.parse::<Address>().unwrap(), expected);
    (storage, from.to_owned(), pin)
}

/// One real Sepolia send through the real bridge and Tor. Use a funded Rust wallet (`sepolia-test`, or PAWS_TEST_WALLET)
/// in the device profile under PAWS_TEST_PROFILES_DIR, with PAWS_TEST_DEVICE_PASSWORD,
/// PAWS_TEST_FROM (its first account) and PAWS_TEST_PIN set. Run by name with --ignored.
#[test]
#[ignore = "spends Sepolia ETH: needs the funded Rust test wallet and Tor"]
fn sepolia_send_from_the_test_wallet() {
    tauri::async_runtime::block_on(async {
        let (storage, from, pin) = funded_sepolia_wallet().await;
        let backend = Backend::default();
        for _ in 0..150 {
            let s = backend.call("status", json!({})).await.unwrap();
            if s["transport"]["state"] == "ready" {
                break;
            }
            std::thread::sleep(Duration::from_secs(2));
        }
        let p = backend
            .call(
                "send.prepare",
                json!({ "wallet": test_wallet(), "from": from, "to": TO, "amount": "0.001" }),
            )
            .await
            .unwrap();
        let id = p["id"].as_str().unwrap();
        let rev = review_send_inner(&backend, &storage, &test_wallet(), id, None)
            .await
            .unwrap();
        assert!(rev.signable);
        let signed = sign_prepared_send(
            &backend,
            &storage,
            &json!({ "wallet": test_wallet(), "id": id, "digest": rev.digest, "pin": pin.as_str() }),
        )
        .await
        .unwrap();
        let hash = signed["hash"].as_str().unwrap().to_owned();
        // The ledger recorded this signature with its review's digest and the hash about to go out,
        // anchored by the wallet's ledger key.
        let export = storage.ledger_export().await.unwrap();
        let entry = export
            .entries
            .iter()
            .find(|e| e.kind == "signed" && e.body["digest"] == json!(rev.digest))
            .expect("the send is in the ledger");
        assert_eq!(entry.body["txHash"], json!(hash));
        assert!(export.verify.ok, "{:?}", export.verify);
        assert!(!export.verify.unanchored.contains(&entry.seq));
        eprintln!(
            "ledger: entry {} anchored by {:?}",
            entry.seq, export.verify.signers
        );
        let sent = backend
            .call("send.broadcast", json!({ "id": id }))
            .await
            .unwrap();
        eprintln!("broadcast: {sent}");
        for _ in 0..60 {
            let s = backend
                .call("send.status", json!({ "hash": hash }))
                .await
                .unwrap();
            if s["outcome"] == "confirmed" {
                eprintln!("confirmed on Sepolia: https://sepolia.etherscan.io/tx/{hash}");
                return;
            }
            assert_ne!(s["outcome"], "reverted", "{s}");
            std::thread::sleep(Duration::from_secs(5));
        }
        panic!("not confirmed within 5 minutes: {hash}");
    });
}

/// Real Sepolia swaps through the app's path (the real bridge over Tor, Rust checks and signs each
/// step): 0.001 ETH -> USDC, then 2 USDC -> ETH (token approval, then the swap). Uses the same funded
/// Rust test wallet setup as `sepolia_send_from_the_test_wallet`. Run by name with --ignored.
#[test]
#[ignore = "spends Sepolia ETH: needs the funded Rust test wallet and Tor"]
fn sepolia_swaps_from_the_test_wallet() {
    tauri::async_runtime::block_on(async {
        let (storage, from, pin) = funded_sepolia_wallet().await;
        let backend = Backend::default();
        for _ in 0..150 {
            if backend.call("status", json!({})).await.unwrap()["transport"]["state"] == "ready" {
                break;
            }
            std::thread::sleep(Duration::from_secs(2));
        }
        let swap = |token_in: &str, token_out: &str, amount: &str| json!({ "wallet": test_wallet(), "from": from, "tokenIn": token_in, "tokenOut": token_out, "amountIn": amount, "slippageBps": 100 });

        // ETH -> USDC: no token approval
        let p = backend
            .call("swap.prepare", swap("ETH", "USDC", "0.001"))
            .await
            .unwrap();
        assert_eq!(p["needsApproval"], false, "{p}");
        let id = p["id"].as_str().unwrap().to_owned();
        let r = review_swap_step_inner(&backend, &storage, &test_wallet(), &id, "swap", None)
            .await
            .unwrap();
        let signed = sign_swap_step(
            &backend,
            &storage,
            &json!({ "wallet": test_wallet(), "id": &id, "step": "swap", "digest": r.digest, "pin": pin.as_str() }),
        )
        .await
        .unwrap();
        let sent = backend
            .call("swap.broadcast", json!({ "id": id, "step": "swap" }))
            .await
            .unwrap();
        eprintln!("ETH -> USDC: {} {}", sent["status"], sent["explorerUrl"]);
        assert_eq!(sent["status"], "success", "{sent}");
        assert_eq!(sent["hash"], signed["hash"]);

        // USDC -> ETH: approve exactly 2 USDC, then swap
        let p = backend
            .call("swap.prepare", swap("USDC", "ETH", "2"))
            .await
            .unwrap();
        let id = p["id"].as_str().unwrap().to_owned();
        if p["needsApproval"] == true {
            let ra =
                review_swap_step_inner(&backend, &storage, &test_wallet(), &id, "approve", None)
                    .await
                    .unwrap();
            sign_swap_step(
                &backend,
                &storage,
                &json!({ "wallet": test_wallet(), "id": &id, "step": "approve", "digest": ra.digest, "pin": pin.as_str() }),
            )
            .await
            .unwrap();
            let a = backend
                .call("swap.broadcast", json!({ "id": id, "step": "approve" }))
                .await
                .unwrap();
            eprintln!("approve 2 USDC: {} {}", a["status"], a["explorerUrl"]);
            assert_eq!(a["status"], "success", "{a}");
        }
        let p = backend
            .call(
                "swap.simulate",
                json!({ "id": &id, "wallet": test_wallet(), "from": from }),
            )
            .await
            .unwrap();
        assert_eq!(p["needsApproval"], false, "{p}");
        assert_eq!(p["simulated"], true, "{p}");
        let rs = review_swap_step_inner(&backend, &storage, &test_wallet(), &id, "swap", None)
            .await
            .unwrap();
        sign_swap_step(
            &backend,
            &storage,
            &json!({ "wallet": test_wallet(), "id": &id, "step": "swap", "digest": rs.digest, "pin": pin.as_str() }),
        )
        .await
        .unwrap();
        let sent = backend
            .call("swap.broadcast", json!({ "id": id, "step": "swap" }))
            .await
            .unwrap();
        eprintln!("USDC -> ETH: {} {}", sent["status"], sent["explorerUrl"]);
        assert_eq!(sent["status"], "success", "{sent}");
    });
}

/// One real atomic swap from the test wallet's Agent Account (goal 261203-swap-any-account, step 7):
/// 2 USDC -> ETH over Tor with verified reads, one PIN, then status from verified logs. The Agent
/// Account needs about 2 USDC and a little ETH for gas; prepare refuses, before anything is signed,
/// if either is short. Same setup as `sepolia_send_from_the_test_wallet`. Run by name with --ignored.
#[test]
#[ignore = "spends Sepolia USDC and ETH: needs the funded Rust test wallet's Agent Account and Tor"]
fn sepolia_atomic_swap_from_the_agent_account() {
    tauri::async_runtime::block_on(async {
        let (storage, _, pin) = funded_sepolia_wallet().await;
        let backend = Backend::default();
        for _ in 0..150 {
            if backend.call("status", json!({})).await.unwrap()["transport"]["state"] == "ready" {
                break;
            }
            std::thread::sleep(Duration::from_secs(2));
        }
        let agent = crate::commands::wallet::agent_account(&storage, &test_wallet())
            .await
            .unwrap();
        let request = json!({
            "wallet": test_wallet(), "from": agent.to_checksum(None), "tokenIn": "USDC",
            "tokenOut": "ETH", "amountIn": "2", "slippageBps": 100,
        });
        let plan = crate::commands::batch::prepare_swap(&backend, &storage, &request)
            .await
            .unwrap()
            .expect("atomic from the Agent Account");
        let id = plan["id"].as_str().unwrap().to_owned();
        let review =
            crate::commands::batch::review_inner(&backend, &storage, &test_wallet(), &id, None)
                .await
                .unwrap();
        assert!(review.signable, "{:?}", review.block_reasons);
        let signed = crate::commands::batch::sign(
            &backend,
            &storage,
            &test_wallet(),
            &id,
            &review.digest,
            pin,
        )
        .await
        .unwrap();
        let hash = signed["hash"].as_str().unwrap().to_owned();
        storage
            .track_transaction(
                "eip155:11155111",
                crate::storage::transactions::hex_bytes::<32>(&hash).unwrap(),
                agent.into_array(),
                &signed["nonce"].as_u64().unwrap().to_string(),
            )
            .await
            .unwrap();
        let sent = backend
            .call("batch.broadcast", json!({ "id": id }))
            .await
            .unwrap();
        eprintln!(
            "atomic 2 USDC -> ETH via {}: {} {}",
            plan["quote"]["best"]["venueId"], sent["status"], sent["explorerUrl"]
        );
        let mut status = Value::Null;
        for _ in 0..40 {
            std::thread::sleep(Duration::from_secs(15));
            status =
                crate::commands::batch::atomic_status(&backend, &storage, &json!({ "hash": hash }))
                    .await
                    .unwrap();
            if matches!(status["status"].as_str(), Some("success" | "reverted")) {
                break;
            }
        }
        eprintln!("status: {status}");
        // "success" here means verified logs showed at least the minimum and the allowance back at 0.
        assert_eq!(status["status"], "success", "{status}");
        assert_eq!(status["tokenOut"], "ETH");
    });
}

/// A swap approval's step answer carries its swap (backend/src/swap/execute.ts `unsignedStep`); Rust
/// keeps it to check the approval against, and refuses a malformed one rather than dropping it.
#[test]
fn a_prepared_approval_carries_its_swap() {
    let step = |swap: Option<Value>| {
        let mut v = json!({
            "unsigned": "0x02c0",
            "approvalId": format!("0x{}", "11".repeat(32)),
            "from": "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
            "expiresAt": 1_000.0,
        });
        if let Some(s) = swap {
            v["swap"] = s;
        }
        Prepared::from_json(&v)
    };
    let router = "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E";
    let p = step(Some(
        json!({ "to": router, "data": "0x5ae401dc", "value": "0" }),
    ))
    .unwrap();
    let pair = p.paired_swap.unwrap();
    assert_eq!(pair.to, router.parse::<Address>().unwrap());
    assert_eq!(pair.data, vec![0x5a, 0xe4, 0x01, 0xdc]);
    assert!(pair.value.is_zero());
    assert!(step(None).unwrap().paired_swap.is_none());
    for bad in [
        json!({ "to": "nope", "data": "0x00", "value": "0" }),
        json!({ "to": router, "data": "00", "value": "0" }),
        json!({ "to": router, "data": "0x00", "value": "-1" }),
        json!({ "to": router, "data": "0x00" }),
    ] {
        assert!(step(Some(bad)).is_err());
    }
}

/// Swaps and a send from the Agent Account on a Sepolia fork: the real Node bridge in LOCAL mode and
/// the app's own Rust prepare, review, sign, broadcast and status functions, on real router, token,
/// pool and delegator state. `PAWS_SEPOLIA_FORK` is a running fork (started over Tor: handoff.md),
/// forked again here on a free port. Needs node, anvil and cast. Run by name with --ignored.
#[test]
#[ignore = "needs node, anvil, cast and a Sepolia fork in PAWS_SEPOLIA_FORK"]
fn agent_account_swaps_and_sends_on_a_sepolia_fork() {
    use std::process::{Command, Stdio};
    struct Kill(std::process::Child);
    impl Drop for Kill {
        fn drop(&mut self) {
            self.0.kill().ok();
            self.0.wait().ok();
        }
    }
    const USDC: &str = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238";
    const DAI: &str = "0xFF34B3d4Aee8ddCd6F9AFFFB6Fe49bD371b8a357";
    const WETH: &str = "0xfFf9976782d46CC05630D1f6eBAb18b2324d6B14";
    const V3_ROUTER: &str = "0x3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E";
    const V2_ROUTER: &str = "0xeE567Fe1712Faf6149d80dA1E6934E354124CfE3";
    const ANVIL_1: &str = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
    let parent =
        std::env::var("PAWS_SEPOLIA_FORK").expect("PAWS_SEPOLIA_FORK: a running Sepolia fork");
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let rpc = format!("http://127.0.0.1:{port}");
    let _anvil = Kill(
        Command::new("anvil")
            .args([
                "--fork-url",
                &parent,
                "--port",
                &port.to_string(),
                "--hardfork",
                "prague",
                "--silent",
            ])
            .stdout(Stdio::null())
            .spawn()
            .expect("anvil on PATH"),
    );
    let cast = |args: &[&str]| -> String {
        let out = Command::new("cast")
            .args(args)
            .args(["--rpc-url", &rpc])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "cast {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    };
    for _ in 0..100 {
        if Command::new("cast")
            .args(["chain-id", "--rpc-url", &rpc])
            .output()
            .is_ok_and(|o| o.status.success())
        {
            break;
        }
        std::thread::sleep(Duration::from_millis(200));
    }
    let uint = |args: &[&str]| -> U256 {
        cast(args)
            .split_whitespace()
            .next()
            .unwrap()
            .parse()
            .unwrap()
    };
    let mine = || cast(&["rpc", "anvil_mine", "0x5"]);

    let test_dir = tempfile::tempdir().unwrap();
    // SAFETY: run this ignored test on its own, by name. The bridge inherits the test environment.
    unsafe {
        for var in ["SEPOLIA_RPC_URL", "HELIOS_RPC_URL", "LOCAL_RPC_URL"] {
            std::env::set_var(var, &rpc);
        }
        std::env::set_var("PAWS_RPC_TRANSPORT", "TOR");
        std::env::set_var("PAWS_TX_DIR", test_dir.path().join("transactions"));
    }
    let storage = Storage::new(test_dir.path().join("profiles"));
    let backend = Backend::default();

    tauri::async_runtime::block_on(async {
        storage
            .create_profile(
                "alice".into(),
                Zeroizing::new("test-only correct horse battery staple".into()),
            )
            .await
            .unwrap();
        let wallet = crate::commands::wallet::manage(
            &storage,
            "wallet.import".into(),
            json!({ "name": "phrase", "passphrase": PIN, "mnemonic": "test test test test test test test test test test test junk" }),
        )
        .await
        .unwrap();
        let agent = wallet["agent"].as_str().unwrap().to_owned();
        // Atomic swaps read through the LOCAL endpoint (loopback); a debug bridge allows the switch.
        backend
            .call("setMode", json!({ "mode": "LOCAL" }))
            .await
            .unwrap();
        cast(&["rpc", "anvil_setBalance", &agent, "0xde0b6b3a7640000"]); // 1 ETH
        let pin = || Zeroizing::new(PIN.to_owned());
        let balance = |token: &str| uint(&["call", token, "balanceOf(address)(uint256)", &agent]);
        let allowance = |token: &str, router: &str| {
            uint(&[
                "call",
                token,
                "allowance(address,address)(uint256)",
                &agent,
                router,
            ])
        };
        let (b, st) = (&backend, &storage);
        let agent_bytes = crate::storage::transactions::hex_bytes::<20>(&agent).unwrap();

        // 1. An ETH send from the Agent Account.
        let send = json!({ "wallet": "phrase", "from": agent, "to": TO, "amount": "0.001" });
        crate::commands::wallet::check_sender_or_agent(st, &send)
            .await
            .unwrap();
        let p = b.call("send.prepare", send).await.unwrap();
        let id = p["id"].as_str().unwrap().to_owned();
        let rev = review_send_inner(b, st, "phrase", &id, None).await.unwrap();
        assert!(rev.signable, "{:?}", rev.block_reasons);
        sign_prepared_send(
            b,
            st,
            &json!({ "wallet": "phrase", "id": id, "digest": rev.digest, "pin": PIN }),
        )
        .await
        .unwrap();
        let sent = b.call("send.broadcast", json!({ "id": id })).await.unwrap();
        assert_eq!(
            cast(&["receipt", sent["hash"].as_str().unwrap(), "status"]),
            "1 (success)"
        );

        // 2. A normal ETH -> USDC swap from the Agent Account (one transaction, one PIN).
        let swap = |token_in: &str, token_out: &str, amount: &str| json!({ "wallet": "phrase", "from": agent, "tokenIn": token_in, "tokenOut": token_out, "amountIn": amount, "slippageBps": 100 });
        let request = swap("ETH", "USDC", "0.005");
        assert!(
            crate::commands::batch::prepare_swap(b, st, &request)
                .await
                .unwrap()
                .is_none(),
            "ETH input is a normal swap"
        );
        crate::commands::wallet::check_sender_or_agent(st, &request)
            .await
            .unwrap();
        let p = b.call("swap.prepare", request).await.unwrap();
        let id = p["id"].as_str().unwrap().to_owned();
        let r = review_swap_step_inner(b, st, "phrase", &id, "swap", None)
            .await
            .unwrap();
        sign_swap_step(b, st, &json!({ "wallet": "phrase", "id": id, "step": "swap", "digest": r.digest, "pin": PIN })).await.unwrap();
        let sent = b
            .call("swap.broadcast", json!({ "id": id, "step": "swap" }))
            .await
            .unwrap();
        assert_eq!(sent["status"], "success", "{sent}");
        assert!(
            balance(USDC) > U256::from(20_000_000u64),
            "the agent bought USDC"
        );

        // 3. Atomic swaps: prepare in Rust, review, one PIN, broadcast, then status from verified logs.
        let atomic = |request: Value| async move {
            let plan = crate::commands::batch::prepare_swap(b, st, &request)
                .await
                .unwrap()
                .expect("atomic from the agent");
            let id = plan["id"].as_str().unwrap().to_owned();
            let rev = crate::commands::batch::review_inner(b, st, "phrase", &id, None)
                .await
                .unwrap();
            assert!(rev.signable, "{:?}", rev.block_reasons);
            let signed = crate::commands::batch::sign(b, st, "phrase", &id, &rev.digest, pin())
                .await
                .unwrap();
            let hash = signed["hash"].as_str().unwrap().to_owned();
            let h = crate::storage::transactions::hex_bytes::<32>(&hash).unwrap();
            st.track_transaction(
                "eip155:11155111",
                h,
                agent_bytes,
                &signed["nonce"].as_u64().unwrap().to_string(),
            )
            .await
            .unwrap();
            let sent = b
                .call("batch.broadcast", json!({ "id": id }))
                .await
                .unwrap();
            assert_eq!(sent["hash"].as_str(), Some(hash.as_str()), "{sent}");
            (plan, hash)
        };
        let status = |hash: String| async move {
            mine();
            crate::commands::batch::atomic_status(b, st, &json!({ "hash": hash }))
                .await
                .unwrap()
        };
        let venue_of = |plan: &Value| {
            plan["quote"]["best"]["venueId"]
                .as_str()
                .unwrap()
                .to_owned()
        };

        // USDC -> ETH (the first one also delegates the Agent Account)
        let usdc_before = balance(USDC);
        let (_, hash) = atomic(swap("USDC", "ETH", "5")).await;
        let s = status(hash).await;
        assert_eq!(s["status"], "success", "{s}");
        assert_eq!(s["tokenOut"], "ETH");
        assert_eq!(usdc_before - balance(USDC), U256::from(5_000_000u64));

        // USDC -> DAI, two hops through WETH on Uniswap V3
        let (plan, hash) = atomic(swap("USDC", "DAI", "5")).await;
        assert_eq!(
            plan["quote"]["best"]["path"].as_array().unwrap().len(),
            3,
            "{}",
            plan["quote"]["best"]
        );
        let s = status(hash).await;
        assert_eq!(s["status"], "success", "{s}");
        assert_eq!(s["tokenOut"], "DAI");

        // DAI -> USDC on Uniswap V2 (18 to 6 decimals)
        let (plan, hash) = atomic(on(&["uniswap_v2"], swap("DAI", "USDC", "20"))).await;
        assert_eq!(venue_of(&plan), "uniswap_v2");
        let s = status(hash).await;
        assert_eq!(s["status"], "success", "{s}");

        // USDC -> ETH on Uniswap V2: swapExactTokensForETH
        let (plan, hash) = atomic(on(&["uniswap_v2"], swap("USDC", "ETH", "5"))).await;
        assert_eq!(venue_of(&plan), "uniswap_v2");
        let s = status(hash).await;
        assert_eq!(s["status"], "success", "{s}");
        for router in [V3_ROUTER, V2_ROUTER] {
            for token in [USDC, DAI] {
                assert_eq!(
                    allowance(token, router),
                    U256::ZERO,
                    "no allowance left on {token} for {router}"
                );
            }
        }

        // 4. Rollback: another trader dumps USDC into the same pool after the swap is broadcast and
        // before it is mined, so its minimum can't be met. The whole batch reverts: nothing sold,
        // no allowance left.
        cast(&[
            "send",
            "--unlocked",
            "--from",
            ANVIL_1,
            "--value",
            "2ether",
            V2_ROUTER,
            "swapExactETHForTokens(uint256,address[],address,uint256)",
            "0",
            &format!("[{WETH},{USDC}]"),
            ANVIL_1,
            "99999999999",
        ]);
        cast(&[
            "send",
            "--unlocked",
            "--from",
            ANVIL_1,
            USDC,
            "approve(address,uint256)",
            V3_ROUTER,
            "0xffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
        ]);
        let dump = uint(&["call", USDC, "balanceOf(address)(uint256)", ANVIL_1]).to_string();
        let usdc_before = balance(USDC);
        cast(&["rpc", "evm_setAutomine", "false"]);
        let (plan, hash) = atomic(on(&["uniswap_v3"], swap("USDC", "ETH", "5"))).await;
        assert_eq!(venue_of(&plan), "uniswap_v3");
        let fee = plan["quote"]["best"]["fees"][0]
            .as_u64()
            .unwrap()
            .to_string();
        cast(&[
            "send",
            "--unlocked",
            "--async",
            "--from",
            ANVIL_1,
            "--priority-gas-price",
            "100gwei",
            "--gas-price",
            "300gwei",
            "--gas-limit",
            "3000000",
            V3_ROUTER,
            "exactInputSingle((address,address,uint24,address,uint256,uint256,uint160))",
            &format!("({USDC},{WETH},{fee},{ANVIL_1},{dump},0,0)"),
        ]);
        cast(&["rpc", "evm_mine"]);
        cast(&["rpc", "evm_setAutomine", "true"]);
        assert_eq!(
            cast(&["receipt", &hash, "status"]),
            "0 (failed)",
            "the swap reverted on chain"
        );
        let s = status(hash).await;
        assert_eq!(s["status"], "reverted", "{s}");
        assert_eq!(balance(USDC), usdc_before, "nothing was sold");
        assert_eq!(
            allowance(USDC, V3_ROUTER),
            U256::ZERO,
            "the approval rolled back with the swap"
        );
    });
}

/// The same swap request, quoted only on these venues (the user's connected apps).
fn on(venues: &[&str], mut request: Value) -> Value {
    request["venues"] = json!(venues);
    request
}
