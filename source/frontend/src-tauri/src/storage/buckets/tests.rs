use super::*;
use crate::storage::notifications::{TxContext, TxKind};
use crate::storage::transactions::{Inclusion, TrackedTransaction};
use zeroize::Zeroizing;

const SEPOLIA: &str = "eip155:11155111";
const MAINNET: &str = "eip155:1";
const ACCOUNT: [u8; 20] = [0xaa; 20];
const OTHER: [u8; 20] = [0xbb; 20];
const TO: [u8; 20] = [0xcc; 20];

fn hash(n: u8) -> [u8; 32] {
    [n; 32]
}

async fn unlocked() -> (tempfile::TempDir, Storage) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::new(dir.path().join("profiles"));
    storage
        .create_profile(
            "alice".into(),
            Zeroizing::new("test-only long password".into()),
        )
        .await
        .unwrap();
    (dir, storage)
}

/// A tracked send of `amount` ETH from `account`, signed at `at` ms. `state`: None = pending,
/// Some(1) = confirmed, Some(0) = reverted.
async fn send(
    storage: &Storage,
    chain: &str,
    n: u8,
    account: [u8; 20],
    amount: Option<&str>,
    at: i64,
    state: Option<u8>,
) {
    storage
        .track_transaction(chain, hash(n), account, "1")
        .await
        .unwrap();
    if let Some(amount) = amount {
        let ctx = TxContext {
            chain_id: chain.into(),
            tx_hash: hash(n),
            kind: TxKind::Send,
            account,
            recipient: Some(TO),
            nonce: "1".into(),
            amount: Some(amount.into()),
            asset: Some("ETH".into()),
            resource_id: None,
        };
        storage.upsert_tx_context(&ctx, at).await.unwrap();
    }
    if let Some(r) = state {
        let inc = Inclusion {
            block_number: 7,
            block_hash: [9; 32],
            receipt_status: r,
        };
        assert!(
            storage
                .update_tracked_transaction(chain, hash(n), "included", Some(inc))
                .await
                .unwrap()
        );
    }
    let mut guard = storage.session.lock().await;
    let db = &mut guard.as_mut().unwrap().db;
    sqlx::query("UPDATE tracked_transactions SET created_at = ?, updated_at = ? WHERE chain_id = ? AND tx_hash = ?")
        .bind(at)
        .bind(at)
        .bind(chain)
        .bind(&hash(n)[..])
        .execute(&mut *db)
        .await
        .unwrap();
}

async fn set_status(storage: &Storage, n: u8, status: &str) {
    assert!(
        storage
            .update_tracked_transaction(SEPOLIA, hash(n), status, None)
            .await
            .unwrap()
    );
}

/// The tracked transactions without their bucket label: a bucket is only a label and never changes the transaction.
async fn tracked(storage: &Storage) -> Vec<TrackedTransaction> {
    storage
        .list_tracked_transactions(SEPOLIA, ACCOUNT)
        .await
        .unwrap()
        .into_iter()
        .map(|t| TrackedTransaction {
            bucket_id: None,
            ..t
        })
        .collect()
}

#[test]
fn amounts_are_exact_wei_and_shares_round_to_basis_points() {
    assert_eq!(eth_to_wei("0.0015"), Some(1_500_000_000_000_000));
    assert_eq!(eth_to_wei("2"), Some(2 * WEI_PER_ETH));
    assert_eq!(eth_to_wei("0.000000000000000001"), Some(1));
    for bad in [
        "",
        ".5",
        "1.",
        "1.2.3",
        "-1",
        "1e3",
        "0.0000000000000000001",
        "１",
    ] {
        assert_eq!(eth_to_wei(bad), None, "{bad}");
    }
    assert_eq!(wei_to_eth(1_500_000_000_000_000), "0.0015");
    assert_eq!(wei_to_eth(3 * WEI_PER_ETH), "3");
    assert_eq!(wei_to_eth(0), "0");
    assert_eq!(share_bp(1, 3), 3333);
    assert_eq!(share_bp(2, 3), 6667);
    assert_eq!(share_bp(5, 5), 10_000);
    assert_eq!(share_bp(1, 0), 0);
    assert_eq!(share_bp(u128::MAX / 2, u128::MAX), 5000);
    assert_eq!(outcome("included", Some(1)), "confirmed");
    assert_eq!(outcome("finalized", Some(1)), "confirmed");
    assert_eq!(outcome("included", Some(0)), "reverted");
    assert_eq!(outcome("replaced", None), "replaced");
    assert_eq!(outcome("dropped", None), "dropped");
    assert_eq!(outcome("pending", None), "pending");
    assert_eq!(outcome("unknown", None), "unknown");
}

