use alloy_primitives::{address, bytes};

use super::*;

#[test]
fn restart_preserves_the_release_claim_and_blocks_a_second_transaction() {
    let first = tx(1);
    let mut slot = None;
    save(&mut slot, first.clone()).unwrap();
    let raw = claim(&mut slot, first.hash).unwrap();
    assert_eq!(raw, first);

    let bytes = serde_json::to_vec(&slot).unwrap();
    let mut restarted = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        claim(&mut restarted, first.hash),
        Err(PendingError::Released)
    );
    assert_eq!(retry(&restarted, first.hash), Ok(first.clone()));
    assert_eq!(
        discard(&mut restarted, first.hash),
        Err(PendingError::Released)
    );
    assert_eq!(save(&mut restarted, tx(2)), Err(PendingError::Busy));

    assert_eq!(
        finalized(&mut restarted, tx(2).hash),
        Err(PendingError::Missing)
    );
    assert!(restarted.is_some());
    finalized(&mut restarted, first.hash).unwrap();
    assert!(restarted.is_none());
    save(&mut restarted, tx(2)).unwrap();
}

#[test]
fn wrong_hash_and_unreleased_transaction_cannot_clear_the_slot() {
    let mut slot = None;
    let first = tx(1);
    save(&mut slot, first.clone()).unwrap();
    assert_eq!(claim(&mut slot, tx(2).hash), Err(PendingError::Missing));
    assert_eq!(
        finalized(&mut slot, first.hash),
        Err(PendingError::Unreleased)
    );
    assert_eq!(claim(&mut slot, first.hash), Ok(first));
}

#[test]
fn a_provably_unreleased_entry_can_be_discarded() {
    let mut slot = None;
    let first = tx(1);
    save(&mut slot, first.clone()).unwrap();
    assert_eq!(retry(&slot, first.hash), Err(PendingError::Unreleased));
    discard(&mut slot, first.hash).unwrap();
    assert!(slot.is_none());
}

#[test]
fn only_one_concurrent_release_can_claim_the_exact_signed_bytes() {
    let first = tx(1);
    let mut slot = None;
    save(&mut slot, first.clone()).unwrap();
    let slot = std::sync::Mutex::new(slot);
    let race = std::sync::Barrier::new(8);
    let successes = std::thread::scope(|scope| {
        let workers: Vec<_> = (0..8)
            .map(|_| {
                scope.spawn(|| {
                    race.wait();
                    claim(&mut slot.lock().unwrap(), first.hash).is_ok()
                })
            })
            .collect();
        workers
            .into_iter()
            .map(|thread| thread.join().unwrap())
            .filter(|success| *success)
            .count()
    });
    assert_eq!(successes, 1);
}

fn tx(id: u8) -> PoolTransaction {
    PoolTransaction {
        hash: B256::repeat_byte(id),
        from: address!("6d2c5ae704fe168e5269460044a682df50706696"),
        to: address!("6d264acb9c3a7a3105c29470afe2f5f1ec203c73"),
        nonce: u64::from(id),
        raw: bytes!("02aabb"),
    }
}

fn relay_item(id: u8) -> RelaySubmission {
    let payload = serde_json::json!({ "proof": { "publicSignals": [id.to_string()] } });
    RelaySubmission {
        payload_hash: payload_hash(&payload).unwrap(),
        commitment: B256::repeat_byte(id.wrapping_add(10)),
        nullifier: B256::repeat_byte(id.wrapping_add(20)),
        change_commitment: B256::repeat_byte(id.wrapping_add(30)),
        state_root: B256::repeat_byte(1),
        keystore_root: B256::repeat_byte(2),
        association_root: B256::repeat_byte(3),
        recipient: address!("6d2c5ae704fe168e5269460044a682df50706696"),
        gross_amount: U256::from(1_000_000_000_000_000u64),
        net_amount: U256::from(900_000_000_000_000u64),
        fee_amount: U256::from(100_000_000_000_000u64),
        quote_expires_at_ms: 1_796_250_000_000,
        relayer_tx_hash: None,
        payload,
    }
}

#[test]
fn relay_claim_blocks_duplicates_restart_and_expiry_replacement() {
    let first = relay_item(1);
    let second = relay_item(2);
    let mut slot: Option<RelayPending> = None;
    save_relay(&mut slot, first.clone()).unwrap();
    let claimed = claim_relay(&mut slot, first.payload_hash).unwrap();
    assert_eq!(claimed, first);

    let persisted = serde_json::to_vec(&slot).unwrap();
    let mut restarted: Option<RelayPending> = serde_json::from_slice(&persisted).unwrap();
    assert_eq!(
        claim_relay(&mut restarted, first.payload_hash),
        Err(PendingError::Released)
    );
    assert_eq!(
        save_relay(&mut restarted, second.clone()),
        Err(PendingError::Busy)
    );
    assert_eq!(
        discard_relay(&mut restarted, first.payload_hash),
        Err(PendingError::Released)
    );
    // Timeout / missing receipt / expired quote must not retire an unreleased-receipt claim
    assert_eq!(
        reconcile_relay_clear(&mut restarted, first.payload_hash, false),
        Err(PendingError::Released)
    );
    // Late settlement (or proven unsettleable) clears it cleanly
    reconcile_relay_clear(&mut restarted, first.payload_hash, true).unwrap();
    assert!(restarted.is_none());
    save_relay(&mut restarted, second).unwrap();
}
