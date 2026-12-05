//! The zkAPI note's operations as JSON in, JSON out: the one surface both drivers use. The app reaches it through
//! the step loop (`commands/zkapi.rs`, Node's `internal.zkapi.step`), the terminal through `paws-storage`. The
//! orchestration (what to fetch, when to prove or settle) is `backend/src/llm/zkapiFlow.ts`; what it fetches arrives
//! here as data and is checked here. No operation returns the note secret.

use std::path::PathBuf;
use std::sync::OnceLock;

use alloy_primitives::keccak256;
use serde::Deserialize;
use serde_json::{Value, json};
use zkapi_proof::compact::RequestProver;
use zkapi_types::Felt252;
use zkapi_types::wire::{CurvePointWire, RecoveryResponseV2};

use super::billing::Seen;
use super::journal::Store;
use super::pins::Pins;
use super::session::{self, SeenRequest, Settled};

/// Everything an operation needs: the profile's journal, the pins and where the proving key is.
pub struct Wallet<'a> {
    pub store: Store,
    pub pins: &'a Pins,
    pub request_pk: PathBuf,
    pub now_ms: u64,
}

/// One request as Node's route recorded it (`ZkRecord`, src/llm/routstr.ts). u64 on the wire: serde can't read u128
/// inside an internally tagged enum (`Op`), and none of these come near 2^64.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NodeRecord {
    model: String,
    max_tokens: u64,
    body_len: u64,
    status: Option<u16>,
    usage: Option<NodeUsage>,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NodeUsage {
    prompt_tokens: u64,
    completion_tokens: u64,
}

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "camelCase", deny_unknown_fields)]
enum Op {
    Status {},
    #[serde(rename_all = "camelCase")]
    Prove {
        offer: String,
        snapshot: String,
    },
    #[serde(rename_all = "camelCase")]
    Record {
        nonce_c: String,
        records: Vec<NodeRecord>,
    },
    #[serde(rename_all = "camelCase")]
    Settle {
        nonce_c: String,
        successor: String,
    },
    #[serde(rename_all = "camelCase")]
    Forget {
        nonce_c: String,
    },
    /// Protocol v1 §4's pin checks, on what Node read: the chain id, the vault's and adapter's runtime code, the
    /// vault's state key words, and serverd's `/v1/attestation`.
    #[serde(rename_all = "camelCase")]
    CheckChain {
        chain_id: String,
        vault_code: String,
        adapter_code: String,
        state_key_x: String,
        state_key_y: String,
        attestation: String,
    },
}

/// Runs one operation. Errors are words for the user, never a secret.
pub fn handle(w: &Wallet, op: Value) -> Result<Value, String> {
    let op: Op = serde_json::from_value(op).map_err(|e| format!("unknown zkAPI operation: {e}"))?;
    let config = w.pins.wallet_config().map_err(|e| e.to_string())?;
    let err = |e: session::SessionError| e.to_string();
    match op {
        Op::Status {} => {
            let j = w.store.load().map_err(|e| e.to_string())?;
            let pending = j.pending.as_ref().map(|p| {
                json!({
                    "nonceC": p.nonce_c,
                    "nullifier": p.journal.nullifier.to_hex(),
                    "closed": p.records.is_some(),
                    "forgettable": session::forgettable(p, w.now_ms),
                    "sinceMs": p.journal.created_at_ms,
                })
            });
            Ok(json!({
                "note": j.state.is_some(),
                "balanceGwei": j.state.as_ref().map(|s| s.current_balance.to_string()),
                "withheld": j.withheld,
                "exiting": j.escape.is_some(),
                "pending": pending,
                "forgottenNonceC": j.forgotten.as_ref().map(|f| f.nonce_c.clone()),
            }))
        }
        Op::Prove { offer, snapshot } => {
            let checked = super::offer::check(&offer, w.pins).map_err(|e| e.to_string())?;
            let snapshot = serde_json::from_str(&snapshot)
                .map_err(|_| "the note tree snapshot is malformed".to_string())?;
            let prover = prover(w)?;
            let c = session::prove(
                &w.store,
                &config,
                &w.pins.node_pubkey,
                prover,
                &checked,
                snapshot,
                w.now_ms,
            )
            .map_err(err)?;
            // The shape Node's ZkCredential takes, with the exact offer the proof binds.
            Ok(
                json!({ "request": c.request, "nonceC": c.nonce_c, "budgetGwei": c.budget_gwei, "offer": offer }),
            )
        }
        Op::Record { nonce_c, records } => {
            let seen = records
                .into_iter()
                .map(|r| SeenRequest {
                    model: r.model,
                    max_tokens: r.max_tokens.into(),
                    body_len: r.body_len.into(),
                    seen: match (r.status, r.usage) {
                        (Some(200), u) => Seen::Ok(
                            u.map(|u| (u.prompt_tokens.into(), u.completion_tokens.into())),
                        ),
                        _ => Seen::Unknown,
                    },
                })
                .collect();
            session::record(&w.store, &nonce_c, seen, w.now_ms).map_err(err)?;
            Ok(json!({}))
        }
        Op::Settle { nonce_c, successor } => {
            let recovery: RecoveryResponseV2 = serde_json::from_str(&successor)
                .map_err(|_| "serverd's answer is malformed".to_string())?;
            let Some(response) = recovery.request_response else {
                return Ok(json!({ "settled": null }));
            };
            if response.client_request_id != nonce_c {
                return Err("serverd answered for another connection".into());
            }
            let (kind, charge) =
                match session::settle(&w.store, &config, &w.pins.terms, response).map_err(err)? {
                    Settled::Charged(c) => ("charged", c),
                    Settled::Unaccounted(c) => ("unaccounted", c),
                    Settled::NodeFailed(c) => ("node_failed", c),
                };
            Ok(json!({ "settled": kind, "chargeGwei": charge.to_string() }))
        }
        Op::Forget { nonce_c } => {
            session::forget_unreserved(&w.store, &nonce_c, w.now_ms).map_err(err)?;
            Ok(json!({}))
        }
        Op::CheckChain {
            chain_id,
            vault_code,
            adapter_code,
            state_key_x,
            state_key_y,
            attestation,
        } => {
            check_chain(
                w.pins,
                &config,
                &chain_id,
                &vault_code,
                &adapter_code,
                &state_key_x,
                &state_key_y,
                Some(&attestation),
            )?;
            Ok(json!({}))
        }
    }
}