#[test]
fn names_ranges_and_pages_are_checked() {
    assert_eq!(
        clean_name("  Gaming ").unwrap(),
        ("Gaming".into(), "gaming".into())
    );
    for bad in ["", "   ", "a\nb", &"x".repeat(41)] {
        assert!(matches!(clean_name(bad), Err(BucketError::Name)), "{bad:?}");
    }
    assert!(clean_name(&"é".repeat(40)).is_ok());
    assert!(
        valid_icon("gamepad_2") && !valid_icon("Game") && !valid_icon("") && !valid_icon("a-b")
    );
    assert!(DateRange::new(Some(10.0), Some(10.0)).is_ok());
    assert_eq!(DateRange::new(None, None).unwrap(), DateRange::ALL);
    for (from, to) in [
        (Some(11.0), Some(10.0)),
        (Some(-1.0), None),
        (Some(1.5), None),
        (None, Some(f64::NAN)),
        (Some(1e300), None),
    ] {
        assert!(
            matches!(DateRange::new(from, to), Err(BucketError::Range)),
            "{from:?} {to:?}"
        );
    }
    assert!(Page::new(1, 0).is_ok() && Page::new(200, 1_000_000).is_ok());
    assert!(matches!(Page::new(0, 0), Err(BucketError::Page)));
    assert!(matches!(Page::new(201, 0), Err(BucketError::Page)));
    assert!(matches!(Page::new(10, 1_000_001), Err(BucketError::Page)));
}

#[test]
fn locked_storage_refuses_every_bucket_operation() {
    tauri::async_runtime::block_on(async {
        let dir = tempfile::tempdir().unwrap();
        let storage = Storage::new(dir.path().join("profiles"));
        assert!(matches!(
            storage.list_buckets(false).await,
            Err(StorageError::Locked)
        ));
        assert!(matches!(
            storage
                .assign_transaction_bucket(SEPOLIA, hash(1), "food", 1)
                .await,
            Err(BucketError::Storage(StorageError::Locked))
        ));
        assert!(matches!(
            storage
                .get_bucket_spending_summary(SEPOLIA, ACCOUNT, DateRange::ALL)
                .await,
            Err(StorageError::Locked)
        ));
    });
}

#[test]
fn a_new_profile_has_the_eight_defaults_once_and_they_cannot_change() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        let names: Vec<String> = storage
            .list_buckets(true)
            .await
            .unwrap()
            .into_iter()
            .map(|b| b.name)
            .collect();
        assert_eq!(
            names,
            [
                "Food",
                "Clothes",
                "Education",
                "Travel",
                "Shopping",
                "Entertainment",
                "Bills & Utilities",
                "Others"
            ]
        );
        assert!(matches!(
            storage.rename_bucket("food", "Meals", 5).await,
            Err(BucketError::Default)
        ));
        assert!(matches!(
            storage.archive_bucket("others", 5).await,
            Err(BucketError::Default)
        ));

        let mut guard = storage.session.lock().await;
        let db = &mut guard.as_mut().unwrap().db;
        // Re-running the seed inserts nothing (INSERT OR IGNORE on the fixed ids).
        let schema = include_str!("../../../schema/013_spending_buckets.sql");
        let start = schema.find("INSERT OR IGNORE").unwrap();
        let seed = &schema[start..start + schema[start..].find(';').unwrap()];
        sqlx::raw_sql(seed).execute(&mut *db).await.unwrap();
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM spending_buckets")
            .fetch_one(&mut *db)
            .await
            .unwrap();
        assert_eq!(count, 8);
        // The database itself refuses to change or delete a default, whatever the caller.
        for sql in [
            "UPDATE spending_buckets SET name = 'Meals', name_key = 'meals' WHERE id = 'food'",
            "UPDATE spending_buckets SET archived_at = 1 WHERE id = 'food'",
            "UPDATE spending_buckets SET is_default = 0 WHERE id = 'food'",
            "DELETE FROM spending_buckets WHERE id = 'food'",
        ] {
            assert!(sqlx::query(sql).execute(&mut *db).await.is_err(), "{sql}");
        }
    });
}

