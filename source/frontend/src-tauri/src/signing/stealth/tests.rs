// @pipeline sign
use super::*;
use crate::signing::sign::{parse_phrase, parse_private_key};
use alloy_signer::k256::elliptic_curve::sec1::ToEncodedPoint;
use serde_json::Value;

fn vectors() -> Value {
    serde_json::from_str(include_str!("../stealth_vectors.json")).unwrap()
}

fn secret_of(case: &Value) -> Secret {
    match case["secret"]["phrase"].as_str() {
        Some(p) => Secret::Mnemonic(parse_phrase(p).unwrap()),
        None => Secret::PrivateKey(
            parse_private_key(case["secret"]["privateKey"].as_str().unwrap()).unwrap(),
        ),
    }
}

fn bytes(v: &Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap().trim_start_matches("0x")).unwrap()
}

fn addr(v: &Value) -> Address {
    v.as_str().unwrap().parse().unwrap()
}

/// The shared vectors, made by the independent TypeScript implementation (recover-accounts.ts):
/// keys, meta-address, the sender's side, the receiver's recognition and the spending key.
#[test]
fn reproduces_the_published_stealth_vectors() {
    for case in vectors()["cases"].as_array().unwrap() {
        let keys = Keys::derive(&secret_of(case)).unwrap();
        let meta = keys.meta();
        assert_eq!(meta.uri(), case["meta"].as_str().unwrap());
        assert_eq!(keys.viewing_bytes().to_vec(), bytes(&case["viewingKey"]));
        let viewer = Viewer::new(&*keys.viewing_bytes(), &meta).unwrap();
        for p in case["payments"].as_array().unwrap() {
            let eph = SecretKey::from_slice(&bytes(&p["ephemeralPrivateKey"])).unwrap();
            let g = generate_with(&meta, &eph).unwrap();
            assert_eq!(g.address, addr(&p["stealthAddress"]));
            assert_eq!(g.ephemeral.to_vec(), bytes(&p["ephemeralPublicKey"]));
            assert_eq!(u64::from(g.view_tag), p["viewTag"].as_u64().unwrap());
            assert!(viewer.recognises(g.address, &g.ephemeral, g.view_tag));
            let key = keys.spending_key(g.address, &g.ephemeral).unwrap();
            assert_eq!(key.to_bytes().to_vec(), bytes(&p["stealthPrivateKey"]));
        }
    }
}

fn test_keys() -> Keys {
    Keys::derive(&Secret::Mnemonic(
        parse_phrase("test test test test test test test test test test test junk").unwrap(),
    ))
    .unwrap()
}

#[test]
fn the_meta_address_round_trips_and_refuses_anything_else() {
    let meta = test_keys().meta();
    assert_eq!(MetaAddress::parse(&meta.uri()).unwrap(), meta);
    assert_eq!(MetaAddress::from_bytes(&meta.to_bytes()).unwrap(), meta);
    assert_eq!(
        MetaAddress::parse(&meta.uri().to_uppercase().replace("ST:ETH:0X", "st:eth:0x")).unwrap(),
        meta
    );
    let uri = meta.uri();
    let refused = [
        String::new(),
        uri.replace("st:eth:", "st:btc:"),
        uri[..uri.len() - 2].to_owned(),      // one byte short
        format!("{uri}00"),                   // one byte long
        format!("st:eth:0x{}", &uri[9..75]),  // the 33-byte single-key form
        format!("st:eth:0x04{}", &uri[11..]), // not a compressed prefix
        format!("st:eth:0x02{}{}", "00".repeat(32), &uri[75..]), // x = 0 is not on the curve
        format!(" {uri}"),
        uri.replace("0x", "0X"),
    ];
    for bad in refused {
        assert_eq!(
            MetaAddress::parse(&bad),
            Err(StealthError::BadMetaAddress),
            "{bad}"
        );
    }
}

#[test]
fn every_payment_gets_a_fresh_address_and_ephemeral_key() {
    let meta = test_keys().meta();
    let a = generate(&meta).unwrap();
    let b = generate(&meta).unwrap();
    assert_ne!(a.ephemeral, b.ephemeral);
    assert_ne!(a.address, b.address);
}

/// A forged announcement: a matching view tag, or the right ephemeral key with another address, is
/// never taken as ours, and never yields a key.
#[test]
fn forged_announcements_are_not_ours() {
    let keys = test_keys();
    let meta = keys.meta();
    let viewer = Viewer::new(&*keys.viewing_bytes(), &meta).unwrap();
    let g = generate(&meta).unwrap();
    let other: Address = "0x000000000000000000000000000000000000dEaD"
        .parse()
        .unwrap();
    assert!(!viewer.recognises(other, &g.ephemeral, g.view_tag));
    assert!(!viewer.recognises(g.address, &g.ephemeral, g.view_tag.wrapping_add(1)));
    assert!(!viewer.recognises(g.address, &[0x02; 33], g.view_tag));
    assert!(!viewer.recognises(g.address, &g.ephemeral[..32], g.view_tag));
    assert_eq!(
        keys.spending_key(other, &g.ephemeral).err(),
        Some(StealthError::Signing)
    );
    assert_eq!(
        keys.spending_key(g.address, &[0x05; 33]).err(),
        Some(StealthError::BadEphemeral)
    );
    // someone else's meta-address: their payments aren't ours
    let theirs = Keys::derive(&Secret::PrivateKey(
        parse_private_key("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d")
            .unwrap(),
    ))
    .unwrap()
    .meta();
    let paid = generate(&theirs).unwrap();
    assert!(!viewer.recognises(paid.address, &paid.ephemeral, paid.view_tag));
}

