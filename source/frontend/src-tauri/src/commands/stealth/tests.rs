// @pipeline sign
use super::*;
use crate::secrets::Secret;
use crate::signing::sign::parse_phrase;
use crate::signing::stealth::{Keys, generate};
use alloy_primitives::address;

fn keys() -> Keys {
    Keys::derive(&Secret::Mnemonic(
        parse_phrase("test test test test test test test test test test test junk").unwrap(),
    ))
    .unwrap()
}

/// An announcement as Node returns it (tx/stealth.ts `Announced`).
fn announced(stealth: Address, ephemeral: &[u8], metadata: &[u8]) -> Value {
    json!({
        "block": "0x64",
        "txHash": format!("0x{}", "ab".repeat(32)),
        "logIndex": "0x0",
        "stealth": stealth.to_checksum(None),
        "caller": "0xB22b4ccA89521fF56015f9f887A1430C203fA80f",
        "ephemeral": format!("0x{}", hex::encode(ephemeral)),
        "metadata": format!("0x{}", hex::encode(metadata)),
    })
}

/// Of a page of announcements, only payments that derive from our keys are kept, whatever metadata
/// format the sender used after the view tag; forged and malformed ones are skipped.
#[test]
fn scanning_keeps_only_payments_that_derive_from_our_keys() {
    let k = keys();
    let meta = k.meta();
    let viewer = Viewer::new(&*k.viewing_bytes(), &meta).unwrap();
    let ours = generate(&meta).unwrap();
    let also_ours = generate(&meta).unwrap();
    let theirs = generate(
        &Keys::derive(&Secret::Mnemonic(
            parse_phrase(
                "legal winner thank year wave sausage worth useful legal winner thank yellow",
            )
            .unwrap(),
        ))
        .unwrap()
        .meta(),
    )
    .unwrap();
    let decoy: Address = address!("000000000000000000000000000000000000dEaD");
    // ERC-5564's full metadata for ETH: view tag, 0xeeeeeeee, 0xEeee…EEeE, amount
    let mut full = vec![also_ours.view_tag, 0xee, 0xee, 0xee, 0xee];
    full.extend([0xee; 20]);
    full.extend([0u8; 32]);
    let page = vec![
        announced(ours.address, &ours.ephemeral, &[ours.view_tag]),
        announced(also_ours.address, &also_ours.ephemeral, &full),
        announced(theirs.address, &theirs.ephemeral, &[theirs.view_tag]),
        // our view tag and key, but an address we don't control
        announced(decoy, &ours.ephemeral, &[ours.view_tag]),
        // no view tag, a short key, garbage
        announced(ours.address, &ours.ephemeral, &[]),
        announced(ours.address, &ours.ephemeral[..32], &[ours.view_tag]),
        json!({ "stealth": "nope" }),
    ];
    let found = recognise(&viewer, &page);
    let addresses: Vec<_> = found.iter().map(|f| f.address.clone()).collect();
    assert_eq!(
        addresses,
        vec![
            ours.address.to_checksum(None),
            also_ours.address.to_checksum(None)
        ]
    );
    assert_eq!(found[0].block, 100);
    // and each found address can be spent only with the key that derives exactly it
    for f in &found {
        let eph = hex::decode(&f.ephemeral).unwrap();
        let key = k.spending_key(f.address.parse().unwrap(), &eph).unwrap();
        assert_eq!(key.address().to_checksum(None), f.address);
    }
}

#[test]
fn a_stealth_balance_goes_to_a_contact_or_to_your_own_account_only_when_you_accept_the_link() {
    let contact = address!("b0b0000000000000000000000000000000000002");
    let main = address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
    let agent = address!("B22b4ccA89521fF56015f9f887A1430C203fA80f");
    let stranger = address!("e7e0000000000000000000000000000000000003");
    let own = [main, agent];
    assert!(destination_ok(contact, &[contact], &own, false).is_ok());
    assert!(destination_ok(main, &[contact], &own, false).is_err());
    assert!(destination_ok(agent, &[contact], &own, false).is_err());
    assert!(destination_ok(main, &[contact], &own, true).is_ok());
    assert!(destination_ok(stranger, &[contact], &own, false).is_err());
    assert!(destination_ok(stranger, &[contact], &own, true).is_err());

    // Terminal mode (no address book): allows non-zero typed destinations, still protects own accounts
    // with `linkOk` and refuses the zero address.
    assert!(destination_ok_with(stranger, None, &own, false).is_ok());
    assert!(destination_ok_with(main, None, &own, false).is_err());
    assert!(destination_ok_with(agent, None, &own, false).is_err());
    assert!(destination_ok_with(main, None, &own, true).is_ok());
    assert!(destination_ok_with(Address::ZERO, None, &own, true).is_err());
}

/// The webview reaches the stealth methods Rust runs, never the bridge's internal ones that build or
/// broadcast (backend_call also refuses every `internal.` method).
#[test]
fn the_webview_reaches_only_the_rust_side_of_stealth() {
    use crate::commands::network::public_method;
    for m in [
        "stealth.meta",
        "stealth.register",
        "stealth.lookup",
        "stealth.scan",
        "stealth.list",
        "stealth.sweep",
    ] {
        assert!(public_method(m), "{m}");
    }
    for m in [
        "internal.stealth.meta",
        "internal.stealth.announcements",
        "internal.stealth.prepareRegister",
        "internal.stealth.broadcastRegister",
    ] {
        assert!(!public_method(m), "{m}");
    }
}

/// A stealth address can only be swept of ETH, so a stealth batch with any token payment is refused
/// before a registry lookup, naming the payment; an all-ETH batch goes on.
#[test]
fn a_stealth_batch_pays_eth_only() {
    use crate::signing::batch_amounts::{Asset, Rule, Step};
    use alloy_primitives::U256;
    let pay = |asset| Resolved {
        to: address!("70997970C51812dc3A010C7d01b50e0d17dc79C8"),
        step: Step {
            asset,
            rule: Rule::Fixed(U256::from(1_000u64)),
        },
    };
    let usdc = Asset::Token(address!("1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"));
    assert!(eth_only(&[pay(Asset::Eth), pay(Asset::Eth)]).is_ok());
    let err = eth_only(&[pay(Asset::Eth), pay(usdc)])
        .unwrap_err()
        .to_string();
    assert!(
        err.contains("Payment 2") && err.contains("ETH only"),
        "{err}"
    );
    assert!(eth_only(&[pay(usdc)]).is_err());
}
