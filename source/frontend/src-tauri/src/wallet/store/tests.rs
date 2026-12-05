// @pipeline sign
use super::*;

const PIN: &str = "1234";
const PROFILE: [u8; 32] = [5; 32];

fn profile() -> crate::secrets::Profile {
    crate::secrets::Profile::standalone(PROFILE)
}
/// The public test phrase (Anvil / Hardhat) and its first accounts.
const TEST_PHRASE: &str = "test test test test test test test test test test test junk";
const ANVIL: [&str; 3] = [
    "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
    "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
    "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
];
const ANVIL_KEY_0: &str = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
fn phrase(p: &str) -> ImportSecret {
    ImportSecret::Phrase(Zeroizing::new(p.into()))
}

fn addresses(r: &Record) -> Vec<&str> {
    r.accounts.iter().map(|a| a.address.as_str()).collect()
}

#[test]
fn a_new_wallet_has_a_phrase_only_its_pin_opens() {
    let dir = tempfile::tempdir().unwrap();
    let r = create(dir.path(), &profile(), "main", PIN).unwrap();
    assert_eq!(r.kind, Kind::Mnemonic);
    assert_eq!(r.accounts.len(), 1);
    assert_eq!(r.accounts[0].name, "Account 1");
    assert!(r.xpub.is_some());

    let (kind, words) = reveal(dir.path(), &profile(), "main", PIN).unwrap();
    assert_eq!(kind, Kind::Mnemonic);
    assert_eq!(words.split(' ').count(), 12);
    let secret = Secret::Mnemonic(sign::parse_phrase(&words).unwrap());
    assert_eq!(
        sign::address(&secret, 0).unwrap().to_checksum(None),
        r.accounts[0].address
    );

    assert!(matches!(
        reveal(dir.path(), &profile(), "main", "9999"),
        Err(WalletError::Secret(SecretError::WrongPin))
    ));
    // the device password matters too: another profile can't open it
    assert!(
        reveal(
            dir.path(),
            &crate::secrets::Profile::standalone([6; 32]),
            "main",
            PIN
        )
        .is_err()
    );
    assert!(matches!(
        create(dir.path(), &profile(), "main", PIN),
        Err(WalletError::Exists(_))
    ));
    assert!(matches!(
        create(dir.path(), &profile(), "other", "12345"),
        Err(WalletError::Secret(SecretError::InvalidPin))
    ));
}

#[test]
fn imports_give_metamask_accounts_and_never_echo_the_input() {
    let dir = tempfile::tempdir().unwrap();
    let r = import(
        dir.path(),
        &profile(),
        "p",
        PIN,
        phrase("  Test test TEST test test test test test test test test junk "),
    )
    .unwrap();
    assert_eq!(addresses(&r), [ANVIL[0]]);

    let k = import(
        dir.path(),
        &profile(),
        "k",
        PIN,
        ImportSecret::PrivateKey(Zeroizing::new(ANVIL_KEY_0.into())),
    )
    .unwrap();
    assert_eq!((k.kind, addresses(&k)), (Kind::PrivateKey, vec![ANVIL[0]]));
    assert_eq!(k.xpub, None);
    assert!(matches!(
        add_account(dir.path(), &profile(), "k", None),
        Err(WalletError::OneAccountOnly)
    ));
    let (kind, key) = reveal(dir.path(), &profile(), "k", PIN).unwrap();
    assert_eq!((kind, key.as_str()), (Kind::PrivateKey, ANVIL_KEY_0));

    let bad_phrase = "test test test test test test test test test test test test";
    let bad_key = "0x00ff";
    for (name, s) in [
        ("x", phrase(bad_phrase)),
        (
            "y",
            ImportSecret::PrivateKey(Zeroizing::new(bad_key.into())),
        ),
    ] {
        let e = import(dir.path(), &profile(), name, PIN, s)
            .unwrap_err()
            .to_string();
        assert!(!e.contains("test test") && !e.contains("00ff"), "{e}");
        assert!(!exists(dir.path(), name));
    }
}

