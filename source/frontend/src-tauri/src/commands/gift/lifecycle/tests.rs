// @pipeline gift-links
//! Gift reliability (goal 261202-gift-reliability): G-01 (no gift key reused), G-02 (recovery after a restore), and
//! G-03 to G-06 (statuses that follow the chain), with Node faked (claiming::MockNode).
use std::path::Path;
use std::sync::Arc;

use alloy_consensus::{SignableTransaction, TxEip1559};
use alloy_primitives::{Address, B256, TxKind, U256};
use serde_json::json;
use zeroize::Zeroizing;

use super::super::tests::claiming::{MockNode, node};
use super::super::tests::{ANVIL_0, GIFTS, PHRASE, PIN, addr};
use super::*;
use crate::commands::gift::{Claims, claim, open_claim, record_funded, sync_sent_gifts, take_back};
use crate::commands::signing::{Prepared, sign_gift_send};
use crate::signing::gift::plain_link;
use crate::storage::gifts::{AttemptKind, AttemptState, GiftStatus};

/// Gift accounts 2..=26 of the test phrase, derived once.
fn gift_at(index: u32) -> Address {
    let secret = Secret::Mnemonic(Zeroizing::new(PHRASE.into()));
    crate::signing::sign::gift(&secret, index)
        .unwrap()
        .address()
}

fn pin() -> Zeroizing<String> {
    Zeroizing::new(PIN.to_owned())
}

async fn profile(root: &Path) -> Storage {
    let storage = Storage::new(root.join("profiles"));
    storage
        .create_profile("d".into(), Zeroizing::new("only a test password".into()))
        .await
        .unwrap();
    storage
}

/// A wallet `name` restored from the test phrase into `storage` (restore recovery not run yet).
async fn restore(storage: &Storage, name: &str) {
    crate::commands::wallet::manage(
        storage,
        "wallet.import".into(),
        json!({ "name": name, "passphrase": PIN, "mnemonic": PHRASE }),
    )
    .await
    .unwrap();
}

async fn recovered(root: &Path) -> Storage {
    let storage = profile(root).await;
    restore(&storage, "w").await;
    storage
        .gift_recovery_done("w", addr(ANVIL_0), 0, 0)
        .await
        .unwrap();
    storage
}

fn prepared(to: Address, value: u64) -> Prepared {
    let tx = TxEip1559 {
        chain_id: 11_155_111,
        nonce: 7,
        gas_limit: 21_000,
        max_fee_per_gas: 2_000_000_000,
        max_priority_fee_per_gas: 1_000_000,
        to: TxKind::Call(to),
        value: U256::from(value),
        access_list: Default::default(),
        input: Default::default(),
    };
    let mut unsigned = Vec::new();
    tx.encode_for_signing(&mut unsigned);
    Prepared {
        digest: tx.signature_hash(),
        unsigned,
        from: addr(ANVIL_0),
        expires_at_ms: crate::scheduler::now_ms() as u64 + 60_000,
        paired_swap: None,
    }
}

const GIFT_VALUE: u64 = 5_000_000_000_000_000;

/// Funds the wallet's next gift the way the app does (sign_gift_send, then record_funded). Returns its index.
async fn fund(storage: &Storage, n: &MockNode) -> u32 {
    let to: Address = check_next(n, storage, "w")
        .await
        .unwrap()
        .address
        .parse()
        .unwrap();
    let p = prepared(to, GIFT_VALUE);
    let tx = crate::signing::decode::unsigned_eip1559(&p.unsigned).unwrap();
    let (signed, issued) = sign_gift_send(n, storage, "w", pin(), p, false)
        .await
        .unwrap();
    record_funded(storage, "w", &issued, &signed, addr(ANVIL_0), &tx)
        .await
        .unwrap();
    issued.index
}

async fn status(storage: &Storage, index: u32) -> String {
    storage
        .gifts_list("w")
        .await
        .unwrap()
        .into_iter()
        .find(|g| g.index == index)
        .unwrap()
        .status
}

async fn indices(storage: &Storage, wallet: &str) -> Vec<u32> {
    let mut v: Vec<u32> = storage
        .gifts_list(wallet)
        .await
        .unwrap()
        .iter()
        .map(|g| g.index)
        .collect();
    v.sort_unstable();
    v
}

