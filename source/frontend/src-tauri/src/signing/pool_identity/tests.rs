// @pipeline sign
use alloy_primitives::{B256, address, keccak256};
use zeroize::Zeroizing;

use super::*;

#[test]
fn matches_sdk_for_both_wallet_secret_kinds() {
    let phrase =
        super::sign::parse_phrase("test test test test test test test test test test test junk")
            .unwrap();
    let mut scalar = Zeroizing::new([0; 32]);
    scalar[31] = 42;
    let vectors = [
        (
            Secret::Mnemonic(phrase),
            address!("6d2c5ae704fe168e5269460044a682df50706696"),
            "0x0ddb7412f7b8ab30b947273c148fd8f6a474e0af1f99791925fb4957349b7114",
            "0x8eef4eb2231ed7d80151eeafd6889086cd8db810cf377fda5748dc423ae69105",
        ),
        (
            Secret::PrivateKey(scalar),
            address!("b0881f35041e657715c9308bd035e5664eb80529"),
            "0x2e5a9efe12fdfec53e89506476a57e4df69fd84be5ddb3729e956c2502ef1314",
            "0x9ef228e4e25381ed9d8efc2c20a3ef6c466bba76cd25b953a9c694b844977678",
        ),
    ];
    for (secret, owner, viewing, fingerprint) in vectors {
        let identity = PoolIdentity::derive(&secret).unwrap();
        assert_eq!(identity.owner(), owner);
        assert_ne!(owner, sign::address(&secret, 0).unwrap());
        assert_eq!(
            identity.viewing_public_key(),
            viewing.parse::<B256>().unwrap()
        );
        let registration = identity.registration().unwrap();
        assert_eq!(
            serde_json::to_value(identity.registration_query().unwrap()).unwrap(),
            serde_json::json!({
                "address": owner,
                "leaf": registration.leaf,
                "viewingKey": viewing.parse::<B256>().unwrap(),
                "nullifyingKeyHash": registration.nullifying_key_hash,
            })
        );
        let mut keys = Zeroizing::new([0u8; 64]);
        keys[..32].copy_from_slice(identity.nullifying_key.as_ref());
        keys[32..].copy_from_slice(identity.revocable_key.as_ref());
        assert_eq!(
            keccak256(keys.as_ref()),
            fingerprint.parse::<B256>().unwrap()
        );
    }
}
