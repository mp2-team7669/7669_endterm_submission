//! v2: confidentiality, integrity, signer, clock and version checks. Throwaway keys only (fixed bytes, never funded).
use std::sync::LazyLock;

use alloy_primitives::B256;
use alloy_signer::SignerSync;
use alloy_signer_local::PrivateKeySigner;

use super::*;

const CODE: &str = "abandon ability able about above";
const NOW: u64 = 1_764_500_000;

fn signer(n: u8) -> PrivateKeySigner {
    PrivateKeySigner::from_bytes(&B256::from([n; 32])).unwrap()
}

fn fields(by: &PrivateKeySigner) -> FieldsV2 {
    FieldsV2 {
        request_id: [0xab; 16],
        requester: by.address(),
        receiving: signer(9).address(),
        amount_wei: U256::from(1_000_000_000_000_000u128), // 0.001 ETH
        created_at: NOW,
        expires_at: NOW + DEFAULT_VALIDITY_SECS,
        payer: None,
    }
}

fn sign(by: &PrivateKeySigner, f: &FieldsV2) -> [u8; 65] {
    by.sign_message_sync(f.message().as_bytes())
        .unwrap()
        .as_bytes()
}

/// One sealed link shared by the tests that only read it (each Argon2id run is ~1 s and 512 MiB).
static LINK: LazyLock<String> = LazyLock::new(|| {
    let k = signer(7);
    let f = fields(&k);
    seal(&f, &sign(&k, &f), CODE, NOW).unwrap()
});

/// The link with one envelope byte changed.
fn tamper(link: &str, at: usize) -> String {
    let mut bytes = URL_SAFE_NO_PAD
        .decode(link.strip_prefix(PREFIX).unwrap())
        .unwrap();
    bytes[at] ^= 0x01;
    format!("{PREFIX}{}", URL_SAFE_NO_PAD.encode(bytes))
}

/// Seals a plaintext as `seal` does, but without its checks: how a hostile requester would build one.
fn seal_raw(body: &[u8], sig: &[u8], code: &str) -> String {
    let mut header = [0u8; HEADER_LEN];
    header[0] = VERSION;
    header[1] = SUITE;
    OsRng.fill_bytes(&mut header[2..]);
    let salt: [u8; SALT_LEN] = header[2..2 + SALT_LEN].try_into().unwrap();
    let plain = [body, sig].concat();
    let ct = cipher(code, &salt)
        .unwrap()
        .encrypt(
            Nonce::from_slice(&header[2 + SALT_LEN..]),
            Payload {
                msg: &plain,
                aad: &aad(&header),
            },
        )
        .unwrap();
    format!(
        "{PREFIX}{}",
        URL_SAFE_NO_PAD.encode([header.as_slice(), &ct].concat())
    )
}

#[test]
fn the_right_code_opens_it_and_the_link_shows_nothing_of_the_request() {
    let k = signer(7);
    let f = fields(&k);
    let opened = open(&LINK, CODE, NOW + 60).unwrap();
    assert_eq!(opened.requester, k.address().to_checksum(None));
    assert_eq!(opened.receiving, f.receiving.to_checksum(None));
    assert_eq!(
        (opened.amount.as_str(), opened.amount_wei.as_str()),
        ("0.001", "1000000000000000")
    );
    assert_eq!(
        (opened.chain_id, opened.asset.as_str(), opened.payer),
        (CHAIN_ID, "ETH", None)
    );
    assert_eq!(opened.expires_at, NOW + DEFAULT_VALIDITY_SECS);

    // Nothing readable in the link: not the code, not the amount, not either address, in any form.
    let bytes = URL_SAFE_NO_PAD
        .decode(LINK.strip_prefix(PREFIX).unwrap())
        .unwrap();
    assert_eq!(bytes.len(), ENVELOPE_LEN);
    for needle in [
        k.address().as_slice(),
        f.receiving.as_slice(),
        &f.amount_wei.to_be_bytes::<32>()[24..],
        &f.request_id,
    ] {
        assert!(!bytes.windows(needle.len()).any(|w| w == needle));
    }
    for word in CODE.split(' ') {
        assert!(!LINK.contains(word));
    }
    assert!(!LINK.to_lowercase().contains(&hex::encode(k.address())));
}

#[test]
fn a_wrong_code_or_any_changed_byte_fails_the_same_way() {
    assert_eq!(
        open(&LINK, "abandon ability able about about", NOW),
        Err(RequestError::WrongCode)
    );
    // salt, nonce, ciphertext, tag: all fail the tag
    for at in [2, 2 + SALT_LEN, HEADER_LEN + 3, ENVELOPE_LEN - 1] {
        assert_eq!(
            open(&tamper(&LINK, at), CODE, NOW),
            Err(RequestError::WrongCode),
            "byte {at}"
        );
    }
    // version and suite are refused before any key work
    assert_eq!(
        open(&tamper(&LINK, 0), CODE, NOW),
        Err(RequestError::UnsupportedVersion)
    );
    assert_eq!(
        open(&tamper(&LINK, 1), CODE, NOW),
        Err(RequestError::UnsupportedVersion)
    );
}

