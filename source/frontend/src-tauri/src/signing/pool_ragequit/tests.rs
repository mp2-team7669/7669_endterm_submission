use alloy_primitives::Bytes;

use super::super::sign;
use super::*;
use crate::secrets::Secret;

fn identity() -> PoolIdentity {
    let phrase =
        sign::parse_phrase("test test test test test test test test test test test junk").unwrap();
    PoolIdentity::derive(&Secret::Mnemonic(phrase)).unwrap()
}

#[test]
fn prepares_ragequit_witness_and_rejects_mutated_signal_or_spent_note() {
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
    let note = identity
        .recover_note(
            &ciphertext,
            commitment,
            U256::from(10_000_000_000_000_000u64),
        )
        .unwrap();
    let other = B256::repeat_byte(1);
    let leaf = identity.registration().unwrap().leaf;
    let keystore_root = hash(&[other.as_slice(), leaf.as_slice()]).unwrap();
    let path = Path::<KEYSTORE_DEPTH>::from_leaves(vec![other, leaf], leaf, keystore_root).unwrap();

    assert!(matches!(
        PreparedRagequit::new(&identity, &note, 1_796_250_000, true, keystore_root, &path),
        Err(RagequitError::State)
    ));
    let prep = PreparedRagequit::new(&identity, &note, 1_796_250_000, false, keystore_root, &path)
        .unwrap();
    let witness: serde_json::Value = serde_json::from_slice(prep.witness()).unwrap();
    assert_eq!(witness["ownerAddress"], serde_json::json!(identity.owner()));
    assert_eq!(witness["keystoreTreeDepth"], serde_json::json!("0x1"));

    let mut proof = RagequitProof {
        pA: [U256::from(1), U256::from(2)],
        pB: [
            [U256::from(3), U256::from(4)],
            [U256::from(5), U256::from(6)],
        ],
        pC: [U256::from(7), U256::from(8)],
        pubSignals: [
            U256::from_be_bytes(prep.nullifier().0),
            U256::from_be_bytes(prep.commitment().0),
            U256::from_be_bytes(keystore_root.0),
            U256::from_be_slice(identity.owner().as_slice()),
            U256::from(10_000_000_000_000_000u64),
            U256::from_be_slice(NATIVE_ETH.as_slice()),
            U256::from_be_bytes(note.label.0),
        ],
    };
    let rq = prep.build(proof.clone()).unwrap();
    assert_eq!(rq.calldata().len(), 4 + 15 * 32);
    assert!(matches!(
        rq.draft(0, U256::from(100), 3_000_000_000, 1_000_000_000),
        Err(RagequitError::Gas)
    ));
    let (tx, limits) = rq
        .draft(
            3,
            U256::from(10_000_000_000_000_000u64),
            3_000_000_000,
            1_000_000_000,
        )
        .unwrap();
    assert!(rq.review(&tx, &limits).is_ok());

    proof.pubSignals[4] += U256::ONE;
    assert!(matches!(prep.build(proof), Err(RagequitError::Proof)));
}

#[test]
#[ignore = "requires the local Rust prover and pinned Sepolia circuit artifacts"]
fn proves_a_synthetic_ragequit_via_stdin_prover() {
    let assets = std::path::PathBuf::from(
        std::env::var_os("PAWS_POOL_ARTIFACTS")
            .or_else(|| std::env::var_os("PAWS_POOL_TEST_ARTIFACTS"))
            .expect("set PAWS_POOL_ARTIFACTS"),
    );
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
    let id = identity();
    let note = id
        .recover_note(
            &ciphertext,
            commitment,
            U256::from(10_000_000_000_000_000u64),
        )
        .unwrap();
    let other = B256::repeat_byte(1);
    let leaf = id.registration().unwrap().leaf;
    let keystore_root = hash(&[other.as_slice(), leaf.as_slice()]).unwrap();
    let path = Path::<KEYSTORE_DEPTH>::from_leaves(vec![other, leaf], leaf, keystore_root).unwrap();
    let prep =
        PreparedRagequit::new(&id, &note, 1_796_250_000, false, keystore_root, &path).unwrap();
    let proof = super::super::pool_prover::prove_ragequit(&assets, prep.witness())
        .expect("stdin prover failed for ragequit");
    let rq = prep.build(proof).unwrap();
    assert_eq!(rq.calldata().len(), 4 + 15 * 32);
}
