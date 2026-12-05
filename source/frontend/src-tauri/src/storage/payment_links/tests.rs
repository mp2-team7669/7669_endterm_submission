//! Requests, derived status, payer-side replay states and the link queue, on a real (temporary)
//! SQLCipher profile. Incoming transfers are written as the notification monitor writes them.
use zeroize::Zeroizing;

use super::*;

const PASSWORD: &str = "test-only long password";
const NOW: u64 = 1_764_500_000;
const MILLI: u128 = 1_000_000_000_000_000; // 0.001 ETH

async fn unlocked() -> (tempfile::TempDir, Storage) {
    let dir = tempfile::tempdir().unwrap();
    let storage = Storage::new(dir.path().join("profiles"));
    storage
        .create_profile("alice".into(), Zeroizing::new(PASSWORD.into()))
        .await
        .unwrap();
    (dir, storage)
}

fn addr(n: u8) -> Address {
    Address::from([n; 20])
}

fn request(n: u8, milli: u128) -> FieldsV2 {
    FieldsV2 {
        request_id: [n; 16],
        requester: addr(1),
        receiving: addr(100 + n),
        amount_wei: U256::from(milli * MILLI),
        created_at: NOW,
        expires_at: NOW + 86_400,
        payer: None,
    }
}

/// A transfer as the monitor records it: `status` included / confirmed / reorged.
async fn incoming(s: &Storage, to: Address, from: u8, wei: u128, tx: u8, status: &str) {
    let mut guard = s.session.lock().await;
    let session = guard.as_mut().unwrap();
    sqlx::query(
        "INSERT INTO incoming_transfers (chain_id, tx_hash, log_index, recipient, sender, asset, raw_amount, display_amount, \
         display_asset, block_number, block_hash, status, created_at, updated_at) VALUES (?, ?, -1, ?, ?, 'ETH', ?, '0', 'ETH', 10, ?, ?, 1, 1)",
    )
    .bind(SEPOLIA)
    .bind(&[tx; 32][..])
    .bind(to.as_slice())
    .bind(&[from; 20][..])
    .bind(wei.to_string())
    .bind(&[7u8; 32][..])
    .bind(status)
    .execute(&mut session.db)
    .await
    .unwrap();
}

async fn status_of(s: &Storage, n: u8, now: u64) -> PaymentRequestStatus {
    s.payment_request_status([n; 16], now).await.unwrap()
}

#[test]
fn indexes_ids_and_addresses_are_never_reused() {
    tauri::async_runtime::block_on(async {
        let (_d, s) = unlocked().await;
        assert_eq!(s.next_payment_request_index("w1").await.unwrap(), 0);
        s.insert_payment_request("w1", 0, &request(1, 100))
            .await
            .unwrap();
        assert_eq!(s.next_payment_request_index("w1").await.unwrap(), 1);
        assert_eq!(
            s.next_payment_request_index("w2").await.unwrap(),
            0,
            "per wallet"
        );
        // same id, same address, same index: each refused by its own constraint
        assert!(
            s.insert_payment_request(
                "w1",
                1,
                &FieldsV2 {
                    receiving: addr(150),
                    ..request(1, 100)
                }
            )
            .await
            .is_err()
        );
        assert!(
            s.insert_payment_request(
                "w1",
                1,
                &FieldsV2 {
                    request_id: [9; 16],
                    ..request(1, 100)
                }
            )
            .await
            .is_err()
        );
        assert!(
            s.insert_payment_request("w1", 0, &request(2, 100))
                .await
                .is_err()
        );
        let got = s.payment_request([1; 16]).await.unwrap().unwrap();
        assert_eq!(
            (got.fields, got.address_index, got.wallet.as_str()),
            (request(1, 100), 0, "w1")
        );
    });
}

#[test]
fn only_the_paid_request_becomes_paid() {
    tauri::async_runtime::block_on(async {
        let (_d, s) = unlocked().await;
        // A, B, C with different amounts; D with the same amount as B.
        for (i, (n, milli)) in [(1u8, 100u128), (2, 200), (3, 300), (4, 200)]
            .into_iter()
            .enumerate()
        {
            s.insert_payment_request("w1", i as u32, &request(n, milli))
                .await
                .unwrap();
        }
        incoming(&s, addr(102), 50, 200 * MILLI, 1, "confirmed").await; // Bob pays B
        incoming(&s, addr(1), 51, 200 * MILLI, 2, "confirmed").await; // unrelated ETH to the main wallet
        let b = status_of(&s, 2, NOW + 10).await;
        assert_eq!(
            (b.status, b.received_wei.as_str(), b.overpaid),
            (RequestStatus::Paid, "200000000000000000", false)
        );
        assert_eq!(b.payments.len(), 1);
        for other in [1u8, 3, 4] {
            assert_eq!(
                status_of(&s, other, NOW + 10).await.status,
                RequestStatus::Open,
                "request {other}"
            );
        }
    });
}

