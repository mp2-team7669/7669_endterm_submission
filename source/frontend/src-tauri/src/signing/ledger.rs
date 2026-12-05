// @pipeline sign
//! The ledger's chain, MAC, anchors and verification. Pure: storage/ledger.rs keeps the rows.
//!
//! Each entry's hash covers its seq, the previous entry's hash, its kind and its exact body text,
//! so editing, reordering or removing an entry breaks every hash after it. A MAC under a key from
//! the profile secret catches edits by anything without the device password. At each signature the
//! wallet's ledger key (`sign::LEDGER_PATH`, opened by that signature's PIN) signs the head, so
//! even the device password can't rewrite entries before the last anchor.
use alloy_primitives::{Address, B256, Signature};
use alloy_signer::SignerSync;
use alloy_signer_local::PrivateKeySigner;
use hkdf::Hkdf;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use zeroize::Zeroizing;

use super::CHAIN_ID;

/// The previous hash of the first entry.
pub const GENESIS: [u8; 32] = [0; 32];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A review Rust built and showed: what was asked, what the bytes do, its digest.
    Review,
    /// A signature Rust made, with the reviewed digest it signed.
    Signed,
    /// A signature Rust refused, with the reason.
    Refused,
    /// A network request the wallet refused.
    Egress,
    /// The ledger key's signature over the head.
    Anchor,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Review => "review",
            Kind::Signed => "signed",
            Kind::Refused => "refused",
            Kind::Egress => "egress",
            Kind::Anchor => "anchor",
        }
    }
}

/// One row as stored.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Entry {
    pub seq: u64,
    pub ts: i64,
    pub kind: String,
    pub body: String,
    pub prev_hash: [u8; 32],
    pub hash: [u8; 32],
    pub mac: [u8; 32],
}

pub fn entry_hash(seq: u64, prev: &[u8; 32], kind: &str, body: &str) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(b"paws/ledger/v1");
    h.update(seq.to_be_bytes());
    h.update(prev);
    h.update((kind.len() as u64).to_be_bytes());
    h.update(kind.as_bytes());
    h.update(body.as_bytes());
    h.finalize().into()
}

/// The MAC key, from the profile secret (which exists only while the device password has unlocked
/// local data).
pub fn mac_key(profile: &[u8; 32]) -> Zeroizing<[u8; 32]> {
    let mut key = Zeroizing::new([0u8; 32]);
    // A 32-byte output from HKDF-SHA256 can't fail.
    let _ = Hkdf::<Sha256>::new(Some(b"paws/ledger-mac"), profile).expand(b"v1", key.as_mut());
    key
}

/// HMAC-SHA256(key, hash): HKDF-Extract with the key as salt is exactly that.
pub fn mac(key: &[u8; 32], hash: &[u8; 32]) -> [u8; 32] {
    Hkdf::<Sha256>::extract(Some(key), hash).0.into()
}

/// The text the ledger key signs (EIP-191).
pub fn anchor_message(seq: u64, hash: &[u8; 32]) -> String {
    format!(
        "PAWS ledger v1\nchain {CHAIN_ID}\nseq {seq}\nhash 0x{}",
        hex::encode(hash)
    )
}

/// An anchor's body: the head it covers, and the ledger key's signature over it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct AnchorBody {
    pub seq: u64,
    pub hash: B256,
    pub signer: Address,
    pub signature: String,
}

pub fn anchor(key: &PrivateKeySigner, seq: u64, hash: &[u8; 32]) -> Option<AnchorBody> {
    let sig = key
        .sign_message_sync(anchor_message(seq, hash).as_bytes())
        .ok()?;
    Some(AnchorBody {
        seq,
        hash: B256::from(*hash),
        signer: key.address(),
        signature: format!("0x{}", hex::encode(sig.as_bytes())),
    })
}

fn anchor_signer(body: &AnchorBody) -> Option<Address> {
    let bytes = hex::decode(body.signature.trim_start_matches("0x")).ok()?;
    let sig = Signature::from_raw(&bytes).ok()?;
    sig.recover_address_from_msg(anchor_message(body.seq, &body.hash.0).as_bytes())
        .ok()
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Problem {
    pub seq: u64,
    pub problem: &'static str,
}

/// What `verify` found. `ok` means every hash, MAC and anchor checks out. `unanchored` lists
/// signatures no later anchor covers (a missing anchor, or a cut tail).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub ok: bool,
    pub entries: u64,
    pub anchors: u64,
    /// Every ledger key that signed an anchor. Compare with the addresses the recovery tool derives
    /// at `sign::LEDGER_PATH` from the phrase: anyone holding only the device password could anchor
    /// with a key of their own, never with these.
    pub signers: Vec<Address>,
    pub problems: Vec<Problem>,
    pub unanchored: Vec<u64>,
}

pub fn verify(entries: &[Entry], mac_key: &[u8; 32]) -> Report {
    let mut problems = Vec::new();
    let mut prev = GENESIS;
    let mut signed = Vec::new();
    let mut anchored_to = 0u64;
    let mut anchors = 0;
    let mut signers: Vec<Address> = Vec::new();
    for (i, e) in entries.iter().enumerate() {
        let mut flag = |problem| {
            problems.push(Problem {
                seq: e.seq,
                problem,
            })
        };
        if e.seq != i as u64 + 1 {
            flag("entry missing or out of order");
        }
        if e.prev_hash != prev {
            flag("previous hash differs");
        }
        if entry_hash(e.seq, &e.prev_hash, &e.kind, &e.body) != e.hash {
            flag("hash differs from its contents");
        }
        if mac(mac_key, &e.hash) != e.mac {
            flag("MAC differs");
        }
        prev = e.hash;
        match e.kind.as_str() {
            "signed" => signed.push(e.seq),
            "anchor" => {
                anchors += 1;
                let Ok(body) = serde_json::from_str::<AnchorBody>(&e.body) else {
                    flag("anchor unreadable");
                    continue;
                };
                let covered = body
                    .seq
                    .checked_sub(1)
                    .and_then(|j| entries.get(j as usize))
                    .filter(|c| c.seq == body.seq && c.hash == body.hash.0 && body.seq < e.seq);
                if covered.is_none() {
                    flag("anchor names another head");
                } else if anchor_signer(&body) != Some(body.signer) {
                    flag("anchor signature invalid");
                } else {
                    anchored_to = anchored_to.max(body.seq);
                    if !signers.contains(&body.signer) {
                        signers.push(body.signer);
                    }
                }
            }
            _ => {}
        }
    }
    Report {
        ok: problems.is_empty(),
        entries: entries.len() as u64,
        anchors,
        signers,
        problems,
        unanchored: signed.into_iter().filter(|s| *s > anchored_to).collect(),
    }
}

#[cfg(test)]
mod tests;
