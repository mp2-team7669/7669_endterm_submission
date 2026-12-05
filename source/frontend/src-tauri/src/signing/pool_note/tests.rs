// @pipeline sign
use alloy_primitives::{address, b256};

use super::*;

#[test]
fn derives_the_discoverable_deposit_commitment_for_the_owner() {
    let owner = address!("ae3dffee97f92db0201d11cb8877c89738353bce");
    let principal = U256::from(10_000_000_000_000_000u64);
    let mut secret = [0u8; 32];
    secret[31] = 12;
    let deposit_secret =
        b256!("06878ca7074b851f3c579320df7d0fd29a4a4dee65249103dc9f90abf6549dc5").0;
    let note = DepositNote::derive(owner, principal, &secret, &deposit_secret).unwrap();
    assert_eq!(
        note.address_hash(),
        b256!("1196e87d104c6638fca9026e60c80604e2d0bc5bce1c42d270d2da5af9e83a26")
    );
    assert_eq!(
        note.commitment(),
        b256!("008ebd29085874e328f5a7a73bbc66aa809b15db1ae55ec3bc98a3500b11d131")
    );
    let another_owner = address!("6d2c5ae704fe168e5269460044a682df50706696");
    let wrong = DepositNote::derive(another_owner, principal, &secret, &deposit_secret).unwrap();
    assert_ne!(note.commitment(), wrong.commitment());
    assert!(DepositNote::derive(owner, principal, &[0; 32], &deposit_secret).is_err());
    assert!(DepositNote::derive(owner, principal, &secret, &BN254_ORDER.to_be_bytes()).is_err());
}

#[test]
fn opens_sdk_ciphertext_and_rejects_a_mutation() {
    use super::super::pool_identity::PoolIdentity;
    use super::super::sign;
    use crate::secrets::Secret;

    let fixture: serde_json::Value = serde_json::from_str(include_str!("sdk_note.json")).unwrap();
    let ciphertext: Bytes = fixture["note"]["data"].as_str().unwrap().parse().unwrap();
    let expected: Bytes = fixture["plaintext"].as_str().unwrap().parse().unwrap();
    let phrase =
        sign::parse_phrase("test test test test test test test test test test test junk").unwrap();
    let identity = PoolIdentity::derive(&Secret::Mnemonic(phrase)).unwrap();
    assert_eq!(
        identity.open_note_payload(&ciphertext).unwrap().as_slice(),
        expected.as_ref()
    );
    let mut changed = ciphertext.to_vec();
    changed[58] ^= 1;
    assert!(identity.open_note_payload(&changed).is_err());
}

#[test]
fn encrypts_separate_discoverable_note_and_asp_opening() {
    let recipient = StaticSecret::from([31; 32]);
    let asp = StaticSecret::from([92; 32]);
    let recipient_public = B256::from(PublicKey::from(&recipient).to_bytes());
    let asp_public = B256::from(PublicKey::from(&asp).to_bytes());
    let owner = address!("6d2c5ae704fe168e5269460044a682df50706696");
    let principal = U256::from(10_000_000_000_000_000u64);
    let mut note_secret = [0u8; 32];
    note_secret[31] = 7;
    let mut deposit_secret = [0u8; 32];
    deposit_secret[31] = 12;
    let note = DepositNote::derive(owner, principal, &note_secret, &deposit_secret).unwrap();
    let (data, opening) = note.seal(recipient_public, asp_public).unwrap();
    let expected: serde_json::Value = serde_json::from_str(include_str!("sdk_note.json")).unwrap();
    let expected_note: Bytes = expected["plaintext"].as_str().unwrap().parse().unwrap();
    assert_eq!(
        open(&recipient, &data.data).unwrap().as_slice(),
        expected_note.as_ref()
    );
    assert!(open(&recipient, &opening).is_err());
    assert!(open(&asp, &data.data).is_err());
    let decoded = open(&asp, &opening).unwrap();
    let json: serde_json::Value = serde_json::from_slice(&decoded).unwrap();
    assert_eq!(json["noteAddressHash"], expected["noteAddressHash"]);
    assert_eq!(json["tokenId"], format!("{NATIVE_ETH:#x}"));
    assert_eq!(json["value"], "0x2386f26fc10000");
    assert_eq!(
        U256::from_str_radix(
            json["depositSecret"]
                .as_str()
                .unwrap()
                .trim_start_matches("0x"),
            16
        )
        .unwrap(),
        U256::from(12)
    );
    assert_eq!(json["metadata"], "0x0");
    assert!(note.seal(B256::ZERO, asp_public).is_err());
    assert!(note.seal(recipient_public, B256::ZERO).is_err());
}

#[test]
fn recovered_note_must_match_the_vault_commitment_and_principal() {
    use super::super::pool_identity::PoolIdentity;
    use super::super::sign;
    use crate::secrets::Secret;

    let fixture: serde_json::Value = serde_json::from_str(include_str!("sdk_note.json")).unwrap();
    let ciphertext: Bytes = fixture["note"]["data"].as_str().unwrap().parse().unwrap();
    let commitment: B256 = fixture["commitment"].as_str().unwrap().parse().unwrap();
    let label: B256 = fixture["label"].as_str().unwrap().parse().unwrap();
    let principal = U256::from(10_000_000_000_000_000u64);
    let phrase =
        sign::parse_phrase("test test test test test test test test test test test junk").unwrap();
    let identity = PoolIdentity::derive(&Secret::Mnemonic(phrase)).unwrap();
    let note = identity
        .recover_note(&ciphertext, commitment, principal)
        .unwrap();
    assert_eq!(note.label, label);
    assert_eq!(note.principal, principal);
    assert_eq!(note.note_secret[31], 7);
    assert!(
        identity
            .recover_note(&ciphertext, B256::ZERO, principal)
            .is_err()
    );
    assert!(
        identity
            .recover_note(&ciphertext, commitment, principal + U256::ONE)
            .is_err()
    );
}

#[test]
fn fresh_deposit_witness_binds_the_exact_encrypted_note_and_asset() {
    let owner = address!("6d2c5ae704fe168e5269460044a682df50706696");
    let principal = U256::from(10_000_000_000_000_000u64);
    let note = DepositNote::fresh(owner, principal).unwrap();
    let receiver = StaticSecret::from([31; 32]);
    let key = B256::from(PublicKey::from(&receiver).to_bytes());
    let (sealed, _) = note.seal(key, key).unwrap();
    let witness: serde_json::Value =
        serde_json::from_slice(&note.witness(&sealed).unwrap()).unwrap();
    assert_eq!(witness["tokenId"], format!("{NATIVE_ETH:#x}"));
    assert_eq!(witness["value"], format!("{principal:#x}"));
    assert_eq!(
        witness["context"],
        format!("{:#x}", deposit_context(&sealed))
    );
    assert_eq!(
        witness["noteAddressHash"],
        format!("{:#x}", note.address_hash())
    );
    assert_eq!(witness.as_object().unwrap().len(), 5);
    let (replacement, _) = note.seal(key, key).unwrap();
    assert_ne!(deposit_context(&sealed), deposit_context(&replacement));
    assert_ne!(
        note.commitment(),
        DepositNote::fresh(owner, principal).unwrap().commitment()
    );
}