#[test]
fn partial_overpaid_two_payers_unconfirmed_and_reorged() {
    tauri::async_runtime::block_on(async {
        let (_d, s) = unlocked().await;
        for n in 1..=5u8 {
            s.insert_payment_request("w1", u32::from(n), &request(n, 100))
                .await
                .unwrap();
        }
        incoming(&s, addr(101), 50, 40 * MILLI, 1, "confirmed").await;
        assert_eq!(status_of(&s, 1, NOW).await.status, RequestStatus::Partial);
        incoming(&s, addr(101), 51, 60 * MILLI, 2, "confirmed").await; // a second payer completes it
        let a = status_of(&s, 1, NOW).await;
        assert_eq!((a.status, a.payments.len()), (RequestStatus::Paid, 2));

        incoming(&s, addr(102), 50, 150 * MILLI, 3, "confirmed").await;
        let b = status_of(&s, 2, NOW).await;
        assert_eq!((b.status, b.overpaid), (RequestStatus::Paid, true));

        incoming(&s, addr(103), 50, 100 * MILLI, 4, "included").await;
        assert_eq!(
            status_of(&s, 3, NOW).await.status,
            RequestStatus::Confirming,
            "seen, not confirmed: not paid"
        );

        incoming(&s, addr(104), 50, 100 * MILLI, 5, "reorged").await;
        assert_eq!(
            status_of(&s, 4, NOW).await.status,
            RequestStatus::Open,
            "a reorged transfer doesn't count"
        );

        assert_eq!(
            status_of(&s, 5, NOW + 86_400).await.status,
            RequestStatus::Expired
        );
        assert!(s.cancel_payment_request([5; 16], NOW as i64).await.unwrap());
        assert!(
            !s.cancel_payment_request([5; 16], NOW as i64).await.unwrap(),
            "idempotent"
        );
        assert_eq!(status_of(&s, 5, NOW).await.status, RequestStatus::Cancelled);
        // Asking again changes nothing.
        assert_eq!(status_of(&s, 1, NOW).await, a);
        assert!(matches!(
            s.payment_request_status([99; 16], NOW).await,
            Err(PaymentLinkError::NotFound)
        ));
    });
}

#[test]
fn replay_states_only_move_forward_and_survive_a_restart() {
    use ReplayState::*;
    assert!(
        Seen.may_become(Verified)
            && Verified.may_become(PaymentPrepared)
            && PaymentPrepared.may_become(Submitted)
    );
    assert!(
        Submitted.may_become(Confirmed)
            && Submitted.may_become(Failed)
            && Failed.may_become(PaymentPrepared)
    );
    assert!(
        !Confirmed.may_become(PaymentPrepared)
            && !Confirmed.may_become(Seen)
            && !Submitted.may_become(Verified)
    );
    assert!(
        !Dismissed.may_become(Verified) && Verified.may_become(Dismissed) && Seen.may_become(Seen)
    );
    tauri::async_runtime::block_on(async {
        let (_d, s) = unlocked().await;
        let (who, id) = (addr(1), [3u8; 16]);
        assert_eq!(
            s.advance_replay(who, id, Seen, None, 10).await.unwrap(),
            None,
            "first time"
        );
        for next in [Verified, PaymentPrepared, Submitted] {
            s.advance_replay(who, id, next, None, 20).await.unwrap();
        }
        s.advance_replay(who, id, Confirmed, Some([8; 32]), 30)
            .await
            .unwrap();
        // Paid: preparing it again is refused, and the earlier payment is what the caller sees.
        assert!(matches!(
            s.advance_replay(who, id, PaymentPrepared, None, 40).await,
            Err(PaymentLinkError::BadTransition {
                from: "confirmed",
                to: "payment_prepared"
            })
        ));
        s.lock().await.unwrap();
        s.unlock("alice".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        let r = s.replay_record(who, id).await.unwrap().unwrap();
        assert_eq!(
            (r.state, r.first_seen_at, r.tx_hash.as_deref()),
            (
                Confirmed,
                10,
                Some(format!("0x{}", "08".repeat(32)).as_str())
            )
        );
    });
}

#[test]
fn the_link_queue_keeps_every_link_in_order_and_survives_a_restart() {
    tauri::async_runtime::block_on(async {
        let (_d, s) = unlocked().await;
        let link = |n: usize| format!("paws://pay/v2/{n:0>40}");
        let first = s.enqueue_payment_link(&link(0), 1).await.unwrap().unwrap();
        let second = s.enqueue_payment_link(&link(1), 2).await.unwrap().unwrap();
        assert!(second > first);
        assert_eq!(
            s.enqueue_payment_link(&format!(" {} ", link(0)), 3)
                .await
                .unwrap(),
            None,
            "a duplicate is dropped, not re-queued"
        );
        for n in 2..MAX_PENDING_LINKS as usize {
            s.enqueue_payment_link(&link(n), 4).await.unwrap().unwrap();
        }
        assert!(matches!(
            s.enqueue_payment_link(&link(99), 5).await,
            Err(PaymentLinkError::QueueFull)
        ));
        assert_eq!(
            s.pending_payment_links().await.unwrap().len(),
            MAX_PENDING_LINKS as usize
        );

        // Taking the oldest leaves the rest; settling twice is harmless.
        assert_eq!(
            s.take_payment_link(6).await.unwrap().as_deref(),
            Some(link(0).as_str())
        );
        assert!(!s.settle_payment_link(first, true, 7).await.unwrap());
        assert!(s.settle_payment_link(second, true, 7).await.unwrap());
        assert_eq!(
            s.payment_link(second).await.unwrap().unwrap().state,
            "dismissed"
        );
        assert_eq!(
            s.enqueue_payment_link(&link(1), 8).await.unwrap(),
            None,
            "a dismissed link doesn't come back"
        );

        s.lock().await.unwrap();
        s.unlock("alice".into(), Zeroizing::new(PASSWORD.into()))
            .await
            .unwrap();
        let pending = s.pending_payment_links().await.unwrap();
        assert_eq!(pending.len(), MAX_PENDING_LINKS as usize - 2);
        assert_eq!(pending[0].link, link(2), "oldest first");
    });
}
