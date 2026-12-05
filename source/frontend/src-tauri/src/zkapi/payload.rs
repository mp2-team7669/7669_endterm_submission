//! The credential's payload, protocol v1 §4: the JSON the zkAPI proof commits to. serverd parses it with
//! `deny_unknown_fields`, so it carries exactly these five fields; `client_request_id` is always `nonce_c`.

use serde::Serialize;
use sha2::{Digest, Sha256};

pub const MODE: &str = "routstr_confidential_session";
pub const VERSION: u32 = 1;

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum PayloadError {
    #[error("the {0} is not 64 lowercase hex")]
    NotHex64(&'static str),
}

#[derive(Serialize)]
struct Payload<'a> {
    mode: &'a str,
    version: u32,
    node_pubkey: &'a str,
    offer_sig_hash: String,
    nonce_c: &'a str,
}

fn hex64(name: &'static str, v: &str) -> Result<(), PayloadError> {
    let ok = v.len() == 64
        && v.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    ok.then_some(()).ok_or(PayloadError::NotHex64(name))
}

/// The payload for a connection: the pinned node key, the exact signed offer (by the sha256 of its signature
/// string) and the fresh nonce.
pub fn session(node_pubkey: &str, offer_sig: &str, nonce_c: &str) -> Result<String, PayloadError> {
    hex64("node key", node_pubkey)?;
    hex64("nonce", nonce_c)?;
    let payload = Payload {
        mode: MODE,
        version: VERSION,
        node_pubkey,
        offer_sig_hash: hex::encode(Sha256::digest(offer_sig.as_bytes())),
        nonce_c,
    };
    // A struct of strings and an integer always serializes.
    Ok(serde_json::to_string(&payload).expect("payload serializes"))
}

#[cfg(test)]
mod tests {
    // @pipeline zkapi-payment
    use super::*;
    use serde_json::Value;

    const VECTORS: &str = include_str!("../../../../ZKRoutstr-API/protocol/vectors/payload.json");

    #[test]
    fn builds_the_accepted_payload_and_none_of_the_refused_ones() {
        let v: Value = serde_json::from_str(VECTORS).unwrap();
        assert_eq!(v["protocol"], 1);
        let (key, sig, nonce) = (
            v["node_pubkey"].as_str().unwrap(),
            v["offer_sig"].as_str().unwrap(),
            v["nonce_c"].as_str().unwrap(),
        );
        let ours: Value = serde_json::from_str(&session(key, sig, nonce).unwrap()).unwrap();
        for c in v["cases"].as_array().unwrap() {
            let accepted = c["verdict"] == "accepted";
            assert_eq!(
                ours == c["payload"] && c["client_request_id"] == nonce,
                accepted,
                "{}",
                c["name"]
            );
        }
    }

    #[test]
    fn keeps_the_field_order_and_refuses_malformed_keys() {
        let p = session(&"ab".repeat(32), "sig", &"cd".repeat(32)).unwrap();
        assert!(
            p.starts_with(r#"{"mode":"routstr_confidential_session","version":1,"node_pubkey":"#),
            "{p}"
        );
        assert_eq!(
            session(&"AB".repeat(32), "sig", &"cd".repeat(32)),
            Err(PayloadError::NotHex64("node key"))
        );
        assert_eq!(
            session(&"ab".repeat(32), "sig", "cd"),
            Err(PayloadError::NotHex64("nonce"))
        );
    }
}