#[test]
fn accounts_are_added_from_the_public_key_and_match_the_signer() {
    let dir = tempfile::tempdir().unwrap();
    import(dir.path(), &profile(), "p", PIN, phrase(TEST_PHRASE)).unwrap();
    add_account(dir.path(), &profile(), "p", None).unwrap();
    let r = add_account(dir.path(), &profile(), "p", Some(" Savings 2 ")).unwrap();
    assert_eq!(addresses(&r), ANVIL);
    let names: Vec<&str> = r.accounts.iter().map(|a| a.name.as_str()).collect();
    assert_eq!(names, ["Account 1", "Account 2", "Savings 2"]);

    // public derivation agrees with the signer's private derivation, well past the first few
    let secret = Secret::Mnemonic(Zeroizing::new(TEST_PHRASE.into()));
    let xpub = r.xpub.unwrap();
    for i in [0, 1, 2, 7, 42, 99] {
        assert_eq!(
            sign::address_from_xpub(&xpub, i).unwrap(),
            sign::address(&secret, i).unwrap(),
            "account {i}"
        );
    }

    assert!(matches!(
        add_account(dir.path(), &profile(), "p", Some("<script>")),
        Err(WalletError::InvalidLabel)
    ));
    let r = rename_account(dir.path(), &profile(), "p", 1, "Rent").unwrap();
    assert_eq!(r.accounts[1].name, "Rent");
    assert!(matches!(
        rename_account(dir.path(), &profile(), "p", 0, "Mine"),
        Err(WalletError::NoSuchAccount(1))
    ));
    assert!(matches!(
        rename_account(dir.path(), &profile(), "p", 9, "Nine"),
        Err(WalletError::NoSuchAccount(10))
    ));
}

#[test]
fn a_rust_wallet_that_predates_records_needs_one_pin_to_add_accounts() {
    let dir = tempfile::tempdir().unwrap();
    // as the earlier send path left it: a key file, no record
    let secret = Secret::Mnemonic(Zeroizing::new(TEST_PHRASE.into()));
    let file = secrets::seal(&secret, ANVIL[0], &profile(), PIN).unwrap();
    secrets::write(&key_path(dir.path(), "old"), &file).unwrap();

    let r = record(dir.path(), &profile(), "old").unwrap();
    assert_eq!((addresses(&r), r.xpub.as_deref()), (vec![ANVIL[0]], None));
    let e = add_account(dir.path(), &profile(), "old", None).unwrap_err();
    assert!(e.to_string().contains("is locked"), "{e}");

    unlock(dir.path(), &profile(), "old", PIN).unwrap();
    let r = add_account(dir.path(), &profile(), "old", None).unwrap();
    assert_eq!(addresses(&r), [ANVIL[0], ANVIL[1]]);
}

#[test]
fn a_record_opens_only_for_its_own_profile_and_name() {
    let dir = tempfile::tempdir().unwrap();
    import(dir.path(), &profile(), "a", PIN, phrase(TEST_PHRASE)).unwrap();
    create(dir.path(), &profile(), "b", PIN).unwrap();
    assert!(matches!(
        record(dir.path(), &[6; 32], "a"),
        Err(WalletError::Secret(SecretError::Corrupt))
    ));
    // b's record swapped for a's: refused, not shown as b's accounts
    fs::copy(record_path(dir.path(), "a"), record_path(dir.path(), "b")).unwrap();
    assert!(matches!(
        record(dir.path(), &profile(), "b"),
        Err(WalletError::Secret(SecretError::Corrupt))
    ));
}

#[test]
fn names_are_file_names_and_only_wallets_are_listed() {
    let dir = tempfile::tempdir().unwrap();
    create(dir.path(), &profile(), "b", PIN).unwrap();
    create(dir.path(), &profile(), "a.x", PIN).unwrap();
    fs::write(dir.path().join("b.policy.json"), "{}").unwrap();
    fs::write(dir.path().join("notes.txt"), "").unwrap();
    create(dir.path(), &profile(), "b.record", PIN).unwrap();
    create(dir.path(), &profile(), "b.policy", PIN).unwrap();
    assert_eq!(names(dir.path()), ["a.x", "b", "b.policy", "b.record"]);
    assert_ne!(
        record(dir.path(), &profile(), "b").unwrap().accounts[0].address,
        record(dir.path(), &profile(), "b.record").unwrap().accounts[0].address,
    );
    let long = "x".repeat(65);
    for bad in ["", ".", "..", "a/b", "a b", long.as_str()] {
        assert!(validate_name(bad).is_err(), "{bad:?}");
    }
}