fn run<F: std::future::Future<Output = ()>>(f: F) {
    tauri::async_runtime::block_on(f);
}

// ---- G-01: never reuse a gift index ------------------------------------------------------------------

#[test]
fn g01_reserved_index_never_reissued_after_crash_sign_failure_or_rejection() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        let n = MockNode::default();
        // A crash right after reserving index 0 (nothing signed): the index is in the ledger, so it is never offered.
        storage
            .gift_reserve("w", 0, addr(GIFTS[0]), 1)
            .await
            .unwrap();
        assert!(
            check_next(&n, &storage, "w")
                .await
                .unwrap_err()
                .to_string()
                .starts_with("gift.recheck")
        );
        assert_eq!(vet_next(&n, &storage, "w", &pin()).await.unwrap().index, 1);
        // Signing fails after the reservation (over the wallet's spending limit): index 1 is burned, not released.
        let over = prepared(addr(GIFTS[1]), 500_000_000_000_000_000);
        assert!(
            sign_gift_send(&n, &storage, "w", pin(), over, false)
                .await
                .is_err()
        );
        assert_eq!(indices(&storage, "w").await, vec![0, 1]);
        assert_eq!(status(&storage, 1).await, "reserved");
        // A funding the chain rejects (another transaction took its nonce): index 2 is spent too.
        let two = fund(&storage, &n).await;
        assert_eq!(two, 2);
        let conflict = MockNode {
            outcome: "conflict",
            ..MockNode::default()
        };
        sync_sent_gifts(&conflict, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, 2).await, "funding_failed");
        // None of 0, 1, 2 is ever offered again.
        let next = check_next(&n, &storage, "w").await.unwrap();
        assert_eq!(next.index, 3);
        assert_eq!(next.address.parse::<Address>().unwrap(), gift_at(3));
    });
}

#[test]
fn g01_parallel_allocations_get_unique_indices() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = Arc::new(recovered(root.path()).await);
        // Two reservations of the same index racing: exactly one wins.
        let mut tasks = Vec::new();
        for i in 0..8u8 {
            let s = storage.clone();
            tasks.push(tauri::async_runtime::spawn(async move {
                s.gift_reserve("w", 0, addr(GIFTS[0]), i64::from(i))
                    .await
                    .is_ok()
            }));
        }
        let mut won = 0;
        for t in tasks {
            won += usize::from(t.await.unwrap());
        }
        assert_eq!(won, 1);
        // Two gifts funded at once from the same prepared candidate: one is signed, the other refused.
        let to: Address = vet_next(&MockNode::default(), &storage, "w", &pin())
            .await
            .unwrap()
            .address
            .parse()
            .unwrap();
        let mut signs = Vec::new();
        for _ in 0..2 {
            let s = storage.clone();
            signs.push(tauri::async_runtime::spawn(async move {
                sign_gift_send(
                    &MockNode::default(),
                    &s,
                    "w",
                    pin(),
                    prepared(to, GIFT_VALUE),
                    false,
                )
                .await
                .map(|(_, issued)| issued.index)
            }));
        }
        let mut issued = Vec::new();
        for t in signs {
            if let Ok(index) = t.await.unwrap() {
                issued.push(index);
            }
        }
        assert_eq!(issued.len(), 1, "one funding per index");
        let all = indices(&storage, "w").await;
        let mut unique = all.clone();
        unique.dedup();
        assert_eq!(all, unique);
    });
}

#[test]
fn g01_candidate_with_chain_history_is_skipped() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        // Gift 0 already holds funds on chain (made elsewhere), gift 1 was swept: both are skipped.
        let n = MockNode {
            per_address: vec![(gift_at(0), 1_000, 0), (gift_at(1), 0, 1)],
            ..MockNode::default()
        };
        assert!(
            check_next(&n, &storage, "w")
                .await
                .unwrap_err()
                .to_string()
                .starts_with("gift.recheck")
        );
        let next = vet_next(&n, &storage, "w", &pin()).await.unwrap();
        assert_eq!(
            (next.index, next.address.parse::<Address>().unwrap()),
            (2, gift_at(2))
        );
        assert_eq!(check_next(&n, &storage, "w").await.unwrap().index, 2);
    });
}

