// @pipeline sign
use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256, Bytes, TxKind, U256, address};
use alloy_sol_types::{SolCall, sol};
use serde_json::Value;

use crate::signing::CHAIN_ID;
use crate::signing::batch_amounts::Asset;
use crate::signing::grant::{self, Caveat, Delegation, NONCE_ENFORCER, ROOT_AUTHORITY};
use crate::signing::policy_check::Policy;
use crate::signing::review::caveats::{DecodedCaveat, DecodedExecution, decode_delegation};
use crate::signing::review::context::{
    LocalContact, LocalContext, OwnAccountRole, WalletSafetySettings,
};
use crate::signing::review::ens::EnsLookup;
use crate::signing::review::erc7730::{DescriptorError, Registry};
use crate::signing::review::model::{
    EffectCertainty, ExpectedField, MatchStatus, PaymentLine, RecipientKind, ReviewExpectation,
    ReviewKind, ReviewLevel,
};
use crate::signing::review::{
    ReviewPurpose, ReviewStore, ReviewedSendSwap, review_batch_tx, review_schedule_grants,
    review_tx, schedule_bundle_digest,
};
use crate::signing::swap_check::{
    ExactInputSingleParams, Step as SwapStep, approveCall, exactInputSingleCall, multicallCall,
};
use crate::signing::{
    BatchApproval, BatchKind, Purpose,
    batch_amounts::{Rule, Step as BatchStep},
    batch_decode::{BatchCall, encode as encode_batch},
};
use crate::storage::ens_payees::EnsPayee;

const ME: Address = address!("8617E340B3D01FA5F11F306F4090FD50E238070D");
const PRIYA: Address = address!("52908400098527886E0F7030069857D2E4169EE7");
const STRANGER: Address = address!("fB6916095ca1df60bB79Ce92cE3Ea74c37c5d359");
const USDC: Address = address!("1c7D4B196Cb0C7B01d743Fbc6116a902379C7238");
const WETH: Address = address!("fFf9976782d46CC05630D1f6eBAb18b2324d6B14");
const ROUTER_V3: Address = address!("3bFA4769FB09eefC5a80d6E87c3B9C650f7Ae48E");
const AGENT: Address = address!("1d369051b6e272b0947a1b9be48aa799350437bc");
const NOW_MS: u64 = 1_780_000_000_000;

fn unsigned_bytes(to: TxKind, value: U256, input: Vec<u8>) -> (Vec<u8>, B256) {
    let tx = TxEip1559 {
        chain_id: CHAIN_ID,
        nonce: 7,
        gas_limit: 210_000,
        max_fee_per_gas: 2_000_000_000,
        max_priority_fee_per_gas: 100_000_000,
        to,
        value,
        input: input.into(),
        ..Default::default()
    };
    let digest = tx.signature_hash();
    let out = tx.encoded_for_signing();
    (out, digest)
}

fn priya_ctx() -> LocalContext {
    let mut ctx = LocalContext::default();
    ctx.own_addresses.insert(ME, "Your main account".to_owned());
    ctx.contacts.insert(
        PRIYA,
        LocalContact {
            name: "Priya".to_owned(),
            address: PRIYA,
            added_from_chat_unconfirmed: false,
        },
    );
    ctx.history
        .insert(PRIYA, (4, Some(NOW_MS as i64 - 86_400_000)));
    ctx
}

