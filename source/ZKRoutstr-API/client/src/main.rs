// @pipeline zkapi-payment
//! zkroutstr: pay a routstr-confidential node per chat from a zkAPI note, anonymously.
//!
//!   zkroutstr deposit [GWEI]      deposit into the vault; the note's secret stays in the encrypted journal
//!   zkroutstr status              the note, its balance, what is pending, what the vault says
//!   zkroutstr chat "<prompt>"...  one paid connection (protocol v1): prove at the current state, run the E2EE
//!                                 2PC/TLS connection to NEAR through the node with these requests, then verify
//!                                 the connection's charge and install the signed successor
//!   zkroutstr close               mutual close through the operator's clearance (payout = the balance)
//!   zkroutstr escape-start        leave without the operator (concedes the bound of a request in flight)
//!   zkroutstr escape-finish       after the challenge period
//!
//! Config: the file CLIENT_ENV names (default client/.env), see client/env.example. Every proof, commitment and
//! check is zkAPI's wallet core (zkapi-browser); this file wires them to the network and to the E2EE transport
//! (client/e2ee/e2ee-client.ts: PAWS's attestation, sealing and signature checks around the 2PC driver).

mod chain;
mod journal;

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use alloy::primitives::{Address, B256, U256};
use anyhow::{bail, ensure, Context, Result};
use base64::Engine;
use clap::{Parser, Subcommand};
use rand::RngCore;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use zkapi_browser::{
    BrowserNoteState, BrowserWalletConfig, CompleteResponseArgs, ConfirmDepositArgs,
    PrepareRequestArgs, PrepareWithdrawalArgs, TreeSnapshot,
};
use zkapi_types::wire::{
    ClearanceResponseV2, CurvePointWire, RecoveryResponseV2, RequestResponseV2,
    RoutstrConfidentialAuthorization, ROUTSTR_CONFIDENTIAL_MODE,
};
use zkapi_types::Felt252;

use crate::chain::{
    Chain, EscapeWithdrawalFinalized, EscapeWithdrawalInitiated, MutualClose, WEI_PER_GWEI,
};
use crate::journal::{EscapeRecord, Journal, Store};

#[derive(Parser)]
#[command(about = "Pay a routstr-confidential node from a zkAPI note")]
struct Cli {
    #[command(subcommand)]
    command: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    Deposit {
        gwei: Option<u128>,
    },
    Status,
    Chat {
        /// One or more prompts, sent one after another on one paid connection.
        #[arg(required = true)]
        prompt: Vec<String>,
    },
    Close,
    EscapeStart {
        /// Escape from the state before the current one (the stale-state drill on Anvil: the challenger defeats it).
        #[arg(long)]
        stale: bool,
        /// Concede this many gwei instead of the bound of a request in flight (the challenger raises a concession
        /// below the charge the operator settled: the raise demo).
        #[arg(long)]
        concede: Option<u128>,
    },
    EscapeFinish,
}

/// Everything read from CLIENT_ENV.
struct Config {
    url: String,
    rpc_url: String,
    private_key: String,
    passphrase: String,
    node_pubkey: String,
    model: String,
    max_tokens: u32,
    deposit_gwei: u128,
    peg_in: u128,
    peg_out: u128,
    peg_fee: u128,
    deployment: Value,
    deployment_sha256: String,
    setup_dir: PathBuf,
    e2ee_dir: PathBuf,
    state_dir: PathBuf,
}

fn env_file(path: &Path) -> Result<std::collections::BTreeMap<String, String>> {
    let text = std::fs::read_to_string(path).with_context(|| format!("read {}", path.display()))?;
    Ok(text
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty() && !line.starts_with('#'))
        .filter_map(|line| line.split_once('='))
        .map(|(key, value)| (key.trim().to_string(), value.trim().to_string()))
        .collect())
}

