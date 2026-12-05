// @pipeline sign
use alloy_primitives::Bytes;

use super::super::pool_quote::{WithdrawalPolicy, WithdrawalQuote};
use super::super::sign;
use super::*;
use crate::secrets::Secret;

fn identity() -> PoolIdentity {
    let phrase =
        sign::parse_phrase("test test test test test test test test test test test junk").unwrap();
    PoolIdentity::derive(&Secret::Mnemonic(phrase)).unwrap()
}

fn two<const D: usize>(leaf: B256) -> (B256, Path<D>) {
    let other = B256::repeat_byte(1);
    let root = hash_field(&[other.as_slice(), leaf.as_slice()]).unwrap();
    let path = Path::from_leaves(vec![other, leaf], leaf, root).unwrap();
    (root, path)
}

fn test_state() -> (
    PoolIdentity,
    RecoveredNote,
    CheckedWithdrawal,
    WithdrawState,
    Paths,
    u64,
) {
    let input: serde_json::Value =
        serde_json::from_str(include_str!("../pool_note/sdk_note.json")).unwrap();
    let ciphertext = input["note"]["data"]
        .as_str()
        .unwrap()
        .parse::<Bytes>()
        .unwrap();
    let commitment = input["commitment"]
        .as_str()
        .unwrap()
        .parse::<B256>()
        .unwrap();
    let identity = identity();
    let value = U256::from(10_000_000_000_000_000u64);
    let note = identity
        .recover_note(&ciphertext, commitment, value)
        .unwrap();
    let (private_nullifying, _) = identity.proof_keys();
    let nullifier = hash_field(&[private_nullifying, commitment.as_slice()]).unwrap();
    let created_at = 1_796_250_000;
    let (state_root, state) = two(state_leaf(commitment, created_at).unwrap());
    let (keystore_root, keystore) = two(identity.registration().unwrap().leaf);
    let (association_root, association) = two(label_leaf(note.label).unwrap());
    let snapshot = WithdrawState {
        state_root,
        keystore_root,
        association_root,
        created_at,
        block_timestamp: created_at + 360,
        spent: false,
    };
    let response = serde_json::from_str(include_str!("../pool_quote/sepolia_quote.json")).unwrap();
    let quote = WithdrawalQuote::from_response(&response).unwrap();
    let policy = WithdrawalPolicy {
        recipient: quote.display_recipient,
        net: quote.net,
        max_fee: quote.display_fee,
        note_value: value,
        commitment,
        nullifier,
    };
    let time = quote.expires_at_ms - 1_000;
    let review = quote.validate_pinned(&policy, time).unwrap();
    (
        identity,
        note,
        review,
        snapshot,
        Paths {
            state,
            keystore,
            association,
        },
        time,
    )
}

#[test]
fn binds_witness_and_recoverable_change_to_the_approved_quote() {
    let (identity, note, review, state, paths, now) = test_state();
    let prepared = PreparedWithdrawal::new(&identity, &note, &review, state, &paths, now).unwrap();
    let witness: serde_json::Value = serde_json::from_slice(&prepared.witness).unwrap();
    assert_eq!(witness["stateRoot"], serde_json::json!(state.state_root));
    assert_eq!(witness["stateSiblings"].as_array().unwrap().len(), 22);
    assert_eq!(witness["keystoreSiblings"].as_array().unwrap().len(), 18);
    assert_eq!(
        witness["associationSetSiblings"].as_array().unwrap().len(),
        18
    );
    assert_eq!(witness["outputValue"], serde_json::json!([review.change()]));
    assert_eq!(witness["outputLabel"], serde_json::json!([note.label]));
    assert_eq!(witness["tokenId"], serde_json::json!(NATIVE_ETH));
    assert_eq!(witness["tokenIdOut"], serde_json::json!(NATIVE_ETH));
    let change = identity
        .recover_note(
            &prepared.change.ciphertext.data,
            prepared.change.commitment,
            review.change(),
        )
        .unwrap();
    assert_eq!(change.label, note.label);
    assert_eq!(change.principal + review.receipt().0, note.principal);
    let field = |word: B256| U256::from_be_bytes(word.0);
    let commitment = note.commitment(identity.owner()).unwrap();
    let nullifier = hash_field(&[identity.proof_keys().0, commitment.as_slice()]).unwrap();
    let mut signals = [
        field(nullifier),
        field(prepared.change.commitment),
        field(state.state_root),
        field(state.keystore_root),
        field(state.association_root),
        review.receipt().0,
        U256::from_be_slice(NATIVE_ETH.as_slice()),
        review.context(&prepared.change.ciphertext),
    ];
    prepared
        .check_release(&review, state, &signals, now)
        .unwrap();
    let proof = PublicProof {
        p_a: [U256::from(2), U256::from(3)],
        p_b: [
            [U256::from(4), U256::from(5)],
            [U256::from(6), U256::from(7)],
        ],
        p_c: [U256::from(8), U256::from(9)],
        public_signals: signals,
    };
    let request = prepared.relay_payload(&review, state, &proof, now).unwrap();
    assert_eq!(
        request["proof"]["pi_b"],
        serde_json::json!([["0x5", "0x4"], ["0x7", "0x6"], ["0x1", "0x0"]])
    );
    assert_eq!(
        request["noteData"][0]["data"],
        serde_json::json!(prepared.change.ciphertext.data)
    );
    let captured: serde_json::Value =
        serde_json::from_str(include_str!("../pool_quote/sepolia_quote.json")).unwrap();
    assert_eq!(
        request["signedFeeCommitment"]["signedRelayerCommitment"],
        captured["feeCommitment"]["signedRelayerCommitment"]
    );
    assert!(
        prepared
            .check_release(&review, state, &signals, now + 1_000)
            .is_err()
    );
    let changed = WithdrawState {
        association_root: B256::repeat_byte(3),
        ..state
    };
    assert!(
        prepared
            .check_release(&review, changed, &signals, now)
            .is_err()
    );
    assert!(
        prepared
            .relay_payload(&review, changed, &proof, now)
            .is_err()
    );
    signals[1] += U256::ONE;
    assert!(
        prepared
            .check_release(&review, state, &signals, now)
            .is_err()
    );
}