#[test]
fn custom_buckets_are_created_renamed_and_archived_without_duplicate_active_names() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        let gaming = storage
            .create_bucket("  Gaming ", "gamepad", 10)
            .await
            .unwrap();
        assert!(gaming.id.starts_with("c_") && !gaming.is_default && !gaming.archived);
        assert_eq!((gaming.name.as_str(), gaming.sort_order), ("Gaming", 9));
        for dup in ["gaming", "GAMING", "Food", "bills & utilities"] {
            assert!(
                matches!(
                    storage.create_bucket(dup, "x", 11).await,
                    Err(BucketError::Duplicate)
                ),
                "{dup}"
            );
        }
        assert!(matches!(
            storage.create_bucket("Ok", "Bad-Icon", 11).await,
            Err(BucketError::Icon)
        ));

        let medical = storage.create_bucket("Medical", "pill", 12).await.unwrap();
        assert!(matches!(
            storage.rename_bucket(&medical.id, "gaming", 13).await,
            Err(BucketError::Duplicate)
        ));
        let renamed = storage
            .rename_bucket(&medical.id, "Health", 13)
            .await
            .unwrap();
        assert_eq!(
            (renamed.name.as_str(), renamed.updated_at),
            ("Health", 13.0)
        );
        // Renaming to its own name in another case is allowed.
        storage
            .rename_bucket(&medical.id, "HEALTH", 14)
            .await
            .unwrap();

        let archived = storage.archive_bucket(&gaming.id, 20).await.unwrap();
        assert!(archived.archived);
        assert_eq!(
            storage.archive_bucket(&gaming.id, 30).await.unwrap(),
            archived,
            "archiving again changes nothing"
        );
        assert!(matches!(
            storage.rename_bucket(&gaming.id, "Games", 21).await,
            Err(BucketError::Archived)
        ));
        assert!(
            !storage
                .list_buckets(false)
                .await
                .unwrap()
                .iter()
                .any(|b| b.id == gaming.id)
        );
        assert!(
            storage
                .list_buckets(true)
                .await
                .unwrap()
                .iter()
                .any(|b| b.id == gaming.id)
        );
        // Its name is free again for a new active bucket.
        storage
            .create_bucket("Gaming", "gamepad", 22)
            .await
            .unwrap();
        assert!(matches!(
            storage.rename_bucket("c_0000", "X", 1).await,
            Err(BucketError::NotFound)
        ));
        assert!(matches!(
            storage.archive_bucket("../food", 1).await,
            Err(BucketError::NotFound)
        ));
    });
}