#[test]
fn legacy_compatibility_keeps_a_prior_key_when_its_name_collides_with_a_record() {
    let dir = tempfile::tempdir().unwrap();
    let prior = dir.path().join("team.record.json");
    let secret = Secret::Mnemonic(Zeroizing::new(TEST_PHRASE.into()));
    let file = secrets::seal(&secret, ANVIL[0], &profile(), PIN).unwrap();
    secrets::write(&prior, &file).unwrap();
    let original = fs::read(&prior).unwrap();
    assert_eq!(names(dir.path()), ["team.record"]);
    assert!(matches!(
        create(dir.path(), &profile(), "team.record", PIN),
        Err(WalletError::Exists(_))
    ));

    let escaped = key_path(dir.path(), "team.record");
    fs::create_dir(&escaped).unwrap();
    assert!(create(dir.path(), &profile(), "team", PIN).is_err());
    assert_eq!(fs::read(&prior).unwrap(), original);
    fs::remove_dir(&escaped).unwrap();
    create(dir.path(), &profile(), "team", PIN).unwrap();
    assert_eq!(fs::read(escaped).unwrap(), original);
    assert_eq!(names(dir.path()), ["team", "team.record"]);
    let old = unlock(dir.path(), &profile(), "team.record", PIN).unwrap();
    assert_eq!(addresses(&old), [ANVIL[0]]);
    assert!(record(dir.path(), &profile(), "team").is_ok());
}

#[test]
fn failed_record_write_leaves_a_new_wallet_retryable() {
    let dir = tempfile::tempdir().unwrap();
    let record = record_path(dir.path(), "main");
    fs::create_dir(&record).unwrap();
    assert!(import(dir.path(), &profile(), "main", PIN, phrase(TEST_PHRASE)).is_err());
    assert!(!exists(dir.path(), "main"));
    fs::remove_dir(&record).unwrap();
    let wallet = import(dir.path(), &profile(), "main", PIN, phrase(TEST_PHRASE)).unwrap();
    assert_eq!(addresses(&wallet), [ANVIL[0]]);
}

/// Gift accounts 0 and 1 of the test phrase (signing/account_vectors.json).
const GIFTS: [&str; 2] = [
    "0xae7270BaC5aCa67b34Ac484147907bDB8B373E0e",
    "0xC2bEdA178A96133C77707D9007a4BDff9C6EB00e",
];

#[test]
fn a_wallet_knows_its_next_gift_address_and_moves_past_it() {
    let dir = tempfile::tempdir().unwrap();
    let r = import(dir.path(), &profile(), "g", PIN, phrase(TEST_PHRASE)).unwrap();
    let first = NextGift {
        index: 0,
        address: GIFTS[0].into(),
    };
    assert_eq!(r.next_gift, Some(first));
    let secret = Secret::Mnemonic(Zeroizing::new(TEST_PHRASE.into()));
    let used = advance_gift(dir.path(), &profile(), "g", &secret).unwrap();
    assert_eq!((used.index, used.address.as_str()), (0, GIFTS[0]));
    let next = record(dir.path(), &profile(), "g")
        .unwrap()
        .next_gift
        .unwrap();
    assert_eq!((next.index, next.address.as_str()), (1, GIFTS[1]));
}

#[test]
fn a_record_from_before_gifts_gets_its_next_gift_at_unlock() {
    let dir = tempfile::tempdir().unwrap();
    let mut r = import(dir.path(), &profile(), "old", PIN, phrase(TEST_PHRASE)).unwrap();
    r.next_gift = None;
    write_record(dir.path(), &profile(), "old", &r).unwrap();
    assert_eq!(
        record(dir.path(), &profile(), "old").unwrap().next_gift,
        None
    );
    let r = unlock(dir.path(), &profile(), "old", PIN).unwrap();
    assert_eq!(r.next_gift.unwrap().address, GIFTS[0]);
}