#[test]
fn g01_candidate_check_rpc_error_refuses() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        let offline = MockNode {
            state_error: true,
            ..MockNode::default()
        };
        assert!(check_next(&offline, &storage, "w").await.is_err());
        assert!(
            sign_gift_send(
                &offline,
                &storage,
                "w",
                pin(),
                prepared(addr(GIFTS[0]), GIFT_VALUE),
                false
            )
            .await
            .is_err()
        );
        assert!(
            indices(&storage, "w").await.is_empty(),
            "nothing reserved on an unchecked address"
        );
    });
}

#[test]
fn g01_create_refused_while_recovery_pending() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = profile(root.path()).await;
        restore(&storage, "w").await;
        let n = MockNode::default();
        let err = match sign_gift_send(
            &n,
            &storage,
            "w",
            pin(),
            prepared(addr(GIFTS[0]), GIFT_VALUE),
            false,
        )
        .await
        {
            Ok(_) => panic!("signed while recovery was pending"),
            Err(e) => e.to_string(),
        };
        assert!(err.starts_with("gift.recheck"), "{err}");
        assert!(
            crate::commands::gift::next_gift_address(&n, &storage, "w")
                .await
                .is_err()
        );
        assert!(indices(&storage, "w").await.is_empty());
    });
}

#[test]
fn g01_recovery_rpc_error_writes_nothing() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = profile(root.path()).await;
        restore(&storage, "w").await;
        let n = MockNode {
            per_address: vec![(gift_at(0), 1_000, 0)],
            fail_after: Some(3),
            ..MockNode::default()
        };
        assert!(recover(&n, &storage, "w", pin()).await.is_err());
        assert!(
            indices(&storage, "w").await.is_empty(),
            "gift 0 was seen, but the scan didn't finish"
        );
        assert_eq!(
            storage
                .gift_recovery_high_water("w", addr(ANVIL_0))
                .await
                .unwrap(),
            None
        );
        assert!(
            check_next(&MockNode::default(), &storage, "w")
                .await
                .is_err(),
            "still pending"
        );
    });
}

#[test]
fn g01_restore_with_25_burned_then_funded_never_reuses() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = profile(root.path()).await;
        restore(&storage, "w").await;
        // Before the restore: indices 0..=24 burned (nothing on chain), 25 funded. The new profile has no ledger.
        let n = MockNode {
            per_address: vec![(gift_at(25), 1_000, 0)],
            ..MockNode::default()
        };
        let done = recover(&n, &storage, "w", pin()).await.unwrap();
        // 25 unused in a row is under the scan gap: the scan reaches gift 25 and rebuilds it.
        assert_eq!((done.rebuilt, done.high_water), (1, 25 + 1 + SKIP));
        let next = check_next(&n, &storage, "w").await.unwrap();
        assert!(next.index > 25);
        assert_ne!(next.address.parse::<Address>().unwrap(), gift_at(25));
    });
}

#[test]
fn g01_burned_run_longer_than_the_scan_gap_is_still_never_reused() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = profile(root.path()).await;
        restore(&storage, "w").await;
        // More burned indices in a row than the scan gap: the scan stops before the funded gift (a stated limit for
        // history) ...
        let funded = SCAN_GAP + 5;
        let n = MockNode {
            per_address: vec![(gift_at(funded), 1_000, 0)],
            ..MockNode::default()
        };
        let done = recover(&n, &storage, "w", pin()).await.unwrap();
        assert_eq!((done.rebuilt, done.high_water), (0, SKIP));
        // ... but its index is still never reused: the candidate check skips it on the way.
        for i in SKIP..funded {
            storage.gift_reserve("w", i, gift_at(i), 1).await.unwrap();
        }
        let next = vet_next(&n, &storage, "w", &pin()).await.unwrap();
        assert_eq!(next.index, funded + 1);
    });
}

#[test]
fn g01_same_seed_two_wallet_names_never_collide() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        restore(&storage, "w2").await;
        storage
            .gift_recovery_done("w2", addr(ANVIL_0), 0, 0)
            .await
            .unwrap();
        let n = MockNode::default();
        let first = fund(&storage, &n).await;
        assert_eq!(first, 0);
        // "w2" has the same seed: its record still says gift 0, which "w" now holds.
        assert!(check_next(&n, &storage, "w2").await.is_err());
        let next = vet_next(&n, &storage, "w2", &pin()).await.unwrap();
        assert_eq!(next.index, 1);
        assert_ne!(next.address.parse::<Address>().unwrap(), gift_at(0));
    });
}

