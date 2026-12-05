// @pipeline sign
use super::*;
use alloy_consensus::TxEip1559;
use alloy_primitives::{Bytes, TxKind, U256, address, b256, hex, keccak256};
use alloy_signer::SignerSync;
use zeroize::Zeroizing;

use crate::secrets::{self, Secret};

const PHRASE: &str = "test test test test test test test test test test test junk";
/// Anvil's (and Hardhat's) published addresses for PHRASE, indexes 0 and 1.
const SAVINGS_ADDRESS: Address = address!("f39Fd6e51aad88F6F4ce6aB8827279cffFb92266");
const SPENDING_ADDRESS: Address = address!("70997970C51812dc3A010C7d01b50e0d17dc79C8");
const TO: Address = address!("52908400098527886E0F7030069857D2E4169EE7");
const PROFILE: [u8; 32] = [9; 32];

fn profile() -> crate::secrets::Profile {
    crate::secrets::Profile::standalone(PROFILE)
}
const PIN: &str = "4829";
const NOW: u64 = 1_000_000;

fn phrase() -> Secret {
    Secret::Mnemonic(Zeroizing::new(PHRASE.to_string()))
}

fn key_file() -> KeyFile {
    secrets::seal(
        &phrase(),
        &SAVINGS_ADDRESS.to_checksum(None),
        &profile(),
        PIN,
    )
    .unwrap()
}

/// The transaction viem builds for the vector below (tx/send.ts's shape).
fn tx() -> TxEip1559 {
    TxEip1559 {
        chain_id: CHAIN_ID,
        nonce: 7,
        gas_limit: 21_000,
        max_fee_per_gas: 3_200_000_000,
        max_priority_fee_per_gas: 1_500_000_000,
        to: TxKind::Call(TO),
        value: U256::from(5_000_000_000_000_000u64),
        access_list: Default::default(),
        input: Bytes::new(),
    }
}

fn approval_for(tx: &TxEip1559, from: Address, index: u32) -> Approval {
    Approval {
        unsigned: tx.encoded_for_signing(),
        digest: tx.signature_hash(),
        from,
        account_index: Some(index),
        expires_at_ms: NOW + APPROVAL_TTL_MS,
        purpose: Purpose::Send,
        paired_swap: None,
    }
}

fn sign_approved_default(
    a: &Approval,
    now: u64,
    f: &KeyFile,
    profile: &crate::secrets::Profile,
    pin: &str,
) -> Result<Signed, SignError> {
    sign_approved(a, &policy_check::Policy::default(), now, f, profile, pin)
}

// ---- keys -------------------------------------------------------------------------------------

#[test]
fn derives_the_published_addresses_for_the_test_phrase() {
    assert_eq!(sign::address(&phrase(), 0).unwrap(), SAVINGS_ADDRESS);
    assert_eq!(sign::address(&phrase(), 1).unwrap(), SPENDING_ADDRESS);
}

#[test]
fn new_phrases_are_valid_twelve_words_and_differ() {
    let a = sign::new_phrase();
    let b = sign::new_phrase();
    assert_eq!(a.split(' ').count(), 12);
    assert!(sign::parse_phrase(&a).is_ok());
    assert_ne!(*a, *b);
}

#[test]
fn imported_phrases_are_checked_and_normalised() {
    let typed = "  Test test TEST test test test test test test test test   junk ";
    assert_eq!(sign::parse_phrase(typed).unwrap().as_str(), PHRASE);
    let bad_checksum = "test test test test test test test test test test test test";
    assert_eq!(
        sign::parse_phrase(bad_checksum).err(),
        Some(sign::KeyError::InvalidPhrase)
    );
}

#[test]
fn a_private_key_wallet_has_only_its_one_account() {
    // Anvil's published key for SAVINGS_ADDRESS (public test key).
    let key = sign::parse_private_key(
        "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
    )
    .unwrap();
    let secret = Secret::PrivateKey(key);
    assert_eq!(sign::address(&secret, 0).unwrap(), SAVINGS_ADDRESS);
    assert_eq!(
        sign::address(&secret, 1).err(),
        Some(sign::KeyError::NoSuchAccount)
    );
    assert_eq!(
        sign::parse_private_key("0x1234").err(),
        Some(sign::KeyError::InvalidPrivateKey)
    );
    assert_eq!(
        sign::parse_private_key(&"0".repeat(64)).err(),
        Some(sign::KeyError::InvalidPrivateKey)
    );
}

// ---- bytes: the same as the bridge prepares ---------------------------------------------------

#[test]
fn encodes_and_hashes_exactly_like_viem() {
    // From viem's serializeTransaction + keccak256 for tx() (scratch script, 2026-11-25): the bridge's
    // tx/send.ts builds unsigned bytes and its approval id this way.
    let viem_unsigned = hex!(
        "02f183aa36a7078459682f0084bebc20008252089452908400098527886e0f7030069857d2e4169ee78711c37937e0800080c0"
    );
    let viem_digest = b256!("b30c3c1d36fddca84292e2496e906cb8efb8588e76410fe06bb3509f53f83659");
    assert_eq!(tx().encoded_for_signing(), viem_unsigned);
    assert_eq!(tx().signature_hash(), viem_digest);
    assert_eq!(keccak256(viem_unsigned), viem_digest);
    assert_eq!(decode::unsigned_eip1559(&viem_unsigned).unwrap(), tx());
}

// ---- the signing path -------------------------------------------------------------------------

#[test]
fn signs_exactly_the_approved_bytes() {
    let signed = sign_approved_default(
        &approval_for(&tx(), SAVINGS_ADDRESS, 0),
        NOW,
        &key_file(),
        &profile(),
        PIN,
    )
    .unwrap();
    let back = decode::signed_eip1559(&signed.raw).unwrap();
    assert_eq!(back.tx, tx());
    assert_eq!(back.sender, SAVINGS_ADDRESS);
    assert_eq!(signed.hash, keccak256(&signed.raw));
}

#[test]
fn signs_from_the_spending_account() {
    let signed = sign_approved_default(
        &approval_for(&tx(), SPENDING_ADDRESS, 1),
        NOW,
        &key_file(),
        &profile(),
        PIN,
    )
    .unwrap();
    assert_eq!(
        decode::signed_eip1559(&signed.raw).unwrap().sender,
        SPENDING_ADDRESS
    );
}