#[test]
fn transactions_are_assigned_reassigned_and_removed_only_when_tracked() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        assert!(matches!(
            storage
                .assign_transaction_bucket(SEPOLIA, hash(1), "food", 1)
                .await,
            Err(BucketError::Untracked)
        ));
        send(&storage, SEPOLIA, 1, ACCOUNT, Some("0.1"), 100, None).await;
        let before = tracked(&storage).await;
        assert!(matches!(
            storage
                .reassign_transaction_bucket(SEPOLIA, hash(1), "travel", 2)
                .await,
            Err(BucketError::NotAssigned)
        ));
        assert!(matches!(
            storage
                .assign_transaction_bucket(SEPOLIA, hash(1), "nope", 2)
                .await,
            Err(BucketError::NotFound)
        ));
        // The same hash on another chain is another transaction, and untracked.
        assert!(matches!(
            storage
                .assign_transaction_bucket(MAINNET, hash(1), "food", 2)
                .await,
            Err(BucketError::Untracked)
        ));

        storage
            .assign_transaction_bucket(SEPOLIA, hash(1), "food", 2)
            .await
            .unwrap();
        storage
            .assign_transaction_bucket(SEPOLIA, hash(1), "food", 3)
            .await
            .unwrap(); // idempotent
        assert_eq!(
            storage
                .get_transaction_bucket(SEPOLIA, hash(1))
                .await
                .unwrap()
                .as_deref(),
            Some("food")
        );
        storage
            .reassign_transaction_bucket(SEPOLIA, hash(1), "travel", 4)
            .await
            .unwrap();
        assert_eq!(
            storage
                .get_transaction_bucket(SEPOLIA, hash(1))
                .await
                .unwrap()
                .as_deref(),
            Some("travel")
        );
        {
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            let rows: i64 = sqlx::query_scalar("SELECT count(*) FROM transaction_buckets")
                .fetch_one(&mut *db)
                .await
                .unwrap();
            assert_eq!(rows, 1, "one bucket per transaction");
            // Foreign keys hold even for a caller that skips the checks above.
            assert!(sqlx::query("INSERT INTO transaction_buckets VALUES ('eip155:11155111', zeroblob(32), 'food', 1)")
                .execute(&mut *db).await.is_err());
            assert!(
                sqlx::query("UPDATE transaction_buckets SET bucket_id = 'missing'")
                    .execute(&mut *db)
                    .await
                    .is_err()
            );
        }
        // A bucket never changes the transaction it labels.
        assert_eq!(tracked(&storage).await, before);
        // The list itself carries the label, for the agent's spending summary.
        let labelled = storage
            .list_tracked_transactions(SEPOLIA, ACCOUNT)
            .await
            .unwrap();
        assert!(labelled.iter().any(|t| t.bucket_id.is_some()));

        let custom = storage.create_bucket("Gifts", "gift", 5).await.unwrap();
        storage.archive_bucket(&custom.id, 6).await.unwrap();
        assert!(matches!(
            storage
                .assign_transaction_bucket(SEPOLIA, hash(1), &custom.id, 7)
                .await,
            Err(BucketError::Archived)
        ));
        assert!(
            storage
                .remove_transaction_bucket(SEPOLIA, hash(1))
                .await
                .unwrap()
        );
        assert!(
            !storage
                .remove_transaction_bucket(SEPOLIA, hash(1))
                .await
                .unwrap()
        );
        assert_eq!(
            storage
                .get_transaction_bucket(SEPOLIA, hash(1))
                .await
                .unwrap(),
            None
        );
        assert_eq!(tracked(&storage).await, before);
    });
}

#[test]
fn archiving_keeps_history_and_spending_of_its_transactions() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        let gaming = storage.create_bucket("Gaming", "gamepad", 1).await.unwrap();
        send(&storage, SEPOLIA, 1, ACCOUNT, Some("0.25"), 100, Some(1)).await;
        storage
            .assign_transaction_bucket(SEPOLIA, hash(1), &gaming.id, 2)
            .await
            .unwrap();
        storage.archive_bucket(&gaming.id, 3).await.unwrap();

        assert_eq!(
            storage
                .get_transaction_bucket(SEPOLIA, hash(1))
                .await
                .unwrap(),
            Some(gaming.id.clone())
        );
        let page = Page::new(10, 0).unwrap();
        let history = storage
            .list_bucket_transactions(SEPOLIA, ACCOUNT, &gaming.id, DateRange::ALL, page)
            .await
            .unwrap();
        assert_eq!(history.len(), 1);
        let cats = storage
            .get_bucket_spending_by_category(SEPOLIA, ACCOUNT, DateRange::ALL)
            .await
            .unwrap();
        assert_eq!(cats.len(), 1);
        assert!(cats[0].archived);
        assert_eq!(cats[0].total, "0.25");
        let summary = storage
            .get_bucket_spending_summary(SEPOLIA, ACCOUNT, DateRange::ALL)
            .await
            .unwrap();
        assert_eq!(
            summary.active_buckets, 8,
            "the archived bucket isn't active"
        );
    });
}

