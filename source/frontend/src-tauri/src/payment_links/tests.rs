//! The receiving-address derivation: deterministic per index, different across indexes, and spendable by
//! the wallet's own spending key (the same check `stealth sweep` relies on). Test phrase only.
use super::*;
use crate::secrets::Secret;
use crate::signing::stealth::Keys;

const PHRASE: &str = "test test test test test test test test test test test junk";

fn keys() -> Keys {
    Keys::derive(&Secret::Mnemonic(Zeroizing::new(PHRASE.into()))).unwrap()
}

#[test]
fn each_index_has_its_own_address_the_same_every_time_and_the_wallet_can_spend_it() {
    let k = keys();
    let (meta, viewing) = (k.meta(), *k.viewing_bytes());
    let a0 = receiving_for(&meta, &viewing, 0).unwrap();
    let a1 = receiving_for(&meta, &viewing, 1).unwrap();
    assert_eq!(
        a0.address,
        receiving_for(&meta, &viewing, 0).unwrap().address,
        "restorable: same index, same address"
    );
    assert_ne!(a0.address, a1.address);
    for g in [&a0, &a1] {
        let spender = k.spending_key(g.address, &g.ephemeral).unwrap();
        assert_eq!(
            spender.address(),
            g.address,
            "the spending key controls the request's address"
        );
    }
    // Another wallet's viewing key gives other addresses.
    let other = [9u8; 32];
    assert_ne!(receiving_for(&meta, &other, 0).unwrap().address, a0.address);
}

#[test]
fn shapes_are_checked_before_queueing() {
    assert!(check_shape("paws://pay/v2/AAAA").is_err());
    assert!(check_shape("paws://pay/v1/00").is_err());
    assert!(check_shape("https://example.com").is_err());
}