// ---- G-02: recovery after a restore --------------------------------------------------------------------

#[test]
fn g02_ledger_lost_rows_rebuilt_funded_or_unknown() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = profile(root.path()).await;
        restore(&storage, "w").await;
        let n = MockNode {
            per_address: vec![(gift_at(0), 7_000, 0), (gift_at(1), 21, 1)],
            ..MockNode::default()
        };
        let done = recover(&n, &storage, "w", pin()).await.unwrap();
        assert_eq!(done.rebuilt, 2);
        assert_eq!(done.high_water, 1 + 1 + SKIP);
        let gifts = storage.gifts_list("w").await.unwrap();
        let zero = gifts.iter().find(|g| g.index == 0).unwrap();
        assert_eq!(
            (
                zero.status.as_str(),
                zero.amount_wei.as_deref(),
                zero.recovered
            ),
            ("funded", Some("7000"), true)
        );
        assert_eq!(zero.protected, None, "unknown, never guessed");
        let one = gifts.iter().find(|g| g.index == 1).unwrap();
        assert_eq!(
            (one.status.as_str(), one.amount_wei.as_deref()),
            ("unknown", None)
        );
        assert_eq!(
            check_next(&n, &storage, "w").await.unwrap().index,
            1 + 1 + SKIP
        );
    });
}

#[test]
fn g02_rebuilt_gift_taken_back() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = profile(root.path()).await;
        restore(&storage, "w").await;
        let on_chain = vec![(gift_at(0), 10_000_000_000_000_000, 0)];
        let scan = MockNode {
            per_address: on_chain.clone(),
            ..MockNode::default()
        };
        recover(&scan, &storage, "w", pin()).await.unwrap();
        // The sweep: Node prepares it from gift 0's balance.
        let chain = MockNode {
            balance: 10_000_000_000_000_000,
            per_address: on_chain,
            ..MockNode::default()
        };
        take_back(&chain, &storage, "w", 0, pin()).await.unwrap();
        {
            let sent = chain.broadcast.lock().unwrap();
            let back = crate::signing::decode::signed_eip1559(&sent[0].1).unwrap();
            assert_eq!(back.sender, gift_at(0));
            assert_eq!(back.tx.to, TxKind::Call(addr(ANVIL_0)));
        }
        let confirmed = MockNode {
            outcome: "confirmed",
            per_address: vec![(gift_at(0), 0, 1)],
            ..MockNode::default()
        };
        sync_sent_gifts(&confirmed, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, 0).await, "taken_back");
    });
}

#[test]
fn g02_recovery_twice_no_duplicates_no_downgrade() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = profile(root.path()).await;
        restore(&storage, "w").await;
        let n = MockNode {
            per_address: vec![(gift_at(0), 7_000, 0), (gift_at(3), 0, 1)],
            ..MockNode::default()
        };
        recover(&n, &storage, "w", pin()).await.unwrap();
        let first = storage.gifts_list("w").await.unwrap();
        assert!(
            storage
                .gift_set_status("w", 0, GiftStatus::TakenBack)
                .await
                .unwrap()
        );
        let again = recover(&n, &storage, "w", pin()).await.unwrap();
        assert_eq!(again.rebuilt, 0);
        let second = storage.gifts_list("w").await.unwrap();
        assert_eq!(second.len(), first.len());
        assert_eq!(
            status(&storage, 0).await,
            "taken_back",
            "never downgraded to funded"
        );
    });
}

// ---- G-03: funding --------------------------------------------------------------------------------------

#[test]
fn g03_rejected_funding_is_funding_failed() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        let n = MockNode::default();
        let index = fund(&storage, &n).await;
        assert_eq!(status(&storage, index).await, "funding_pending");
        // Pending stays pending.
        sync_sent_gifts(&n, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, index).await, "funding_pending");
        // Mined but reverted: failed, and settled for good.
        let reverted = MockNode {
            outcome: "reverted",
            ..MockNode::default()
        };
        sync_sent_gifts(&reverted, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, index).await, "funding_failed");
        let later = MockNode {
            outcome: "confirmed",
            ..MockNode::default()
        };
        sync_sent_gifts(&later, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, index).await, "funding_failed");
    });
}