#[test]
fn only_confirmed_successful_sends_with_a_rust_recorded_amount_are_spending() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        // 1, 2: confirmed food. 3: confirmed travel. 4: reverted. 5: pending. 6: dropped. 7: replaced.
        // 8: confirmed with no amount recorded. 9: confirmed but uncategorised. 10: another account.
        send(&storage, SEPOLIA, 1, ACCOUNT, Some("0.1"), 100, Some(1)).await;
        send(&storage, SEPOLIA, 2, ACCOUNT, Some("0.2"), 200, Some(1)).await;
        send(&storage, SEPOLIA, 3, ACCOUNT, Some("0.1"), 300, Some(1)).await;
        send(&storage, SEPOLIA, 4, ACCOUNT, Some("5"), 400, Some(0)).await;
        send(&storage, SEPOLIA, 5, ACCOUNT, Some("5"), 500, None).await;
        send(&storage, SEPOLIA, 6, ACCOUNT, Some("5"), 600, None).await;
        set_status(&storage, 6, "dropped").await;
        send(&storage, SEPOLIA, 7, ACCOUNT, Some("5"), 700, None).await;
        set_status(&storage, 7, "replaced").await;
        send(&storage, SEPOLIA, 8, ACCOUNT, None, 800, Some(1)).await;
        send(&storage, SEPOLIA, 9, ACCOUNT, Some("9"), 900, Some(1)).await;
        send(&storage, SEPOLIA, 10, OTHER, Some("9"), 1000, Some(1)).await;
        for (n, bucket) in [
            (1, "food"),
            (2, "food"),
            (3, "travel"),
            (4, "food"),
            (5, "food"),
            (6, "food"),
            (7, "food"),
            (8, "shopping"),
            (10, "food"),
        ] {
            storage
                .assign_transaction_bucket(SEPOLIA, hash(n), bucket, 1)
                .await
                .unwrap();
        }

        let summary = storage
            .get_bucket_spending_summary(SEPOLIA, ACCOUNT, DateRange::ALL)
            .await
            .unwrap();
        assert_eq!(summary.totals.len(), 1);
        assert_eq!(summary.totals[0].token, "ETH");
        assert_eq!(summary.totals[0].total, "0.4");
        assert_eq!(summary.totals[0].total_wei, "400000000000000000");
        assert_eq!(summary.totals[0].transaction_count, 3);
        assert_eq!(
            (
                summary.successful_transactions,
                summary.unknown_amount_transactions
            ),
            (4, 1)
        );
        assert_eq!((summary.from_ms, summary.to_ms), (None, None));

        let cats = storage
            .get_bucket_spending_by_category(SEPOLIA, ACCOUNT, DateRange::ALL)
            .await
            .unwrap();
        let ranked: Vec<(&str, &str, u32)> = cats
            .iter()
            .map(|c| (c.bucket_id.as_str(), c.total.as_str(), c.transaction_count))
            .collect();
        assert_eq!(
            ranked,
            [("food", "0.3", 2), ("travel", "0.1", 1)],
            "highest first; shopping has no known amount"
        );

        let pie = storage
            .get_bucket_spending_distribution(SEPOLIA, ACCOUNT, DateRange::ALL)
            .await
            .unwrap();
        let shares: Vec<(&str, u32, f64)> = pie
            .iter()
            .map(|s| (s.bucket_id.as_str(), s.percentage_bp, s.percentage))
            .collect();
        assert_eq!(shares, [("food", 7500, 75.0), ("travel", 2500, 25.0)]);

        // History shows every status, each marked; only confirmed ones count.
        let food = storage
            .list_bucket_transactions(
                SEPOLIA,
                ACCOUNT,
                "food",
                DateRange::ALL,
                Page::new(50, 0).unwrap(),
            )
            .await
            .unwrap();
        let rows: Vec<(&str, bool)> = food
            .iter()
            .map(|t| (t.outcome.as_str(), t.counts_as_spending))
            .collect();
        assert_eq!(
            rows,
            [
                ("replaced", false),
                ("dropped", false),
                ("pending", false),
                ("reverted", false),
                ("confirmed", true),
                ("confirmed", true)
            ],
            "newest first"
        );
        let first = food.last().unwrap();
        assert_eq!(
            first.recipient.as_deref(),
            Some(format!("0x{}", "cc".repeat(20)).as_str())
        );
        assert_eq!(
            (
                first.amount.as_deref(),
                first.amount_wei.as_deref(),
                first.token.as_deref()
            ),
            (Some("0.1"), Some("100000000000000000"), Some("ETH"))
        );
        assert_eq!(
            (first.network.as_str(), first.status.as_str()),
            ("Sepolia", "included")
        );
        let shopping = storage
            .list_bucket_transactions(
                SEPOLIA,
                ACCOUNT,
                "shopping",
                DateRange::ALL,
                Page::new(50, 0).unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            (
                shopping[0].amount.clone(),
                shopping[0].token.clone(),
                shopping[0].counts_as_spending
            ),
            (None, None, true)
        );

        // The other account sees only its own.
        let other = storage
            .get_bucket_spending_summary(SEPOLIA, OTHER, DateRange::ALL)
            .await
            .unwrap();
        assert_eq!(other.totals[0].total, "9");
        // Another chain sees nothing.
        let none = storage
            .get_bucket_spending_summary(MAINNET, ACCOUNT, DateRange::ALL)
            .await
            .unwrap();
        assert!(none.totals.is_empty() && none.successful_transactions == 0);
        assert!(
            storage
                .get_bucket_spending_distribution(MAINNET, ACCOUNT, DateRange::ALL)
                .await
                .unwrap()
                .is_empty()
        );

        // Status changes move a transaction in or out of the totals; its bucket stays.
        set_status(&storage, 1, "replaced").await;
        let cats = storage
            .get_bucket_spending_by_category(SEPOLIA, ACCOUNT, DateRange::ALL)
            .await
            .unwrap();
        assert_eq!(
            (cats[0].bucket_id.as_str(), cats[0].total.as_str()),
            ("food", "0.2")
        );
        assert_eq!(
            storage
                .get_transaction_bucket(SEPOLIA, hash(1))
                .await
                .unwrap()
                .as_deref(),
            Some("food")
        );
    });
}

