// @pipeline sign
use super::*;

const PROFILE: [u8; 32] = [4; 32];

fn ledger_key() -> PrivateKeySigner {
    PrivateKeySigner::from_bytes(&B256::from([0x11; 32])).unwrap()
}

/// Appends like storage/ledger.rs does: seq from 1, chained, MAC'd.
fn push(chain: &mut Vec<Entry>, key: &[u8; 32], kind: &str, body: &str) {
    let seq = chain.len() as u64 + 1;
    let prev = chain.last().map_or(GENESIS, |e| e.hash);
    let hash = entry_hash(seq, &prev, kind, body);
    chain.push(Entry {
        seq,
        ts: 1_000 + seq as i64,
        kind: kind.into(),
        body: body.into(),
        prev_hash: prev,
        hash,
        mac: mac(key, &hash),
    });
}

fn push_anchor(chain: &mut Vec<Entry>, key: &[u8; 32], signer: &PrivateKeySigner) {
    let head = chain.last().unwrap();
    let body = anchor(signer, head.seq, &head.hash).unwrap();
    push(chain, key, "anchor", &serde_json::to_string(&body).unwrap());
}

/// review → signed → anchor → review → signed → anchor
fn chain() -> Vec<Entry> {
    let key = mac_key(&PROFILE);
    let mut c = Vec::new();
    push(&mut c, &key, "review", r#"{"digest":"0xaa","to":"0x01"}"#);
    push(&mut c, &key, "signed", r#"{"digest":"0xaa","hash":"0xbb"}"#);
    push_anchor(&mut c, &key, &ledger_key());
    push(&mut c, &key, "review", r#"{"digest":"0xcc","to":"0x02"}"#);
    push(&mut c, &key, "signed", r#"{"digest":"0xcc","hash":"0xdd"}"#);
    push_anchor(&mut c, &key, &ledger_key());
    c
}

fn problems(r: &Report) -> Vec<(u64, &'static str)> {
    r.problems.iter().map(|p| (p.seq, p.problem)).collect()
}

#[test]
fn an_untouched_ledger_verifies_and_names_its_ledger_key() {
    let r = verify(&chain(), &mac_key(&PROFILE));
    assert!(r.ok, "{r:?}");
    assert_eq!((r.entries, r.anchors), (6, 2));
    assert_eq!(r.signers, vec![ledger_key().address()]);
    assert!(r.unanchored.is_empty());
}

#[test]
fn an_edited_body_is_caught_at_its_entry() {
    let mut c = chain();
    c[0].body = r#"{"digest":"0xaa","to":"0x99"}"#.into();
    let r = verify(&c, &mac_key(&PROFILE));
    assert!(!r.ok);
    assert_eq!(problems(&r), vec![(1, "hash differs from its contents")]);
}

#[test]
fn a_removed_or_reordered_entry_is_caught() {
    let mut removed = chain();
    removed.remove(3);
    let r = verify(&removed, &mac_key(&PROFILE));
    assert!(problems(&r).contains(&(5, "entry missing or out of order")));
    assert!(problems(&r).contains(&(5, "previous hash differs")));

    let mut swapped = chain();
    swapped.swap(3, 4);
    assert!(!verify(&swapped, &mac_key(&PROFILE)).ok);
}

#[test]
fn without_the_profile_secret_a_rewritten_entry_fails_its_mac() {
    let mut c = chain();
    let body = r#"{"digest":"0xaa","to":"0x99"}"#;
    c[0].body = body.into();
    c[0].hash = entry_hash(1, &GENESIS, "review", body);
    let r = verify(&c, &mac_key(&PROFILE));
    assert!(problems(&r).contains(&(1, "MAC differs")));
}

#[test]
fn with_the_device_password_a_rewrite_breaks_the_anchors() {
    // The attacker has the profile secret (MAC key) and rebuilds the chain, keeping the old anchors.
    let key = mac_key(&PROFILE);
    let old = chain();
    let mut c = Vec::new();
    push(&mut c, &key, "review", r#"{"digest":"0xaa","to":"0x99"}"#);
    for e in &old[1..] {
        push(&mut c, &key, &e.kind, &e.body);
    }
    let r = verify(&c, &key);
    assert!(problems(&r).contains(&(3, "anchor names another head")));
    assert!(problems(&r).contains(&(6, "anchor names another head")));
}

#[test]
fn a_full_rewrite_needs_another_key_and_the_report_names_it() {
    // Re-anchored with the attacker's own key: every check passes, but the signer isn't the
    // wallet's ledger key, which the recovery tool derives from the phrase.
    let key = mac_key(&PROFILE);
    let attacker = PrivateKeySigner::from_bytes(&B256::from([0x22; 32])).unwrap();
    let mut c = Vec::new();
    push(&mut c, &key, "review", r#"{"digest":"0xaa","to":"0x99"}"#);
    push(&mut c, &key, "signed", r#"{"digest":"0xaa","hash":"0xbb"}"#);
    push_anchor(&mut c, &key, &attacker);
    let r = verify(&c, &key);
    assert_eq!(r.signers, vec![attacker.address()]);
    assert!(!r.signers.contains(&ledger_key().address()));
}

#[test]
fn an_anchor_claiming_the_ledger_key_without_its_signature_is_refused() {
    let key = mac_key(&PROFILE);
    let mut c = Vec::new();
    push(&mut c, &key, "signed", r#"{"digest":"0xaa","hash":"0xbb"}"#);
    let head = c[0].clone();
    let attacker = PrivateKeySigner::from_bytes(&B256::from([0x22; 32])).unwrap();
    let mut forged = anchor(&attacker, head.seq, &head.hash).unwrap();
    forged.signer = ledger_key().address();
    push(
        &mut c,
        &key,
        "anchor",
        &serde_json::to_string(&forged).unwrap(),
    );
    let r = verify(&c, &key);
    assert_eq!(problems(&r), vec![(2, "anchor signature invalid")]);
    assert_eq!(r.unanchored, vec![1]);
}

#[test]
fn a_signature_after_the_last_anchor_is_reported_unanchored() {
    let key = mac_key(&PROFILE);
    let mut c = chain();
    push(&mut c, &key, "signed", r#"{"digest":"0xee","hash":"0xff"}"#);
    let r = verify(&c, &key);
    assert!(r.ok);
    assert_eq!(r.unanchored, vec![7]);
}
