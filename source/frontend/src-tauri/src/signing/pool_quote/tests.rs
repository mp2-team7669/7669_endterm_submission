// @pipeline sign
use alloy_primitives::{Address, B256, Bytes, U256, address};
use alloy_sol_types::SolValue;

use super::*;

const NOW: u64 = 1_800_000_000_000;
const RECIPIENT: Address = address!("0000000000000000000000000000000000000044");
const FEE_RECIPIENT: Address = address!("0000000000000000000000000000000000000045");

fn quote() -> WithdrawalQuote {
    WithdrawalQuote {
        display_recipient: RECIPIENT,
        display_fee: U256::from(10),
        data: Bytes::from((RECIPIENT, FEE_RECIPIENT, U256::from(10), U256::ZERO).abi_encode()),
        asset: NATIVE_ETH,
        expires_at_ms: NOW + 60_000,
        gross: U256::from(910),
        net: U256::from(900),
        signature: "0x107577f98b81d452167ba02b388520bde23aa06a387ea1faf99ced0109bfc4370387f347d05872b274b11337531121e2bc19d16b2e47212a4b53874bf6e54c4d1b".parse().unwrap(),
    }
}

fn policy() -> WithdrawalPolicy {
    WithdrawalPolicy {
        recipient: RECIPIENT,
        net: U256::from(900),
        max_fee: U256::from(10),
        note_value: U256::from(1000),
        commitment: B256::with_last_byte(1),
        nullifier: B256::with_last_byte(2),
    }
}

fn signer() -> Address {
    address!("6350872d7465864689dEf650443026f2f73A08DA")
}

#[test]
fn validates_upstream_quote_and_keeps_change() {
    let quote = quote();
    let expected: B256 = "0x8ec5cff3c6bd129af40c0d59dbb53299e595eb31e51c3b7c9f8ab4173668b0eb"
        .parse()
        .unwrap();
    assert_eq!(quote.signing_hash(), expected);
    let approval = quote.validate(&policy(), signer(), NOW).unwrap();
    assert_eq!(approval.change(), U256::from(90));
    assert_eq!(approval.receipt(), (U256::from(910), U256::from(900)));
}

#[test]
fn rejects_expiry_signer_and_changed_display_routing() {
    let policy = policy();
    let signer = signer();
    let mut quote = quote();
    assert_eq!(
        quote.validate(&policy, signer, quote.expires_at_ms).err(),
        Some(QuoteError::Expired)
    );
    assert_eq!(
        quote.validate(&policy, FEE_RECIPIENT, NOW).err(),
        Some(QuoteError::Signer)
    );
    quote.display_recipient = FEE_RECIPIENT;
    assert_eq!(
        quote.validate(&policy, signer, NOW).err(),
        Some(QuoteError::Routing)
    );
}

#[test]
fn rejects_fee_above_reviewed_cap_and_note_without_change() {
    let mut policy = policy();
    let quote = quote();
    policy.max_fee = U256::from(9);
    assert_eq!(
        quote.validate(&policy, signer(), NOW).err(),
        Some(QuoteError::Value)
    );
    policy.max_fee = U256::from(10);
    policy.note_value = U256::from(910);
    assert_eq!(
        quote.validate(&policy, signer(), NOW).err(),
        Some(QuoteError::Value)
    );
}

#[test]
fn rejects_changed_signed_bytes_and_binds_the_note_to_the_approval() {
    let mut policy = policy();
    let mut quote = quote();
    let before = quote.validate(&policy, signer(), NOW).unwrap().digest();
    policy.nullifier = B256::with_last_byte(3);
    assert_ne!(
        before,
        quote.validate(&policy, signer(), NOW).unwrap().digest()
    );
    quote.data = Bytes::from((RECIPIENT, RECIPIENT, U256::from(10), U256::ZERO).abi_encode());
    assert_eq!(
        quote.validate(&policy, signer(), NOW).err(),
        Some(QuoteError::Signer)
    );
}