#[test]
fn spending_is_never_summed_across_tokens() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        send(&storage, SEPOLIA, 1, ACCOUNT, Some("1"), 100, Some(1)).await;
        send(&storage, SEPOLIA, 2, ACCOUNT, Some("1"), 200, Some(1)).await;
        {
            // A context row in another asset (not something PAWS writes for sends today).
            let mut guard = storage.session.lock().await;
            let db = &mut guard.as_mut().unwrap().db;
            sqlx::query("UPDATE notification_tx_context SET asset = 'USDC' WHERE tx_hash = ?")
                .bind(&hash(2)[..])
                .execute(&mut *db)
                .await
                .unwrap();
        }
        for n in [1, 2] {
            storage
                .assign_transaction_bucket(SEPOLIA, hash(n), "food", 1)
                .await
                .unwrap();
        }
        let summary = storage
            .get_bucket_spending_summary(SEPOLIA, ACCOUNT, DateRange::ALL)
            .await
            .unwrap();
        assert_eq!(summary.totals.len(), 1);
        assert_eq!(
            (
                summary.totals[0].token.as_str(),
                summary.totals[0].total.as_str()
            ),
            ("ETH", "1")
        );
        assert_eq!(
            summary.unknown_amount_transactions, 1,
            "a non-ETH amount isn't read as ETH"
        );
    });
}

