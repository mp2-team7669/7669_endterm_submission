use super::*;

const KEY: [u8; 32] = [7u8; 32];

fn b64(bytes: &[u8]) -> String {
    URL_SAFE_NO_PAD.encode(bytes)
}

fn key_of(link: GiftLink) -> [u8; 32] {
    match link {
        GiftLink::Plain(k) => *k,
        GiftLink::Sealed { .. } => panic!("expected a plain link"),
    }
}

#[test]
fn plain_round_trip() {
    let link = plain_link(&KEY);
    assert!(link.starts_with("paws://gift/v1/"));
    assert_eq!(link.len(), "paws://gift/v1/11155111.k.".len() + 43);
    assert_eq!(key_of(parse_link(&link).unwrap()), KEY);
    let legacy = format!("paws://gift/v1#{}", link.strip_prefix(PREFIX).unwrap());
    assert_eq!(key_of(parse_link(&legacy).unwrap()), KEY);
}

#[test]
fn sealed_round_trip_and_wrong_code() {
    let code = new_code();
    let link = sealed_link(&KEY, &code).unwrap();
    let GiftLink::Sealed { salt, sealed } = parse_link(&link).unwrap() else {
        panic!("expected a sealed link")
    };
    assert_eq!(*open_sealed(&salt, &sealed, &code).unwrap(), KEY);
    let other = new_code();
    assert!(matches!(
        open_sealed(&salt, &sealed, &other),
        Err(LinkError::WrongCode)
    ));
}

#[test]
fn code_normalisation() {
    let link = sealed_link(&KEY, "abandon ability able about above").unwrap();
    let GiftLink::Sealed { salt, sealed } = parse_link(&link).unwrap() else {
        panic!("expected a sealed link")
    };
    let typed = "  Abandon ABILITY\table  about\nabove ";
    assert_eq!(*open_sealed(&salt, &sealed, typed).unwrap(), KEY);
}

#[test]
fn new_code_is_five_bip39_words() {
    let a = new_code();
    let words: Vec<&str> = a.split(' ').collect();
    assert_eq!(words.len(), 5);
    for w in words {
        assert!(English::get_index(w).is_ok(), "{w}");
    }
    assert_ne!(*a, *new_code());
}