#[test]
fn parses_and_verifies_the_real_sepolia_quote() {
    let response: serde_json::Value =
        serde_json::from_str(include_str!("sepolia_quote.json")).unwrap();
    let mut policy = policy();
    policy.net = U256::from(9_000_000_000_000_000u64);
    policy.max_fee = U256::from(9_000_010_500_000u64);
    policy.note_value = U256::from(10_000_000_000_000_000u64);
    let quote = WithdrawalQuote::from_response(&response).unwrap();
    let checked = quote
        .validate_pinned(&policy, quote.expires_at_ms - 1)
        .unwrap();
    assert_eq!(checked.change(), U256::from(990_999_989_500_000u64));
    assert_eq!(
        quote.validate_pinned(&policy, quote.expires_at_ms).err(),
        Some(QuoteError::Expired)
    );
}

#[test]
fn rejects_malformed_envelope_and_wrong_processor() {
    let mut response: serde_json::Value =
        serde_json::from_str(include_str!("sepolia_quote.json")).unwrap();
    response["feeAmount"] = "1".into();
    assert_eq!(
        WithdrawalQuote::from_response(&response).err(),
        Some(QuoteError::Value)
    );
    response["feeAmount"] = response["feeCommitment"]["feeAmount"].clone();
    response["processor"] = FEE_RECIPIENT.to_string().into();
    assert_eq!(
        WithdrawalQuote::from_response(&response).err(),
        Some(QuoteError::Routing)
    );
}

#[test]
fn binds_the_proof_to_the_approved_quote_and_verified_roots() {
    let quote = quote();
    let approved = quote.validate(&policy(), signer(), NOW).unwrap();
    let note = NoteData {
        hint: B256::with_last_byte(7),
        data: Bytes::from(vec![8, 9]),
    };
    let binding = ProofBinding {
        approved_digest: approved.digest(),
        change_commitment: B256::with_last_byte(3),
        state_root: B256::with_last_byte(4),
        keystore_root: B256::with_last_byte(5),
        association_root: B256::with_last_byte(6),
        change_note: &note,
    };
    let signals = [
        U256::from(2),
        U256::from(3),
        U256::from(4),
        U256::from(5),
        U256::from(6),
        U256::from(910),
        U256::from_be_slice(NATIVE_ETH.as_slice()),
        U256::from_str_radix(
            "19e240c6c81bd9997b2ae16d5216a5cd869d7e60ffa64d7226c4749262987945",
            16,
        )
        .unwrap(),
    ];
    assert_eq!(approved.check_proof(&binding, &signals, NOW), Ok(()));
    for index in 0..signals.len() {
        let mut changed = signals;
        changed[index] += U256::ONE;
        assert_eq!(
            approved.check_proof(&binding, &changed, NOW),
            Err(QuoteError::ProofMismatch)
        );
    }
    assert_eq!(
        approved.check_proof(&binding, &signals, NOW + 60_000),
        Err(QuoteError::Expired)
    );
}

#[test]
fn direct_withdrawal_pays_the_recipient_as_processor_with_no_fee() {
    let direct = CheckedWithdrawal::direct(&policy(), NOW).unwrap();
    assert_eq!(direct.receipt(), (U256::from(900), U256::from(900)));
    assert_eq!(direct.change(), U256::from(100));
    assert_eq!(direct.processor(), RECIPIENT);
    assert!(direct.routing().is_empty());
    // The proof's context binds the recipient as processor, never the relay contract.
    let note = NoteData {
        hint: B256::ZERO,
        data: Bytes::from_static(&[1]),
    };
    let expected = U256::from_be_bytes(
        keccak256(
            (
                TransactParams {
                    processor: RECIPIENT,
                    data: Bytes::new(),
                },
                vec![note.clone()],
            )
                .abi_encode_params(),
        )
        .0,
    ) % BN254_ORDER;
    assert_eq!(direct.context(&note), expected);
    let relayed = quote().validate(&policy(), signer(), NOW).unwrap();
    assert_ne!(relayed.context(&note), expected);
    assert_ne!(relayed.digest(), direct.digest());
}

#[test]
fn direct_withdrawal_refuses_the_whole_note_or_nothing() {
    for net in [0u64, 1000, 1001] {
        let p = WithdrawalPolicy {
            net: U256::from(net),
            ..policy()
        };
        assert_eq!(
            CheckedWithdrawal::direct(&p, NOW).err(),
            Some(QuoteError::Value)
        );
    }
}