impl Config {
    fn load() -> Result<Self> {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        let path = std::env::var("CLIENT_ENV")
            .map(PathBuf::from)
            .unwrap_or_else(|_| root.join(".env"));
        let vars = env_file(&path)?;
        let get = |key: &str| -> Result<String> {
            vars.get(key)
                .filter(|value| !value.is_empty())
                .cloned()
                .with_context(|| format!("{key} is not set in {}", path.display()))
        };
        let number = |key: &str| -> Result<u128> {
            get(key)?
                .parse()
                .with_context(|| format!("{key} must be a whole number"))
        };
        let rel = |value: String| {
            if Path::new(&value).is_absolute() {
                PathBuf::from(value)
            } else {
                root.join(value)
            }
        };
        let deployment_path = rel(get("DEPLOYMENT_JSON")?);
        let bytes = std::fs::read(&deployment_path)
            .with_context(|| format!("read {}", deployment_path.display()))?;
        // The deployment file is the pin: its hash is fixed in CLIENT_ENV when the operator hands it over.
        let digest = hex::encode(Sha256::digest(&bytes));
        ensure!(
            digest == get("DEPLOYMENT_SHA256")?.to_lowercase(),
            "deployment.json is not the pinned one (sha256 {digest})"
        );
        let deployment: Value =
            serde_json::from_slice::<Value>(&bytes)?["trusted_deployment"].clone();
        let deployment_sha256 = digest.clone();
        let node_pubkey = get("NODE_PUBKEY")?.to_lowercase();
        ensure!(
            node_pubkey.len() == 64 && node_pubkey.bytes().all(|b| b.is_ascii_hexdigit()),
            "NODE_PUBKEY is 64 hex"
        );
        Ok(Self {
            url: get("ZKROUTSTR_URL")?.trim_end_matches('/').to_string(),
            rpc_url: get("RPC_URL")?,
            private_key: get("CLIENT_PRIVATE_KEY")?,
            passphrase: get("JOURNAL_PASSPHRASE")?,
            node_pubkey,
            model: get("MODEL")?,
            max_tokens: get("MAX_TOKENS")?.parse()?,
            deposit_gwei: number("DEPOSIT_GWEI")?,
            peg_in: number("ZKAPI_GWEI_PER_1K_IN")?,
            peg_out: number("ZKAPI_GWEI_PER_1K_OUT")?,
            peg_fee: number("ZKAPI_SESSION_FEE_GWEI")?,
            deployment,
            deployment_sha256,
            setup_dir: rel(get("SETUP_DIR")?),
            e2ee_dir: root.join("e2ee"),
            state_dir: rel(get("STATE_DIR")?),
        })
    }

    fn field(&self, key: &str) -> Result<&Value> {
        self.deployment
            .get(key)
            .with_context(|| format!("deployment.json has no {key}"))
    }

    fn text(&self, key: &str) -> Result<String> {
        Ok(self
            .field(key)?
            .as_str()
            .with_context(|| format!("{key} is not text"))?
            .to_string())
    }

    fn vault(&self) -> Result<Address> {
        Ok(self.text("contract_address")?.parse()?)
    }

    fn bound(&self) -> Result<u128> {
        self.field("request_charge_cap")?
            .as_u64()
            .map(u128::from)
            .context("request_charge_cap")
    }

    fn wallet(&self) -> Result<BrowserWalletConfig> {
        let cap = self.bound()?;
        Ok(BrowserWalletConfig {
            protocol_version: 2,
            chain_id: self.field("chain_id")?.as_u64().context("chain_id")?,
            contract_address: Felt252::from_hex(&self.text("contract_address")?)
                .map_err(anyhow::Error::msg)?,
            request_charge_cap: cap,
            policy_charge_cap: cap,
            policy_enabled: false,
            state_signing_key: serde_json::from_value(self.field("state_signing_key")?.clone())?,
            clearance_signing_key: serde_json::from_value(
                self.field("clearance_signing_key")?.clone(),
            )?,
        })
    }

    fn store(&self) -> Result<Store> {
        Store::new(self.state_dir.join("journal.enc"), self.passphrase.clone())
    }

    fn chain(&self) -> Result<Chain> {
        Chain::new(&self.rpc_url, &self.private_key, self.vault()?)
    }

    /// The setup's key file, checked against the hash the deployment pins.
    fn key_file(&self, name: &str, pin: &str) -> Result<Vec<u8>> {
        let bytes = std::fs::read(self.setup_dir.join(name))?;
        ensure!(
            hex::encode(Sha256::digest(&bytes)) == self.text(pin)?,
            "{name} is not the pinned key ({pin})"
        );
        Ok(bytes)
    }

    /// One request's worst case at the pinned peg, without the fee (protocol v1 section 6): the prompt has at most
    /// as many tokens as the body has bytes, plus the chat template's.
    fn request_worst(&self, w: &Worst, body_len: u128, max_tokens: u128) -> u128 {
        (w.context.min(body_len + w.prompt_margin) * self.peg_in
            + (max_tokens + w.margin) * self.peg_out)
            .div_ceil(1000)
    }

    /// One request's charge from the usage this client saw, never above its worst case.
    fn request_charge(&self, prompt: u128, completion: u128, worst: u128) -> u128 {
        (prompt * self.peg_in + completion * self.peg_out)
            .div_ceil(1000)
            .min(worst)
    }