#[test]
fn an_expired_approval_is_refused_before_the_key_is_touched() {
    let a = approval_for(&tx(), SAVINGS_ADDRESS, 0);
    // a wrong PIN would fail too; Expired shows the check ran first
    assert_eq!(
        sign_approved_default(&a, a.expires_at_ms + 1, &key_file(), &profile(), "0000").err(),
        Some(SignError::Expired)
    );
    assert!(sign_approved_default(&a, a.expires_at_ms, &key_file(), &profile(), PIN).is_ok());
}

#[test]
fn bytes_changed_after_approval_are_refused() {
    let approved = approval_for(&tx(), SAVINGS_ADDRESS, 0);
    let changes: [(&str, TxEip1559); 6] = [
        (
            "value",
            TxEip1559 {
                value: U256::from(10u64).pow(U256::from(18u64)),
                ..tx()
            },
        ),
        (
            "recipient",
            TxEip1559 {
                to: TxKind::Call(address!("bad0000000000000000000000000000000000bad")),
                ..tx()
            },
        ),
        (
            "gas",
            TxEip1559 {
                gas_limit: 30_000_000,
                ..tx()
            },
        ),
        (
            "max fee",
            TxEip1559 {
                max_fee_per_gas: 10_000_000_000_000,
                ..tx()
            },
        ),
        ("nonce", TxEip1559 { nonce: 8, ..tx() }),
        (
            "data",
            TxEip1559 {
                input: Bytes::from_static(&[0xa9, 0x05, 0x9c, 0xbb]),
                ..tx()
            },
        ),
    ];
    for (what, changed) in changes {
        let a = Approval {
            unsigned: changed.encoded_for_signing(),
            ..approval_for(&tx(), SAVINGS_ADDRESS, 0)
        };
        assert_eq!(a.digest, approved.digest);
        assert_eq!(
            sign_approved_default(&a, NOW, &key_file(), &profile(), PIN).err(),
            Some(SignError::DigestMismatch),
            "{what}"
        );
    }
}

#[test]
fn only_sepolia_is_signed() {
    let mainnet = TxEip1559 {
        chain_id: 1,
        ..tx()
    };
    assert_eq!(
        sign_approved_default(
            &approval_for(&mainnet, SAVINGS_ADDRESS, 0),
            NOW,
            &key_file(),
            &profile(),
            PIN
        )
        .err(),
        Some(SignError::WrongChain)
    );
}

#[test]
fn a_wrong_pin_or_another_profile_is_refused() {
    let a = approval_for(&tx(), SAVINGS_ADDRESS, 0);
    assert_eq!(
        sign_approved_default(&a, NOW, &key_file(), &profile(), "1111").err(),
        Some(SignError::Secret(SecretError::WrongPin))
    );
    assert_eq!(
        sign_approved_default(
            &a,
            NOW,
            &key_file(),
            &crate::secrets::Profile::standalone([1; 32]),
            PIN
        )
        .err(),
        Some(SignError::Secret(SecretError::WrongPin))
    );
}

#[test]
fn the_approved_sender_must_be_the_derived_account() {
    // approved "from savings" but asked to sign with the spending key (or the reverse)
    assert_eq!(
        sign_approved_default(
            &approval_for(&tx(), SAVINGS_ADDRESS, 1),
            NOW,
            &key_file(),
            &profile(),
            PIN
        )
        .err(),
        Some(SignError::SenderMismatch)
    );
    assert_eq!(
        sign_approved_default(
            &approval_for(&tx(), SPENDING_ADDRESS, 0),
            NOW,
            &key_file(),
            &profile(),
            PIN
        )
        .err(),
        Some(SignError::SenderMismatch)
    );
}

#[test]
fn only_canonical_eip1559_bytes_are_accepted() {
    let good = tx().encoded_for_signing();
    let mut trailing = good.clone();
    trailing.push(0);
    let mut legacy = good.clone();
    legacy[0] = 0x01;
    for (bytes, want) in [
        (trailing, decode::DecodeError::Malformed),
        (legacy, decode::DecodeError::UnsupportedType),
        (vec![], decode::DecodeError::Malformed),
        (vec![0x02, 0xc0], decode::DecodeError::Malformed),
    ] {
        let a = Approval {
            unsigned: bytes,
            ..approval_for(&tx(), SAVINGS_ADDRESS, 0)
        };
        assert_eq!(
            sign_approved_default(&a, NOW, &key_file(), &profile(), PIN).err(),
            Some(SignError::Decode(want))
        );
    }
}

#[test]
fn a_signature_moved_onto_other_fields_recovers_a_different_sender() {
    // The after-signing check: if the signed bytes differ from what was approved, the signature
    // recovers someone else, and the field comparison names what changed.
    let key = sign::signer(&phrase(), 0).unwrap();
    let sig = key.sign_hash_sync(&tx().signature_hash()).unwrap();
    let forged = TxEip1559 {
        value: U256::from(1u64),
        ..tx()
    };
    let raw = alloy_eips::eip2718::Encodable2718::encoded_2718(&alloy_consensus::TxEnvelope::from(
        forged.clone().into_signed(sig),
    ));
    let back = decode::signed_eip1559(&raw).unwrap();
    assert_ne!(back.sender, SAVINGS_ADDRESS);
    assert_eq!(first_difference(&tx(), &back.tx), Some("value"));
    assert_eq!(first_difference(&tx(), &tx()), None);
}

// ---- Anvil: the signed bytes are accepted by a real node --------------------------------------