#[test]
fn date_ranges_and_pages_select_the_right_rows() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        for n in 1..=5u8 {
            send(
                &storage,
                SEPOLIA,
                n,
                ACCOUNT,
                Some("1"),
                i64::from(n) * 1000,
                Some(1),
            )
            .await;
            storage
                .assign_transaction_bucket(SEPOLIA, hash(n), "food", 1)
                .await
                .unwrap();
        }
        let range = DateRange::new(Some(2000.0), Some(4000.0)).unwrap();
        let summary = storage
            .get_bucket_spending_summary(SEPOLIA, ACCOUNT, range)
            .await
            .unwrap();
        assert_eq!(
            (
                summary.totals[0].total.as_str(),
                summary.from_ms,
                summary.to_ms
            ),
            ("3", Some(2000.0), Some(4000.0))
        );
        assert_eq!(
            storage
                .get_bucket_transaction_count(SEPOLIA, ACCOUNT, "food", range)
                .await
                .unwrap(),
            3
        );
        assert_eq!(
            storage
                .get_bucket_transaction_count(SEPOLIA, ACCOUNT, "food", DateRange::ALL)
                .await
                .unwrap(),
            5
        );
        assert!(matches!(
            storage
                .get_bucket_transaction_count(SEPOLIA, ACCOUNT, "nope", range)
                .await,
            Err(BucketError::NotFound)
        ));

        let page = |limit, offset| Page::new(limit, offset).unwrap();
        let times = |rows: Vec<BucketTransaction>| {
            rows.into_iter()
                .map(|r| r.created_at as i64)
                .collect::<Vec<_>>()
        };
        let p1 = storage
            .list_bucket_transactions(SEPOLIA, ACCOUNT, "food", DateRange::ALL, page(2, 0))
            .await
            .unwrap();
        let p2 = storage
            .list_bucket_transactions(SEPOLIA, ACCOUNT, "food", DateRange::ALL, page(2, 2))
            .await
            .unwrap();
        let p3 = storage
            .list_bucket_transactions(SEPOLIA, ACCOUNT, "food", DateRange::ALL, page(2, 4))
            .await
            .unwrap();
        assert_eq!(
            (times(p1), times(p2), times(p3)),
            (vec![5000, 4000], vec![3000, 2000], vec![1000])
        );
        let in_range = storage
            .list_bucket_transactions(SEPOLIA, ACCOUNT, "food", range, page(10, 0))
            .await
            .unwrap();
        assert_eq!(times(in_range), [4000, 3000, 2000]);
    });
}

#[test]
fn another_profile_sees_none_of_this_profiles_buckets_or_assignments() {
    tauri::async_runtime::block_on(async {
        let (_dir, storage) = unlocked().await;
        send(&storage, SEPOLIA, 1, ACCOUNT, Some("1"), 100, Some(1)).await;
        let mine = storage
            .create_bucket("Private label", "tag", 1)
            .await
            .unwrap();
        storage
            .assign_transaction_bucket(SEPOLIA, hash(1), &mine.id, 2)
            .await
            .unwrap();
        storage.lock().await.unwrap();

        storage
            .create_profile(
                "bob".into(),
                Zeroizing::new("test-only other password".into()),
            )
            .await
            .unwrap();
        assert_eq!(storage.list_buckets(true).await.unwrap().len(), 8);
        assert_eq!(
            storage
                .get_transaction_bucket(SEPOLIA, hash(1))
                .await
                .unwrap(),
            None
        );
        assert!(matches!(
            storage
                .assign_transaction_bucket(SEPOLIA, hash(1), "food", 3)
                .await,
            Err(BucketError::Untracked)
        ));
        assert!(
            storage
                .get_bucket_spending_summary(SEPOLIA, ACCOUNT, DateRange::ALL)
                .await
                .unwrap()
                .totals
                .is_empty()
        );
    });
}