/// The request prover, loaded once from the pinned key file (1.25 s, ~100 MB).
fn prover(w: &Wallet) -> Result<&'static RequestProver, String> {
    static PROVER: OnceLock<RequestProver> = OnceLock::new();
    if let Some(p) = PROVER.get() {
        return Ok(p);
    }
    let bytes = std::fs::read(&w.request_pk).map_err(|_| {
        "the zkAPI proving key is missing: run node backend/scripts/fetch-zkapi.mjs".to_string()
    })?;
    let p = session::load_prover(&bytes, &w.pins.deployment.request_proving_key_sha256)
        .map_err(|e| e.to_string())?;
    Ok(PROVER.get_or_init(|| p))
}

fn hex_bytes(v: &str) -> Result<Vec<u8>, String> {
    hex::decode(v.trim_start_matches("0x")).map_err(|_| "a chain read is not hex".to_string())
}

/// Protocol v1 §4's pin checks on what was read from the chain, and on serverd's `/v1/attestation` when given (the
/// LLM flow; a deposit or an exit checks the chain alone, so it works without the operator).
#[allow(clippy::too_many_arguments)]
pub(crate) fn check_chain(
    pins: &Pins,
    config: &zkapi_browser::BrowserWalletConfig,
    chain_id: &str,
    vault_code: &str,
    adapter_code: &str,
    key_x: &str,
    key_y: &str,
    attestation: Option<&str>,
) -> Result<(), String> {
    let d = &pins.deployment;
    if u64::from_str_radix(chain_id.trim_start_matches("0x"), 16).ok() != Some(d.chain_id) {
        return Err("the RPC serves another chain than the deployment's".into());
    }
    for (code, want, what) in [
        (vault_code, &d.vault_runtime_codehash, "the vault"),
        (
            adapter_code,
            &d.adapter_runtime_codehash,
            "the proof adapter",
        ),
    ] {
        let got = format!("{:#x}", keccak256(hex_bytes(code)?));
        if !got.eq_ignore_ascii_case(want) {
            return Err(format!("{what} does not run the pinned code"));
        }
    }
    let felt = |w: &str| {
        Felt252::from_hex(w).map_err(|_| "the vault's state key is malformed".to_string())
    };
    let key = &config.state_signing_key;
    if felt(key_x)? != key.x || felt(key_y)? != key.y {
        return Err("the vault's state key is not the pinned one".into());
    }
    let Some(attestation) = attestation else {
        return Ok(());
    };
    let served: Value = serde_json::from_str(attestation)
        .map_err(|_| "serverd's attestation is malformed".to_string())?;
    let served: CurvePointWire = serde_json::from_value(served["state_signing_key"].clone())
        .map_err(|_| "serverd's attestation has no state key".to_string())?;
    if &served != key {
        return Err("serverd signs with another state key than the pinned one".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    // @pipeline zkapi-payment
    use super::*;

    fn wallet(dir: &std::path::Path) -> Wallet<'static> {
        Wallet {
            store: Store::new(&dir.join("j"), &[7; 32], "profile", "dep").unwrap(),
            pins: crate::zkapi::pins::pins().unwrap(),
            request_pk: dir.join("missing.pk"),
            now_ms: 1_800_000_000_000,
        }
    }

    #[test]
    fn status_of_a_fresh_profile_has_no_note_and_shows_no_secret() {
        let dir = tempfile::tempdir().unwrap();
        let s = handle(&wallet(dir.path()), json!({"op": "status"})).unwrap();
        assert_eq!(
            s,
            json!({"note": false, "balanceGwei": null, "withheld": null, "exiting": false, "pending": null, "forgottenNonceC": null})
        );
    }

    /// Regression (live test, 1 Dec): the record message carries numbers, which serde couldn't read as u128 inside
    /// the tagged enum ("u128 is not supported"); it must parse, and fail only for the missing connection.
    #[test]
    fn parses_a_record_message_with_numbers() {
        let dir = tempfile::tempdir().unwrap();
        let op = json!({"op": "record", "nonceC": "ab".repeat(32), "records": [
            {"model": "glm-5.3-flash", "maxTokens": 4096, "bodyLen": 2400, "status": 200, "usage": {"promptTokens": 3438, "completionTokens": 138}},
            {"model": "glm-5.3-flash", "maxTokens": 4096, "bodyLen": 2100, "status": null, "usage": null}
        ]});
        assert_eq!(
            handle(&wallet(dir.path()), op),
            Err("there is no connection waiting for a successor".into())
        );
    }

    #[test]
    fn refuses_unknown_operations_and_fields() {
        let dir = tempfile::tempdir().unwrap();
        for op in [
            json!({"op": "export"}),
            json!({"op": "status", "secret": true}),
        ] {
            assert!(handle(&wallet(dir.path()), op).is_err());
        }
    }

    /// What Node hands Rust is checked, never trusted: malformed, oversized or out-of-range input is an error (no
    /// panic), and none of it marks the note withheld; only a parsed successor's verdict can (session.rs).
    #[test]
    fn hostile_input_is_refused_without_panicking_or_withholding() {
        let dir = tempfile::tempdir().unwrap();
        let w = wallet(dir.path());
        let big = "x".repeat(8 << 20);
        let record = |r: Value| json!({"op": "record", "nonceC": "ab".repeat(32), "records": [r]});
        for op in [
            json!({"op": "settle", "nonceC": "ab".repeat(32), "successor": "not json"}),
            json!({"op": "settle", "nonceC": "ab".repeat(32), "successor": "{}"}),
            json!({"op": "settle", "nonceC": "ab".repeat(32), "successor": big}),
            json!({"op": "settle", "nonceC": "ab".repeat(32), "successor": "{\"request_response\": 7}"}),
            json!({"op": "settle", "nonceC": 7, "successor": "{}"}),
            json!({"op": "prove", "offer": "{}", "snapshot": "{}"}),
            json!({"op": "prove", "offer": big, "snapshot": "[]"}),
            json!({"op": "forget", "nonceC": "ab".repeat(32)}),
            json!({"op": "checkChain", "chainId": "0xzz", "vaultCode": "", "adapterCode": "", "stateKeyX": "", "stateKeyY": "", "attestation": "{"}),
            record(
                json!({"model": "m", "maxTokens": -1, "bodyLen": 1, "status": 200, "usage": null}),
            ),
            record(
                json!({"model": "m", "maxTokens": 1.5, "bodyLen": 1, "status": 200, "usage": null}),
            ),
            record(
                json!({"model": "m", "maxTokens": 1, "bodyLen": "1e30", "status": 200, "usage": null}),
            ),
            record(
                json!({"model": "m", "maxTokens": 1, "bodyLen": 1, "status": 70000, "usage": null}),
            ),
            record(
                json!({"model": "m", "maxTokens": 1, "bodyLen": 1, "status": 200, "usage": null, "extra": 1}),
            ),
            json!({"op": "record", "nonceC": "ab".repeat(32), "records": "all"}),
            json!(null),
            json!([]),
        ] {
            let shown = op.to_string().chars().take(120).collect::<String>();
            let got = handle(&w, op);
            assert!(got.is_err(), "accepted {shown}: {got:?}");
        }
        let s = handle(&w, json!({"op": "status"})).unwrap();
        assert_eq!(s["withheld"], Value::Null);
        assert_eq!(s["note"], json!(false));
    }

    #[test]
    fn checks_the_chain_against_the_deployment() {
        let pins = crate::zkapi::pins::pins().unwrap();
        let config = pins.wallet_config().unwrap();
        let word = |f: &Felt252| format!("0x{:0>64}", f.to_hex().trim_start_matches("0x"));
        let att =
            json!({"state_signing_key": serde_json::to_value(&config.state_signing_key).unwrap()})
                .to_string();
        let (x, y) = (
            word(&config.state_signing_key.x),
            word(&config.state_signing_key.y),
        );
        // Real runtime code isn't in the repo: wrong code must be refused, and a wrong chain before it.
        let r = check_chain(
            pins,
            &config,
            "0xaa36a7",
            "0x00",
            "0x00",
            &x,
            &y,
            Some(&att),
        );
        assert_eq!(r, Err("the vault does not run the pinned code".into()));
        let r = check_chain(pins, &config, "0x1", "0x00", "0x00", &x, &y, Some(&att));
        assert_eq!(
            r,
            Err("the RPC serves another chain than the deployment's".into())
        );
    }
}