/// Needs `anvil` and `cast` (Foundry). Run: cargo test signing::tests::anvil -- --ignored
#[test]
#[ignore = "needs anvil and cast on PATH"]
fn anvil_accepts_the_signed_transaction() {
    use std::process::{Command, Stdio};
    let port = {
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        l.local_addr().unwrap().port()
    };
    let rpc = format!("http://127.0.0.1:{port}");
    /// Stops anvil and waits for it, even when an assertion below fails.
    struct Anvil(std::process::Child);
    impl Drop for Anvil {
        fn drop(&mut self) {
            self.0.kill().ok();
            self.0.wait().ok();
        }
    }
    let node = Command::new("anvil")
        .args([
            "--chain-id",
            "11155111",
            "--port",
            &port.to_string(),
            "--silent",
        ])
        .stdout(Stdio::null())
        .spawn()
        .expect("anvil on PATH");
    let _node = Anvil(node);
    let cast = |args: &[&str]| -> String {
        let out = Command::new("cast")
            .args(args)
            .args(["--rpc-url", &rpc])
            .output()
            .expect("cast on PATH");
        assert!(
            out.status.success(),
            "cast {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_string()
    };
    for _ in 0..50 {
        if Command::new("cast")
            .args(["chain-id", "--rpc-url", &rpc])
            .output()
            .is_ok_and(|o| o.status.success())
        {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }

    let before: U256 = cast(&["balance", &TO.to_string()]).parse().unwrap();
    for (index, from) in [(0, SAVINGS_ADDRESS), (1, SPENDING_ADDRESS)] {
        let nonce: u64 = cast(&["nonce", &from.to_string()]).parse().unwrap();
        let t = TxEip1559 {
            nonce,
            max_fee_per_gas: 50_000_000_000,
            max_priority_fee_per_gas: 1_000_000_000,
            ..tx()
        };
        let signed = sign_approved_default(
            &approval_for(&t, from, index),
            NOW,
            &key_file(),
            &profile(),
            PIN,
        )
        .unwrap();
        let receipt = cast(&["publish", &format!("0x{}", hex::encode(&signed.raw))]);
        assert!(
            receipt.contains(&format!("{:#x}", signed.hash)),
            "receipt for our hash: {receipt}"
        );
        assert_eq!(
            cast(&["receipt", &format!("{:#x}", signed.hash), "status"]),
            "1 (success)"
        );
    }
    let after: U256 = cast(&["balance", &TO.to_string()]).parse().unwrap();
    assert_eq!(after - before, U256::from(10_000_000_000_000_000u64));
}

// ---- the spending policy (gate 3) -------------------------------------------------------------

mod policy {
    use super::*;
    use crate::signing::policy_check::{self as p, Policy, PolicyError};

    fn eth(milli: u64) -> U256 {
        U256::from(milli) * U256::from(1_000_000_000_000_000u64)
    }

    #[test]
    fn the_default_allows_up_to_0_01_eth_on_sepolia_only() {
        let policy = Policy::default();
        assert!(
            p::check(
                &policy,
                &TxEip1559 {
                    value: eth(10),
                    ..tx()
                }
            )
            .is_ok()
        );
        assert_eq!(
            p::check(
                &policy,
                &TxEip1559 {
                    value: eth(11),
                    ..tx()
                }
            ),
            Err(PolicyError::OverLimit {
                limit_eth: "0.01".into()
            })
        );
        assert_eq!(
            p::check(
                &policy,
                &TxEip1559 {
                    chain_id: 1,
                    ..tx()
                }
            ),
            Err(PolicyError::ChainNotAllowed)
        );
    }

    #[test]
    fn enforces_per_tx_limit_on_verified_erc20_transfers() {
        let policy = Policy::default();
        let usdc: Address = "0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238"
            .parse()
            .unwrap();
        let recip: Address = "0x2222222222222222222222222222222222222222"
            .parse()
            .unwrap();
        let erc20_tx = |units: u128| {
            let mut data = Vec::with_capacity(68);
            data.extend_from_slice(&[0xa9, 0x05, 0x9c, 0xbb]);
            data.extend_from_slice(&[0u8; 12]);
            data.extend_from_slice(recip.as_slice());
            data.extend_from_slice(&U256::from(units).to_be_bytes::<32>());
            TxEip1559 {
                to: TxKind::Call(usdc),
                value: U256::ZERO,
                input: data.into(),
                ..tx()
            }
        };
        assert!(
            p::sepolia_token_meta(usdc).is_some(),
            "sepolia.json token list must load"
        );
        // 10 USDC ($10) is within default 0.01 ETH ($30) cap
        assert!(p::check(&policy, &erc20_tx(10_000_000)).is_ok());
        // 50 USDC ($50) exceeds default 0.01 ETH ($30) cap
        assert_eq!(
            p::check(&policy, &erc20_tx(50_000_000)),
            Err(PolicyError::OverLimit {
                limit_eth: "0.01".into()
            })
        );
    }

    #[test]
    fn check_rejects_bad_chain_and_non_plain_tx() {
        let policy = Policy::default();
        assert_eq!(
            p::check(
                &policy,
                &TxEip1559 {
                    input: Bytes::from_static(&[1]),
                    ..tx()
                }
            ),
            Err(PolicyError::NotAPlainSend)
        );
        assert_eq!(
            p::check(
                &policy,
                &TxEip1559 {
                    to: TxKind::Create,
                    ..tx()
                }
            ),
            Err(PolicyError::NotAPlainSend)
        );
    }

    #[test]
    fn the_signer_refuses_an_approved_send_over_the_limit() {
        // the bytes are exactly the approved ones; the policy still says no
        let big = TxEip1559 {
            value: eth(50),
            ..tx()
        };
        let r = sign_approved(
            &approval_for(&big, SAVINGS_ADDRESS, 0),
            &Policy::default(),
            NOW,
            &key_file(),
            &profile(),
            PIN,
        );
        assert_eq!(
            r.err(),
            Some(SignError::Policy(PolicyError::OverLimit {
                limit_eth: "0.01".into()
            }))
        );
        // a higher limit the user signed lets it through
        let raised = Policy {
            max_per_tx_wei: eth(100),
            ..Policy::default()
        };
        assert!(
            sign_approved(
                &approval_for(&big, SAVINGS_ADDRESS, 0),
                &raised,
                NOW,
                &key_file(),
                &profile(),
                PIN
            )
            .is_ok()
        );
    }

    #[test]
    fn a_signed_policy_loads_only_for_its_wallet_and_owner() {
        let owner = sign::signer(&phrase(), 0).unwrap();
        let raised = Policy {
            max_per_tx_wei: eth(100),
            ..Policy::default()
        };
        let file = p::sign("main", &raised, 1, &owner).unwrap();
        assert_eq!(
            p::load(&file, "main", SAVINGS_ADDRESS, 1),
            Ok(raised.clone())
        );
        // another wallet's name, another owner, an edited limit
        assert_eq!(
            p::load(&file, "other", SAVINGS_ADDRESS, 1),
            Err(PolicyError::Corrupt)
        );
        assert_eq!(
            p::load(&file, "main", SPENDING_ADDRESS, 1),
            Err(PolicyError::BadSignature)
        );
        let edited = p::PolicyFile {
            max_per_tx_wei: eth(1000).to_string(),
            ..file.clone()
        };
        assert_eq!(
            p::load(&edited, "main", SAVINGS_ADDRESS, 1),
            Err(PolicyError::BadSignature)
        );
        // signed by someone else entirely
        let stranger = sign::signer(&phrase(), 7).unwrap();
        let forged = p::sign("main", &raised, 1, &stranger).unwrap();
        assert_eq!(
            p::load(&forged, "main", SAVINGS_ADDRESS, 1),
            Err(PolicyError::BadSignature)
        );
    }

    #[test]
    fn limits_must_be_positive_and_sepolia_only() {
        let owner = sign::signer(&phrase(), 0).unwrap();
        for bad in [
            Policy {
                max_per_tx_wei: U256::ZERO,
                ..Policy::default()
            },
            Policy {
                max_fee_per_tx_wei: U256::ZERO,
                ..Policy::default()
            },
            Policy {
                chains: vec![1],
                ..Policy::default()
            },
            Policy {
                chains: vec![],
                ..Policy::default()
            },
        ] {
            assert_eq!(
                p::sign("main", &bad, 1, &owner).err(),
                Some(PolicyError::InvalidLimits)
            );
        }
    }

    #[test]
    fn limits_above_the_cap_are_refused_whoever_signs_them() {
        let owner = sign::signer(&phrase(), 0).unwrap();
        for over in [
            Policy {
                max_per_tx_wei: U256::from(p::MAX_PER_TX_CAP_WEI) + U256::from(1u8),
                ..Policy::default()
            },
            Policy {
                max_per_tx_wei: U256::MAX >> 1,
                ..Policy::default()
            },
            Policy {
                max_fee_per_tx_wei: U256::from(p::MAX_FEE_CAP_WEI) + U256::from(1u8),
                ..Policy::default()
            },
        ] {
            assert_eq!(
                p::sign("main", &over, 1, &owner).err(),
                Some(PolicyError::AboveCap)
            );
        }
        let at_cap = Policy {
            max_per_tx_wei: U256::from(p::MAX_PER_TX_CAP_WEI),
            ..Policy::default()
        };
        assert!(p::sign("main", &at_cap, 1, &owner).is_ok());
    }

    #[test]
    fn only_the_latest_policy_counts_and_v1_files_are_not_read() {
        let owner = sign::signer(&phrase(), 0).unwrap();
        let loose = Policy {
            max_per_tx_wei: eth(500),
            ..Policy::default()
        };
        let tight = Policy {
            max_per_tx_wei: eth(20),
            ..Policy::default()
        };
        let first = p::sign("main", &loose, 1, &owner).unwrap();
        let second = p::sign("main", &tight, 2, &owner).unwrap();
        assert_eq!(
            p::load(&second, "main", SAVINGS_ADDRESS, 2),
            Ok(tight.clone())
        );
        // the older, looser file put back: refused
        assert_eq!(
            p::load(&first, "main", SAVINGS_ADDRESS, 2),
            Err(PolicyError::RolledBack)
        );
        // a sequence number edited to match: the signature no longer verifies
        let edited = p::PolicyFile {
            seq: Some(2),
            ..first
        };
        assert_eq!(
            p::load(&edited, "main", SAVINGS_ADDRESS, 2),
            Err(PolicyError::BadSignature)
        );

        // v2 (no sequence): read until a v3 policy is set, refused after
        let v2_msg = format!(
            "PAWS spending policy v2\nWallet: main\nMost per transaction (wei): {}\nMost fee per transaction (wei): {}\nNetworks: eip155:{CHAIN_ID}",
            eth(25),
            p::DEFAULT_MAX_FEE_PER_TX_WEI
        );
        let v2 = p::PolicyFile {
            version: 2,
            wallet: "main".into(),
            max_per_tx_wei: eth(25).to_string(),
            max_fee_per_tx_wei: Some(p::DEFAULT_MAX_FEE_PER_TX_WEI.to_string()),
            chains: vec![CHAIN_ID],
            seq: None,
            signature: hex::encode(
                owner
                    .sign_message_sync(v2_msg.as_bytes())
                    .unwrap()
                    .as_bytes(),
            ),
        };
        assert_eq!(
            p::load(&v2, "main", SAVINGS_ADDRESS, 0).map(|p| p.max_per_tx_wei),
            Ok(eth(25))
        );
        assert_eq!(
            p::load(&v2, "main", SAVINGS_ADDRESS, 1),
            Err(PolicyError::RolledBack)
        );

        // v1: its limit never applies; the defaults do
        let v1_msg = format!(
            "PAWS spending policy v1\nWallet: main\nMost per transaction (wei): {}\nNetworks: eip155:{CHAIN_ID}",
            eth(900)
        );
        let v1 = p::PolicyFile {
            version: 1,
            wallet: "main".into(),
            max_per_tx_wei: eth(900).to_string(),
            max_fee_per_tx_wei: None,
            chains: vec![CHAIN_ID],
            seq: None,
            signature: hex::encode(
                owner
                    .sign_message_sync(v1_msg.as_bytes())
                    .unwrap()
                    .as_bytes(),
            ),
        };
        assert_eq!(
            p::load(&v1, "main", SAVINGS_ADDRESS, 0),
            Ok(Policy::default())
        );
        assert!(p::load(&v1, "main", SAVINGS_ADDRESS, 1).is_err());
    }

    #[test]
    fn the_signer_refuses_fees_over_the_policy_cap() {
        let expensive = TxEip1559 {
            gas_limit: 21_000,
            max_fee_per_gas: 3_000_000_000_000, // 21,000 × 3,000 gwei = 0.063 ETH > 0.05 ETH default
            value: eth(1),
            ..tx()
        };
        assert_eq!(
            sign_approved(
                &approval_for(&expensive, SAVINGS_ADDRESS, 0),
                &Policy::default(),
                NOW,
                &key_file(),
                &profile(),
                PIN,
            )
            .err(),
            Some(SignError::Policy(PolicyError::FeeOverLimit {
                fee_eth: "0.063".into(),
                limit_eth: "0.05".into(),
            }))
        );
        let raised = Policy {
            max_fee_per_tx_wei: eth(100),
            ..Policy::default()
        };
        assert!(
            sign_approved(
                &approval_for(&expensive, SAVINGS_ADDRESS, 0),
                &raised,
                NOW,
                &key_file(),
                &profile(),
                PIN,
            )
            .is_ok()
        );
    }
}

#[test]
fn finds_the_account_when_no_index_is_given() {
    let a = Approval {
        account_index: None,
        ..approval_for(&tx(), SPENDING_ADDRESS, 1)
    };
    let signed = sign_approved_default(&a, NOW, &key_file(), &profile(), PIN).unwrap();
    assert_eq!(
        decode::signed_eip1559(&signed.raw).unwrap().sender,
        SPENDING_ADDRESS
    );
    let stranger = Approval {
        account_index: None,
        from: address!("bad0000000000000000000000000000000000bad"),
        ..approval_for(&tx(), SAVINGS_ADDRESS, 0)
    };
    assert_eq!(
        sign_approved_default(&stranger, NOW, &key_file(), &profile(), PIN).err(),
        Some(SignError::SenderMismatch)
    );
}

// ---- swaps (gate 9 for swap steps): calldata built by the real aggregator --------------------

mod swaps {
    use super::*;
    use crate::signing::policy_check::{Policy, PolicyError};
    use crate::signing::swap_check::{self, Step, SwapError};
    use alloy_sol_types::{SolCall, sol};

    sol! { function approve(address spender, uint256 amount); }

    /// backend/src/swap/aggregator.ts buildSwapCalldata / buildApproveCalldata output (scratch script).
    const VECTORS: &str = include_str!("fixtures/swaps.json");

    fn vectors() -> serde_json::Value {
        serde_json::from_str(VECTORS).unwrap()
    }
    fn now_s() -> u64 {
        vectors()["deadline"].as_u64().unwrap() - 600 // ten minutes before the swap's deadline
    }
    fn swap_tx(name: &str) -> TxEip1559 {
        let v = &vectors()[name];
        TxEip1559 {
            to: TxKind::Call(v["to"].as_str().unwrap().parse().unwrap()),
            input: v["data"].as_str().unwrap().parse().unwrap(),
            value: v["value"].as_str().unwrap().parse().unwrap(),
            gas_limit: 300_000,
            ..tx()
        }
    }
    fn check(step: Step, t: &TxEip1559) -> Result<(), SwapError> {
        swap_check::check(step, t, SPENDING_ADDRESS, now_s())
    }

    #[test]
    fn every_shape_the_aggregator_builds_passes() {
        for name in [
            "v3_eth_to_usdc",
            "v3_usdc_dai_to_eth",
            "v2_usdc_to_eth",
            "v2_eth_to_usdc",
            "wrap",
            "unwrap",
        ] {
            assert_eq!(check(Step::Swap, &swap_tx(name)), Ok(()), "{name}");
        }
        assert_eq!(check(Step::Approve, &swap_tx("approve")), Ok(()));
    }

    #[test]
    fn output_to_someone_else_or_no_minimum_is_refused() {
        assert_eq!(
            check(Step::Swap, &swap_tx("v3_to_someone_else")),
            Err(SwapError::WrongRecipient)
        );
        assert_eq!(
            check(Step::Swap, &swap_tx("v3_zero_min")),
            Err(SwapError::NoMinimum)
        );
        // the same swap from another account: the output would go to someone other than the sender
        let t = swap_tx("v2_usdc_to_eth");
        assert_eq!(
            swap_check::check(Step::Swap, &t, SAVINGS_ADDRESS, now_s()),
            Err(SwapError::WrongRecipient)
        );
    }

    #[test]
    fn deadlines_must_be_in_the_near_future() {
        let deadline = vectors()["deadline"].as_u64().unwrap();
        let t = swap_tx("v3_eth_to_usdc");
        assert_eq!(
            swap_check::check(Step::Swap, &t, SPENDING_ADDRESS, deadline),
            Err(SwapError::BadDeadline)
        );
        assert_eq!(
            swap_check::check(Step::Swap, &t, SPENDING_ADDRESS, deadline - 3600),
            Err(SwapError::BadDeadline)
        );
        let v2 = swap_tx("v2_eth_to_usdc");
        assert_eq!(
            swap_check::check(Step::Swap, &v2, SPENDING_ADDRESS, deadline + 1),
            Err(SwapError::BadDeadline)
        );
    }

    #[test]
    fn unknown_routers_calls_and_trailing_bytes_are_refused() {
        let mut t = swap_tx("v3_eth_to_usdc");
        t.to = TxKind::Call(address!("3bfa4769fb09eefc5a80d6e87c3b9c650f7ae48f")); // one digit off the real router
        assert_eq!(check(Step::Swap, &t), Err(SwapError::UnknownRouter));
        let mut trailing = swap_tx("v3_eth_to_usdc");
        let mut data = trailing.input.to_vec();
        data.extend_from_slice(&[0xde, 0xad]);
        trailing.input = data.into();
        assert_eq!(check(Step::Swap, &trailing), Err(SwapError::UnknownCall));
        // a swap's calldata presented as the approval step, and a bare transfer to the router
        assert_eq!(
            check(Step::Approve, &swap_tx("v3_eth_to_usdc")),
            Err(SwapError::UnknownCall)
        );
        let bare = TxEip1559 {
            input: Bytes::new(),
            ..swap_tx("v3_eth_to_usdc")
        };
        assert_eq!(check(Step::Swap, &bare), Err(SwapError::UnknownCall));
    }

    #[test]
    fn eth_sent_must_match_the_swap() {
        let mut t = swap_tx("v3_eth_to_usdc");
        t.value += U256::from(1u8);
        assert_eq!(check(Step::Swap, &t), Err(SwapError::BadValue));
        let mut tokens_in = swap_tx("v2_usdc_to_eth");
        tokens_in.value = U256::from(1u8);
        assert_eq!(check(Step::Swap, &tokens_in), Err(SwapError::BadValue));
    }

    #[test]
    fn approvals_must_be_bounded_to_a_known_router_on_a_listed_token() {
        let approve = |spender: Address, amount: U256| {
            Bytes::from(approveCall { spender, amount }.abi_encode())
        };
        let router: Address = vectors()["v3_eth_to_usdc"]["to"]
            .as_str()
            .unwrap()
            .parse()
            .unwrap();
        let t = swap_tx("approve");
        let unlimited = TxEip1559 {
            input: approve(router, U256::MAX),
            ..t.clone()
        };
        assert_eq!(
            check(Step::Approve, &unlimited),
            Err(SwapError::BadApproval)
        );
        let to_stranger = TxEip1559 {
            input: approve(
                address!("bad0000000000000000000000000000000000bad"),
                U256::from(7u8),
            ),
            ..t.clone()
        };
        assert_eq!(
            check(Step::Approve, &to_stranger),
            Err(SwapError::BadApproval)
        );
        let lookalike_token = TxEip1559 {
            to: TxKind::Call(address!("1c7d4b196cb0c7b01d743fbc6116a902379c7239")),
            ..t.clone()
        };
        assert_eq!(
            check(Step::Approve, &lookalike_token),
            Err(SwapError::UnknownToken)
        );
    }

    #[test]
    fn the_signer_runs_the_swap_checks_and_the_policy() {
        let now_ms = now_s() * 1000;
        let sign = |t: &TxEip1559, purpose: Purpose| {
            let a = Approval {
                purpose,
                expires_at_ms: now_ms + APPROVAL_TTL_MS,
                ..approval_for(t, SPENDING_ADDRESS, 1)
            };
            sign_approved(&a, &Policy::default(), now_ms, &key_file(), &profile(), PIN)
        };
        let good = swap_tx("v3_eth_to_usdc");
        let signed = sign(&good, Purpose::Swap(Step::Swap)).unwrap();
        assert_eq!(decode::signed_eip1559(&signed.raw).unwrap().tx, good);
        assert_eq!(
            sign(&swap_tx("v3_to_someone_else"), Purpose::Swap(Step::Swap)).err(),
            Some(SignError::Swap(SwapError::WrongRecipient))
        );
        // a swap presented as a plain send is refused by the send policy
        assert_eq!(
            sign(&good, Purpose::Send).err(),
            Some(SignError::Policy(PolicyError::NotAPlainSend))
        );
        // ETH put into a swap counts against the per-transaction limit
        let big = TxEip1559 {
            value: U256::from(5u8) * U256::from(10u64).pow(U256::from(16u8)),
            ..good.clone()
        };
        assert_eq!(
            sign(&big, Purpose::Swap(Step::Swap)).err(),
            Some(SignError::Policy(PolicyError::OverLimit {
                limit_eth: "0.01".into()
            }))
        );
    }
    fn paired(name: &str) -> swap_check::PairedSwap {
        let t = swap_tx(name);
        swap_check::PairedSwap {
            to: match t.to {
                TxKind::Call(a) => a,
                TxKind::Create => unreachable!("swap vectors are calls"),
            },
            data: t.input.to_vec(),
            value: t.value,
        }
    }

    /// The fixture's approve: 7 USDC to the V3 router, with its amount replaced.
    fn approve_of(amount: U256) -> TxEip1559 {
        let mut t = swap_tx("approve");
        let a = approveCall::abi_decode(&t.input).unwrap();
        t.input = approveCall {
            spender: a.spender,
            amount,
        }
        .abi_encode()
        .into();
        t
    }

    /// An approval is for exactly its swap's input: the swap's token, router and amount. Anything
    /// more would leave an allowance behind; anything else isn't what the swap spends.
    #[test]
    fn an_approval_must_be_exactly_its_swaps_input() {
        let pair = |t: &TxEip1559, name: &str| {
            swap_check::check_approve_pair(t, &paired(name), SPENDING_ADDRESS, now_s())
        };
        let approve = swap_tx("approve");
        let exact = approveCall::abi_decode(&approve.input).unwrap().amount;
        assert_eq!(pair(&approve, "v3_usdc_dai_to_eth"), Ok(()));
        // one unit more (left over) or less (the swap would fail), each refused
        for amount in [exact + U256::from(1), exact - U256::from(1)] {
            assert_eq!(
                pair(&approve_of(amount), "v3_usdc_dai_to_eth"),
                Err(SwapError::ApprovalMismatch)
            );
        }
        // the V2 swap spends the same 7 USDC through another router
        assert_eq!(
            pair(&approve, "v2_usdc_to_eth"),
            Err(SwapError::ApprovalMismatch)
        );
        // an ETH-in swap, a wrap or an unwrap needs no approval
        for name in ["v3_eth_to_usdc", "v2_eth_to_usdc", "wrap", "unwrap"] {
            assert_eq!(
                pair(&approve, name),
                Err(SwapError::ApprovalMismatch),
                "{name}"
            );
        }
        // the paired swap gets every swap check
        assert_eq!(
            pair(&approve, "v3_to_someone_else"),
            Err(SwapError::WrongRecipient)
        );
    }

    /// The signer refuses an approval without its swap, or with a swap it doesn't match.
    #[test]
    fn the_signer_signs_an_approval_only_with_its_swap() {
        let now_ms = now_s() * 1000;
        let sign = |t: &TxEip1559, swap: Option<swap_check::PairedSwap>| {
            let a = Approval {
                purpose: Purpose::Swap(Step::Approve),
                expires_at_ms: now_ms + APPROVAL_TTL_MS,
                paired_swap: swap,
                ..approval_for(t, SPENDING_ADDRESS, 1)
            };
            sign_approved(&a, &Policy::default(), now_ms, &key_file(), &profile(), PIN)
        };
        let approve = swap_tx("approve");
        let signed = sign(&approve, Some(paired("v3_usdc_dai_to_eth"))).unwrap();
        assert_eq!(decode::signed_eip1559(&signed.raw).unwrap().tx, approve);
        assert_eq!(
            sign(&approve, None).err(),
            Some(SignError::Swap(SwapError::ApprovalMismatch))
        );
        assert_eq!(
            sign(
                &approve_of(U256::MAX - U256::from(1)),
                Some(paired("v3_usdc_dai_to_eth"))
            )
            .err(),
            Some(SignError::Swap(SwapError::ApprovalMismatch))
        );
    }

    /// SG-05: the tokens a swap step spends count against the per-transaction limit, like ETH: the
    /// fixture's 7 USDC (about 0.0023 ETH at the list's rate) passes the default 0.01 ETH limit and
    /// is refused under 0.001 ETH, on the approval and on the swap.
    #[test]
    fn tokens_a_swap_spends_count_against_the_limit() {
        let now_ms = now_s() * 1000;
        let sign = |t: &TxEip1559, step: Step, pol: &Policy| {
            let a = Approval {
                purpose: Purpose::Swap(step),
                expires_at_ms: now_ms + APPROVAL_TTL_MS,
                paired_swap: Some(paired("v3_usdc_dai_to_eth")),
                ..approval_for(t, SPENDING_ADDRESS, 1)
            };
            sign_approved(&a, pol, now_ms, &key_file(), &profile(), PIN)
        };
        let small = Policy {
            max_per_tx_wei: U256::from(10u64).pow(U256::from(15u8)),
            ..Policy::default()
        };
        let over = Some(SignError::Policy(PolicyError::OverLimit {
            limit_eth: "0.001".into(),
        }));
        for (t, step) in [
            (swap_tx("approve"), Step::Approve),
            (swap_tx("v3_usdc_dai_to_eth"), Step::Swap),
        ] {
            assert!(sign(&t, step, &Policy::default()).is_ok(), "{step:?}");
            assert_eq!(sign(&t, step, &small).err(), over, "{step:?}");
        }
        assert_eq!(
            swap_check::token_spent(Step::Swap, &swap_tx("v3_usdc_dai_to_eth")).map(|(_, a)| a),
            Some(
                approveCall::abi_decode(&swap_tx("approve").input)
                    .unwrap()
                    .amount
            )
        );
        assert_eq!(
            swap_check::token_spent(Step::Swap, &swap_tx("v3_eth_to_usdc")),
            None
        );
    }

    #[test]
    fn a_swap_paying_with_a_token_counts_against_the_limit() {
        // What a token-in swap pays is read from its calldata; ETH-in swaps and wrap/unwrap are not token payments.
        let (token, amount) =
            swap_check::paid_token(&swap_tx("v3_usdc_dai_to_eth")).expect("a USDC-in swap");
        assert!(!amount.is_zero());
        assert!(swap_check::paid_token(&swap_tx("v2_usdc_to_eth")).is_some());
        for name in ["v3_eth_to_usdc", "v2_eth_to_usdc", "wrap", "unwrap"] {
            assert_eq!(swap_check::paid_token(&swap_tx(name)), None, "{name}");
        }
        assert!(crate::signing::policy_check::sepolia_token_meta(token).is_some());

        let now_ms = now_s() * 1000;
        let sign_with = |limit_wei: U256| {
            let t = swap_tx("v3_usdc_dai_to_eth");
            let a = Approval {
                purpose: Purpose::Swap(Step::Swap),
                expires_at_ms: now_ms + APPROVAL_TTL_MS,
                paired_swap: Some(paired("v3_usdc_dai_to_eth")),
                ..approval_for(&t, SPENDING_ADDRESS, 1)
            };
            let policy = Policy {
                max_per_tx_wei: limit_wei,
                ..Policy::default()
            };
            sign_approved(&a, &policy, now_ms, &key_file(), &profile(), PIN)
        };
        // A limit far below the swap's token value refuses it; a generous one signs it.
        assert!(matches!(
            sign_with(U256::from(1u8)).err(),
            Some(SignError::Policy(PolicyError::OverLimit { .. }))
        ));
        assert!(sign_with(U256::from(10u64).pow(U256::from(24u8))).is_ok());
    }

    #[test]
    fn token_swaps_require_their_remembered_pair_and_fee_cap() {
        let now_ms = now_s() * 1000;
        let sign_step = |t: &TxEip1559, pair: Option<swap_check::PairedSwap>, pol: &Policy| {
            let a = Approval {
                purpose: Purpose::Swap(Step::Swap),
                expires_at_ms: now_ms + APPROVAL_TTL_MS,
                paired_swap: pair,
                ..approval_for(t, SPENDING_ADDRESS, 1)
            };
            sign_approved(&a, pol, now_ms, &key_file(), &profile(), PIN)
        };
        let tok_swap = swap_tx("v3_usdc_dai_to_eth");
        // Missing remembered pair (e.g. skipped approve after restart) is refused.
        assert_eq!(
            sign_step(&tok_swap, None, &Policy::default()).err(),
            Some(SignError::Swap(SwapError::MissingApprovalPair))
        );
        // Changed calldata (e.g. a different swap) is refused.
        assert_eq!(
            sign_step(
                &tok_swap,
                Some(paired("v2_usdc_to_eth")),
                &Policy::default()
            )
            .err(),
            Some(SignError::Swap(SwapError::ApprovalMismatch))
        );
        // Matching remembered pair is signed.
        assert!(
            sign_step(
                &tok_swap,
                Some(paired("v3_usdc_dai_to_eth")),
                &Policy::default()
            )
            .is_ok()
        );
        // Fee over policy cap is refused on swap steps too.
        let high_fee = TxEip1559 {
            gas_limit: 300_000,
            max_fee_per_gas: 200_000_000_000, // 300,000 × 200 gwei = 0.06 ETH > 0.05 ETH
            ..tok_swap
        };
        assert_eq!(
            sign_step(
                &high_fee,
                Some(paired("v3_usdc_dai_to_eth")),
                &Policy::default()
            )
            .err(),
            Some(SignError::Policy(PolicyError::FeeOverLimit {
                fee_eth: "0.06".into(),
                limit_eth: "0.05".into(),
            }))
        );
        // ETH-in, wrap, and unwrap never need a remembered approval pair.
        let wide_spend = Policy {
            max_per_tx_wei: U256::from(1_000_000_000_000_000_000u64),
            ..Policy::default()
        };
        for name in ["v3_eth_to_usdc", "v2_eth_to_usdc", "wrap", "unwrap"] {
            assert!(
                sign_step(&swap_tx(name), None, &wide_spend).is_ok(),
                "{name}"
            );
        }
    }
}

// ---- scheduled payments (Lane B): the session key redeems exactly the schedule's grant --------------

mod schedules {
    use super::*;
    use crate::signing::grant::{self, GrantTerms, Schedule, StoredDelegation};
    use crate::signing::policy_check::{Policy, PolicyError};
    use crate::signing::schedule_check::{self as sc, ScheduleError, ScheduleTerms};
    use alloy_signer_local::PrivateKeySigner;

    const RECIPIENT: Address = address!("bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
    const AMOUNT: u64 = 1_000_000_000_000_000; // 0.001 ETH
    // anvil's first test key (public), standing in for the wallet's session key
    const SESSION_KEY: [u8; 32] =
        hex!("ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80");

    fn session() -> PrivateKeySigner {
        PrivateKeySigner::from_bytes(&SESSION_KEY.into()).unwrap()
    }
    fn agent() -> PrivateKeySigner {
        sign::agent(&phrase()).unwrap()
    }
    fn terms() -> ScheduleTerms {
        ScheduleTerms {
            authorization_id: "auth-1".into(),
            account: session().address(),
            recipient: RECIPIENT,
            max_amount_wei: U256::from(AMOUNT),
            fee_cap_wei: U256::from(200_000u64 * 1_000_000_000), // 200k gas at 1 gwei
        }
    }
    fn grant_for(payee: Address, amount: u64, delegate: Address) -> StoredDelegation {
        let d = grant::grant(&GrantTerms {
            agent: agent().address(),
            session: delegate,
            payee,
            asset: crate::signing::batch_amounts::Asset::Eth,
            amount: U256::from(amount),
            schedule: Schedule::Window {
                after: 1_800_000_000,
                before: 1_800_003_600,
            },
            nonce: U256::ZERO,
            salt: U256::from(1),
        })
        .unwrap();
        StoredDelegation::new(&d, grant::sign(&d, &agent()).unwrap())
    }
    fn the_grant() -> StoredDelegation {
        grant_for(RECIPIENT, AMOUNT, session().address())
    }
    fn redemption(g: &StoredDelegation) -> TxEip1559 {
        TxEip1559 {
            to: TxKind::Call(grant::DELEGATION_MANAGER),
            value: U256::ZERO,
            input: g.redemption_calldata().unwrap().into(),
            gas_limit: 200_000,
            max_fee_per_gas: 1_000_000_000,
            max_priority_fee_per_gas: 1_000_000,
            ..tx()
        }
    }
    fn sign_with(
        t: &TxEip1559,
        g: &StoredDelegation,
        terms: &ScheduleTerms,
        policy: &Policy,
    ) -> Result<sc::ScheduledSigned, ScheduleError> {
        sc::sign_redemption(
            terms,
            policy,
            U256::from(AMOUNT),
            g,
            &t.encoded_for_signing(),
            t.signature_hash(),
            &session(),
        )
    }
    fn sign(t: &TxEip1559) -> Result<sc::ScheduledSigned, ScheduleError> {
        sign_with(t, &the_grant(), &terms(), &Policy::default())
    }

    #[test]
    fn the_session_key_signs_exactly_the_grants_redemption() {
        let t = redemption(&the_grant());
        let s = sign(&t).unwrap();
        let back = decode::signed_eip1559(&s.raw).unwrap();
        assert_eq!((back.tx, back.sender, s.nonce), (t, session().address(), 7));
    }

    #[test]
    fn anything_but_that_redemption_is_refused() {
        let good = redemption(&the_grant());
        let mut flipped = good.input.to_vec();
        let last = flipped.len() - 1;
        flipped[last] ^= 1;
        let cases: [(TxEip1559, ScheduleError); 7] = [
            (
                TxEip1559 {
                    chain_id: 1,
                    ..good.clone()
                },
                ScheduleError::WrongChain,
            ),
            (
                TxEip1559 {
                    to: TxKind::Call(RECIPIENT),
                    ..good.clone()
                },
                ScheduleError::NotRedemption,
            ),
            (
                TxEip1559 {
                    value: U256::from(1u8),
                    ..good.clone()
                },
                ScheduleError::NotRedemption,
            ),
            (
                TxEip1559 {
                    input: flipped.into(),
                    ..good.clone()
                },
                ScheduleError::NotRedemption,
            ),
            (
                // another grant's redemption (another payee), even one the agent signed
                redemption(&grant_for(
                    address!("bad0000000000000000000000000000000000bad"),
                    AMOUNT,
                    session().address(),
                )),
                ScheduleError::NotRedemption,
            ),
            (
                TxEip1559 {
                    max_fee_per_gas: 1_000_000_001,
                    ..good.clone()
                },
                ScheduleError::OverFeeCap,
            ),
            (
                TxEip1559 {
                    gas_limit: 30_000_000,
                    ..good.clone()
                },
                ScheduleError::OverFeeCap,
            ),
        ];
        for (t, want) in cases {
            assert_eq!(sign(&t).err(), Some(want.clone()), "{want}");
        }
        // the prepared bytes must hash to the given digest
        let other = TxEip1559 {
            nonce: 8,
            ..good.clone()
        };
        let r = sc::sign_redemption(
            &terms(),
            &Policy::default(),
            U256::from(AMOUNT),
            &the_grant(),
            &good.encoded_for_signing(),
            other.signature_hash(),
            &session(),
        );
        assert_eq!(r.err(), Some(ScheduleError::DigestMismatch));
    }

    #[test]
    fn the_grant_must_pay_this_schedules_recipient_and_amount() {
        for g in [
            grant_for(
                address!("bad0000000000000000000000000000000000bad"),
                AMOUNT,
                session().address(),
            ),
            grant_for(RECIPIENT, AMOUNT * 2, session().address()),
        ] {
            assert_eq!(
                sign_with(&redemption(&g), &g, &terms(), &Policy::default()).err(),
                Some(ScheduleError::GrantMismatch)
            );
        }
    }

    #[test]
    fn the_wallet_spending_policy_applies_to_every_run() {
        let lower = Policy {
            max_per_tx_wei: U256::from(AMOUNT / 2),
            ..Policy::default()
        };
        let g = the_grant();
        assert_eq!(
            sign_with(&redemption(&g), &g, &terms(), &lower).err(),
            Some(ScheduleError::Policy(PolicyError::OverLimit {
                limit_eth: "0.0005".into()
            }))
        );
    }

    #[test]
    fn only_the_grants_delegate_and_the_schedules_sender_signs() {
        // a grant to another session key
        let g = grant_for(
            RECIPIENT,
            AMOUNT,
            address!("5e55000000000000000000000000000000005e55"),
        );
        assert_eq!(
            sign_with(&redemption(&g), &g, &terms(), &Policy::default()).err(),
            Some(ScheduleError::WrongAccount)
        );
        // a schedule whose sender is another address
        let elsewhere = ScheduleTerms {
            account: SPENDING_ADDRESS,
            ..terms()
        };
        let g = the_grant();
        assert_eq!(
            sign_with(&redemption(&g), &g, &elsewhere, &Policy::default()).err(),
            Some(ScheduleError::WrongAccount)
        );
    }
}
