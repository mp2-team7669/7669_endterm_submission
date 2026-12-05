// @pipeline sign
use alloy_primitives::{address, b256, keccak256};
use serde::Deserialize;

use super::super::pool_tx::SEPOLIA;
use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Vector {
    p_a: [String; 2],
    p_b: [[String; 2]; 2],
    p_c: [String; 2],
    public_signals: [String; 4],
    note: VectorNote,
    asp: Bytes,
    calldata_hash: B256,
}
#[derive(Deserialize)]
struct VectorNote {
    hint: B256,
    data: Bytes,
}

fn vector() -> (DepositProof, NoteData, Bytes, B256) {
    let input: Vector = serde_json::from_str(include_str!("sepolia_deposit.json")).unwrap();
    let number = |text: String| U256::from_str_radix(&text, 10).unwrap();
    (
        DepositProof {
            pA: input.p_a.map(number),
            pB: input.p_b.map(|pair| pair.map(number)),
            pC: input.p_c.map(number),
            pubSignals: input.public_signals.map(number),
        },
        NoteData {
            hint: input.note.hint,
            data: input.note.data,
        },
        input.asp,
        input.calldata_hash,
    )
}

fn prepared(owner: Address) -> DepositNote {
    let mut note_secret = [0u8; 32];
    note_secret[31] = 12;
    let deposit_secret = b256!("06878ca7074b851f3c579320df7d0fd29a4a4dee65249103dc9f90abf6549dc5");
    DepositNote::derive(
        owner,
        U256::from(10_000_000_000_000_000u64),
        &note_secret,
        &deposit_secret.0,
    )
    .unwrap()
}

const OWNER: Address = address!("ae3dffee97f92db0201d11cb8877c89738353bce");

fn config() -> AssetConfig {
    AssetConfig {
        enabled: true,
        min_amount: U256::from(1_000u64),
        vetting_fee_bps: 51,
    }
}

#[test]
fn matches_viem_calldata_and_checks_exact_deposit_value() {
    let (proof, note, asp, calldata_hash) = vector();
    let prepared_note = prepared(OWNER);
    let principal = prepared_note.principal();
    let deposit = Deposit::new(proof, note, asp, &prepared_note, &config()).unwrap();
    let calldata = deposit.calldata();
    assert_eq!(keccak256(&calldata), calldata_hash);
    let fee = principal * U256::from(51) / U256::from(10_000);
    assert_eq!(deposit.value(), principal + fee);

    let limits = ReviewLimits {
        nonce: 10,
        max_gas: 500_000,
        max_total_fee: U256::from(500_000_000_000_000u64),
    };
    let reviewed = TxEip1559 {
        chain_id: SEPOLIA,
        nonce: 10,
        gas_limit: 400_000,
        max_fee_per_gas: 1_000_000_000,
        max_priority_fee_per_gas: 100_000_000,
        to: TxKind::Call(ENTRYPOINT),
        value: deposit.value(),
        input: calldata,
        ..Default::default()
    };
    assert_eq!(
        deposit.review(&reviewed, &limits),
        Ok(reviewed.signature_hash())
    );
    let mut changed_ciphertext = reviewed.input.to_vec();
    let asp_byte = changed_ciphertext.len() - 30;
    changed_ciphertext[asp_byte] ^= 1;
    for tx in [
        TxEip1559 {
            chain_id: 1,
            ..reviewed.clone()
        },
        TxEip1559 {
            to: TxKind::Call(address!("09b94d3127019298757a6ceeb7911922085f7c01")),
            ..reviewed.clone()
        },
        TxEip1559 {
            value: principal,
            ..reviewed.clone()
        },
        TxEip1559 {
            nonce: 11,
            ..reviewed.clone()
        },
        TxEip1559 {
            max_fee_per_gas: 5_000_000_000,
            ..reviewed.clone()
        },
        TxEip1559 {
            input: changed_ciphertext.into(),
            ..reviewed.clone()
        },
    ] {
        assert_eq!(deposit.review(&tx, &limits), Err(DepositError::Draft));
    }
}

