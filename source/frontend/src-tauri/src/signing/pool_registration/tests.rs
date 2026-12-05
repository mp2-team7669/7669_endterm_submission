use alloy_primitives::{Bytes, address, b256, bytes};

use super::super::pool_tx::SEPOLIA;
use super::super::{pool_identity::PoolIdentity, sign};
use super::*;
use crate::secrets::Secret;

fn registration() -> Registration {
    let phrase =
        sign::parse_phrase("test test test test test test test test test test test junk").unwrap();
    PoolIdentity::derive(&Secret::Mnemonic(phrase))
        .unwrap()
        .registration()
        .unwrap()
}

#[test]
fn matches_sdk_circomlib_and_viem_registration_vector() {
    let registration = registration();
    assert_eq!(
        registration.owner,
        address!("6d2c5ae704fe168e5269460044a682df50706696")
    );
    assert_eq!(
        registration.calldata(Step::AuthPolicy),
        bytes!(
            "735aeddc1837c4970a8d8b6334847a6a52f2920abbd3c22e0759d3ffbe7617077b720af90a21b8952cb9af2c8af76db1337b016006e8199062abd13b4603d0fded63d356"
        )
    );
    assert_eq!(
        registration.calldata(Step::ViewingKey),
        bytes!("73897d650ddb7412f7b8ab30b947273c148fd8f6a474e0af1f99791925fb4957349b7114")
    );
    assert_eq!(
        registration.leaf,
        b256!("1767a43fcaeca29c8311e1664b245fd45e7c5229f589783c8c18afe755692cab")
    );
}

#[test]
fn review_binds_the_exact_registration_call_and_fees() {
    let registration = registration();
    let limits = ReviewLimits {
        nonce: 4,
        max_gas: 400_000,
        max_total_fee: U256::from(400_000_000_000_000u64),
    };
    let tx = TxEip1559 {
        chain_id: SEPOLIA,
        nonce: 4,
        gas_limit: 350_000,
        max_fee_per_gas: 1_000_000_000,
        max_priority_fee_per_gas: 100_000_000,
        to: TxKind::Call(REGISTRY),
        input: registration.calldata(Step::AuthPolicy),
        ..Default::default()
    };
    assert_eq!(
        registration.review(Step::AuthPolicy, &tx, &limits),
        Ok(tx.signature_hash())
    );
    let mut extra_data = tx.input.to_vec();
    extra_data.push(0);
    let mut wrong_policy = tx.input.to_vec();
    wrong_policy[35] ^= 1;
    let mut wrong_key = registration.calldata(Step::ViewingKey).to_vec();
    wrong_key[35] ^= 1;
    let invalid = [
        TxEip1559 {
            chain_id: 1,
            ..tx.clone()
        },
        TxEip1559 {
            to: TxKind::Call(Address::ZERO),
            ..tx.clone()
        },
        TxEip1559 {
            value: U256::ONE,
            ..tx.clone()
        },
        TxEip1559 {
            nonce: 5,
            ..tx.clone()
        },
        TxEip1559 {
            gas_limit: 400_001,
            ..tx.clone()
        },
        TxEip1559 {
            max_fee_per_gas: 2_000_000_000,
            ..tx.clone()
        },
        TxEip1559 {
            max_priority_fee_per_gas: 2_000_000_000,
            ..tx.clone()
        },
        TxEip1559 {
            input: Bytes::from(extra_data),
            ..tx.clone()
        },
        TxEip1559 {
            input: Bytes::from(wrong_policy),
            ..tx.clone()
        },
        TxEip1559 {
            input: registration.calldata(Step::ViewingKey),
            ..tx.clone()
        },
    ];
    for draft in invalid {
        assert_eq!(
            registration.review(Step::AuthPolicy, &draft, &limits),
            Err(RegistrationError::Draft)
        );
    }
    let viewing = TxEip1559 {
        input: registration.calldata(Step::ViewingKey),
        ..tx.clone()
    };
    assert_eq!(
        registration.review(Step::ViewingKey, &viewing, &limits),
        Ok(viewing.signature_hash())
    );
    assert_eq!(
        registration.review(
            Step::ViewingKey,
            &TxEip1559 {
                input: wrong_key.into(),
                ..viewing
            },
            &limits
        ),
        Err(RegistrationError::Draft)
    );
}

#[test]
fn builds_each_zero_value_step_and_enforces_available_gas() {
    let registration = registration();
    for step in [Step::AuthPolicy, Step::ViewingKey] {
        let (draft, limits) = registration.draft(step, 8, U256::MAX).unwrap();
        assert_eq!(draft.to, TxKind::Call(REGISTRY));
        assert_eq!(draft.input, registration.calldata(step));
        assert_eq!(draft.value, U256::ZERO);
        assert_eq!(limits.nonce, 8);
        assert_eq!(
            limits.max_total_fee,
            U256::from(draft.gas_limit) * U256::from(draft.max_fee_per_gas)
        );
        assert_eq!(
            registration
                .draft(step, 8, limits.max_total_fee - U256::ONE)
                .err(),
            Some(RegistrationError::Gas)
        );
    }
}

#[test]
fn verifies_exact_wallet_registration_against_the_current_keystore_root() {
    #[derive(serde::Deserialize)]
    struct Vector {
        root: B256,
        leaf: B256,
        index: u32,
        siblings: Vec<B256>,
    }
    let vector: Vector = serde_json::from_str(include_str!("keystore_proof.json")).unwrap();
    let registration = registration();
    assert_eq!(registration.leaf, vector.leaf);
    let state = KeystoreRegistration {
        root: vector.root,
        viewing_key: registration.viewing_key,
        nullifying_key_hash: registration.nullifying_key_hash,
    };
    assert_eq!(
        registration.check_registered(&state, vector.index, &vector.siblings),
        Ok(())
    );
    let wrong_key = KeystoreRegistration {
        viewing_key: B256::ZERO,
        ..state
    };
    let wrong_hash = KeystoreRegistration {
        nullifying_key_hash: B256::ZERO,
        ..state
    };
    let newer_root = KeystoreRegistration {
        root: B256::repeat_byte(1),
        ..state
    };
    for invalid in [wrong_key, wrong_hash, newer_root] {
        assert_eq!(
            registration.check_registered(&invalid, vector.index, &vector.siblings),
            Err(RegistrationError::Membership)
        );
    }
    for index in [0, 3, 4] {
        assert_eq!(
            registration.check_registered(&state, index, &vector.siblings),
            Err(RegistrationError::Membership)
        );
    }
    assert_eq!(
        registration.check_registered(&state, vector.index, &[B256::ZERO]),
        Err(RegistrationError::Membership)
    );
    assert_eq!(
        registration.check_registered(&state, vector.index, &[vector.siblings[0]; 19]),
        Err(RegistrationError::Membership)
    );
}