#[test]
fn g03_not_found_stays_unknown_then_reconciles() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        let index = fund(&storage, &MockNode::default()).await;
        // A broadcast that timed out and the chain doesn't know: unknown, never failed.
        let lost = MockNode {
            outcome: "not-found",
            ..MockNode::default()
        };
        sync_sent_gifts(&lost, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, index).await, "broadcast_unknown");
        // It lands after all.
        let landed = MockNode {
            outcome: "confirmed",
            ..MockNode::default()
        };
        sync_sent_gifts(&landed, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, index).await, "funded");
    });
}

#[test]
fn g03_legacy_ghost_row_is_broadcast_unknown() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        storage
            .gift_insert_upgraded("w", 0, gift_at(0), [0x55; 32])
            .await
            .unwrap();
        // The funding's hash is unknown to the chain (its broadcast was rejected before v18): it stays unknown.
        sync_sent_gifts(&MockNode::default(), &storage, "w")
            .await
            .unwrap();
        assert_eq!(status(&storage, 0).await, "broadcast_unknown");
        // An upgraded row whose funding did land: looked up by hash, then funded.
        storage
            .gift_insert_upgraded("w", 1, gift_at(1), [0x66; 32])
            .await
            .unwrap();
        let found = MockNode {
            outcome: "confirmed",
            facts: Some((addr(ANVIL_0), 3)),
            ..MockNode::default()
        };
        sync_sent_gifts(&found, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, 1).await, "funded");
        let attempt = storage
            .gift_attempts("w", gift_at(1))
            .await
            .unwrap()
            .remove(0);
        assert_eq!(
            (attempt.from, attempt.nonce, attempt.state),
            (Some(addr(ANVIL_0)), Some(3), AttemptState::Confirmed)
        );
    });
}

// ---- G-04: claims --------------------------------------------------------------------------------------

const GIFT_KEY: [u8; 32] = [9u8; 32];

async fn bob(root: &Path) -> (Storage, Address) {
    let storage = profile(root).await;
    let key = [2u8; 32];
    crate::commands::wallet::manage(
        &storage,
        "wallet.import".into(),
        json!({ "name": "bob", "passphrase": PIN, "privateKey": format!("0x{}", hex::encode(key)) }),
    )
    .await
    .unwrap();
    let address = alloy_signer_local::PrivateKeySigner::from_bytes(&key.into())
        .unwrap()
        .address();
    (storage, address)
}

fn gift_key_address() -> Address {
    alloy_signer_local::PrivateKeySigner::from_bytes(&GIFT_KEY.into())
        .unwrap()
        .address()
}

#[test]
fn g04_pending_claim_blocks_retry() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let (storage, to) = bob(root.path()).await;
        let claims = Claims::default();
        let n = node();
        let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
            .unwrap()
            .claim_id;
        claim(&n, &storage, &claims, &id, "bob", to, pin(), 1_000)
            .await
            .unwrap();
        let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
            .unwrap()
            .claim_id;
        let err = claim(&n, &storage, &claims, &id, "bob", to, pin(), 1_000)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("still pending"), "{err}");
        assert_eq!(n.broadcast.lock().unwrap().len(), 1, "no second sweep");
        // An unknown claim with another transaction waiting at its nonce is also not retried.
        let waiting = MockNode {
            outcome: "not-found",
            pending_conflict: true,
            ..node()
        };
        let err = claim(&waiting, &storage, &claims, &id, "bob", to, pin(), 1_000)
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("may still land"), "{err}");
        assert!(waiting.broadcast.lock().unwrap().is_empty());
    });
}