#[test]
fn rejects_signals_for_another_deposit_and_disabled_asset() {
    let (proof, note, asp, _) = vector();
    let prepared_note = prepared(OWNER);
    let principal = prepared_note.principal();
    for index in 0..proof.pubSignals.len() {
        let mut wrong = proof.clone();
        wrong.pubSignals[index] += U256::ONE;
        let attempt = Deposit::new(wrong, note.clone(), asp.clone(), &prepared_note, &config());
        assert_eq!(attempt.err(), Some(DepositError::Proof));
    }
    let another_owner = prepared(address!("6d2c5ae704fe168e5269460044a682df50706696"));
    let wrong = Deposit::new(
        proof.clone(),
        note.clone(),
        asp.clone(),
        &another_owner,
        &config(),
    );
    assert_eq!(wrong.err(), Some(DepositError::Proof));
    let disabled = AssetConfig {
        enabled: false,
        ..config()
    };
    let excessive_minimum = AssetConfig {
        min_amount: principal + U256::ONE,
        ..config()
    };
    let bad_fee = AssetConfig {
        vetting_fee_bps: 10_000,
        ..config()
    };
    for invalid in [disabled, excessive_minimum, bad_fee] {
        let attempt = Deposit::new(
            proof.clone(),
            note.clone(),
            asp.clone(),
            &prepared_note,
            &invalid,
        );
        assert_eq!(attempt.err(), Some(DepositError::Value));
    }
    let attempt = Deposit::new(proof, note, Bytes::new(), &prepared_note, &config());
    assert_eq!(attempt.err(), Some(DepositError::Proof));
}

#[test]
#[ignore = "requires the local Rust prover and pinned Sepolia circuit artifacts"]
fn proves_a_synthetic_deposit_via_stdin_prover() {
    use super::super::pool_identity::PoolIdentity;
    use super::super::pool_note::DepositNote;
    use super::super::pool_prover::prove_deposit;
    use super::super::pool_state::ASP_PUBLIC_KEY;
    use super::super::sign;
    use crate::secrets::Secret;

    let assets = std::path::PathBuf::from(
        std::env::var_os("PAWS_POOL_ARTIFACTS")
            .or_else(|| std::env::var_os("PAWS_POOL_TEST_ARTIFACTS"))
            .expect("set PAWS_POOL_ARTIFACTS"),
    );
    let phrase =
        sign::parse_phrase("test test test test test test test test test test test junk").unwrap();
    let id = PoolIdentity::derive(&Secret::Mnemonic(phrase)).unwrap();
    let prepared_note =
        DepositNote::fresh(id.owner(), U256::from(10_000_000_000_000_000u64)).unwrap();
    let (note_data, asp_ciphertext) = prepared_note
        .seal(id.viewing_public_key(), ASP_PUBLIC_KEY)
        .unwrap();
    let witness = prepared_note.witness(&note_data).unwrap();
    let proof = prove_deposit(&assets, &witness).expect("stdin prover failed for deposit");
    let deposit =
        Deposit::new(proof, note_data, asp_ciphertext, &prepared_note, &config()).unwrap();
    assert_eq!(deposit.value(), U256::from(10_051_000_000_000_000u64));
}

#[test]
fn deposit_gas_limit_covers_the_live_estimate_and_stops_at_the_ceiling() {
    // The live deposit 0x6416…7f13 reverted out of gas at the old fixed 900,000; Sepolia then
    // estimated 916,364 for the same call.
    assert_eq!(deposit_gas_limit(916_364), Ok(1_145_455));
    assert_eq!(deposit_gas_limit(1_200_000), Ok(DEPOSIT_GAS_CEILING));
    assert_eq!(deposit_gas_limit(1_200_001), Err(DepositError::GasEstimate));
    assert_eq!(deposit_gas_limit(0), Err(DepositError::GasEstimate));
    assert_eq!(deposit_gas_limit(u64::MAX), Err(DepositError::GasEstimate));
}