#[test]
fn a_viewer_needs_the_viewing_key_of_that_meta_address() {
    let keys = test_keys();
    let other = Keys::derive(&Secret::PrivateKey(
        parse_private_key("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d")
            .unwrap(),
    ))
    .unwrap();
    assert!(Viewer::new(&*other.viewing_bytes(), &keys.meta()).is_err());
    assert!(Viewer::new(&[0u8; 32], &keys.meta()).is_err());
}

/// The stealth keys are their own branch: not main, not the agent, not a gift account.
#[test]
fn stealth_keys_are_not_any_other_account() {
    let secret = Secret::Mnemonic(
        parse_phrase("test test test test test test test test test test test junk").unwrap(),
    );
    let keys = Keys::derive(&secret).unwrap();
    let spend = Address::from_public_key(&keys.spending.public_key().into());
    let view = Address::from_public_key(&keys.viewing.public_key().into());
    let mut others = vec![
        sign::agent(&secret).unwrap().address(),
        sign::gift(&secret, 0).unwrap().address(),
    ];
    others.extend((0..sign::MAX_ACCOUNTS).map(|i| sign::address(&secret, i).unwrap()));
    assert!(!others.contains(&spend) && !others.contains(&view));
    assert_ne!(spend, view);
    assert_ne!(
        keys.spending.public_key().to_encoded_point(true),
        keys.viewing.public_key().to_encoded_point(true)
    );
}

mod registration {
    use super::*;
    use alloy_consensus::{SignableTransaction, TxEip1559};
    use alloy_primitives::{TxKind, U256};

    const MAIN: &str = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";

    fn secret() -> Secret {
        Secret::Mnemonic(
            parse_phrase("test test test test test test test test test test test junk").unwrap(),
        )
    }

    fn tx(meta: &MetaAddress) -> TxEip1559 {
        TxEip1559 {
            chain_id: CHAIN_ID,
            nonce: 3,
            gas_limit: 120_000,
            max_fee_per_gas: 2_000_000_000,
            max_priority_fee_per_gas: 1_000_000_000,
            to: TxKind::Call(REGISTRY),
            value: U256::ZERO,
            access_list: Default::default(),
            input: registerKeysCall {
                schemeId: U256::from(1),
                stealthMetaAddress: meta.to_bytes().to_vec().into(),
            }
            .abi_encode()
            .into(),
        }
    }

    #[test]
    fn main_signs_exactly_its_own_registration() {
        let s = secret();
        let meta = Keys::derive(&s).unwrap().meta();
        let main = sign::signer(&s, 0).unwrap();
        assert_eq!(main.address(), addr(&serde_json::json!(MAIN)));
        let signed = sign_register(
            &tx(&meta).encoded_for_signing(),
            &meta,
            main.address(),
            &main,
            &Policy::default(),
        )
        .unwrap();
        let back = decode::signed_eip1559(&signed.raw).unwrap();
        assert_eq!(back.sender, main.address());
        assert_eq!(back.tx, tx(&meta));
    }

    #[test]
    fn anything_but_that_exact_call_is_refused() {
        let s = secret();
        let meta = Keys::derive(&s).unwrap().meta();
        let main = sign::signer(&s, 0).unwrap();
        let check =
            |t: TxEip1559| register_check(&t.encoded_for_signing(), &meta, &Policy::default());
        let someone_else = Keys::derive(&Secret::PrivateKey(
            parse_private_key("0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d")
                .unwrap(),
        ))
        .unwrap()
        .meta();
        let mut t = tx(&someone_else); // another meta-address
        assert_eq!(check(t.clone()), Err(RegisterError::NotRegistration));
        t = tx(&meta);
        t.value = U256::from(1);
        assert_eq!(check(t), Err(RegisterError::NotRegistration));
        let mut t = tx(&meta);
        t.to = TxKind::Call(Address::repeat_byte(0x11));
        assert_eq!(check(t), Err(RegisterError::NotRegistration));
        let mut t = tx(&meta);
        t.chain_id = 1;
        assert_eq!(check(t), Err(RegisterError::NotRegistration));
        let mut t = tx(&meta);
        t.gas_limit = REGISTER_MAX_GAS + 1;
        assert_eq!(check(t), Err(RegisterError::TooExpensive));
        let mut t = tx(&meta);
        t.max_fee_per_gas = 500_000_000_000; // 120,000 × 500 gwei = 0.06 ETH > 0.05 ETH default
        assert_eq!(
            check(t),
            Err(RegisterError::Policy(PolicyError::FeeOverLimit {
                fee_eth: "0.06".into(),
                limit_eth: "0.05".into(),
            }))
        );
        // under the user's policy (raised to 0.02 ETH), the registration 0.002 ETH ceiling still holds
        let high_fee = Policy {
            max_fee_per_tx_wei: U256::from(20_000_000_000_000_000u64),
            ..Policy::default()
        };
        let mut t = tx(&meta);
        t.max_fee_per_gas = 100_000_000_000;
        assert_eq!(
            register_check(&t.encoded_for_signing(), &meta, &high_fee),
            Err(RegisterError::TooExpensive)
        );
        // only main signs it
        let agent = sign::agent(&s).unwrap();
        assert_eq!(
            sign_register(
                &tx(&meta).encoded_for_signing(),
                &meta,
                main.address(),
                &agent,
                &Policy::default(),
            )
            .err(),
            Some(RegisterError::WrongSender)
        );
    }
}
