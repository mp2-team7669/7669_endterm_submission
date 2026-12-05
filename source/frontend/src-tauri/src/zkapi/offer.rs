//! The node's signed offer, checked in Rust before a credential is proved for it (protocol v1 §3): signed by the
//! pinned node key (BIP-340 over SHA-256 of `sig_payload`, as `backend/src/llm/routstr.ts` checks it too), naming
//! that key, and carrying exactly the pinned terms. The proof binds the offer's signature, so this is the offer the
//! connection runs on. Node fetches it; nothing Node says about it is trusted here.

use std::collections::BTreeMap;

use k256::schnorr::{Signature, VerifyingKey};
use serde::Deserialize;
use sha2::{Digest, Sha256};

use super::pins::{PROTOCOL, Pins};

pub const UPSTREAM_HOST: &str = "cloud-api.near.ai";

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum OfferError {
    #[error("the node's offer is malformed")]
    Malformed,
    #[error("the node's offer is not signed by the pinned node key")]
    Signature,
    #[error("the node's offer differs from the pins: {0}")]
    Terms(&'static str),
}

#[derive(Deserialize)]
struct Signed {
    sig_payload: String,
    sig: String,
}

#[derive(Deserialize)]
struct Payload {
    v: u64,
    notary_pubkey: String,
    upstream_host: String,
    #[serde(default)]
    e2ee: bool,
    http: Vec<String>,
    max_tokens_cap: u128,
    reserve_margin_tokens: u128,
    connection_deposit_msat: u128,
    context_lengths: BTreeMap<String, u128>,
    #[serde(default)]
    upstream_models: BTreeMap<String, String>,
    zkapi: Zk,
}

#[derive(Deserialize)]
struct Zk {
    protocol: u64,
    deployment_id: String,
    trusted_deployment_sha256: String,
    peg: Peg,
    prompt_margin_tokens: u128,
    max_connection_s: u64,
}

#[derive(Deserialize)]
struct Peg {
    gwei_per_1k_in: u128,
    gwei_per_1k_out: u128,
    session_fee_gwei: u128,
}

/// An offer that passed every check: what the credential and the settlement need from it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Offer {
    /// The offer's signature string: the credential binds SHA-256 of it.
    pub sig: String,
    /// Signed context length per public model id.
    pub context_lengths: BTreeMap<String, u128>,
    /// NEAR's id per public model id.
    pub upstream_models: BTreeMap<String, String>,
}