#[test]
fn malformed_envelopes_are_refused_unread() {
    let body = LINK.strip_prefix(PREFIX).unwrap();
    assert_eq!(check_envelope(&LINK), Ok(()));
    assert_eq!(
        check_envelope(&format!("{PREFIX}{}", &body[..body.len() - 4])),
        Err(RequestError::Malformed)
    );
    assert_eq!(
        check_envelope(&format!("{}{}", *LINK, "A".repeat(MAX_LINK_CHARS))),
        Err(RequestError::Oversized)
    );
    assert_eq!(
        check_envelope(&format!("{}==", *LINK)),
        Err(RequestError::BadCharset)
    );
    assert_eq!(
        check_envelope(&LINK.replace(PREFIX, "paws://pay/v1/")),
        Err(RequestError::Malformed)
    );
    assert_eq!(
        check_envelope("paws://pay/v2/"),
        Err(RequestError::Malformed)
    );
}

#[test]
fn only_the_requester_can_sign_and_a_signed_field_cannot_change() {
    let (k, other) = (signer(7), signer(8));
    let f = fields(&k);
    assert_eq!(
        seal(&f, &sign(&other, &f), CODE, NOW),
        Err(RequestError::WrongSigner)
    );
    let mut changed = f.clone();
    changed.amount_wei = U256::from(2_000_000_000_000_000u128);
    assert_eq!(
        seal(&changed, &sign(&k, &f), CODE, NOW),
        Err(RequestError::WrongSigner)
    );
    // A hostile requester who knows the code builds the envelope by hand: the signature still decides.
    let forged = seal_raw(&changed.body(), &sign(&k, &f), CODE);
    assert_eq!(open(&forged, CODE, NOW), Err(RequestError::WrongSigner));
    // A v1 signature (different first line) is never a v2 signature.
    let v1 = super::super::Fields {
        request_id: f.request_id,
        recipient: k.address(),
        amount_wei: f.amount_wei,
        created_at: NOW as u32,
    };
    let v1_sig = k
        .sign_message_sync(v1.message().as_bytes())
        .unwrap()
        .as_bytes();
    assert_eq!(seal(&f, &v1_sig, CODE, NOW), Err(RequestError::WrongSigner));
}

#[test]
fn the_clock_rules_hold_at_their_edges() {
    let k = signer(7);
    let f = fields(&k);
    assert_eq!(f.check_time(f.expires_at - 1), Ok(()));
    assert_eq!(f.check_time(f.expires_at), Err(RequestError::Expired));
    assert_eq!(
        f.check_time(NOW - MAX_CLOCK_SKEW_SECS),
        Ok(()),
        "created a little in the future of this clock"
    );
    assert_eq!(
        f.check_time(NOW - MAX_CLOCK_SKEW_SECS - 1),
        Err(RequestError::NotYetValid)
    );
    let week = FieldsV2 {
        expires_at: NOW + MAX_VALIDITY_SECS,
        ..f.clone()
    };
    assert_eq!(week.validate(), Ok(()));
    let longer = FieldsV2 {
        expires_at: NOW + MAX_VALIDITY_SECS + 1,
        ..f.clone()
    };
    assert_eq!(longer.validate(), Err(RequestError::TooLong));
    let backwards = FieldsV2 {
        expires_at: NOW,
        ..f.clone()
    };
    assert_eq!(backwards.validate(), Err(RequestError::BadTime));
    // The payer's clock decides on open: the shared link is expired a day later.
    assert_eq!(
        open(&LINK, CODE, NOW + DEFAULT_VALIDITY_SECS),
        Err(RequestError::Expired)
    );
    assert_eq!(
        seal(&f, &sign(&k, &f), CODE, NOW + DEFAULT_VALIDITY_SECS),
        Err(RequestError::Expired)
    );
}

#[test]
fn fields_are_validated_and_sealing_twice_never_repeats_a_link() {
    let k = signer(7);
    let f = fields(&k);
    for bad in [
        FieldsV2 {
            receiving: Address::ZERO,
            ..f.clone()
        },
        FieldsV2 {
            requester: Address::ZERO,
            ..f.clone()
        },
        FieldsV2 {
            payer: Some(Address::ZERO),
            ..f.clone()
        },
    ] {
        assert_eq!(bad.validate(), Err(RequestError::BadRecipient));
    }
    assert_eq!(
        FieldsV2 {
            amount_wei: U256::ZERO,
            ..f.clone()
        }
        .validate(),
        Err(RequestError::ZeroAmount)
    );
    assert_eq!(
        FieldsV2 {
            amount_wei: U256::from(2u128 * 10u128.pow(18)),
            ..f.clone()
        }
        .validate(),
        Err(RequestError::TooLarge)
    );
    let again = seal(&f, &sign(&k, &f), CODE, NOW).unwrap();
    assert_ne!(again, *LINK, "a fresh salt and nonce every time");
}

#[test]
fn versions_never_cross() {
    assert_eq!(super::super::verify(&LINK), Err(RequestError::NeedsCode));
    let mut b = vec![super::super::VERSION; 1];
    b.resize(143, 0);
    assert_eq!(
        open(&format!("paws://pay/v1/{}", hex::encode(b)), CODE, NOW),
        Err(RequestError::Malformed)
    );
}