/// The stealth vectors' meta-address and viewing key for the test phrase (stealth_vectors.json).
fn stealth_vector() -> (String, String) {
    let v: serde_json::Value =
        serde_json::from_str(include_str!("../../signing/stealth_vectors.json")).unwrap();
    let c = &v["cases"][0];
    (
        c["meta"].as_str().unwrap().to_owned(),
        c["viewingKey"]
            .as_str()
            .unwrap()
            .trim_start_matches("0x")
            .to_owned(),
    )
}

#[test]
fn a_wallet_knows_its_stealth_meta_address_and_a_record_from_before_gets_it_at_unlock() {
    let dir = tempfile::tempdir().unwrap();
    let r = import(dir.path(), &profile(), "w", PIN, phrase(TEST_PHRASE)).unwrap();
    let (meta, viewing) = stealth_vector();
    let s = r.stealth.clone().unwrap();
    assert_eq!(
        (s.meta.as_str(), s.viewing_key.as_str()),
        (meta.as_str(), viewing.as_str())
    );
    assert_eq!((s.next_block, s.found.len()), (None, 0));

    // a record from before stealth: nothing to scan with until the PIN opens the wallet once
    let mut old = r;
    old.stealth = None;
    write_record(dir.path(), &profile(), "w", &old).unwrap();
    assert!(matches!(
        update_stealth(dir.path(), &profile(), "w", |_| ()),
        Err(WalletError::NoStealth)
    ));
    let r = unlock(dir.path(), &profile(), "w", PIN).unwrap();
    assert_eq!(r.stealth.unwrap().meta, meta);
}

#[test]
fn scanning_state_persists_in_the_encrypted_record() {
    let dir = tempfile::tempdir().unwrap();
    import(dir.path(), &profile(), "w", PIN, phrase(TEST_PHRASE)).unwrap();
    update_stealth(dir.path(), &profile(), "w", |s| {
        s.next_block = Some(42);
        s.found.push(FoundStealth {
            address: ANVIL[2].into(),
            ephemeral: "02".repeat(33),
            block: 41,
            tx_hash: format!("0x{}", "ab".repeat(32)),
        });
    })
    .unwrap();
    let s = record(dir.path(), &profile(), "w")
        .unwrap()
        .stealth
        .unwrap();
    assert_eq!(s.next_block, Some(42));
    assert_eq!(s.found[0].block, 41);
    // the viewing key isn't readable from the file without the profile secret
    let file = std::fs::read_to_string(dir.path().join("w.record.json")).unwrap();
    assert!(!file.contains(&stealth_vector().1));
    assert!(record(dir.path(), &[6; 32], "w").is_err());
}

#[test]
fn pool_notes_are_listed_once_and_dropped_with_their_transaction() {
    let dir = tempfile::tempdir().unwrap();
    create(dir.path(), &profile(), "main", PIN).unwrap();
    let deposit = PoolNoteRef {
        tx: B256::repeat_byte(1),
        commitment: Some(B256::repeat_byte(2)),
    };
    let change = PoolNoteRef {
        tx: B256::repeat_byte(3),
        commitment: None,
    };
    update_pool_notes(dir.path(), &PROFILE, "main", &[deposit, change], None).unwrap();
    update_pool_notes(dir.path(), &PROFILE, "main", &[deposit], None).unwrap();
    assert_eq!(
        record(dir.path(), &PROFILE, "main").unwrap().pool_notes,
        vec![deposit, change]
    );

    update_pool_notes(dir.path(), &PROFILE, "main", &[], Some(change.tx)).unwrap();
    assert_eq!(
        record(dir.path(), &PROFILE, "main").unwrap().pool_notes,
        vec![deposit]
    );
}

#[test]
fn a_record_written_before_pool_notes_still_opens() {
    let dir = tempfile::tempdir().unwrap();
    let r = create(dir.path(), &profile(), "main", PIN).unwrap();
    let mut old = serde_json::to_value(&r).unwrap();
    old.as_object_mut().unwrap().remove("pool_notes");
    let back: Record = serde_json::from_value(old).unwrap();
    assert!(back.pool_notes.is_empty());
    // an empty list is not written, so older builds still read new records
    assert!(
        serde_json::to_value(&r)
            .unwrap()
            .get("pool_notes")
            .is_none()
    );
}