#[test]
fn g04_failed_claim_allows_retry_at_same_nonce() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let (storage, to) = bob(root.path()).await;
        let claims = Claims::default();
        let first = node();
        let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
            .unwrap()
            .claim_id;
        claim(&first, &storage, &claims, &id, "bob", to, pin(), 1_000)
            .await
            .unwrap();
        // The chain lost it (not found, nothing waiting at its nonce): a retry is allowed, at the same nonce.
        let retry = MockNode {
            outcome: "not-found",
            ..node()
        };
        let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
            .unwrap()
            .claim_id;
        claim(&retry, &storage, &claims, &id, "bob", to, pin(), 1_000)
            .await
            .unwrap();
        let nonce = |n: &MockNode| {
            let sent = n.broadcast.lock().unwrap();
            crate::signing::decode::signed_eip1559(&sent[0].1)
                .unwrap()
                .tx
                .nonce
        };
        assert_eq!(
            nonce(&first),
            nonce(&retry),
            "both spend the gift account's one nonce"
        );
        // Same nonce and fees: the identical signed bytes, so the same attempt (sent again), not a second sweep.
        let attempts = storage
            .gift_attempts("bob", gift_key_address())
            .await
            .unwrap();
        assert_eq!(attempts.len(), 1);
        // A reverted claim allows a retry too.
        let reverted = MockNode {
            outcome: "reverted",
            ..node()
        };
        let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
            .unwrap()
            .claim_id;
        claim(&reverted, &storage, &claims, &id, "bob", to, pin(), 1_000)
            .await
            .unwrap();
        assert!(storage.claimed_gifts_list("bob").await.unwrap().is_empty());
    });
}

#[test]
fn g04_claimed_gifts_only_on_confirmed() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let (storage, to) = bob(root.path()).await;
        let claims = Claims::default();
        let id = open_claim(&claims, &plain_link(&GIFT_KEY), 1_000)
            .unwrap()
            .claim_id;
        claim(&node(), &storage, &claims, &id, "bob", to, pin(), 1_000)
            .await
            .unwrap();
        assert!(storage.claimed_gifts_list("bob").await.unwrap().is_empty());
        settle_claims(&node(), &storage, "bob", None).await.unwrap();
        assert!(storage.claimed_gifts_list("bob").await.unwrap().is_empty());
        let confirmed = MockNode {
            outcome: "confirmed",
            ..node()
        };
        settle_claims(&confirmed, &storage, "bob", None)
            .await
            .unwrap();
        settle_claims(&confirmed, &storage, "bob", None)
            .await
            .unwrap();
        let claimed = storage.claimed_gifts_list("bob").await.unwrap();
        assert_eq!(claimed.len(), 1, "recorded once");
        assert_eq!(claimed[0].to_address, to.to_checksum(None));
    });
}

// ---- G-05: take-backs -----------------------------------------------------------------------------------

#[test]
fn g05_unknown_take_back_not_marked_taken_back() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        let index = fund(&storage, &MockNode::default()).await;
        sync_sent_gifts(
            &MockNode {
                outcome: "confirmed",
                ..MockNode::default()
            },
            &storage,
            "w",
        )
        .await
        .unwrap();
        assert_eq!(status(&storage, index).await, "funded");
        // The take-back's broadcast times out: not taken back, the attempt is unknown.
        let timeout = MockNode {
            broadcast_error: true,
            ..node()
        };
        assert!(
            take_back(&timeout, &storage, "w", index, pin())
                .await
                .is_err()
        );
        let attempts = storage.gift_attempts("w", gift_at(index)).await.unwrap();
        let tb = attempts
            .iter()
            .find(|a| a.kind == AttemptKind::TakeBack)
            .unwrap();
        assert_eq!(tb.state, AttemptState::Unknown);
        let lost = MockNode {
            outcome: "not-found",
            ..node()
        };
        sync_sent_gifts(&lost, &storage, "w").await.unwrap();
        assert_ne!(status(&storage, index).await, "taken_back");
    });
}

#[test]
fn g05_conflict_on_sender_side_is_claimed() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        let index = fund(&storage, &MockNode::default()).await;
        sync_sent_gifts(
            &MockNode {
                outcome: "confirmed",
                ..MockNode::default()
            },
            &storage,
            "w",
        )
        .await
        .unwrap();
        take_back(&node(), &storage, "w", index, pin())
            .await
            .unwrap();
        // The recipient's claim landed at the gift account's nonce first: ours conflicts, the gift is claimed.
        let lost_race = MockNode {
            outcome: "conflict",
            per_address: vec![(gift_at(index), 0, 1)],
            ..MockNode::default()
        };
        sync_sent_gifts(&lost_race, &storage, "w").await.unwrap();
        assert_eq!(status(&storage, index).await, "claimed");
    });
}