#[test]
fn refuses_spent_notes_or_membership_under_the_wrong_root() {
    let (identity, note, review, state, paths, now) = test_state();
    let spent = WithdrawState {
        spent: true,
        ..state
    };
    let changed = WithdrawState {
        association_root: B256::repeat_byte(3),
        ..state
    };
    assert!(matches!(
        PreparedWithdrawal::new(&identity, &note, &review, spent, &paths, now),
        Err(WitnessError::State)
    ));
    assert!(matches!(
        PreparedWithdrawal::new(&identity, &note, &review, changed, &paths, now),
        Err(WitnessError::Merkle(_))
    ));
}

#[test]
#[ignore = "requires the local Rust prover and pinned Sepolia circuit artifacts"]
fn proves_a_synthetic_1x1_withdrawal_and_checks_the_relay_payload() {
    let assets = std::path::PathBuf::from(
        std::env::var_os("PAWS_POOL_ARTIFACTS")
            .or_else(|| std::env::var_os("PAWS_POOL_TEST_ARTIFACTS"))
            .expect("set PAWS_POOL_ARTIFACTS"),
    );
    let (identity, note, quote, state, paths, now) = test_state();
    let prepared = PreparedWithdrawal::new(&identity, &note, &quote, state, &paths, now).unwrap();

    let proof = super::super::pool_prover::prove_transact_1x1(&assets, prepared.witness())
        .expect("stdin prover failed for transact_1x1");
    let request = prepared.relay_payload(&quote, state, &proof, now).unwrap();
    assert_eq!(
        request["proof"]["publicSignals"].as_array().unwrap().len(),
        8
    );
    assert_eq!(request["noteData"].as_array().unwrap().len(), 1);
    assert_eq!(request["signedFeeCommitment"]["expiration"], now + 1_000);
}

#[test]
fn transact_selector_matches_the_pool_vault_abi() {
    let signature = "transact((uint256[2],uint256[2][2],uint256[2],uint256[][]),(address,bytes),(bytes32,bytes)[])";
    assert_eq!(
        transactCall::SELECTOR,
        alloy_primitives::keccak256(signature)[..4]
    );
}

#[test]
fn direct_withdrawal_tx_stays_inside_the_reviewed_fee() {
    let limits = direct_withdraw_limits(7, 3_000_000_000);
    assert_eq!(
        limits.max_total_fee,
        U256::from(DIRECT_WITHDRAW_GAS_CEILING) * U256::from(3_000_000_000u64)
    );
    let tx = direct_withdraw_tx(
        Bytes::from_static(&[1]),
        &limits,
        800_000,
        3_000_000_000,
        1_000_000_000,
    )
    .unwrap();
    assert_eq!(
        (tx.nonce, tx.gas_limit, tx.value),
        (7, 1_000_000, U256::ZERO)
    );
    assert_eq!(tx.to, TxKind::Call(VAULT));
    // A high estimate is capped at the ceiling; above it, or a higher max fee, is refused.
    let tx = direct_withdraw_tx(Bytes::new(), &limits, 1_400_000, 3_000_000_000, 1).unwrap();
    assert_eq!(tx.gas_limit, DIRECT_WITHDRAW_GAS_CEILING);
    for (gas, fee) in [
        (0, 3_000_000_000),
        (1_500_001, 3_000_000_000),
        (800_000, 9_000_000_000),
    ] {
        assert!(matches!(
            direct_withdraw_tx(Bytes::new(), &limits, gas, fee, 1),
            Err(WitnessError::Gas)
        ));
    }
}