#[test]
fn plain_eth_send_and_erc20_transfer_decode_from_bytes() {
    let ctx = priya_ctx();
    let policy = Policy::default();

    // Case 1: Plain ETH send
    let (eth_bytes, digest) = unsigned_bytes(
        TxKind::Call(PRIYA),
        U256::from(5_000_000_000_000_000u64),
        vec![],
    );
    let expected = ReviewExpectation {
        request_text: Some("send 0.005 eth to priya".into()),
        recipient: Some(ExpectedField {
            value: "Priya".into(),
            source: Some("saved contact".into()),
        }),
        amount: Some(ExpectedField {
            value: "0.005".into(),
            source: Some("from your message".into()),
        }),
        token: Some(ExpectedField {
            value: "ETH".into(),
            source: Some("from your message".into()),
        }),
        ..Default::default()
    };
    let rev = review_tx(
        &eth_bytes,
        ME,
        ReviewPurpose::Send,
        &policy,
        &ctx,
        Some(&expected),
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(rev.signable);
    assert_eq!(rev.level, ReviewLevel::Routine);
    assert_eq!(rev.digest, format!("{digest:#x}"));
    assert!(rev.sentence.text.contains("0.005 ETH"));
    assert!(rev.sentence.text.contains("Priya"));
    assert_eq!(rev.effects[0].certainty, EffectCertainty::Exact);
    assert_eq!(rev.context.counterparties[0].history_count, 4);
    assert_eq!(
        rev.context.counterparties[0].kind,
        RecipientKind::SavedContact
    );
    assert!(rev.you_asked.as_ref().unwrap().all_matched);

    // Case 2: ERC-20 transfer decoded via bundled ERC-7730 descriptor
    sol! { function transfer(address to, uint256 value); }
    let call = transferCall {
        to: PRIYA,
        value: U256::from(10_000_000u64), // 10 USDC
    }
    .abi_encode();
    let (usdc_bytes, _) = unsigned_bytes(TxKind::Call(USDC), U256::ZERO, call);
    let usdc_rev = review_tx(
        &usdc_bytes,
        ME,
        ReviewPurpose::InspectCall,
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert_eq!(usdc_rev.level, ReviewLevel::Routine);
    assert_eq!(usdc_rev.sentence.template_id, "send_erc20");
    assert!(usdc_rev.sentence.text.contains("10 USDC"));
    assert_eq!(
        usdc_rev
            .details
            .contract
            .as_ref()
            .unwrap()
            .descriptor_id
            .as_deref(),
        Some("erc20-sepolia")
    );
    assert!(
        usdc_rev
            .details
            .fields
            .iter()
            .any(|f| f.value == "10 USDC" && f.format == "tokenAmount")
    );
}

#[test]
fn swap_approve_and_honest_swap_decode_with_exact_and_guaranteed_minimum_effects() {
    let ctx = priya_ctx();
    let policy = Policy::default();

    // Approve 25 USDC to SwapRouter02
    let approve_data = approveCall {
        spender: ROUTER_V3,
        amount: U256::from(25_000_000u64),
    }
    .abi_encode();
    let (app_bytes, _) = unsigned_bytes(TxKind::Call(USDC), U256::ZERO, approve_data);
    let app_rev = review_tx(
        &app_bytes,
        ME,
        ReviewPurpose::Swap(SwapStep::Approve),
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(app_rev.signable);
    assert_eq!(app_rev.kind, ReviewKind::SwapApprove);
    assert_eq!(app_rev.level, ReviewLevel::Permission);
    assert_eq!(app_rev.limits.as_ref().unwrap().title, "Kept to this swap");
    assert!(
        app_rev
            .details
            .fields
            .iter()
            .any(|f| f.value.contains("25 USDC"))
    );
    assert!(
        app_rev
            .details
            .fields
            .iter()
            .any(|f| f.value.contains("Uniswap V3 SwapRouter02"))
    );

    // Honest SwapRouter02 multicall(exactInputSingle) -> recipient = ME
    let inner = exactInputSingleCall {
        params: ExactInputSingleParams {
            tokenIn: USDC,
            tokenOut: WETH,
            fee: alloy_primitives::aliases::U24::from(3000u16),
            recipient: ME,
            amountIn: U256::from(25_000_000u64),
            amountOutMinimum: U256::from(8_120_000_000_000_000u64),
            sqrtPriceLimitX96: alloy_primitives::aliases::U160::ZERO,
        },
    }
    .abi_encode();
    let data = multicallCall {
        deadline: U256::from(NOW_MS / 1000 + 600),
        data: vec![Bytes::from(inner)],
    }
    .abi_encode();
    let (swap_bytes, _) = unsigned_bytes(TxKind::Call(ROUTER_V3), U256::ZERO, data);
    let expected = ReviewExpectation {
        quoted_out: Some("0.00820".into()),
        token: Some(ExpectedField {
            value: "USDC".into(),
            source: None,
        }),
        token_out: Some(ExpectedField {
            value: "WETH".into(),
            source: None,
        }),
        amount: Some(ExpectedField {
            value: "25".into(),
            source: None,
        }),
        recipient: Some(ExpectedField {
            value: ME.to_checksum(None),
            source: Some("your account".into()),
        }),
        ..Default::default()
    };
    let rev = review_tx(
        &swap_bytes,
        ME,
        ReviewPurpose::Swap(SwapStep::Swap),
        &policy,
        &ctx,
        Some(&expected),
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(rev.signable);
    assert_eq!(rev.level, ReviewLevel::Routine);
    assert!(
        rev.effects.iter().any(|e| e.asset == "USDC"
            && e.delta == "-25"
            && e.certainty == EffectCertainty::Exact)
    );
    assert!(rev.effects.iter().any(|e| e.asset == "WETH"
        && e.delta == "+0.00812"
        && e.certainty == EffectCertainty::GuaranteedMinimum));
    assert!(rev.effects.iter().any(|e| e.asset == "WETH"
        && e.delta == "+0.00820"
        && e.certainty == EffectCertainty::Quoted));
    assert!(
        rev.details
            .fields
            .iter()
            .any(|f| f.label == "Pool fee" && f.value == "0.3%")
    );
}

#[test]
fn tampered_swap_shows_stranger_address_and_is_blocked() {
    let ctx = priya_ctx();
    let policy = Policy::default();

    let inner = exactInputSingleCall {
        params: ExactInputSingleParams {
            tokenIn: USDC,
            tokenOut: WETH,
            fee: alloy_primitives::aliases::U24::from(3000u16),
            recipient: STRANGER,
            amountIn: U256::from(25_000_000u64),
            amountOutMinimum: U256::from(8_120_000_000_000_000u64),
            sqrtPriceLimitX96: alloy_primitives::aliases::U160::ZERO,
        },
    }
    .abi_encode();
    let data = multicallCall {
        deadline: U256::from(NOW_MS / 1000 + 600),
        data: vec![Bytes::from(inner)],
    }
    .abi_encode();
    let (tampered_bytes, _) = unsigned_bytes(TxKind::Call(ROUTER_V3), U256::ZERO, data);
    let expected = ReviewExpectation {
        recipient: Some(ExpectedField {
            value: ME.to_checksum(None),
            source: Some("your account".into()),
        }),
        ..Default::default()
    };
    let rev = review_tx(
        &tampered_bytes,
        ME,
        ReviewPurpose::Swap(SwapStep::Swap),
        &policy,
        &ctx,
        Some(&expected),
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(!rev.signable);
    assert_eq!(rev.level, ReviewLevel::Blocked);
    let recipient_field = rev
        .details
        .fields
        .iter()
        .find(|f| f.label == "Paid out to")
        .unwrap();
    assert!(recipient_field.flagged);
    assert!(recipient_field.value.contains(&STRANGER.to_checksum(None)));
    assert!(!rev.you_asked.as_ref().unwrap().all_matched);
    assert!(rev.you_asked.as_ref().unwrap().matches[0].status == MatchStatus::Mismatch);
}

#[test]
fn altered_descriptor_and_altered_manifest_are_refused() {
    assert!(Registry::bundled().is_ok());

    let manifest = include_str!("descriptors/manifest.json");
    let mut altered_erc20 = include_str!("descriptors/erc20-sepolia.json").to_owned();
    altered_erc20.push(' ');
    let files = [
        ("erc20-sepolia.json", altered_erc20.as_str()),
        (
            "weth9-sepolia.json",
            include_str!("descriptors/weth9-sepolia.json"),
        ),
        (
            "uniswap-v3-router-sepolia.json",
            include_str!("descriptors/uniswap-v3-router-sepolia.json"),
        ),
        (
            "uniswap-v2-router-sepolia.json",
            include_str!("descriptors/uniswap-v2-router-sepolia.json"),
        ),
        (
            "delegation-manager-sepolia.json",
            include_str!("descriptors/delegation-manager-sepolia.json"),
        ),
        (
            "delegator-sepolia.json",
            include_str!("descriptors/delegator-sepolia.json"),
        ),
    ];
    let err = Registry::from_bundle(manifest, &files, None).unwrap_err();
    assert!(matches!(
        err,
        DescriptorError::DescriptorChecksumMismatch { .. }
    ));

    let mut bad_manifest = manifest.to_owned();
    bad_manifest.push(' ');
    let err_manifest =
        Registry::from_bundle(&bad_manifest, &files, Some("0".repeat(64).as_str())).unwrap_err();
    assert!(matches!(
        err_manifest,
        DescriptorError::ManifestChecksumMismatch { .. }
    ));
}

#[test]
fn unknown_contract_shows_raw_data_and_never_guesses_a_name() {
    let ctx = priya_ctx();
    let policy = Policy::default();
    let mystery = address!("1234567890abcdef1234567890abcdef12345678");
    let raw_call =
        hex::decode("deadbeef000000000000000000000000000000000000000000000000000000000000002a")
            .unwrap();
    let (bytes, _) = unsigned_bytes(TxKind::Call(mystery), U256::ZERO, raw_call);
    let rev = review_tx(
        &bytes,
        ME,
        ReviewPurpose::InspectCall,
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    let contract = rev.details.contract.as_ref().unwrap();
    assert!(contract.unknown);
    assert_eq!(contract.name, "unknown contract");
    assert!(
        rev.details
            .fields
            .iter()
            .any(|f| f.label == "Selector" && f.value == "0xdeadbeef" && f.format == "raw")
    );
    assert!(
        rev.details
            .fields
            .iter()
            .any(|f| f.label == "Raw calldata" && f.format == "raw")
    );
}

#[test]
fn caveat_decoder_matches_all_grant_vectors_and_builds_schedule_limits() {
    let raw: Value = serde_json::from_str(include_str!("../grant_vectors.json")).unwrap();
    let agent: Address = raw["agent"].as_str().unwrap().parse().unwrap();
    let session: Address = raw["session"].as_str().unwrap().parse().unwrap();
    let hex_bytes = |v: &Value| -> Vec<u8> {
        hex::decode(v.as_str().unwrap().trim_start_matches("0x")).unwrap()
    };

    for case in raw["cases"].as_array().unwrap() {
        let name = case["name"].as_str().unwrap();
        let caveats: Vec<Caveat> = case["caveats"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| Caveat {
                enforcer: c["enforcer"].as_str().unwrap().parse().unwrap(),
                terms: hex_bytes(&c["terms"]).into(),
            })
            .collect();
        let d = Delegation {
            delegate: if name == "kill_switch" {
                case["terms"]["holder"].as_str().unwrap().parse().unwrap()
            } else {
                session
            },
            delegator: agent,
            authority: ROOT_AUTHORITY,
            caveats,
            salt: case["terms"]["salt"].as_str().unwrap().parse().unwrap(),
        };
        let decoded = decode_delegation(&d).expect(name);
        if name == "kill_switch" {
            assert!(decoded.is_kill_switch);
            assert!(matches!(
                decoded.caveats[0],
                DecodedCaveat::ExactExecution {
                    target,
                    interpreted: DecodedExecution::FreezeNonce { .. },
                    ..
                } if target == NONCE_ENFORCER
            ));
            continue;
        }
        let payee: Address = case["terms"]["payee"].as_str().unwrap().parse().unwrap();
        let amount: U256 = case["terms"]["amount"].as_str().unwrap().parse().unwrap();
        let nonce: U256 = case["terms"]["nonce"].as_str().unwrap().parse().unwrap();
        assert_eq!(decoded.payee, Some(payee), "{name}");
        assert_eq!(decoded.amount, Some(amount), "{name}");
        assert_eq!(decoded.nonce, Some(nonce), "{name}");
        assert_eq!(decoded.redeemer, Some(session), "{name}");
        if name == "eth_period" {
            assert_eq!(decoded.asset, Some(Asset::Eth));
            assert_eq!(decoded.period_seconds, Some(300));
            assert_eq!(decoded.max_calls, None);
        } else if name == "token_window" {
            assert_eq!(decoded.asset, Some(Asset::Token(USDC)));
            assert_eq!(decoded.max_calls, Some(1));
        }
    }

    // Build full schedule review for eth_period grant + kill-switch
    let eth_case = &raw["cases"][0];
    let eth_terms = crate::signing::grant::GrantTerms {
        agent,
        session,
        payee: PRIYA,
        asset: Asset::Eth,
        amount: U256::from(1_000_000_000_000_000u64),
        schedule: grant::Schedule::Period {
            duration_s: 604_800,
            start: eth_case["terms"]["schedule"]["period"]["start"]
                .as_u64()
                .unwrap(),
            expiry: eth_case["terms"]["schedule"]["period"]["expiry"]
                .as_u64()
                .unwrap(),
            max_uses: Some(4),
        },
        nonce: U256::ZERO,
        salt: U256::from(1u8),
    };
    let g = grant::grant(&eth_terms).unwrap();
    let k = grant::kill_switch(agent, ME, U256::from(2u8));
    let ctx = priya_ctx();
    let rev = review_schedule_grants(
        std::slice::from_ref(&g),
        &k,
        &[1_780_100_000_000i64, 1_780_704_800_000i64],
        1_000_000_000_000_000u128,
        "weekly",
        &Policy::default(),
        &ctx,
        None,
        NOW_MS + 60_000,
    )
    .unwrap();
    assert!(rev.signable);
    assert_eq!(rev.kind, ReviewKind::ScheduleGrant);
    assert_eq!(rev.level, ReviewLevel::Permission);
    let limits = rev.limits.as_ref().unwrap();
    assert_eq!(limits.title, "Locked in by the contract");
    assert!(
        limits
            .items
            .iter()
            .any(|l| l.contains("Priya") && l.contains("0.001 ETH"))
    );
    assert!(
        limits
            .items
            .iter()
            .any(|l| l.contains("0.004 ETH in total at most"))
    );

    // Changing any byte in a grant changes the bundle digest
    let mut modified_terms = eth_terms;
    modified_terms.payee = STRANGER;
    let g2 = grant::grant(&modified_terms).unwrap();
    assert_ne!(
        schedule_bundle_digest(&[g], &k),
        schedule_bundle_digest(&[g2], &k)
    );
}

#[test]
fn review_store_enforces_exact_digest_and_expiry_and_untrusted_caller_source() {
    let mut ctx = priya_ctx();
    ctx.safety = WalletSafetySettings {
        always_full_address: false,
        warn_new_recipient: true,
        warn_above_wei: Some(U256::from(1_000_000_000_000_000u64)),
    };
    let policy = Policy::default();

    // Caller claims STRANGER is a "saved contact" — Rust verifies against SQLCipher contacts and refuses to mark verified!
    let (bytes, digest) = unsigned_bytes(
        TxKind::Call(STRANGER),
        U256::from(2_000_000_000_000_000u64),
        vec![],
    );
    let expected = ReviewExpectation {
        recipient: Some(ExpectedField {
            value: STRANGER.to_checksum(None),
            source: Some("saved contact".into()),
        }),
        ..Default::default()
    };
    let rev = review_tx(
        &bytes,
        ME,
        ReviewPurpose::Send,
        &policy,
        &ctx,
        Some(&expected),
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(rev.signable);
    assert!(!rev.you_asked.as_ref().unwrap().matches[0].verified_by_wallet);
    assert!(rev.warnings.iter().any(|w| w.contains("New recipient")));
    assert!(
        rev.warnings
            .iter()
            .any(|w| w.contains("above your warning threshold"))
    );

    // Store & digest binding checks
    let store = ReviewStore::default();
    store.store_send_swap(
        ReviewedSendSwap {
            wallet: "main".into(),
            id: "send-1".into(),
            step: None,
            purpose: Purpose::Send,
            unsigned: bytes.clone(),
            digest,
            from: ME,
            expires_at_ms: NOW_MS + 60_000,
            ens_payee: None,
            paired_swap: None,
        },
        NOW_MS,
    );
    assert!(store.get_send_swap(B256::ZERO, NOW_MS + 1).is_err());
    assert!(store.get_send_swap(digest, NOW_MS + 1).is_ok());
    assert!(store.get_send_swap(digest, NOW_MS + 60_001).is_err());
    store.consume(digest);
    assert!(store.get_send_swap(digest, NOW_MS + 1).is_err());
    let _ = AGENT;
}

#[test]
fn batch_review_decodes_payments_and_refuses_tampered_bytes_between_review_and_sign() {
    let ctx = priya_ctx();
    let policy = Policy::default();
    let calldata = encode_batch(&[BatchCall {
        to: PRIYA,
        asset: Asset::Eth,
        amount: U256::from(2_000_000_000_000_000u64),
    }]);
    let (unsigned, digest) = unsigned_bytes(TxKind::Call(AGENT), U256::ZERO, calldata);
    let mut balances = std::collections::BTreeMap::new();
    balances.insert(Asset::Eth, U256::from(1_000_000_000_000_000_000u128));
    let approval = BatchApproval {
        unsigned: unsigned.clone(),
        digest,
        from: AGENT,
        expires_at_ms: NOW_MS + 60_000,
        payments: vec![(
            PRIYA,
            BatchStep {
                asset: Asset::Eth,
                rule: Rule::Fixed(U256::from(2_000_000_000_000_000u64)),
            },
        )],
        balances: balances.clone(),
        kind: BatchKind::Payments,
    };
    let rev = review_batch_tx(&approval, &policy, &ctx, None).unwrap();
    assert!(rev.signable);
    assert_eq!(rev.kind, ReviewKind::Batch);
    assert_eq!(rev.level, ReviewLevel::Permission);
    assert!(rev.sentence.text.contains("0.002 ETH"));
    assert_eq!(
        rev.payments,
        vec![PaymentLine {
            address: PRIYA.to_checksum(None),
            amount: "0.002".to_owned(),
            token: "ETH".to_owned(),
        }]
    );

    // Attacker modifies batch bytes to pay STRANGER instead of PRIYA under a different digest
    let evil_data = encode_batch(&[BatchCall {
        to: STRANGER,
        asset: Asset::Eth,
        amount: U256::from(2_000_000_000_000_000u64),
    }]);
    let (evil_unsigned, _) = unsigned_bytes(TxKind::Call(AGENT), U256::ZERO, evil_data);
    let mismatched = BatchApproval {
        unsigned: evil_unsigned,
        digest, // Keep approved digest with changed bytes -> refused
        ..approval
    };
    let bad_rev = review_batch_tx(&mismatched, &policy, &ctx, None).unwrap();
    assert!(!bad_rev.signable);
    assert_eq!(bad_rev.level, ReviewLevel::Blocked);
}

/// A send review whose caller expects `recipient`, on a wallet whose own ENS lookups are `names`.
fn ens_send_review(
    pays: Address,
    recipient: &str,
    names: &[(&str, EnsLookup)],
) -> crate::signing::review::model::SigningReview {
    let mut ctx = LocalContext::default();
    ctx.own_addresses.insert(ME, "Your main account".to_owned());
    for (n, l) in names {
        ctx.ens_names.insert((*n).to_owned(), l.clone());
    }
    review_send_with(pays, recipient, &ctx)
}

/// A send review whose caller expects `recipient`, on the wallet context `ctx`.
fn review_send_with(
    pays: Address,
    recipient: &str,
    ctx: &LocalContext,
) -> crate::signing::review::model::SigningReview {
    let (bytes, _) = unsigned_bytes(
        TxKind::Call(pays),
        U256::from(1_000_000_000_000_000u64),
        vec![],
    );
    let expected = ReviewExpectation {
        recipient: Some(ExpectedField {
            value: recipient.into(),
            source: Some("from your message".into()),
        }),
        ..Default::default()
    };
    review_tx(
        &bytes,
        ME,
        ReviewPurpose::Send,
        &Policy::default(),
        ctx,
        Some(&expected),
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap()
}

#[test]
fn an_ens_recipient_is_checked_against_the_wallets_own_lookup() {
    let found = EnsLookup::Found { address: STRANGER };

    // the name the user wrote resolves (by the wallet) to the address the bytes pay
    let rev = ens_send_review(
        STRANGER,
        " Stranger.ETH ",
        &[("stranger.eth", found.clone())],
    );
    assert!(rev.signable, "{:?}", rev.block_reasons);
    let asked = &rev.you_asked.as_ref().unwrap().matches[0];
    assert_eq!(asked.status, MatchStatus::Matched);
    assert!(asked.verified_by_wallet);
    assert!(asked.summary.starts_with("stranger.eth · 0xfB69"));

    // the bytes pay someone else than the name resolves to (a harness that swapped the address)
    let rev = ens_send_review(PRIYA, "stranger.eth", &[("stranger.eth", found.clone())]);
    assert!(!rev.signable);
    assert!(
        rev.block_reasons
            .iter()
            .any(|r| r.contains("stranger.eth points to"))
    );
}

#[test]
fn an_ens_recipient_the_wallet_cannot_stand_behind_blocks_the_review() {
    let conflict = "stranger.eth points to two different addresses on Sepolia (ENS v2 and v1), so PAWS won't use it.";
    let cases = [
        (
            "stranger.eth",
            vec![("stranger.eth", EnsLookup::Refused(conflict.into()))],
            "two different addresses",
        ),
        (
            "stranger.eth",
            vec![("stranger.eth", EnsLookup::NoAddress)],
            "has no address",
        ),
        // the command never looked it up (or the lookup didn't arrive): never guessed
        ("stranger.eth", vec![], "couldn't look up"),
        // a Cyrillic look-alike of the name: ENS itself refuses it
        (
            "str\u{430}nger.eth",
            vec![("stranger.eth", EnsLookup::Found { address: STRANGER })],
            "valid ENS name",
        ),
    ];
    for (name, names, why) in cases {
        let rev = ens_send_review(STRANGER, name, &names);
        assert!(!rev.signable, "{name} was signable");
        assert!(
            rev.block_reasons.iter().any(|r| r.contains(why)),
            "{name}: {:?}",
            rev.block_reasons
        );
    }
}

#[test]
fn a_primary_name_labels_a_new_address_and_a_non_ascii_name_is_flagged() {
    let mut ctx = LocalContext::default();
    ctx.own_addresses.insert(ME, "Your main account".to_owned());
    ctx.primary_names
        .insert(STRANGER, "caf\u{e9}.eth".to_owned());
    let (bytes, _) = unsigned_bytes(TxKind::Call(STRANGER), U256::from(1_000u64), vec![]);
    let rev = review_tx(
        &bytes,
        ME,
        ReviewPurpose::Send,
        &Policy::default(),
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(rev.sentence.text.contains("caf\u{e9}.eth · 0xfB69"));
    // still a new address: an ENS name is not a contact
    assert_eq!(
        rev.context.counterparties[0].kind,
        RecipientKind::NewAddress
    );
    assert!(
        rev.context.counterparties[0]
            .summary
            .contains("ENS name caf\u{e9}.eth")
    );
    assert!(rev.warnings.iter().any(|w| w.contains("letter by letter")));
}

/// A wallet that resolved `name` to `to` itself, with `contacts` saved and `paid` ENS names paid before.
fn ens_ctx(
    name: &str,
    to: Address,
    contacts: &[(&str, Address)],
    paid: &[(&str, Address)],
) -> LocalContext {
    let mut ctx = LocalContext::default();
    ctx.own_addresses.insert(ME, "Your main account".to_owned());
    ctx.ens_names
        .insert(name.to_owned(), EnsLookup::Found { address: to });
    for (n, a) in contacts {
        ctx.contacts.insert(
            *a,
            LocalContact {
                name: (*n).to_owned(),
                address: *a,
                added_from_chat_unconfirmed: false,
            },
        );
    }
    ctx.ens_payees = paid
        .iter()
        .map(|(n, a)| EnsPayee {
            name: (*n).to_owned(),
            address: *a,
            paid_at: 1,
        })
        .collect();
    ctx
}

fn warns(rev: &crate::signing::review::model::SigningReview, text: &str) -> bool {
    rev.warnings.iter().any(|w| w.contains(text))
}

#[test]
fn a_repointed_ens_resolver_is_shown_but_does_not_block() {
    let mut ctx = ens_ctx("bob.eth", STRANGER, &[], &[]);
    ctx.ens_notice = Some("ENS has changed the resolver PAWS reads names through".to_owned());
    let rev = review_send_with(STRANGER, "bob.eth", &ctx);
    assert!(rev.signable);
    assert!(warns(&rev, "ENS has changed the resolver"));
}

#[test]
fn the_recipient_block_carries_only_a_name_the_wallet_resolved() {
    let rev = review_send_with(
        STRANGER,
        "stranger.eth",
        &ens_ctx("stranger.eth", STRANGER, &[], &[]),
    );
    assert!(rev.signable);
    let cp = &rev.context.counterparties[0];
    assert_eq!(cp.ens_name.as_deref(), Some("stranger.eth"));
    assert_eq!(cp.kind, RecipientKind::NewAddress);
    // an address with no lookup behind it is never labelled with a name
    let rev = review_send_with(
        STRANGER,
        &STRANGER.to_checksum(None),
        &LocalContext::default(),
    );
    assert_eq!(rev.context.counterparties[0].ens_name, None);
}

#[test]
fn a_subname_names_the_registered_name_that_controls_it() {
    let name = "vitalik.eth.evil.eth";
    let rev = review_send_with(STRANGER, name, &ens_ctx(name, STRANGER, &[], &[]));
    assert!(warns(
        &rev,
        "vitalik.eth.evil.eth is a subname of evil.eth: whoever controls evil.eth"
    ));
    let rev = review_send_with(
        STRANGER,
        "evil.eth",
        &ens_ctx("evil.eth", STRANGER, &[], &[]),
    );
    assert!(!warns(&rev, "subname"));
}

#[test]
fn a_name_that_pointed_elsewhere_when_last_paid_is_flagged() {
    let rev = review_send_with(
        STRANGER,
        "bob.eth",
        &ens_ctx("bob.eth", STRANGER, &[], &[("bob.eth", PRIYA)]),
    );
    assert!(rev.signable, "a changed record warns, it doesn't block");
    assert!(warns(
        &rev,
        "bob.eth pointed to 0x52908400098527886E0F7030069857D2E4169EE7 when you last paid it"
    ));
    let rev = review_send_with(
        STRANGER,
        "bob.eth",
        &ens_ctx("bob.eth", STRANGER, &[], &[("bob.eth", STRANGER)]),
    );
    assert!(!warns(&rev, "when you last paid it"));
}

#[test]
fn a_name_is_compared_with_contacts_and_names_paid_before() {
    // a contact with that exact name at another address
    let rev = review_send_with(
        STRANGER,
        "bob.eth",
        &ens_ctx("bob.eth", STRANGER, &[("Bob", PRIYA)], &[]),
    );
    assert!(warns(
        &rev,
        "Your contact Bob is 0x52908400098527886E0F7030069857D2E4169EE7, but bob.eth points to"
    ));
    // ...and at the same address: nothing to say
    let rev = review_send_with(
        STRANGER,
        "bob.eth",
        &ens_ctx("bob.eth", STRANGER, &[("Bob", STRANGER)], &[]),
    );
    assert!(rev.warnings.is_empty(), "{:?}", rev.warnings);
    // look-alikes ENSIP-15 accepts
    let rev = review_send_with(
        STRANGER,
        "vita1ik.eth",
        &ens_ctx("vita1ik.eth", STRANGER, &[("Vitalik", PRIYA)], &[]),
    );
    assert!(warns(&rev, "vita1ik.eth looks like your contact Vitalik"));
    let ctx = ens_ctx("rnetamask.eth", STRANGER, &[], &[("metamask.eth", PRIYA)]);
    let rev = review_send_with(STRANGER, "rnetamask.eth", &ctx);
    assert!(warns(
        &rev,
        "rnetamask.eth looks like metamask.eth, which you paid before"
    ));
    // an unrelated name says nothing
    let ctx = ens_ctx(
        "carol.eth",
        STRANGER,
        &[("Priya", PRIYA)],
        &[("bob.eth", PRIYA)],
    );
    let rev = review_send_with(STRANGER, "carol.eth", &ctx);
    assert!(rev.warnings.is_empty(), "{:?}", rev.warnings);
}

#[test]
fn privacy_notes_cover_accounts_batches_unknown_calls_and_grants() {
    let gift = address!("9999999999999999999999999999999999999999");
    let second = address!("7777777777777777777777777777777777777777");
    let mystery = address!("1234567890abcdef1234567890abcdef12345678");

    let mut ctx = priya_ctx();
    ctx.insert_own(
        AGENT,
        "Your agent account".to_owned(),
        OwnAccountRole::Agent,
    );
    ctx.insert_own(
        second,
        "Your account (Account 2)".to_owned(),
        OwnAccountRole::Account,
    );
    ctx.insert_own(
        gift,
        "New one-time gift account (yours)".to_owned(),
        OwnAccountRole::Gift,
    );

    let policy = Policy::default();
    let has_note = |rev: &crate::signing::review::model::SigningReview, needle: &str| {
        rev.context.notes.iter().any(|n| n.contains(needle))
    };

    // 1. Main -> external contact warns of main-account exposure without touching `warnings`
    let (main_to_priya, _) = unsigned_bytes(TxKind::Call(PRIYA), U256::from(1_000_000u64), vec![]);
    let rev = review_tx(
        &main_to_priya,
        ME,
        ReviewPurpose::Send,
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(has_note(
        &rev,
        "Paying from your main account exposes its balance and transaction history"
    ));
    assert!(!has_note(&rev, "two of your own accounts"));
    assert!(rev.warnings.is_empty(), "{:?}", rev.warnings);

    // 2. Non-main account -> external contact does not emit main-account exposure
    let rev = review_tx(
        &main_to_priya,
        second,
        ReviewPurpose::Send,
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(!has_note(&rev, "main account"));
    assert!(!has_note(&rev, "two of your own accounts"));

    // 3. Main -> Agent top-up links own accounts, without external exposure wording
    let (main_to_agent, _) = unsigned_bytes(TxKind::Call(AGENT), U256::from(1_000_000u64), vec![]);
    let rev = review_tx(
        &main_to_agent,
        ME,
        ReviewPurpose::Send,
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(has_note(
        &rev,
        "sending between two of your own accounts publicly links them"
    ));
    assert!(!has_note(&rev, "exposes its balance"));

    // 4. Main -> Main (self send) emits neither own-link nor external exposure
    let (main_to_self, _) = unsigned_bytes(TxKind::Call(ME), U256::from(1_000_000u64), vec![]);
    let rev = review_tx(
        &main_to_self,
        ME,
        ReviewPurpose::Send,
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(!has_note(&rev, "two of your own accounts"));
    assert!(!has_note(&rev, "exposes its balance"));

    // 5. Main -> next_gift names gift funding publicity without claiming own-account link
    let (main_to_gift, _) = unsigned_bytes(TxKind::Call(gift), U256::from(1_000_000u64), vec![]);
    let rev = review_tx(
        &main_to_gift,
        ME,
        ReviewPurpose::Send,
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(has_note(
        &rev,
        "anyone can see this account funded the gift account"
    ));
    assert!(!has_note(&rev, "two of your own accounts"));
    assert!(!has_note(&rev, "exposes its balance"));

    // 6. Router approval & self-swap from Main do not trigger recipient exposure notes
    let approve_data = approveCall {
        spender: ROUTER_V3,
        amount: U256::from(25_000_000u64),
    }
    .abi_encode();
    let (approve_bytes, _) = unsigned_bytes(TxKind::Call(USDC), U256::ZERO, approve_data);
    let rev = review_tx(
        &approve_bytes,
        ME,
        ReviewPurpose::Swap(SwapStep::Approve),
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(!has_note(&rev, "exposes its balance"));
    assert!(!has_note(&rev, "two of your own accounts"));

    let inner = exactInputSingleCall {
        params: ExactInputSingleParams {
            tokenIn: USDC,
            tokenOut: WETH,
            fee: alloy_primitives::aliases::U24::from(3000u16),
            recipient: ME,
            amountIn: U256::from(25_000_000u64),
            amountOutMinimum: U256::from(8_120_000_000_000_000u64),
            sqrtPriceLimitX96: alloy_primitives::aliases::U160::ZERO,
        },
    }
    .abi_encode();
    let swap_data = multicallCall {
        deadline: U256::from(NOW_MS / 1000 + 600),
        data: vec![Bytes::from(inner)],
    }
    .abi_encode();
    let (swap_bytes, _) = unsigned_bytes(TxKind::Call(ROUTER_V3), U256::ZERO, swap_data);
    let rev = review_tx(
        &swap_bytes,
        ME,
        ReviewPurpose::Swap(SwapStep::Swap),
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(!has_note(&rev, "exposes its balance"));
    assert!(!has_note(&rev, "two of your own accounts"));

    // 7. Unknown contract call warns that all calldata becomes public
    let raw_call =
        hex::decode("deadbeef000000000000000000000000000000000000000000000000000000000000002a")
            .unwrap();
    let (unknown_bytes, _) = unsigned_bytes(TxKind::Call(mystery), U256::ZERO, raw_call);
    let rev = review_tx(
        &unknown_bytes,
        ME,
        ReviewPurpose::InspectCall,
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(has_note(
        &rev,
        "all of its calldata becomes public on chain"
    ));

    // 8. Multi-payee batch links all distinct payees; duplicate payee does not count twice;
    //    paying an own account in a batch also emits own-account linking.
    let mut balances = std::collections::BTreeMap::new();
    balances.insert(Asset::Eth, U256::from(1_000_000_000_000_000_000u128));
    let batch_calls = [
        BatchCall {
            to: PRIYA,
            asset: Asset::Eth,
            amount: U256::from(1_000_000_000_000_000u64),
        },
        BatchCall {
            to: ME,
            asset: Asset::Eth,
            amount: U256::from(1_000_000_000_000_000u64),
        },
    ];
    let batch_data = encode_batch(&batch_calls);
    let (batch_unsigned, batch_digest) =
        unsigned_bytes(TxKind::Call(AGENT), U256::ZERO, batch_data);
    let step = |amt: u64| BatchStep {
        asset: Asset::Eth,
        rule: Rule::Fixed(U256::from(amt)),
    };
    let batch_approval = BatchApproval {
        unsigned: batch_unsigned,
        digest: batch_digest,
        from: AGENT,
        expires_at_ms: NOW_MS + 60_000,
        payments: vec![
            (PRIYA, step(1_000_000_000_000_000)),
            (ME, step(1_000_000_000_000_000)),
        ],
        balances: balances.clone(),
        kind: BatchKind::Payments,
    };
    let rev = review_batch_tx(&batch_approval, &policy, &ctx, None).unwrap();
    assert!(has_note(
        &rev,
        "all 2 recipients are linked to one another and to your agent account"
    ));
    assert!(has_note(
        &rev,
        "sending between two of your own accounts publicly links them"
    ));

    let same_payee_data = encode_batch(&[
        BatchCall {
            to: PRIYA,
            asset: Asset::Eth,
            amount: U256::from(1_000_000_000_000_000u64),
        },
        BatchCall {
            to: PRIYA,
            asset: Asset::Eth,
            amount: U256::from(1_000_000_000_000_000u64),
        },
    ]);
    let (same_unsigned, same_digest) =
        unsigned_bytes(TxKind::Call(AGENT), U256::ZERO, same_payee_data);
    let same_approval = BatchApproval {
        unsigned: same_unsigned,
        digest: same_digest,
        from: AGENT,
        expires_at_ms: NOW_MS + 60_000,
        payments: vec![
            (PRIYA, step(1_000_000_000_000_000)),
            (PRIYA, step(1_000_000_000_000_000)),
        ],
        balances,
        kind: BatchKind::Payments,
    };
    let rev = review_batch_tx(&same_approval, &policy, &ctx, None).unwrap();
    assert!(!has_note(&rev, "linked to one another"));

    // 9. Schedule grant notes first-use publicity (+ own-account link when paying Main)
    let raw: Value = serde_json::from_str(include_str!("../grant_vectors.json")).unwrap();
    let session: Address = raw["session"].as_str().unwrap().parse().unwrap();
    let eth_terms = crate::signing::grant::GrantTerms {
        agent: AGENT,
        session,
        payee: ME,
        asset: Asset::Eth,
        amount: U256::from(1_000_000_000_000_000u64),
        schedule: grant::Schedule::Period {
            duration_s: 604_800,
            start: raw["cases"][0]["terms"]["schedule"]["period"]["start"]
                .as_u64()
                .unwrap(),
            expiry: raw["cases"][0]["terms"]["schedule"]["period"]["expiry"]
                .as_u64()
                .unwrap(),
            max_uses: Some(2),
        },
        nonce: U256::ZERO,
        salt: U256::from(3u8),
    };
    let g = grant::grant(&eth_terms).unwrap();
    let k = grant::kill_switch(AGENT, ME, U256::from(4u8));
    let rev = review_schedule_grants(
        std::slice::from_ref(&g),
        &k,
        &[1_780_100_000_000i64],
        1_000_000_000_000_000u128,
        "weekly",
        &policy,
        &ctx,
        None,
        NOW_MS + 60_000,
    )
    .unwrap();
    assert!(has_note(
        &rev,
        "Missed payments are never paid late automatically"
    ));
    assert!(has_note(
        &rev,
        "Signing this grant sends nothing to the network; its terms become public with the first payment."
    ));
    assert!(has_note(
        &rev,
        "sending between two of your own accounts publicly links them"
    ));
}

/// Every ERC-20 the wallet lists (backend/src/swap/sepolia.json, the one token list) is clear-signed: a swap into or out
/// of it reads its symbol and decimals, and its approve / transfer decode. LINK was missing, so an ETH → LINK swap
/// decoded tokenOut as a bare address and was refused as "does not match expected 'LINK'".
#[test]
fn every_listed_sepolia_token_has_clear_signing_metadata() {
    let registry = Registry::bundled().unwrap();
    let list: Value = serde_json::from_str(include_str!("../../../../../backend/src/swap/sepolia.json")).unwrap();
    let approve = approveCall::SELECTOR;
    for t in list["tokens"].as_array().unwrap() {
        let addr: Address = t["address"].as_str().unwrap().parse().unwrap();
        if addr == Address::ZERO || t["verified"] != Value::Bool(true) {
            continue;
        }
        let symbol = t["symbol"].as_str().unwrap();
        let meta = registry
            .token_meta(addr)
            .unwrap_or_else(|| panic!("{symbol} has no clear-signing metadata"));
        assert_eq!(meta.symbol, symbol);
        assert_eq!(u64::from(meta.decimals), t["decimals"].as_u64().unwrap(), "{symbol} decimals");
        assert!(
            registry.lookup_function(CHAIN_ID, addr, approve).is_some(),
            "{symbol} approve is not clear-signed"
        );
    }
}

#[test]
fn eth_to_link_swap_matches_the_link_the_user_asked_for() {
    const LINK: Address = address!("779877A7B0D9E8603169DdbD7836e478b4624789");
    let ctx = priya_ctx();
    let policy = Policy::default();
    let amount_in = U256::from(1_000_000_000_000_000u64); // 0.001 ETH
    let inner = exactInputSingleCall {
        params: ExactInputSingleParams {
            tokenIn: WETH,
            tokenOut: LINK,
            fee: alloy_primitives::aliases::U24::from(3000u16),
            recipient: ME,
            amountIn: amount_in,
            amountOutMinimum: U256::from(586_952_122_947_938_820u64),
            sqrtPriceLimitX96: alloy_primitives::aliases::U160::ZERO,
        },
    }
    .abi_encode();
    let data = multicallCall {
        deadline: U256::from(NOW_MS / 1000 + 600),
        data: vec![Bytes::from(inner)],
    }
    .abi_encode();
    let (swap_bytes, _) = unsigned_bytes(TxKind::Call(ROUTER_V3), amount_in, data);
    let expected = ReviewExpectation {
        token_out: Some(ExpectedField {
            value: "LINK".into(),
            source: None,
        }),
        recipient: Some(ExpectedField {
            value: ME.to_checksum(None),
            source: Some("your account".into()),
        }),
        ..Default::default()
    };
    let rev = review_tx(
        &swap_bytes,
        ME,
        ReviewPurpose::Swap(SwapStep::Swap),
        &policy,
        &ctx,
        Some(&expected),
        NOW_MS + 60_000,
        NOW_MS,
    )
    .unwrap();
    assert!(rev.signable, "{:?}", rev.block_reasons);
    assert!(rev.you_asked.as_ref().unwrap().all_matched);
    assert!(rev.effects.iter().any(|e| e.asset == "LINK"
        && e.certainty == EffectCertainty::GuaranteedMinimum));
}