// ---- G-06: one outcome, from the chain ----------------------------------------------------------------------

fn attempt(kind: AttemptKind, state: AttemptState) -> crate::storage::gifts::Attempt {
    crate::storage::gifts::Attempt {
        kind,
        tx_hash: [1; 32],
        from: None,
        nonce: None,
        to: None,
        amount_wei: None,
        protected: None,
        state,
    }
}

#[test]
fn g06_never_both_outcomes() {
    let swept = ChainState {
        balance: U256::ZERO,
        nonce: 1,
    };
    // Our confirmed take-back decides, whatever else happened.
    let ours = [
        attempt(AttemptKind::Fund, AttemptState::Confirmed),
        attempt(AttemptKind::TakeBack, AttemptState::Confirmed),
    ];
    assert_eq!(
        sent_status(&ours, &swept, false),
        Some(GiftStatus::TakenBack)
    );
    // Ours lost (conflict): claimed. Ours still pending: nothing decided yet, even with the account swept.
    let lost = [attempt(AttemptKind::TakeBack, AttemptState::Failed)];
    assert_eq!(sent_status(&lost, &swept, false), Some(GiftStatus::Claimed));
    let waiting = [attempt(AttemptKind::TakeBack, AttemptState::Pending)];
    assert_eq!(sent_status(&waiting, &swept, false), None);
    // A settled outcome can't be replaced by the other one.
    for (a, b) in [
        (GiftStatus::TakenBack, GiftStatus::Claimed),
        (GiftStatus::Claimed, GiftStatus::TakenBack),
    ] {
        assert!(!b.may_follow(a), "{a:?} then {b:?}");
    }
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        storage.gift_reserve("w", 0, gift_at(0), 1).await.unwrap();
        assert!(
            storage
                .gift_set_status("w", 0, GiftStatus::TakenBack)
                .await
                .unwrap()
        );
        assert!(
            !storage
                .gift_set_status("w", 0, GiftStatus::Claimed)
                .await
                .unwrap()
        );
        assert_eq!(status(&storage, 0).await, "taken_back");
    });
}

#[test]
fn g06_reconcile_is_idempotent() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        let index = fund(&storage, &MockNode::default()).await;
        let confirmed = MockNode {
            outcome: "confirmed",
            ..MockNode::default()
        };
        sync_sent_gifts(&confirmed, &storage, "w").await.unwrap();
        take_back(&node(), &storage, "w", index, pin())
            .await
            .unwrap();
        let landed = MockNode {
            outcome: "confirmed",
            per_address: vec![(gift_at(index), 0, 1)],
            ..MockNode::default()
        };
        for _ in 0..3 {
            sync_sent_gifts(&landed, &storage, "w").await.unwrap();
        }
        assert_eq!(status(&storage, index).await, "taken_back");
        assert_eq!(
            storage
                .gift_attempts("w", gift_at(index))
                .await
                .unwrap()
                .len(),
            2,
            "fund + one take-back"
        );
        assert_eq!(storage.gifts_list("w").await.unwrap().len(), 1);
    });
}

#[test]
fn g06_confirmed_never_downgraded() {
    run(async {
        let root = tempfile::tempdir().unwrap();
        let storage = recovered(root.path()).await;
        let index = fund(&storage, &MockNode::default()).await;
        sync_sent_gifts(
            &MockNode {
                outcome: "confirmed",
                ..MockNode::default()
            },
            &storage,
            "w",
        )
        .await
        .unwrap();
        // The chain later answers "not found" (an RPC that lost it): the confirmed funding stays confirmed.
        sync_sent_gifts(
            &MockNode {
                outcome: "not-found",
                ..MockNode::default()
            },
            &storage,
            "w",
        )
        .await
        .unwrap();
        let fund_attempt = storage
            .gift_attempts("w", gift_at(index))
            .await
            .unwrap()
            .remove(0);
        assert_eq!(fund_attempt.state, AttemptState::Confirmed);
        assert_eq!(status(&storage, index).await, "funded");
        let hash = B256::from(fund_attempt.tx_hash);
        assert!(
            !storage
                .gift_attempt_update(hash.0, AttemptState::Unknown, None, 9)
                .await
                .unwrap()
        );
    });
}