pub fn check(raw: &str, pins: &Pins) -> Result<Offer, OfferError> {
    let signed: Signed = serde_json::from_str(raw).map_err(|_| OfferError::Malformed)?;
    let key = hex::decode(&pins.node_pubkey)
        .ok()
        .and_then(|k| VerifyingKey::from_bytes(&k).ok())
        .ok_or(OfferError::Signature)?;
    let sig = hex::decode(&signed.sig)
        .ok()
        .and_then(|s| Signature::try_from(s.as_slice()).ok())
        .ok_or(OfferError::Signature)?;
    let digest = Sha256::digest(signed.sig_payload.as_bytes());
    key.verify_raw(digest.as_slice(), &sig)
        .map_err(|_| OfferError::Signature)?;
    let p: Payload =
        serde_json::from_str(&signed.sig_payload).map_err(|_| OfferError::Malformed)?;
    let (t, z) = (&pins.terms, &p.zkapi);
    let checks: [(bool, &'static str); 13] = [
        (p.v == 3, "not a v3 offer"),
        (
            p.notary_pubkey.eq_ignore_ascii_case(&pins.node_pubkey),
            "it names another node key",
        ),
        (p.upstream_host == UPSTREAM_HOST, "another provider host"),
        (p.e2ee, "no e2ee"),
        (p.http.iter().any(|h| h == "2"), "no HTTP/2"),
        (p.connection_deposit_msat == 0, "a connection deposit"),
        (p.max_tokens_cap == pins.max_tokens_cap, "max_tokens_cap"),
        (
            p.reserve_margin_tokens == t.reserve_margin_tokens,
            "reserve_margin_tokens",
        ),
        (z.protocol == PROTOCOL, "another zkapi protocol"),
        (
            z.deployment_id == pins.deployment.deployment_id
                && z.trusted_deployment_sha256
                    .eq_ignore_ascii_case(&pins.deployment_sha256),
            "another deployment",
        ),
        (
            (
                z.peg.gwei_per_1k_in,
                z.peg.gwei_per_1k_out,
                z.peg.session_fee_gwei,
            ) == (t.gwei_per_1k_in, t.gwei_per_1k_out, t.session_fee_gwei),
            "another peg",
        ),
        (
            z.prompt_margin_tokens == t.prompt_margin_tokens,
            "prompt_margin_tokens",
        ),
        (
            z.max_connection_s == pins.max_connection_s,
            "max_connection_s",
        ),
    ];
    if let Some((_, what)) = checks.iter().find(|(ok, _)| !ok) {
        return Err(OfferError::Terms(what));
    }
    Ok(Offer {
        sig: signed.sig,
        context_lengths: p.context_lengths,
        upstream_models: p.upstream_models,
    })
}

#[cfg(test)]
pub(crate) mod tests {
    // @pipeline zkapi-payment
    use super::*;
    use k256::schnorr::SigningKey;
    use serde_json::{Value, json};

    /// A test node key and pins that trust it.
    pub(crate) fn test_node() -> (SigningKey, Pins) {
        let key = SigningKey::from_bytes(&[0x11; 32]).unwrap();
        let mut pins = super::super::pins::pins().unwrap().clone();
        pins.node_pubkey = hex::encode(key.verifying_key().to_bytes());
        (key, pins)
    }

    /// The offer protocol v1 expects for these pins.
    pub(crate) fn payload(pins: &Pins) -> Value {
        json!({
            "v": 3, "notary_pubkey": pins.node_pubkey, "upstream_host": UPSTREAM_HOST, "e2ee": true, "http": ["2"],
            "max_tokens_cap": 4096, "reserve_margin_tokens": 16, "connection_deposit_msat": 0,
            "context_lengths": {"glm-5.3-flash": 1_048_576}, "upstream_models": {"glm-5.3-flash": "z-ai/glm-5.3-flash"},
            "price_list": {"glm-5.3-flash": {"in": 0, "out": 0}},
            "zkapi": {"protocol": 1, "deployment_id": pins.deployment.deployment_id, "trusted_deployment_sha256": pins.deployment_sha256,
                      "peg": {"gwei_per_1k_in": 30, "gwei_per_1k_out": 170, "session_fee_gwei": 50},
                      "prompt_margin_tokens": 1024, "max_connection_s": 900}
        })
    }

    pub(crate) fn sign(key: &SigningKey, payload: &Value) -> String {
        let text = payload.to_string();
        let sig = key
            .sign_raw(Sha256::digest(text.as_bytes()).as_slice(), &[0; 32])
            .unwrap();
        json!({"sig_payload": text, "sig": hex::encode(sig.to_bytes())}).to_string()
    }

    #[test]
    fn accepts_the_pinned_offer() {
        let (key, pins) = test_node();
        let offer = check(&sign(&key, &payload(&pins)), &pins).unwrap();
        assert_eq!(offer.context_lengths["glm-5.3-flash"], 1_048_576);
        assert_eq!(offer.sig.len(), 128);
    }

    #[test]
    fn refuses_another_key_and_any_changed_term() {
        let (key, pins) = test_node();
        let other = SigningKey::from_bytes(&[0x22; 32]).unwrap();
        assert_eq!(
            check(&sign(&other, &payload(&pins)), &pins),
            Err(OfferError::Signature)
        );
        let mut tampered: Value = serde_json::from_str(&sign(&key, &payload(&pins))).unwrap();
        tampered["sig_payload"] = tampered["sig_payload"]
            .as_str()
            .unwrap()
            .replace("\"session_fee_gwei\":50", "\"session_fee_gwei\":51")
            .into();
        assert_eq!(
            check(&tampered.to_string(), &pins),
            Err(OfferError::Signature),
            "an edited payload breaks the signature"
        );
        for (path, value, why) in [
            ("/e2ee", json!(false), "no e2ee"),
            ("/http", json!(["1.1"]), "no HTTP/2"),
            ("/connection_deposit_msat", json!(1), "a connection deposit"),
            ("/zkapi/peg/gwei_per_1k_out", json!(171), "another peg"),
            ("/zkapi/deployment_id", json!("other"), "another deployment"),
            ("/zkapi/protocol", json!(2), "another zkapi protocol"),
            (
                "/upstream_host",
                json!("evil.example"),
                "another provider host",
            ),
        ] {
            let mut p = payload(&pins);
            *p.pointer_mut(path).unwrap() = value;
            assert_eq!(
                check(&sign(&key, &p), &pins),
                Err(OfferError::Terms(why)),
                "{path}"
            );
        }
    }
}