    /// The connection's charge: the fee once, its requests' charges, at most the budget (0 without requests).
    fn connection_charge(&self, charges: &[u128], budget: u128) -> u128 {
        if charges.is_empty() {
            return 0;
        }
        (self.peg_fee + charges.iter().sum::<u128>()).min(budget)
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default()
}

fn http() -> Result<reqwest::Client> {
    Ok(reqwest::Client::builder()
        .timeout(Duration::from_secs(60))
        .build()?)
}

async fn get_json(url: &str) -> Result<Value> {
    let reply = http()?.get(url).send().await?;
    let status = reply.status();
    let body: Value = reply.json().await.unwrap_or(Value::Null);
    ensure!(
        status.is_success(),
        "GET {url}: {status} {}",
        body.get("error_code").unwrap_or(&Value::Null)
    );
    Ok(body)
}

/// The pins, checked against the live chain and server before any proof or transaction: chain ID, vault and
/// adapter code hashes, the vault's state key, the server's attested keys and the setup's key files.
async fn check_pins(config: &Config, chain: &Chain) -> Result<()> {
    let chain_id = config.field("chain_id")?.as_u64().context("chain_id")?;
    ensure!(
        chain_id == 11_155_111,
        "the deployment is not on Sepolia's chain ID"
    );
    ensure!(
        chain.chain_id().await? == chain_id,
        "RPC_URL serves another chain"
    );
    for (address, hash) in [
        ("contract_address", "vault_runtime_codehash"),
        ("proof_adapter_address", "adapter_runtime_codehash"),
    ] {
        let at: Address = config.text(address)?.parse()?;
        let want: B256 = config.text(hash)?.parse()?;
        ensure!(
            chain.code_hash(at).await? == want,
            "{address} does not run the pinned code ({hash})"
        );
    }
    let key: CurvePointWire = serde_json::from_value(config.field("state_signing_key")?.clone())?;
    let (x, y) = chain.state_signing_key().await?;
    let felt = |value: U256| Felt252::from_hex(&format!("{value:#x}")).map_err(anyhow::Error::msg);
    ensure!(
        felt(x)? == key.x && felt(y)? == key.y,
        "the vault's state key is not the pinned one"
    );
    let attestation = get_json(&format!("{}/v1/attestation", config.url)).await?;
    let served: CurvePointWire = serde_json::from_value(attestation["state_signing_key"].clone())
        .context("the server's attestation has no state_signing_key")?;
    ensure!(
        served == key,
        "the server signs with another state key than the pinned one"
    );
    config.key_file("request.vk", "request_verifying_key_sha256")?;
    Ok(())
}

fn state(journal: &Journal) -> Result<&BrowserNoteState> {
    journal
        .state
        .as_ref()
        .context("no note yet: run `zkroutstr deposit`")
}

async fn deposit(config: &Config, gwei: Option<u128>) -> Result<()> {
    let store = config.store()?;
    let mut journal = store.load()?;
    ensure!(
        journal.state.is_none(),
        "this journal already holds a note (close or escape it first)"
    );
    let amount = gwei.unwrap_or(config.deposit_gwei);
    let minimum = config
        .field("min_deposit_units")?
        .as_u64()
        .context("min_deposit_units")?;
    ensure!(
        amount >= u128::from(minimum),
        "the vault's minimum deposit is {minimum} gwei"
    );
    let chain = config.chain()?;
    check_pins(config, &chain).await?;
    // The secret is durable before the transaction that commits to it exists.
    let params = zkapi_browser::generate_deposit_params();
    journal.deposit_secret = Some(params.secret);
    journal.deposit_amount_gwei = Some(amount);
    store.save(&journal)?;
    let fresh_slot_gas = config.field("fresh_slot_gas")?.as_u64().unwrap_or(110_000);
    let commitment = B256::from_slice(params.registration_commitment.as_bytes());
    let (receipt, note_id, expiry) = chain.deposit(commitment, amount, fresh_slot_gas).await?;
    let wallet = config.wallet()?;
    let note = zkapi_browser::confirm_deposit(
        &wallet,
        ConfirmDepositArgs {
            secret: params.secret,
            note_id,
            amount,
            expiry_ts: expiry,
        },
    )?;
    // The vault's stored leaf must be the leaf of the wallet's own (s, n, D, e): exits are bound to it.
    let (leaf, status) = chain.note_record(note_id).await?;
    ensure!(
        Felt252::from_hex(&format!("{leaf:#x}")).map_err(anyhow::Error::msg)?
            == zkapi_browser::note_leaf(&note),
        "the vault stored another leaf for note {note_id}"
    );
    journal.state = Some(note);
    journal.deposit_secret = None;
    journal.history.push(format!(
        "deposit {amount} gwei: note {note_id}, tx {}",
        receipt.transaction_hash
    ));
    store.save(&journal)?;
    println!(
        "deposited {amount} gwei as note {note_id} (status {status}), tx {}, gas {}",
        receipt.transaction_hash, receipt.gas_used
    );
    Ok(())
}

async fn status(config: &Config) -> Result<()> {
    let journal = config.store()?.load()?;
    let Some(state) = journal.state.as_ref() else {
        println!("no note");
        return Ok(());
    };
    println!(
        "note {}: balance {} gwei of {} deposited, genesis {}, bound at this state {}",
        state.note_id,
        state.current_balance,
        state.deposit_amount,
        state.is_genesis,
        state.bound_at_state
    );
    println!(
        "nullifier {}",
        zkapi_browser::withdrawal_nullifier(state).to_hex()
    );
    if let Some(pending) = &journal.pending {
        println!("pending request {} (recover it with `zkroutstr chat` or exit with `zkroutstr escape-start`)", pending.client_request_id);
    }
    if let Some(reason) = &journal.withheld {
        println!("WITHHELD: {reason}\n  run: zkroutstr escape-start");
    }
    if let Some(escape) = &journal.escape {
        println!(
            "escape in flight for note {}: finalize after {} (tx {})",
            escape.note_id, escape.challenge_deadline, escape.tx
        );
    }
    let chain = config.chain()?;
    let (_, vault_status) = chain.note_record(state.note_id).await?;
    println!(
        "vault noteRecord status {vault_status} (0 none, 1 active, 2 escape pending, 3 closed)"
    );
    for line in &journal.history {
        println!("  {line}");
    }
    Ok(())
}

/// Writes protocol/vectors/successor.json: the config, state and pending journal a successor is checked
/// against, the real successor, and tampered copies, each with `browser_complete_response`'s verdict.
fn successor_vectors(
    path: &Path,
    wallet: &BrowserWalletConfig,
    state: &BrowserNoteState,
    journal: &Journal,
    response: &RequestResponseV2,
) -> Result<()> {
    let pending = journal.pending.clone().context("no pending request")?;
    let real = serde_json::to_value(response)?;
    let tamper = |name: &str, edit: &dyn Fn(&mut Value)| -> (String, Value) {
        let mut copy = real.clone();
        edit(&mut copy);
        (name.to_string(), copy)
    };
    // The last hex digit of a hex string, changed.
    let flip = |v: &mut Value| {
        if let Some(text) = v.as_str() {
            let mut t = text.to_string();
            let last = t.pop().unwrap_or('0');
            t.push(if last == '1' { '2' } else { '1' });
            *v = Value::String(t);
        }
    };
    let cases = [
        ("the server's successor".to_string(), real.clone()),
        tamper("the charge one gwei higher", &|v| {
            v["charge_applied"] = json!(response.charge_applied + 1)
        }),
        tamper("another next_anchor", &|v| flip(&mut v["next_anchor"])),
        tamper("another response payload", &|v| {
            v["response_payload"] = json!(format!("{} ", response.response_payload))
        }),
        tamper("another blind_delta_srv", &|v| {
            flip(&mut v["blind_delta_srv"])
        }),
        tamper("a signature over something else", &|v| {
            if let Some((_, first)) = v["next_state_signature"]
                .as_object_mut()
                .and_then(|o| o.iter_mut().next())
            {
                flip(first);
            }
        }),
    ];
    let mut out = Vec::new();
    for (name, value) in cases {
        let verdict = match serde_json::from_value::<RequestResponseV2>(value.clone()) {
            Err(error) => format!("refused: {error}"),
            Ok(candidate) => match zkapi_browser::complete_response(
                wallet,
                CompleteResponseArgs {
                    state: state.clone(),
                    journal: pending.clone(),
                    response: candidate,
                },
            ) {
                Ok(_) => "accepted".to_string(),
                Err(error) => format!("refused: {error:#}"),
            },
        };
        out.push(json!({"name": name, "response": value, "verdict": verdict}));
    }
    let doc = json!({
        "protocol": 1,
        "note": "Anvil throwaway note: the secret below is test data. Feed config, state, journal and each response to browser_complete_response.",
        "config": wallet,
        "state": state,
        "journal": pending,
        "cases": out,
    });
    std::fs::write(path, serde_json::to_string_pretty(&doc)? + "\n")?;
    Ok(())
}

async fn recover(config: &Config, id: &str) -> Result<Option<RequestResponseV2>> {
    for _ in 0..30 {
        if let Ok(body) = get_json(&format!("{}/v2/requests/{id}", config.url)).await {
            let recovery: RecoveryResponseV2 = serde_json::from_value(body)?;
            if let Some(response) = recovery.request_response {
                return Ok(Some(response));
            }
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    Ok(None)
}

/// Install `response` for the pending request after zkAPI's checks (S1-S6: the anchor is succ(N), the
/// commitment arithmetic, the state-key signature, the charge at most the bound) and the client's own: the
/// charge is what the client recomputes from the usage it saw. Persisted before anything is acknowledged.
fn install(
    config: &Config,
    store: &Store,
    journal: &mut Journal,
    response: RequestResponseV2,
    expected: Option<u128>,
) -> Result<()> {
    let wallet = config.wallet()?;
    let pending = journal.pending.clone().context("no pending request")?;
    let current = state(journal)?.clone();
    let checked = zkapi_browser::complete_response(
        &wallet,
        CompleteResponseArgs {
            state: current.clone(),
            journal: pending,
            response: response.clone(),
        },
    );
    if let Ok(path) = std::env::var("ZKROUTSTR_VECTOR_OUT") {
        // Tests only (protocol/vectors/successor.json): this successor and tampered variants, each with the
        // verdict zkAPI's own check gives it.
        successor_vectors(Path::new(&path), &wallet, &current, journal, &response)?;
    }
    let refusal = match (&checked, expected) {
        (Err(error), _) => Some(format!("the successor failed zkAPI's checks: {error:#}")),
        (Ok(_), Some(want)) if response.charge_applied != want => Some(format!(
            "the successor charges {} gwei; the usage this client saw costs {want} gwei at its pinned peg",
            response.charge_applied
        )),
        _ => None,
    };
    if let Some(reason) = refusal {
        journal.withheld = Some(reason.clone());
        store.save(journal)?;
        bail!("{reason}\nthe state is marked withheld; leave with: zkroutstr escape-start");
    }
    let next = checked?;
    journal.history.push(format!(
        "chat {}: charged {} gwei, balance {}",
        response.client_request_id, response.charge_applied, next.current_balance
    ));
    if journal.previous.is_none() {
        journal.previous = Some(current);
    }
    journal.state = Some(next);
    journal.pending = None;
    store.save(journal)?;
    Ok(())
}

/// The offer's terms one request's worst case is computed with (protocol v1 sections 3 and 6).
struct Worst {
    context: u128,
    margin: u128,
    prompt_margin: u128,
}

/// One request as the E2EE transport saw it (its `ZKREQ` line).
#[derive(serde::Deserialize)]
struct SeenRequest {
    n: u64,
    model: String,
    max_tokens: u128,
    body_len: u128,
    prompt_tokens: Option<u128>,
    completion_tokens: Option<u128>,
}

/// Protocol v1 section 4, recovery: a credential from an earlier run. Never reserved (serverd holds no proof at its
/// nullifier): drop it, the state is unchanged. Reserved: its successor comes first.
async fn settle_pending(config: &Config, store: &Store, journal: &mut Journal) -> Result<()> {
    let Some(pending) = journal.pending.clone() else {
        return Ok(());
    };
    if drop_if_unreserved(config, store, journal).await? {
        println!("the earlier credential was never reserved: dropped, the state is unchanged");
        return Ok(());
    }
    let response = recover(config, &pending.client_request_id)
        .await?
        .context("the earlier connection has no successor yet; retry later or escape")?;
    install(config, store, journal, response, None)?;
    println!("installed the earlier connection's successor");
    Ok(())
}

/// Drop the pending credential if serverd holds no proof at its nullifier (404 on its evidence): nothing was
/// reserved, so the state is still usable as it was.
async fn drop_if_unreserved(config: &Config, store: &Store, journal: &mut Journal) -> Result<bool> {
    let Some(pending) = journal.pending.as_ref() else {
        return Ok(false);
    };
    let nullifier = serde_json::to_value(pending.nullifier)?;
    let nullifier = nullifier.as_str().context("nullifier")?;
    let evidence = http()?
        .get(format!("{}/v2/nullifiers/{nullifier}/evidence", config.url))
        .send()
        .await?;
    if evidence.status() != reqwest::StatusCode::NOT_FOUND {
        return Ok(false);
    }
    journal.pending = None;
    store.save(journal)?;
    Ok(true)
}

async fn chat(config: &Config, prompts: &[String]) -> Result<()> {
    let store = config.store()?;
    let mut journal = store.load()?;
    ensure!(
        journal.withheld.is_none(),
        "the state is withheld: run zkroutstr escape-start"
    );
    settle_pending(config, &store, &mut journal).await?;
    let chain = config.chain()?;
    check_pins(config, &chain).await?;
    let wallet = config.wallet()?;
    let current = state(&journal)?.clone();

    // The node's signed offer, kept so the transport uses exactly the one the credential binds.
    let raw = get_json(&format!("{}/v1/confidential/offer?v=3", config.url)).await?;
    let offer: Value =
        serde_json::from_str(raw["sig_payload"].as_str().context("unsigned offer")?)?;
    ensure!(
        offer["notary_pubkey"].as_str() == Some(config.node_pubkey.as_str()),
        "the offer is not the pinned node's"
    );
    ensure!(
        offer["connection_deposit_msat"] == json!(0),
        "the node asks for a connection deposit"
    );
    // Protocol v1 section 3: the terms the node signs must be the ones this client pinned.
    let zk = &offer["zkapi"];
    ensure!(zk["protocol"] == json!(1), "the offer is not protocol v1");
    ensure!(
        zk["deployment_id"] == config.deployment["deployment_id"]
            && zk["trusted_deployment_sha256"].as_str() == Some(config.deployment_sha256.as_str()),
        "the node names another deployment than the pinned one"
    );
    ensure!(
        zk["peg"]
            == json!({
                "gwei_per_1k_in": config.peg_in,
                "gwei_per_1k_out": config.peg_out,
                "session_fee_gwei": config.peg_fee,
            }),
        "the node bills another peg than the pinned one"
    );
    let contexts = offer["context_lengths"]
        .as_object()
        .context("the offer has no context lengths")?;
    ensure!(
        contexts.contains_key(&config.model),
        "the node does not offer {}",
        config.model
    );
    let margin = u128::from(offer["reserve_margin_tokens"].as_u64().unwrap_or(0));
    let prompt_margin = u128::from(
        zk["prompt_margin_tokens"]
            .as_u64()
            .context("prompt_margin_tokens")?,
    );
    let upstream = offer["upstream_models"][&config.model]
        .as_str()
        .unwrap_or(&config.model)
        .to_string();
    let offer_sig = raw["sig"].as_str().context("offer without sig")?;

    let mut nonce = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut nonce);
    let nonce_c = hex::encode(nonce);
    let payload = serde_json::to_string(&RoutstrConfidentialAuthorization {
        mode: ROUTSTR_CONFIDENTIAL_MODE.into(),
        version: 1,
        node_pubkey: config.node_pubkey.clone(),
        offer_sig_hash: hex::encode(Sha256::digest(offer_sig.as_bytes())),
        nonce_c: nonce_c.clone(),
    })?;
    // A Merkle path built from the indexer's whole-tree snapshot, never asked for by note ID. A fresh deposit
    // reaches the indexer after its confirmations: wait (and ride out a failed fetch) for a snapshot with the note.
    let mut waited = 0;
    let snapshot: TreeSnapshot = loop {
        let fetched = get_json(&format!("{}/v1/tree/snapshot", config.url)).await;
        match fetched.map(serde_json::from_value::<TreeSnapshot>) {
            Ok(Ok(snapshot)) if snapshot.next_note_id > current.note_id || waited >= 120 => {
                break snapshot
            }
            Ok(Err(error)) => return Err(error.into()),
            Err(error) if waited >= 120 => return Err(error),
            _ => {}
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
        waited += 2;
    };
    let path = zkapi_browser::tree_path(snapshot, current.note_id, true)?;
    let prover = zkapi_browser::load_request_prover(
        &config.key_file("request.pk", "request_proving_key_sha256")?,
    )?;
    let prepared = zkapi_browser::prepare_request_with_prover(
        &wallet,
        &current,
        PrepareRequestArgs {
            payload,
            active_root: path.active_root,
            merkle_siblings: path.siblings,
            client_request_id: nonce_c.clone(),
            request_time: now(),
            created_at_ms: now() * 1000,
        },
        &prover,
    )?;
    let budget: u128 = prepared
        .request
        .public_inputs
        .solvency_bound
        .to_string()
        .parse()
        .context("solvency_bound")?;
    // The budget and the journal are durable before the credential leaves this computer.
    journal.state = Some(prepared.state);
    journal.pending = Some(prepared.journal);
    store.save(&journal)?;

    let credential = serde_json::to_string(&prepared.request)?;
    let offer_file = config.state_dir.join("offer.json");
    journal::write_private(&offer_file, serde_json::to_string(&raw)?.as_bytes())?;
    // The credential (public inputs and proof, no secret) is kept for the replay check (Server/tests).
    let requests = config.state_dir.join("requests");
    std::fs::create_dir_all(&requests)?;
    journal::write_private(
        &requests.join(format!("{nonce_c}.json")),
        credential.as_bytes(),
    )?;

    // The E2EE transport: PAWS's attestation, sealing and signature checks, the 2PC driver underneath. The
    // credential goes by environment only.
    let mut command = Command::new("node");
    command
        .current_dir(&config.e2ee_dir)
        .env("CU_AUTH", &credential)
        .args(["--import", "tsx", "e2ee-client.ts", "--node", &config.url])
        .args(["--node-pubkey", &config.node_pubkey, "--model", &upstream])
        .args(["--max-tokens", &config.max_tokens.to_string()])
        .arg("--offer-file")
        .arg(&offer_file)
        .args(["--nonce-c", &nonce_c]);
    for prompt in prompts {
        command.args(["--prompt", prompt]);
    }
    let mut child = command.stdout(Stdio::piped()).spawn()?;
    let mut seen: Vec<SeenRequest> = Vec::new();
    for line in BufReader::new(child.stdout.take().context("transport stdout")?).lines() {
        let line = line?;
        match line.strip_prefix("ZKREQ ") {
            Some(json) => seen.push(serde_json::from_str(json)?),
            None => println!("{line}"),
        }
    }
    let status = child.wait()?;
    println!("[transport exit {}]", status.code().unwrap_or(-1));
    if seen.is_empty() && drop_if_unreserved(config, &store, &mut journal).await? {
        bail!(
            "the connection never opened and nothing was reserved: the state is unchanged, retry"
        );
    }

    let response = recover(config, &nonce_c)
        .await?
        .context("no successor yet; `zkroutstr chat` recovers it, or escape")?;
    let basis: Value = serde_json::from_str(&response.response_payload).unwrap_or(Value::Null);
    let basis = basis["charge_basis"].as_str().unwrap_or("?").to_string();
    // Protocol v1 section 7: recompute the connection's charge from what this client saw, unless the node died
    // (worst_case: the budget, legitimate) or a request's usage never reached it.
    let mut charges = Vec::new();
    let mut complete = basis != "worst_case";
    for r in &seen {
        let context = contexts
            .get(&r.model)
            .and_then(Value::as_u64)
            .context("a request named a model without a context length")?;
        let w = Worst {
            context: u128::from(context),
            margin,
            prompt_margin,
        };
        let worst = config.request_worst(&w, r.body_len, r.max_tokens);
        match (r.prompt_tokens, r.completion_tokens) {
            (Some(p), Some(c)) => {
                let charge = config.request_charge(p, c, worst);
                println!(
                    "request {}: {p} prompt + {c} completion tokens = {charge} gwei",
                    r.n
                );
                charges.push(charge);
            }
            _ => {
                println!(
                    "request {}: no usage reached this client (worst case {worst} gwei)",
                    r.n
                );
                complete = false;
            }
        }
    }
    let expected = complete.then(|| config.connection_charge(&charges, budget));
    if basis == "worst_case" {
        println!("the node did not settle: serverd charged the budget ({budget} gwei); protocol v1 accepts it");
    }
    install(config, &store, &mut journal, response.clone(), expected)?;
    println!(
        "successor verified: charged {} gwei ({basis}, {} requests), balance {} gwei",
        response.charge_applied,
        seen.len(),
        state(&journal)?.current_balance
    );
    Ok(())
}

fn exit_plan(
    config: &Config,
    note: &BrowserNoteState,
    args: PrepareWithdrawalArgs,
) -> Result<(zkapi_browser::WithdrawalPlan, Vec<u8>)> {
    let key = config.key_file("withdrawal.pk", "withdrawal_proving_key_sha256")?;
    let plan = zkapi_browser::prepare_withdrawal(&config.wallet()?, note, args, &key)?;
    let proof = base64::engine::general_purpose::STANDARD.decode(&plan.proof.proof)?;
    Ok((plan, proof))
}

fn calldata(plan: &zkapi_browser::WithdrawalPlan, proof: &[u8]) -> Result<Vec<u8>> {
    zkapi_serverd::watcher::withdrawal_calldata(&plan.public_inputs, proof)
        .map_err(|error| anyhow::anyhow!(error))
}

async fn close(config: &Config) -> Result<()> {
    let store = config.store()?;
    let mut journal = store.load()?;
    ensure!(
        journal.pending.is_none(),
        "a request is pending: run `zkroutstr chat` to settle it first"
    );
    ensure!(
        journal.withheld.is_none(),
        "the state is withheld: escape instead"
    );
    let chain = config.chain()?;
    check_pins(config, &chain).await?;
    let note = state(&journal)?.clone();
    // A kind-2 ownership proof (never valid on chain) buys the operator's clearance.
    let (ownership, _) = exit_plan(
        config,
        &note,
        PrepareWithdrawalArgs {
            mode: "ownership".into(),
            destination: None,
            conceded: None,
            valid_until: now() + 3_000,
            clearance: None,
        },
    )?;
    let body = json!({
        "withdrawal_nullifier": ownership.public_inputs.withdrawal_nullifier,
        "ownership_proof": {"public_inputs": ownership.public_inputs, "proof": ownership.proof},
    });
    let reply = http()?
        .post(format!("{}/v2/withdraw/clearance", config.url))
        .json(&body)
        .send()
        .await?;
    let code = reply.status();
    let value: Value = reply.json().await?;
    ensure!(
        code.is_success(),
        "clearance refused: {code} {}",
        value["error_code"]
    );
    let clearance: ClearanceResponseV2 = serde_json::from_value(value)?;
    let (plan, proof) = exit_plan(
        config,
        &note,
        PrepareWithdrawalArgs {
            mode: "mutual".into(),
            destination: Some(format!("{:#x}", chain.from)),
            conceded: None,
            valid_until: chain.now().await? + 10_800,
            clearance: Some(clearance),
        },
    )?;
    let receipt = chain
        .send(calldata(&plan, &proof)?, U256::ZERO, 50_000)
        .await?;
    let event: MutualClose = chain::event(&receipt, chain.vault).context("no MutualClose event")?;
    println!(
        "closed note {}: {} gwei paid to {} of {} deposited (the rest, {} gwei, goes to the treasury), tx {}, gas {}",
        event.noteId, event.finalBalance, event.destination, note.deposit_amount,
        note.deposit_amount - event.finalBalance, receipt.transaction_hash, receipt.gas_used
    );
    journal.history.push(format!(
        "closed: {} gwei paid, tx {}",
        event.finalBalance, receipt.transaction_hash
    ));
    journal.state = None;
    store.save(&journal)?;
    Ok(())
}

async fn escape_start(config: &Config, stale: bool, concede: Option<u128>) -> Result<()> {
    let store = config.store()?;
    let mut journal = store.load()?;
    let chain = config.chain()?;
    let current = state(&journal)?.clone();
    let note = if stale {
        journal
            .previous
            .clone()
            .context("no earlier state to escape from")?
    } else {
        current.clone()
    };
    // A request sent at this state may have been served: concede its bound (the challenger raises it to the
    // settled charge if the operator signed one). No request: concede nothing.
    let conceded = match concede {
        Some(gwei) => gwei.min(config.bound()?),
        None if !stale && journal.pending.is_some() => config.bound()?,
        None => 0,
    };
    if !stale {
        // The stale-device check: refuse to escape a state a newer device already spent.
        let successor = zkapi_browser::successor_nullifier(&note).to_hex();
        if let Ok(evidence) = get_json(&format!(
            "{}/v2/nullifiers/{successor}/evidence",
            config.url
        ))
        .await
        {
            if let (Ok(inputs), Some(proof)) = (
                serde_json::from_value(evidence["public_inputs"].clone()),
                evidence["proof"]["proof"].as_str(),
            ) {
                let vk = config.key_file("request.vk", "request_verifying_key_sha256")?;
                ensure!(
                    !zkapi_browser::verify_request(&inputs, proof, &vk)?,
                    "device_not_newest: a newer state of this note made a request"
                );
            }
        }
    }
    let (plan, proof) = exit_plan(
        config,
        &note,
        PrepareWithdrawalArgs {
            mode: "escape".into(),
            destination: Some(format!("{:#x}", chain.from)),
            conceded: Some(conceded),
            valid_until: chain.now().await? + 10_800,
            clearance: None,
        },
    )?;
    let receipt = chain
        .send(calldata(&plan, &proof)?, U256::ZERO, 50_000)
        .await?;
    let event: EscapeWithdrawalInitiated =
        chain::event(&receipt, chain.vault).context("no EscapeWithdrawalInitiated event")?;
    journal.escape = Some(EscapeRecord {
        note_id: event.noteId,
        challenge_deadline: event.challengeDeadline,
        tx: receipt.transaction_hash.to_string(),
    });
    journal.history.push(format!(
        "escape started ({} gwei, conceded {conceded}), tx {}",
        event.finalBalance, receipt.transaction_hash
    ));
    store.save(&journal)?;
    println!(
        "escape started for note {}: {} gwei to {} after {} (chain time), conceded {conceded} gwei, tx {}, gas {}",
        event.noteId, event.finalBalance, event.destination, event.challengeDeadline, receipt.transaction_hash, receipt.gas_used
    );
    Ok(())
}

async fn escape_finish(config: &Config) -> Result<()> {
    let store = config.store()?;
    let mut journal = store.load()?;
    let escape = journal.escape.clone().context("no escape in flight")?;
    let chain = config.chain()?;
    let now = chain.now().await?;
    ensure!(
        now >= escape.challenge_deadline,
        "the challenge period ends at {} (chain time is {now})",
        escape.challenge_deadline
    );
    let receipt = chain.finalize_escape(escape.note_id).await?;
    let event: EscapeWithdrawalFinalized =
        chain::event(&receipt, chain.vault).context("no EscapeWithdrawalFinalized event")?;
    println!(
        "escape finalized: {} gwei ({} wei) paid to {}, tx {}, gas {}",
        event.finalBalance,
        U256::from(event.finalBalance) * U256::from(WEI_PER_GWEI),
        event.destination,
        receipt.transaction_hash,
        receipt.gas_used
    );
    journal.history.push(format!(
        "escape finalized: {} gwei, tx {}",
        event.finalBalance, receipt.transaction_hash
    ));
    journal.escape = None;
    journal.state = None;
    journal.pending = None;
    store.save(&journal)?;
    Ok(())
}

#[tokio::main]
async fn main() -> Result<()> {
    let cli = Cli::parse();
    let config = Config::load()?;
    match cli.command {
        Cmd::Deposit { gwei } => deposit(&config, gwei).await,
        Cmd::Status => status(&config).await,
        Cmd::Chat { prompt } => chat(&config, &prompt).await,
        Cmd::Close => close(&config).await,
        Cmd::EscapeStart { stale, concede } => escape_start(&config, stale, concede).await,
        Cmd::EscapeFinish => escape_finish(&config).await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(peg_in: u128, peg_out: u128, peg_fee: u128) -> Config {
        Config {
            url: String::new(),
            rpc_url: String::new(),
            private_key: String::new(),
            passphrase: String::new(),
            node_pubkey: String::new(),
            model: "glm-5.3-flash".into(),
            max_tokens: 512,
            deposit_gwei: 0,
            peg_in,
            peg_out,
            peg_fee,
            deployment: json!({"request_charge_cap": 100_000}),
            deployment_sha256: String::new(),
            setup_dir: PathBuf::new(),
            e2ee_dir: PathBuf::new(),
            state_dir: PathBuf::new(),
        }
    }

    const GLM: Worst = Worst {
        context: 1_048_576,
        margin: 16,
        prompt_margin: 1024,
    };

    // Protocol v1 section 6; the same cases as protocol/vectors and the node's tests.
    #[test]
    fn a_requests_worst_case_comes_from_its_body() {
        // ceil(((20_480 + 1_024) × 30 + (2_000 + 16) × 170) / 1000)
        assert_eq!(config(30, 170, 50).request_worst(&GLM, 20_480, 2_000), 988);
    }

    #[test]
    fn a_requests_charge_is_the_usage_at_the_peg_within_its_worst_case() {
        let c = config(30, 170, 50);
        // ceil((22 × 30 + 600 × 170) / 1000) = 103
        assert_eq!(c.request_charge(22, 600, 988), 103);
        assert_eq!(c.request_charge(10_000_000, 0, 988), 988);
    }

    #[test]
    fn the_connection_pays_the_fee_once_within_the_budget() {
        let c = config(30, 170, 50);
        assert_eq!(c.connection_charge(&[], 100_000), 0);
        assert_eq!(c.connection_charge(&[67, 103], 100_000), 50 + 67 + 103);
        assert_eq!(c.connection_charge(&[600], 500), 500);
    }
}
