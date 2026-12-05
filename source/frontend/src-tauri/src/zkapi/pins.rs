//! The protocol's pins (`ZKRoutstr-API/protocol/pins.json`, owned by the protocol) and the trusted deployment
//! (`backend/assets/config/zkroutstr-deployment.json`, from the operator out of band), both compiled in so neither
//! can be swapped at runtime. The deployment must hash to the pinned sha256 and agree with every pin it repeats. Its
//! URL and RPC fields are never read: the node is reached by its own pinned URL over Tor, the chain through the Tor
//! RPC transport.

use std::sync::OnceLock;

use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

use super::billing::Terms;

const PINS: &str = include_str!("../../../../ZKRoutstr-API/protocol/pins.json");
const DEPLOYMENT: &str =
    include_str!("../../../../backend/assets/config/zkroutstr-deployment.json");
/// The protocol version this client speaks; any other is refused (README: "Both sides refuse a version they don't know").
pub const PROTOCOL: u64 = 1;

#[derive(Debug, Clone, thiserror::Error, PartialEq, Eq)]
pub enum PinError {
    #[error("the zkAPI pins don't parse: {0}")]
    Parse(String),
    #[error("the zkAPI pins disagree: {0}")]
    Mismatch(&'static str),
}

#[derive(Debug, Deserialize)]
struct RawPins {
    protocol: u64,
    upstreams: RawUpstreams,
    sepolia: RawSepolia,
    peg: RawPeg,
    connection: RawConnection,
}
#[derive(Debug, Deserialize)]
struct RawUpstreams {
    zkapi: RawZkapi,
}
#[derive(Debug, Deserialize)]
struct RawZkapi {
    circuit_id: String,
    setup_id: String,
}
#[derive(Debug, Deserialize)]
struct RawSepolia {
    chain_id: u64,
    deployment_id: String,
    vault: String,
    proof_adapter: String,
    deploy_block: u64,
    request_charge_cap_gwei: u128,
    min_deposit_gwei: u128,
    trusted_deployment_sha256: String,
    node_pubkey: String,
}
#[derive(Debug, Deserialize)]
struct RawPeg {
    gwei_per_1k_in: u128,
    gwei_per_1k_out: u128,
    session_fee_gwei: u128,
}
#[derive(Debug, Deserialize)]
struct RawConnection {
    prompt_margin_tokens: u128,
    max_connection_s: u64,
    max_tokens_cap: u128,
}

/// The trusted deployment's fields this client uses.
#[derive(Debug, Clone, Deserialize)]
pub struct Deployment {
    pub deployment_status: String,
    pub deployment_id: String,
    pub chain_id: u64,
    pub contract_address: String,
    pub deploy_block: u64,
    pub request_charge_cap: u128,
    pub min_deposit_units: u128,
    pub state_signing_key: Value,
    pub clearance_signing_key: Value,
    pub circuit_id: String,
    pub setup_id: String,
    pub request_proving_key_sha256: String,
    pub withdrawal_proving_key_sha256: String,
    pub request_verifying_key_sha256: String,
    pub vault_runtime_codehash: String,
    pub proof_adapter_address: String,
    pub adapter_runtime_codehash: String,
}

#[derive(Debug, Deserialize)]
struct DeploymentFile {
    trusted_deployment: Deployment,
}

/// Everything the client pins, checked once.
#[derive(Debug, Clone)]
pub struct Pins {
    pub node_pubkey: String,
    pub deployment_sha256: String,
    pub terms: Terms,
    pub max_connection_s: u64,
    pub max_tokens_cap: u128,
    pub deployment: Deployment,
}

fn same(a: &str, b: &str) -> bool {
    a.eq_ignore_ascii_case(b)
}

fn load(pins: &str, deployment: &str) -> Result<Pins, PinError> {
    let p: RawPins =
        serde_json::from_str(pins).map_err(|e| PinError::Parse(format!("pins.json: {e}")))?;
    let d = serde_json::from_str::<DeploymentFile>(deployment)
        .map_err(|e| PinError::Parse(format!("the deployment: {e}")))?
        .trusted_deployment;
    let s = &p.sepolia;
    let checks: [(bool, &'static str); 12] = [
        (p.protocol == PROTOCOL, "pins.json is not protocol 1"),
        (
            same(
                &hex::encode(Sha256::digest(deployment.as_bytes())),
                &s.trusted_deployment_sha256,
            ),
            "the deployment file's sha256 is not the pinned one",
        ),
        (
            d.deployment_status == "deployed",
            "the deployment is not deployed",
        ),
        (d.deployment_id == s.deployment_id, "deployment_id"),
        (
            d.chain_id == s.chain_id && d.chain_id == 11_155_111,
            "the chain is not Sepolia",
        ),
        (same(&d.contract_address, &s.vault), "the vault address"),
        (
            same(&d.proof_adapter_address, &s.proof_adapter),
            "the proof adapter address",
        ),
        (d.deploy_block == s.deploy_block, "the deploy block"),
        (
            d.request_charge_cap == s.request_charge_cap_gwei,
            "the request charge cap",
        ),
        (
            d.min_deposit_units == s.min_deposit_gwei,
            "the minimum deposit",
        ),
        (
            d.circuit_id == p.upstreams.zkapi.circuit_id
                && d.setup_id == p.upstreams.zkapi.setup_id,
            "the circuit or setup",
        ),
        (
            s.node_pubkey.len() == 64 && s.node_pubkey.bytes().all(|b| b.is_ascii_hexdigit()),
            "the node key is not 64 hex",
        ),
    ];
    if let Some((_, what)) = checks.iter().find(|(ok, _)| !ok) {
        return Err(PinError::Mismatch(what));
    }
    Ok(Pins {
        node_pubkey: s.node_pubkey.to_ascii_lowercase(),
        deployment_sha256: s.trusted_deployment_sha256.to_ascii_lowercase(),
        terms: Terms {
            gwei_per_1k_in: p.peg.gwei_per_1k_in,
            gwei_per_1k_out: p.peg.gwei_per_1k_out,
            session_fee_gwei: p.peg.session_fee_gwei,
            // Not in pins.json: the offer carries it, and the offer check requires the protocol's value (§3: 16).
            reserve_margin_tokens: 16,
            prompt_margin_tokens: p.connection.prompt_margin_tokens,
        },
        max_connection_s: p.connection.max_connection_s,
        max_tokens_cap: p.connection.max_tokens_cap,
        deployment: d,
    })
}

impl Pins {
    /// zkAPI's wallet config for this deployment (protocol v1 §4: policy off, both caps the request cap).
    pub fn wallet_config(&self) -> Result<zkapi_browser::BrowserWalletConfig, PinError> {
        let d = &self.deployment;
        let key = |v: &Value| {
            serde_json::from_value(v.clone()).map_err(|_| PinError::Mismatch("a signing key"))
        };
        Ok(zkapi_browser::BrowserWalletConfig {
            protocol_version: 2,
            chain_id: d.chain_id,
            contract_address: zkapi_types::Felt252::from_hex(&d.contract_address)
                .map_err(|_| PinError::Mismatch("the vault address"))?,
            request_charge_cap: d.request_charge_cap,
            policy_charge_cap: d.request_charge_cap,
            policy_enabled: false,
            state_signing_key: key(&d.state_signing_key)?,
            clearance_signing_key: key(&d.clearance_signing_key)?,
        })
    }
}

/// The compiled-in pins, checked on first use. An error here means the build ships inconsistent pins: every zkAPI
/// operation then refuses, and the `sk-` route stays.
pub fn pins() -> Result<&'static Pins, PinError> {
    static PINNED: OnceLock<Result<Pins, PinError>> = OnceLock::new();
    PINNED
        .get_or_init(|| load(PINS, DEPLOYMENT))
        .as_ref()
        .map_err(Clone::clone)
}

#[cfg(test)]
mod tests {
    // @pipeline zkapi-payment
    use super::*;

    #[test]
    fn the_compiled_in_pins_agree() {
        let p = pins().unwrap();
        assert_eq!(
            p.node_pubkey,
            "301cdfa6c86158b727b24d4412b1911a2fa324b680fa4ad03538b1f0fd4c50f2"
        );
        assert_eq!(
            p.deployment.contract_address,
            "0x433ebb78da0ee612be7380725acb789af85a5914"
        );
        assert_eq!(p.terms.session_fee_gwei, 50);
    }

    #[test]
    fn a_changed_deployment_file_is_refused() {
        let edited = DEPLOYMENT.replace(
            "\"request_charge_cap\": 100000",
            "\"request_charge_cap\": 100001",
        );
        assert_ne!(edited, DEPLOYMENT, "the edit must change the file");
        assert_eq!(
            load(PINS, &edited).unwrap_err(),
            PinError::Mismatch("the deployment file's sha256 is not the pinned one")
        );
    }

    #[test]
    fn another_protocol_is_refused() {
        let pins = PINS.replacen("\"protocol\": 1", "\"protocol\": 2", 1);
        assert_eq!(
            load(&pins, DEPLOYMENT).unwrap_err(),
            PinError::Mismatch("pins.json is not protocol 1")
        );
    }
}