#[test]
fn hostile_links_refused() {
    let good_key = b64(&KEY);
    let sealed = sealed_link(&KEY, "abandon ability able about above").unwrap();
    let sealed_tail = sealed.strip_prefix(PREFIX).unwrap().to_owned();
    let parts: Vec<&str> = sealed_tail.split('.').collect();
    let (salt, body) = (parts[2], parts[3]);
    let cases: Vec<(String, LinkError)> = vec![
        (
            format!("http://gift/v1#11155111.k.{good_key}"),
            LinkError::Malformed,
        ),
        (
            format!("PAWS://gift/v1#11155111.k.{good_key}"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gifts/v1#11155111.k.{good_key}"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v2#11155111.k.{good_key}"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1/extra/11155111.k.{good_key}"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1?x=1#11155111.k.{good_key}"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#1.k.{good_key}"),
            LinkError::WrongChain,
        ),
        (
            format!("paws://gift/v1#11155111.k.{}", &good_key[..42]),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#11155111.k.{good_key}A"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#11155111.k.{}*", &good_key[..42]),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#11155111.k.{good_key}="),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#11155111.x.{good_key}"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#11155111.k.{good_key}.extra"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#11155111.c.{}.{body}", &salt[..21]),
            LinkError::Malformed,
        ),
        (
            format!(
                "paws://gift/v1#11155111.c.{salt}.{}",
                &body[..body.len() - 4]
            ),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#11155111.c.{salt}.{body}.x"),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#11155111.k.{good_key}{}", "A".repeat(10_000)),
            LinkError::Malformed,
        ),
        (
            format!("pаws://gift/v1#11155111.k.{good_key}"),
            LinkError::Malformed,
        ), // Cyrillic а
        (
            format!("paws://gift/v1#11155111.k.{good_key} "),
            LinkError::Malformed,
        ),
        (
            format!("paws://gift/v1#+11155111.k.{good_key}"),
            LinkError::Malformed,
        ),
        (String::new(), LinkError::Malformed),
    ];
    for (input, want) in cases {
        let got = parse_link(&input).err();
        assert_eq!(got, Some(want), "{}", &input[..input.len().min(80)]);
    }
}

#[test]
fn relabel_and_chain_swap_refused() {
    let sealed = sealed_link(&KEY, "abandon ability able about above").unwrap();
    let tail = sealed.strip_prefix(PREFIX).unwrap();
    let parts: Vec<&str> = tail.split('.').collect();
    // A sealed payload passed off as a plain key: wrong length, refused.
    let relabelled = format!("{PREFIX}11155111.k.{}", parts[3]);
    assert_eq!(parse_link(&relabelled).err(), Some(LinkError::Malformed));
    // Opening under another chain's associated data fails the tag.
    let GiftLink::Sealed { salt, sealed } = parse_link(&sealed).unwrap() else {
        panic!()
    };
    assert!(
        open_with_aad(
            &salt,
            &sealed,
            "abandon ability able about above",
            b"paws/gift/v1|1"
        )
        .is_err()
    );
}

#[test]
fn no_secret_in_debug_or_errors() {
    let link = plain_link(&KEY);
    let parsed = parse_link(&link).unwrap();
    let shown = format!("{parsed:?}");
    let k = b64(&KEY);
    for i in 0..k.len() - 8 {
        assert!(!shown.contains(&k[i..i + 8]));
    }
    for e in [
        LinkError::Malformed,
        LinkError::WrongChain,
        LinkError::WrongCode,
        LinkError::CodeRequired,
    ] {
        assert!(!e.to_string().contains(&k[..8]));
    }
}

/// Times one `open_sealed` (run with --release --ignored --nocapture) to tune the KDF.
#[test]
#[ignore]
fn kdf_timing() {
    let link = sealed_link(&KEY, "abandon ability able about above").unwrap();
    let GiftLink::Sealed { salt, sealed } = parse_link(&link).unwrap() else {
        panic!()
    };
    let t = std::time::Instant::now();
    open_sealed(&salt, &sealed, "abandon ability able about above").unwrap();
    println!(
        "open_sealed: {:?} (m={KDF_MEMORY_KIB} KiB, t={KDF_ITERATIONS})",
        t.elapsed()
    );
}

mod sweep {
    use super::super::*;
    use crate::signing::sign::sign_eip1559;
    use alloy_consensus::TxEip1559;
    use alloy_eips::eip2930::{AccessList, AccessListItem};
    use alloy_primitives::{Address, Bytes, TxKind, U256, address};
    use alloy_signer_local::PrivateKeySigner;

    const MINE: Address = address!("0x70997970C51812dc3A010C7d01b50e0d17dc79C8");
    const AGENT: Address = address!("0xB22b4ccA89521fF56015f9f887A1430C203fA80f");
    const MAX_FEE: u128 = 2_000_000_000;
    const BALANCE: u128 = 10_000_000_000_000_000;

    fn key() -> PrivateKeySigner {
        PrivateKeySigner::from_bytes(&[9u8; 32].into()).unwrap()
    }

    fn tx() -> TxEip1559 {
        TxEip1559 {
            chain_id: 11_155_111,
            nonce: 0,
            gas_limit: 21_000,
            max_fee_per_gas: MAX_FEE,
            max_priority_fee_per_gas: 1_000_000,
            to: TxKind::Call(MINE),
            value: U256::from(BALANCE - 21_000 * MAX_FEE),
            access_list: AccessList::default(),
            input: Bytes::new(),
        }
    }

    fn sweep(t: TxEip1559) -> Sweep {
        use alloy_consensus::SignableTransaction;
        let mut unsigned = Vec::new();
        t.encode_for_signing(&mut unsigned);
        Sweep {
            unsigned,
            balance: U256::from(BALANCE),
        }
    }

    fn check(t: TxEip1559) -> Result<TxEip1559, SweepError> {
        sweep_check(&sweep(t), &[MINE], &[MINE], &Policy::default())
    }

    #[test]
    fn accepts_exact_sweep() {
        assert!(check(tx()).is_ok());
    }

    #[test]
    fn refuses_other_destinations() {
        assert_eq!(
            check(TxEip1559 {
                to: TxKind::Call(AGENT),
                ..tx()
            })
            .err(),
            Some(SweepError::NotYourAccount)
        );
        assert_eq!(
            check(TxEip1559 {
                to: TxKind::Create,
                ..tx()
            })
            .err(),
            Some(SweepError::NotYourAccount)
        );
        assert_eq!(
            sweep_check(&sweep(tx()), &[], &[], &Policy::default()).err(),
            Some(SweepError::NotYourAccount)
        );
    }

    #[test]
    fn a_sweep_to_anyone_but_the_wallet_is_held_to_the_spending_limit() {
        // audit M-7: a stealth sweep to a contact is spending; one into your own account isn't.
        let tight = Policy {
            max_per_tx_wei: U256::from(1_000_000_000u64),
            ..Policy::default()
        };
        let to_contact = TxEip1559 {
            to: TxKind::Call(AGENT),
            ..tx()
        };
        assert!(sweep_check(&sweep(tx()), &[MINE], &[MINE], &tight).is_ok());
        assert!(matches!(
            sweep_check(&sweep(to_contact.clone()), &[AGENT], &[MINE], &tight).err(),
            Some(SweepError::Policy(PolicyError::OverLimit { .. }))
        ));
        assert!(sweep_check(&sweep(to_contact), &[AGENT], &[MINE], &Policy::default()).is_ok());
    }

    #[test]
    fn refuses_data_and_access_lists() {
        assert_eq!(
            check(TxEip1559 {
                input: Bytes::from(vec![0xa9]),
                ..tx()
            })
            .err(),
            Some(SweepError::HasData)
        );
        let list = AccessList(vec![AccessListItem {
            address: MINE,
            storage_keys: vec![],
        }]);
        assert_eq!(
            check(TxEip1559 {
                access_list: list,
                ..tx()
            })
            .err(),
            Some(SweepError::HasData)
        );
    }

    #[test]
    fn accepts_new_account_gas_with_its_fee_reserved() {
        let fresh = TxEip1559 {
            gas_limit: NEW_ACCOUNT_TRANSFER_GAS,
            value: U256::from(BALANCE - u128::from(NEW_ACCOUNT_TRANSFER_GAS) * MAX_FEE),
            ..tx()
        };
        assert!(check(fresh.clone()).is_ok());
        // the value must leave exactly that limit's fee behind, not 21,000's
        assert!(
            check(TxEip1559 {
                value: U256::from(BALANCE - 21_000 * MAX_FEE),
                ..fresh
            })
            .is_err()
        );
    }

    #[test]
    fn refuses_other_gas_and_chains() {
        assert_eq!(
            check(TxEip1559 {
                gas_limit: 21_001,
                ..tx()
            })
            .err(),
            Some(SweepError::WrongGas)
        );
        assert_eq!(
            check(TxEip1559 {
                chain_id: 1,
                ..tx()
            })
            .err(),
            Some(SweepError::WrongChain)
        );
    }

    #[test]
    fn value_must_leave_exactly_the_fee() {
        let v = tx().value;
        assert_eq!(
            check(TxEip1559 {
                value: v + U256::from(1),
                ..tx()
            })
            .err(),
            Some(SweepError::ValueMismatch)
        );
        assert_eq!(
            check(TxEip1559 {
                value: v - U256::from(1),
                ..tx()
            })
            .err(),
            Some(SweepError::ValueMismatch)
        );
    }

    #[test]
    fn too_small_to_cover_the_fee() {
        let s = Sweep {
            balance: U256::from(21_000 * MAX_FEE),
            ..sweep(TxEip1559 {
                value: U256::ZERO,
                ..tx()
            })
        };
        assert_eq!(
            sweep_check(&s, &[MINE], &[MINE], &Policy::default()).err(),
            Some(SweepError::TooSmall)
        );
        assert!(SweepError::TooSmall.to_string().contains("too small"));
    }

    #[test]
    fn refuses_fees_over_the_policy_cap() {
        let high_fee = 3_000_000_000_000u128; // 21,000 × 3,000 gwei = 0.063 ETH > 0.05 ETH default
        let balance = 100_000_000_000_000_000u128;
        let s = Sweep {
            balance: U256::from(balance),
            ..sweep(TxEip1559 {
                max_fee_per_gas: high_fee,
                value: U256::from(balance - 21_000u128 * high_fee),
                ..tx()
            })
        };
        assert_eq!(
            sweep_check(&s, &[MINE], &[MINE], &Policy::default()).err(),
            Some(SweepError::Policy(PolicyError::FeeOverLimit {
                fee_eth: "0.063".into(),
                limit_eth: "0.05".into(),
            }))
        );
    }

    #[test]
    fn signs_and_recovers_the_gift_account() {
        let k = key();
        let signed = sign_sweep(
            &sweep(tx()),
            k.address(),
            &k,
            &[MINE],
            &[MINE],
            &Policy::default(),
        )
        .unwrap();
        let back = crate::signing::decode::signed_eip1559(&signed.raw).unwrap();
        assert_eq!(back.sender, k.address());
        assert_eq!(back.tx, tx());
        let _ = sign_eip1559; // the same signer the send path uses
    }

    #[test]
    fn refuses_a_key_for_another_account() {
        let k = key();
        assert_eq!(
            sign_sweep(&sweep(tx()), MINE, &k, &[MINE], &[MINE], &Policy::default()).err(),
            Some(SweepError::WrongSender)
        );
    }
}
