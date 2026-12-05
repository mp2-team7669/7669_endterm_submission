use serde_json::json;

use super::*;

fn fixture() -> (serde_json::Value, u64) {
    let wire: serde_json::Value = serde_json::from_str(include_str!("sepolia_state.json")).unwrap();
    let timestamp = wire["blockTimestamp"].as_u64().unwrap();
    (wire, timestamp + 15 * 60)
}

#[test]
fn checks_verified_deployment_before_exposing_deposit_status() {
    let (wire, now) = fixture();
    let status = PoolState::validate(wire.clone(), now).unwrap().status();
    assert_eq!(status["chainId"], 11_155_111);
    assert_eq!(status["blockNumber"], wire["blockNumber"]);
    assert_eq!(status["blockHash"], wire["blockHash"]);
    assert_eq!(status["depositEnabled"], true);
    assert_eq!(status["minimumDepositWei"], "1");
    assert_eq!(status["vettingFeeBps"], 0);

    let mut paused = wire;
    paused["paused"] = json!(true);
    let status = PoolState::validate(paused, now).unwrap().status();
    assert_eq!(status["depositEnabled"], false);
}

#[test]
fn refuses_a_changed_proxy_implementation_or_verifier() {
    let (wire, now) = fixture();
    for key in ["entrypoint", "vault", "registry", "asp", "depositVerifier"] {
        for field in ["address", "implementation", "codeHash", "proxyCodeHash"] {
            if wire[key].get(field).is_none() {
                continue;
            }
            let mut changed = wire.clone();
            changed[key][field] = json!(if changed[key][field].as_str().unwrap().len() == 42 {
                "0x0000000000000000000000000000000000000001"
            } else {
                "0x1111111111111111111111111111111111111111111111111111111111111111"
            });
            assert_eq!(
                PoolState::validate(changed, now).err(),
                Some(StateError::Deployment)
            );
        }
    }
}

#[test]
fn refuses_old_or_future_state_and_invalid_fee_or_minimum() {
    let (wire, now) = fixture();
    assert_eq!(
        PoolState::validate(wire.clone(), now + 30 * 60).err(),
        Some(StateError::Stale)
    );
    assert_eq!(
        PoolState::validate(wire.clone(), now - 20 * 60).err(),
        Some(StateError::Stale)
    );
    for (key, value) in [
        ("vettingFeeBps", json!(10_000)),
        ("minimumWei", json!("0")),
        ("minimumWei", json!("0x1")),
    ] {
        let mut changed = wire.clone();
        changed["eth"][key] = value;
        assert_eq!(
            PoolState::validate(changed, now).err(),
            Some(StateError::Asset)
        );
    }
}

#[test]
fn requires_the_local_owner_and_exact_leaf_in_verified_keystore_storage() {
    let (mut wire, now) = fixture();
    let query = RegistrationQuery {
        address: address!("6d2c5ae704fe168e5269460044a682df50706696"),
        leaf: B256::repeat_byte(1),
        viewing_key: B256::repeat_byte(2),
        nullifying_key_hash: B256::repeat_byte(3),
    };
    wire["registration"] = json!({
        "address": query.address,
        "leaf": query.leaf,
        "root": B256::repeat_byte(4),
        "viewingKey": query.viewing_key,
        "nullifyingKeyHash": query.nullifying_key_hash,
        "leafIndexPlusOne": 4,
        "treeSize": 5,
    });
    let read = |wire| PoolState::validate(wire, now).and_then(|state| state.registration(&query));
    assert_eq!(read(wire.clone()), Ok(RegistrationStatus::Registered));

    let affected = |field: &str, value: Value| {
        let mut replaced = wire.clone();
        replaced["registration"][field] = value;
        replaced
    };
    for (field, value) in [
        ("address", json!(Address::ZERO)),
        ("leaf", json!(B256::repeat_byte(6))),
        ("root", json!(B256::ZERO)),
        ("viewingKey", json!(B256::repeat_byte(6))),
        ("nullifyingKeyHash", json!(B256::repeat_byte(6))),
        ("leafIndexPlusOne", json!(6)),
        ("treeSize", json!(262_145)),
    ] {
        assert_eq!(read(affected(field, value)), Err(StateError::Registration));
    }
    assert_eq!(
        read(affected("leafIndexPlusOne", json!(0))),
        Ok(RegistrationStatus::AuthLeafMissing)
    );
    assert_eq!(
        read(affected("nullifyingKeyHash", json!(B256::ZERO))),
        Ok(RegistrationStatus::AuthPolicyMissing)
    );
    assert_eq!(
        read(affected("viewingKey", json!(B256::ZERO))),
        Ok(RegistrationStatus::ViewingKeyMissing)
    );
    let mut conflicting_key_without_auth = affected("viewingKey", json!(B256::repeat_byte(6)));
    conflicting_key_without_auth["registration"]["nullifyingKeyHash"] = json!(B256::ZERO);
    assert_eq!(
        read(conflicting_key_without_auth),
        Err(StateError::Registration)
    );

    let mut public_only = wire;
    public_only.as_object_mut().unwrap().remove("registration");
    assert_eq!(read(public_only), Err(StateError::Registration));
}

#[test]
fn withdrawal_state_requires_the_pinned_verifier_selector_and_relay() {
    let (mut wire, now) = fixture();
    assert!(
        PoolState::validate(wire.clone(), now)
            .unwrap()
            .withdrawal_status()
            .is_err()
    );
    wire["withdrawal"] = json!({
        "stateRoot": B256::repeat_byte(1),
        "keystoreRoot": B256::repeat_byte(2),
        "associationRoot": B256::repeat_byte(3),
        "verifier": {
            "address": "0x88fe44b518a0887dcb7518af91dd0c7d85a53c73",
            "codeHash": "0xbdbe6c6b6a7067f2bd881593ab8e497c37a4bf0be5995b82993e7812d1068c87",
        },
        "selector": "0xc9219a7a",
        "relay": {
            "address": "0x7430cc030d7eb8c83e76cd983996982c8c054204",
            "codeHash": "0x96f34d8e312c3e60b2fdb6c4d7e6ed7bf811de6712ff1bb3c5600cf683f0966a",
        },
    });
    let state = PoolState::validate(wire.clone(), now)
        .unwrap()
        .withdrawal_status()
        .unwrap();
    assert_eq!(
        state["associationRoot"],
        wire["withdrawal"]["associationRoot"]
    );
    for contract in ["verifier", "relay"] {
        let mut changed = wire.clone();
        changed["withdrawal"][contract]["codeHash"] = json!(B256::ZERO);
        assert_eq!(
            PoolState::validate(changed, now).err(),
            Some(StateError::Deployment)
        );
    }
    wire["withdrawal"]["selector"] = json!("0x00000000");
    assert_eq!(
        PoolState::validate(wire, now).err(),
        Some(StateError::Deployment)
    );
}
