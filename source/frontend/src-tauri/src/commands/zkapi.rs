// @pipeline zkapi-payment
//! The app's side of the zkAPI step loop. Before each `llm.complete` and `llm.prepare`, Rust starts Node's flow
//! (`backend/src/llm/zkapiFlow.ts`, `internal.zkapi.step`) and runs every note operation it asks for here
//! (`zkapi/wallet.rs`), with this profile's journal: Node can't call Rust, and the note never leaves Rust. The
//! outcome never blocks the call: with no usable note (none, withheld, locked data, a successor not ready) the node
//! route refuses the call and the fallback order goes on, each step asked (backend/src/llm/fallbackOrder.ts).

use std::time::Duration;

use serde_json::{Value, json};

use super::backend::{Backend, backend_dir};
use crate::storage::Storage;
use crate::zkapi::journal::Store;
use crate::zkapi::pins::pins;
use crate::zkapi::wallet::{self, Wallet};

/// One user of the note at a time: the step loop (Node holds one flow) and the vault transactions all load, change and
/// save the same journal, and the app can run two llm.complete calls at once.
static NOTE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Each step waits at most this long for Node (a cold Tor fetch of the offer or the note tree).
const STEP_TIMEOUT: Duration = Duration::from_secs(90);
/// The flow asks for at most a handful of operations; anything longer is a bug, not a reason to loop.
const MAX_STEPS: usize = 16;
/// The lock's flow: closing the connection and saving its records. The app locks anyway when this runs out.
const END_TIMEOUT: Duration = Duration::from_secs(10);

/// This profile's note, or None with locked local data (no note to pay with).
async fn note_wallet(storage: &Storage) -> Option<Wallet<'_>> {
    let pins = pins().ok()?;
    let id = pins.deployment.deployment_id.clone();
    let (path, login, profile) = storage.zkapi_journal(&id).await.ok()?;
    let store = Store::new(&path, &profile, &login, &id).ok()?;
    Some(Wallet {
        store,
        pins,
        request_pk: backend_dir()
            .join("native")
            .join("zkapi")
            .join("request.pk"),
        now_ms: u64::try_from(crate::scheduler::now_ms()).unwrap_or(0),
    })
}

/// `renew`: the app's renewal (llm.prepare {renew}); Node's flow ends the open connection if it is due, and pays the next.
pub(crate) async fn before_llm(backend: &Backend, storage: &Storage, renew: bool) {
    let Some(w) = note_wallet(storage).await else {
        return;
    };
    let _note = NOTE.lock().await;
    let started = Instant::now();
    // Proving and the bridge calls block: this worker thread is handed over while they run.
    let outcome = tokio::task::block_in_place(|| {
        steps(
            backend,
            &w,
            json!({ "start": true, "renew": renew }),
            STEP_TIMEOUT,
        )
    });
    match outcome {
        Ok(done) if done.get("mode").and_then(Value::as_str) == Some("zk") => {
            eprintln!("[zkapi] paid in {:.1} s", started.elapsed().as_secs_f64())
        }
        Ok(done) => eprintln!(
            "[zkapi] not paying with the note: {}",
            done.get("reason")
                .and_then(Value::as_str)
                .unwrap_or("unknown")
        ),
        Err(why) => eprintln!(
            "[zkapi] the step loop did not finish after {:.1} s: {why}",
            started.elapsed().as_secs_f64()
        ),
    }
}

/// The app locks: Node ends the open paid connection (and its heartbeat) and Rust saves its records into the journal
/// while local data is still open; the settlement waits for the first call after unlock.
pub(crate) async fn end_connection(backend: &Backend, storage: &Storage) {
    let Some(w) = note_wallet(storage).await else {
        return;
    };
    let _note = NOTE.lock().await;
    let done = tokio::task::block_in_place(|| {
        steps(
            backend,
            &w,
            json!({ "start": true, "end": true }),
            END_TIMEOUT,
        )
    });
    if let Err(why) = done {
        eprintln!(
            "[zkapi] the paid connection's records were not saved at lock ({why}); serverd settles it later"
        );
    }
}

/// Runs the flow to its end: Node names an operation, Rust runs it and answers, until Node is done. The error says
/// which step stopped it and why (Node's own message, cut short), so the log names the cause.
fn steps(backend: &Backend, w: &Wallet, start: Value, timeout: Duration) -> Result<Value, String> {
    let call = |step: usize, params: Value| {
        backend
            .call_internal("internal.zkapi.step", params, timeout)
            .map_err(|e| {
                let e = e.to_string();
                format!("step {step}: {}", e.chars().take(200).collect::<String>())
            })
    };
    let mut out = call(0, start)?;
    for step in 1..=MAX_STEPS {
        if let Some(done) = out.get("done") {
            return Ok(done.clone());
        }
        let op = out
            .get("op")
            .ok_or_else(|| {
                format!("step {step}: Node answered with neither an operation nor a result")
            })?
            .clone();
        let reply = match wallet::handle(w, op) {
            Ok(result) => json!({ "result": result }),
            Err(error) => json!({ "error": error }),
        };
        out = call(step, reply)?;
    }
    Err(format!("more than {MAX_STEPS} steps"))
}

// ---- The note's own transactions (protocol v1 §8): deposit, mutual close, escape and its finalize. ----
//
// Each follows stealth::register: the journal is saved before a transaction exists (a deposit's secret, an escape's
// record), Node prepares only the envelope, Rust checks it carries exactly the call it built (signing/vault_check.rs)
// and signs with the wallet's main account after the PIN, Node broadcasts once, and the vault's own event in the
// receipt confirms what happened. The main account pays the deposit and receives what an exit pays out.

use std::time::Instant;

use alloy_primitives::{Address, B256, U256};
use zeroize::Zeroizing;
use zkapi_browser::{ConfirmDepositArgs, PrepareWithdrawalArgs, WithdrawalPlan};
use zkapi_types::wire::ClearanceResponseV2;

use crate::error::AppError;
use crate::notifications::NotificationEvent;
use crate::secrets;
use crate::signing::vault_check;
use crate::storage::StorageError;
use crate::wallet::store;
use crate::zkapi::exit::{
    self, EscapeWithdrawalFinalized, EscapeWithdrawalInitiated, MutualClose, NoteDeposited,
    VaultCall,
};
use crate::zkapi::journal::{EscapeRecord, PendingDeposit};
use crate::zkapi::pins::Pins;

const NODE_TIMEOUT: Duration = Duration::from_secs(120);
/// Sepolia mines every ~12 s; a vault transaction not mined in this long is reported, not resent.
const RECEIPT_WAIT: Duration = Duration::from_secs(240);
/// An exit proof's validity window, in chain time (the reference client's: 3 hours).
const EXIT_VALID_S: u64 = 10_800;

fn refuse(e: impl std::fmt::Display) -> AppError {
    AppError::Backend(e.to_string())
}

fn text<'a>(params: &'a Value, key: &str) -> &'a str {
    params.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// The wallet's name and the PIN for this one signature, checked before anything else.
fn wallet_and_pin(params: &Value) -> Result<(String, Zeroizing<String>), AppError> {
    let wallet = super::signing::wallet_name(text(params, "wallet"))?.to_owned();
    let pin = Zeroizing::new(text(params, "pin").to_owned());
    secrets::validate_pin(&pin).map_err(refuse)?;
    Ok((wallet, pin))
}

/// This profile's note journal and the pins (local data must be unlocked).
async fn note_store(storage: &Storage) -> Result<(Store, &'static Pins), AppError> {
    let pins = pins().map_err(refuse)?;
    let id = &pins.deployment.deployment_id;
    let (path, login, profile) = storage.zkapi_journal(id).await?;
    Ok((
        Store::new(&path, &profile, &login, id).map_err(refuse)?,
        pins,
    ))
}

fn vault(pins: &Pins) -> Result<Address, AppError> {
    pins.deployment.contract_address.parse().map_err(refuse)
}

/// The wallet's main account.
async fn main_account(storage: &Storage, wallet: &str) -> Result<Address, AppError> {
    let name = wallet.to_owned();
    storage
        .wallet_files(false, move |dir, profile, _| {
            let record =
                store::record(dir, profile.ok_or(StorageError::Locked)?, &name).map_err(refuse)?;
            record
                .accounts
                .first()
                .and_then(|a| a.address.parse().ok())
                .ok_or_else(|| refuse("This wallet has no accounts."))
        })
        .await
}

/// Node prepares, Rust checks and signs (the PIN), Node broadcasts once. Returns the transaction hash.
async fn send_vault(
    backend: &Backend,
    storage: &Storage,
    wallet: &str,
    pin: &Zeroizing<String>,
    from: Address,
    vault: Address,
    call: VaultCall,
) -> Result<String, AppError> {
    let prepared = backend.call_internal(
        "internal.zkapi.prepareVault",
        json!({ "from": from.to_checksum(None), "data": format!("0x{}", hex::encode(&call.data)), "value": call.value.to_string() }),
        NODE_TIMEOUT,
    )?;
    let unsigned = prepared
        .get("unsigned")
        .and_then(Value::as_str)
        .and_then(|h| hex::decode(h.strip_prefix("0x")?).ok())
        .ok_or_else(|| refuse("The bridge's answer is malformed."))?;
    let (name, pin) = (wallet.to_owned(), pin.clone());
    let signed = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let file = store::key_file(dir, &name).map_err(refuse)?;
            let policy = super::signing::wallet_policy(dir, profile, &name)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            let key = crate::signing::sign::signer(&secret, 0).map_err(refuse)?;
            vault_check::sign_vault(&unsigned, vault, &call, from, &key, &policy).map_err(refuse)
        })
        .await?;
    eprintln!("[zkapi] signed; broadcasting once");
    let sent = backend.call_internal(
        "internal.zkapi.broadcastVault",
        json!({ "from": from.to_checksum(None), "raw": format!("0x{}", hex::encode(&signed.raw)) }),
        NODE_TIMEOUT,
    )?;
    sent.get("hash")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| refuse("The bridge's answer is malformed."))
}

/// The mined receipt's logs; a reverted transaction or one not mined in time is an error, never a resend.
fn receipt(backend: &Backend, hash: &str) -> Result<Vec<exit::Log>, AppError> {
    let start = Instant::now();
    eprintln!("[zkapi] sent {hash}; waiting for it to be mined (Sepolia: ~12-60 s)");
    tokio::task::block_in_place(|| {
        loop {
            let r = backend.call_internal(
                "internal.network.read",
                json!({ "operation": "receipt", "hash": hash }),
                NODE_TIMEOUT,
            )?;
            if !r.is_null() {
                if r.get("status").and_then(Value::as_str) != Some("0x1") {
                    return Err(refuse(format!(
                        "The vault transaction {hash} failed on chain."
                    )));
                }
                eprintln!("[zkapi] mined after {} s", start.elapsed().as_secs());
                return serde_json::from_value(r.get("logs").cloned().unwrap_or(Value::Null))
                    .map_err(|_| refuse("The receipt's logs are malformed."));
            }
            if start.elapsed() > RECEIPT_WAIT {
                return Err(refuse(format!(
                    "The vault transaction {hash} isn't mined yet; check again with zkapi.status."
                )));
            }
            std::thread::sleep(Duration::from_secs(4));
        }
    })
}

/// Before money moves to it: the chain is Sepolia, the vault and its proof adapter run the pinned code, and the
/// vault signs states with the pinned key (protocol v1 §4, on chain only: no operator needed).
fn check_vault(backend: &Backend, pins: &Pins) -> Result<(), AppError> {
    let read = |p: Value| -> Result<String, AppError> {
        let v = backend.call_internal("internal.network.read", p, NODE_TIMEOUT)?;
        v.as_str()
            .map(str::to_owned)
            .ok_or_else(|| refuse("The RPC's answer is malformed."))
    };
    let d = &pins.deployment;
    let code = |address: &str| {
        read(json!({ "operation": "recipientCode", "address": address, "block": "latest" }))
    };
    let key = |call: &str| read(json!({ "operation": "zkapiVault", "call": call }));
    let config = pins.wallet_config().map_err(refuse)?;
    wallet::check_chain(
        pins,
        &config,
        &read(json!({ "operation": "chainId" }))?,
        &code(&d.contract_address)?,
        &code(&d.proof_adapter_address)?,
        &key("stateSigningKeyX")?,
        &key("stateSigningKeyY")?,
        None,
    )
    .map_err(refuse)
}

/// The latest block's time: exit proofs are valid for a window of chain time.
fn chain_time(backend: &Backend) -> Result<u64, AppError> {
    let block = backend.call_internal(
        "internal.network.read",
        json!({ "operation": "block", "block": "latest" }),
        NODE_TIMEOUT,
    )?;
    block
        .get("timestamp")
        .and_then(Value::as_str)
        .and_then(|t| u64::from_str_radix(t.trim_start_matches("0x"), 16).ok())
        .ok_or_else(|| refuse("The RPC returned no block time."))
}

/// A key file of the deployment's setup (backend/native/zkapi, fetched by fetch-zkapi.mjs), checked by its sha256.
fn setup_key(name: &str, sha256: &str) -> Result<Vec<u8>, AppError> {
    let bytes =
        std::fs::read(backend_dir().join("native").join("zkapi").join(name)).map_err(|_| {
            refuse("The zkAPI keys are missing: run node backend/scripts/fetch-zkapi.mjs")
        })?;
    use sha2::Digest;
    if !hex::encode(sha2::Sha256::digest(&bytes)).eq_ignore_ascii_case(sha256) {
        return Err(refuse(format!("{name} is not the deployment's")));
    }
    Ok(bytes)
}

fn plan(
    pins: &Pins,
    note: &zkapi_browser::BrowserNoteState,
    args: PrepareWithdrawalArgs,
) -> Result<WithdrawalPlan, AppError> {
    let key = setup_key(
        "withdrawal.pk",
        &pins.deployment.withdrawal_proving_key_sha256,
    )?;
    let config = pins.wallet_config().map_err(refuse)?;
    tokio::task::block_in_place(|| zkapi_browser::prepare_withdrawal(&config, note, args, &key))
        .map_err(|e| refuse(format!("zkAPI refused the withdrawal: {e:#}")))
}

/// `zkapi.deposit { wallet, pin, amountGwei? }`: one note per profile, from the wallet's main account. The secret is
/// saved before the transaction exists, and the hash right after it is sent: a restart confirms the same deposit.
pub(crate) async fn deposit(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let (wallet, pin) = wallet_and_pin(params)?;
    let _note = NOTE.lock().await;
    let (store, pins) = note_store(storage).await?;
    let d = &pins.deployment;
    let amount = match params.get("amountGwei") {
        None | Some(Value::Null) => d.min_deposit_units,
        Some(v) => v
            .as_str()
            .and_then(|s| s.parse().ok())
            .or_else(|| v.as_u64().map(u128::from))
            .ok_or_else(|| refuse("amountGwei must be a whole number of gwei."))?,
    };
    if amount < d.min_deposit_units {
        return Err(refuse(format!(
            "The vault's minimum deposit is {} gwei.",
            d.min_deposit_units
        )));
    }
    let (from, vault) = (main_account(storage, &wallet).await?, vault(pins)?);
    eprintln!("[zkapi] checking the vault on chain");
    check_vault(backend, pins)?;
    eprintln!(
        "[zkapi] vault checked: Sepolia, pinned code, pinned state key; preparing the deposit"
    );
    let mut j = store.load().map_err(refuse)?;
    if j.state.is_some() || j.escape.is_some() {
        return Err(refuse(
            "This profile already has a zkAPI note; close or escape it first.",
        ));
    }
    let mut pending = j.deposit.clone().unwrap_or_else(|| {
        let p = zkapi_browser::generate_deposit_params();
        PendingDeposit {
            secret: p.secret,
            commitment: p.registration_commitment,
            amount_gwei: amount,
            tx: None,
        }
    });
    let hash = match pending.tx.clone() {
        Some(hash) => hash,
        None => {
            j.deposit = Some(pending.clone());
            store.save(&j).map_err(refuse)?;
            let call = exit::deposit(&pending.commitment, pending.amount_gwei);
            let hash = send_vault(backend, storage, &wallet, &pin, from, vault, call).await?;
            pending.tx = Some(hash.clone());
            j.deposit = Some(pending.clone());
            store.save(&j).map_err(refuse)?;
            hash
        }
    };
    let logs = receipt(backend, &hash)?;
    let e: NoteDeposited = exit::event(&logs, vault)
        .ok_or_else(|| refuse("The receipt has no NoteDeposited event."))?;
    if e.amount != pending.amount_gwei || e.commitment != B256::from(*pending.commitment.as_bytes())
    {
        return Err(refuse("The vault recorded another deposit than this one."));
    }
    let config = pins.wallet_config().map_err(refuse)?;
    let args = ConfirmDepositArgs {
        secret: pending.secret,
        note_id: e.noteId,
        amount: e.amount,
        expiry_ts: e.expiryTs,
    };
    let note =
        zkapi_browser::confirm_deposit(&config, args).map_err(|e| refuse(format!("{e:#}")))?;
    // The vault's stored leaf must be this note's: every exit statement is bound to it.
    let record = backend.call_internal(
        "internal.network.read",
        json!({ "operation": "zkapiVault", "call": "noteRecord", "noteId": e.noteId }),
        NODE_TIMEOUT,
    )?;
    let leaf = record
        .as_str()
        .and_then(|h| h.strip_prefix("0x"))
        .and_then(|h| h.get(..64))
        .unwrap_or_default();
    if !format!("0x{leaf}").eq_ignore_ascii_case(&format!(
        "0x{:0>64}",
        zkapi_browser::note_leaf(&note)
            .to_hex()
            .trim_start_matches("0x")
    )) {
        return Err(refuse("The vault stored another leaf for this note."));
    }
    j.state = Some(note);
    j.deposit = None;
    store.save(&j).map_err(refuse)?;
    Ok(json!({ "noteId": e.noteId, "amountGwei": e.amount.to_string(), "tx": hash }))
}

/// `zkapi.close { wallet, pin }`: a mutual close with the operator's clearance; the balance goes to the main account.
pub(crate) async fn close(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let (wallet, pin) = wallet_and_pin(params)?;
    let _note = NOTE.lock().await;
    let (store, pins) = note_store(storage).await?;
    let mut j = store.load().map_err(refuse)?;
    if j.state.is_none() {
        return Err(refuse("There is no zkAPI note to close."));
    }
    if j.escape.is_some() {
        return Err(refuse(
            "A termination is already under way: pay it out after its wait.",
        ));
    }
    if j.pending.is_some() && j.withheld.is_none() {
        // The open connection ends and the last one's settlement is taken first (zkapiFlow.ts settleForExit), with
        // the note lock held so no new connection is paid meanwhile. A settlement that doesn't add up withholds the
        // note, checked below.
        let w = note_wallet(storage)
            .await
            .ok_or_else(|| refuse("Local data is locked."))?;
        let settled = tokio::task::block_in_place(|| {
            steps(
                backend,
                &w,
                json!({ "start": true, "settle": true }),
                NODE_TIMEOUT,
            )
        });
        if let Err(why) = settled {
            eprintln!("[zkapi] settling before the close did not finish: {why}");
        }
        j = store.load().map_err(refuse)?;
    }
    if let Some(why) = &j.withheld {
        return Err(refuse(format!(
            "The note is withheld ({why}); leave it with Terminate."
        )));
    }
    if j.pending.is_some() {
        return Err(refuse(
            "The AI service hasn't settled your last conversation yet: try Withdraw again in a few minutes, or Terminate.",
        ));
    }
    let note = j
        .state
        .clone()
        .ok_or_else(|| refuse("There is no zkAPI note to close."))?;
    let (from, vault) = (main_account(storage, &wallet).await?, vault(pins)?);
    let now = chain_time(backend)?;
    // A kind-2 ownership proof (never valid on chain) buys the operator's clearance.
    let ownership = plan(
        pins,
        &note,
        PrepareWithdrawalArgs {
            mode: "ownership".into(),
            destination: None,
            conceded: None,
            valid_until: now + 3_000,
            clearance: None,
        },
    )?;
    let body = json!({
        "withdrawal_nullifier": ownership.public_inputs.withdrawal_nullifier,
        "ownership_proof": { "public_inputs": ownership.public_inputs, "proof": ownership.proof },
    });
    let reply = backend.call_internal(
        "internal.zkapi.clearance",
        json!({ "body": body }),
        NODE_TIMEOUT,
    )?;
    if reply.get("status").and_then(Value::as_u64) != Some(200) {
        return Err(refuse(
            "The operator refused the clearance; you can leave with an escape instead.",
        ));
    }
    let clearance: ClearanceResponseV2 = reply
        .get("body")
        .and_then(Value::as_str)
        .and_then(|b| serde_json::from_str(b).ok())
        .ok_or_else(|| refuse("The operator's clearance is malformed."))?;
    let destination = Some(format!("{from:#x}"));
    let mutual = plan(
        pins,
        &note,
        PrepareWithdrawalArgs {
            mode: "mutual".into(),
            destination,
            conceded: None,
            valid_until: now + EXIT_VALID_S,
            clearance: Some(clearance),
        },
    )?;
    let call = exit::withdrawal(&mutual).map_err(refuse)?;
    let hash = send_vault(backend, storage, &wallet, &pin, from, vault, call).await?;
    let e: MutualClose = exit::event(&receipt(backend, &hash)?, vault)
        .ok_or_else(|| refuse("The receipt has no MutualClose event."))?;
    if e.noteId != note.note_id || e.destination != from {
        return Err(refuse(
            "The vault closed another note, or paid another address.",
        ));
    }
    j.state = None;
    store.save(&j).map_err(refuse)?;
    Ok(json!({ "paidGwei": e.finalBalance.to_string(), "tx": hash }))
}

/// `zkapi.escape { wallet, pin }`: leaves without the operator. A connection still unsettled concedes its budget.
pub(crate) async fn escape(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let (wallet, pin) = wallet_and_pin(params)?;
    let _note = NOTE.lock().await;
    let (store, pins) = note_store(storage).await?;
    let mut j = store.load().map_err(refuse)?;
    let note = j
        .state
        .clone()
        .ok_or_else(|| refuse("There is no zkAPI note to escape."))?;
    if j.escape.is_some() {
        return Err(refuse(
            "An escape is already under way: finish it after its challenge period.",
        ));
    }
    let conceded = j.pending.as_ref().map_or(0, |p| p.budget_gwei);
    // A state another device already spent from can be defeated: refuse to escape from it.
    let successor = zkapi_browser::successor_nullifier(&note).to_hex();
    // Best effort, as in the reference client: an escape is for when the operator is gone, so an unreachable node
    // must not block it.
    let ev = backend
        .call_internal(
            "internal.zkapi.fetch",
            json!({ "kind": "evidence", "nullifier": successor }),
            NODE_TIMEOUT,
        )
        .unwrap_or(Value::Null);
    if ev.get("status").and_then(Value::as_u64) == Some(200) {
        let evidence: Value = ev
            .get("body")
            .and_then(Value::as_str)
            .and_then(|b| serde_json::from_str(b).ok())
            .unwrap_or(Value::Null);
        if let (Ok(inputs), Some(proof)) = (
            serde_json::from_value(evidence["public_inputs"].clone()),
            evidence["proof"]["proof"].as_str(),
        ) {
            let vk = setup_key("request.vk", &pins.deployment.request_verifying_key_sha256)?;
            if zkapi_browser::verify_request(&inputs, proof, &vk).unwrap_or(false) {
                return Err(refuse(
                    "A newer state of this note made a request elsewhere: escaping from this one would be defeated.",
                ));
            }
        }
    }
    let (from, vault) = (main_account(storage, &wallet).await?, vault(pins)?);
    let now = chain_time(backend)?;
    let destination = Some(format!("{from:#x}"));
    let p = plan(
        pins,
        &note,
        PrepareWithdrawalArgs {
            mode: "escape".into(),
            destination,
            conceded: Some(conceded),
            valid_until: now + EXIT_VALID_S,
            clearance: None,
        },
    )?;
    let call = exit::withdrawal(&p).map_err(refuse)?;
    let hash = send_vault(backend, storage, &wallet, &pin, from, vault, call).await?;
    let e: EscapeWithdrawalInitiated = exit::event(&receipt(backend, &hash)?, vault)
        .ok_or_else(|| refuse("The receipt has no EscapeWithdrawalInitiated event."))?;
    j.escape = Some(EscapeRecord {
        note_id: e.noteId,
        challenge_deadline: e.challengeDeadline,
        tx: hash.clone(),
    });
    store.save(&j).map_err(refuse)?;
    Ok(
        json!({ "noteId": e.noteId, "paysGwei": e.finalBalance.to_string(), "challengeDeadline": e.challengeDeadline, "conceded": conceded.to_string(), "tx": hash }),
    )
}

/// `zkapi.finishEscape { wallet, pin }`: after the challenge period, the vault pays the escape out.
pub(crate) async fn finish_escape(
    backend: &Backend,
    storage: &Storage,
    params: &Value,
) -> Result<Value, AppError> {
    let (wallet, pin) = wallet_and_pin(params)?;
    let _note = NOTE.lock().await;
    let (store, pins) = note_store(storage).await?;
    let mut j = store.load().map_err(refuse)?;
    let escape = j
        .escape
        .clone()
        .ok_or_else(|| refuse("No escape is under way."))?;
    let now = chain_time(backend)?;
    if now < escape.challenge_deadline {
        return Err(refuse(format!(
            "The challenge period ends in {} s (chain time).",
            escape.challenge_deadline - now
        )));
    }
    // Anyone may finalize an escape (ZkApiVault.finalizeEscapeWithdrawal), always to the destination fixed when
    // it started, so the operator or anyone else may have paid it out already: then there is nothing to sign.
    match note_status(backend, escape.note_id)? {
        NOTE_PENDING_WITHDRAWAL => {}
        NOTE_CLOSED => {
            j.state = None;
            j.pending = None;
            j.escape = None;
            j.withheld = None;
            store.save(&j).map_err(refuse)?;
            return Ok(json!({ "alreadyPaid": true }));
        }
        s => {
            return Err(refuse(format!(
                "The vault has no escape under way for this note (status {s})."
            )));
        }
    }
    let (from, vault) = (main_account(storage, &wallet).await?, vault(pins)?);
    let hash = send_vault(
        backend,
        storage,
        &wallet,
        &pin,
        from,
        vault,
        exit::finalize(escape.note_id),
    )
    .await?;
    let e: EscapeWithdrawalFinalized = exit::event(&receipt(backend, &hash)?, vault)
        .ok_or_else(|| refuse("The receipt has no EscapeWithdrawalFinalized event."))?;
    j.state = None;
    j.pending = None;
    j.escape = None;
    j.withheld = None;
    store.save(&j).map_err(refuse)?;
    Ok(json!({ "paidGwei": e.finalBalance.to_string(), "tx": hash }))
}

/// `Types.NoteStatus`: Uninitialized, Active, PendingWithdrawal, Closed.
const NOTE_PENDING_WITHDRAWAL: u8 = 2;
const NOTE_CLOSED: u8 = 3;

/// The vault's status of a note: `noteRecord(noteId)` returns (uint256 leaf, uint8 status), the status in the last byte.
fn note_status(backend: &Backend, note_id: u32) -> Result<u8, AppError> {
    let record = backend.call_internal(
        "internal.network.read",
        json!({ "operation": "zkapiVault", "call": "noteRecord", "noteId": note_id }),
        NODE_TIMEOUT,
    )?;
    record_status(record.as_str().unwrap_or_default())
        .ok_or_else(|| refuse("The vault returned no note record."))
}

fn record_status(hex: &str) -> Option<u8> {
    let word = hex.strip_prefix("0x")?.get(64..128)?;
    let v = U256::from_str_radix(word, 16).ok()?;
    u8::try_from(v).ok()
}

/// The reminder that an escape can be paid out, once its challenge period is over (local clock; `finishEscape` checks
/// chain time). One per note: the notification store drops a repeated event id.
pub(crate) fn payout_ready(status: &Value, now_ms: i64) -> Option<NotificationEvent> {
    let escape = status.get("escape")?;
    let deadline = escape.get("challengeDeadline")?.as_i64()?;
    let note = escape.get("noteId")?.as_u64()?;
    (now_ms >= deadline.saturating_mul(1000)).then(|| {
        NotificationEvent::new(
            "zkapi.escape.ready",
            format!("zkapi:escape_ready:{note}"),
            now_ms,
        )
    })
}

/// `zkapi.status`: the note as the user sees it; no secret.
pub(crate) async fn status(storage: &Storage) -> Result<Value, AppError> {
    let (store, _) = note_store(storage).await?;
    let j = store.load().map_err(refuse)?;
    Ok(json!({
        "note": j.state.as_ref().map(|s| json!({ "noteId": s.note_id, "balanceGwei": s.current_balance.to_string(), "depositGwei": s.deposit_amount.to_string() })),
        "depositPending": j.deposit.as_ref().map(|d| json!({ "amountGwei": d.amount_gwei.to_string(), "tx": d.tx })),
        "connectionPending": j.pending.is_some(),
        "withheld": j.withheld,
        "escape": j.escape.as_ref().map(|e| json!({ "noteId": e.note_id, "challengeDeadline": e.challenge_deadline, "tx": e.tx })),
    }))
}

#[cfg(test)]
mod tests {
    // @pipeline zkapi-payment
    use super::super::backend::Backend;
    use super::super::network::public_method;
    use crate::error::AppError;
    use serde_json::Value;

    /// Every `internal.zkapi.*` method the bridge serves (read from bridge.ts, so a new one is covered too) is
    /// unreachable from the webview: not public, and refused by `Backend::call` before a process starts. The webview
    /// reaches the note only through the five `zkapi.*` commands, which Rust handles itself.
    #[test]
    fn the_webview_reaches_no_internal_zkapi_method() {
        let bridge = include_str!("../../../../backend/server/bridge.ts");
        let mut methods: Vec<&str> = bridge
            .match_indices("\"internal.zkapi.")
            .filter_map(|(i, _)| bridge[i + 1..].split('"').next())
            .collect();
        methods.sort_unstable();
        methods.dedup();
        assert!(methods.len() >= 9, "found only {methods:?}");
        let backend = Backend::default();
        for m in &methods {
            assert!(!public_method(m), "{m} is public");
            let refused = tauri::async_runtime::block_on(backend.call(m, Value::Null));
            assert!(
                matches!(&refused, Err(AppError::Backend(e)) if e.contains("not available")),
                "{m}: {refused:?}"
            );
        }
        for m in [
            "zkapi.status",
            "zkapi.deposit",
            "zkapi.close",
            "zkapi.escape",
            "zkapi.finishEscape",
        ] {
            assert!(public_method(m), "{m}");
        }
    }

    /// The vault's `noteRecord` answer: (leaf, status), the status in the second word's last byte.
    #[test]
    fn reads_the_note_status_from_the_vault_record() {
        let leaf = "ab".repeat(32);
        assert_eq!(
            super::record_status(&format!("0x{leaf}{:0>64}", "3")),
            Some(super::NOTE_CLOSED)
        );
        assert_eq!(
            super::record_status(&format!("0x{leaf}{:0>64}", "2")),
            Some(super::NOTE_PENDING_WITHDRAWAL)
        );
        assert_eq!(super::record_status(&format!("0x{leaf}")), None);
        assert_eq!(
            super::record_status(&format!("0x{leaf}{:0>64}", "100")),
            None
        );
    }

    /// The payout reminder: only once the challenge period is over, one event id per note.
    #[test]
    fn reminds_to_pay_out_only_after_the_challenge_period() {
        let status = serde_json::json!({ "escape": { "noteId": 3, "challengeDeadline": 1000, "tx": "0x1" } });
        assert!(super::payout_ready(&status, 999_999).is_none());
        let ready = super::payout_ready(&status, 1_000_000).expect("due");
        assert_eq!(ready.event_type, "zkapi.escape.ready");
        assert_eq!(ready.event_id, "zkapi:escape_ready:3");
        crate::notifications::normalize(&ready, crate::notifications::Producer::Rust)
            .expect("in the catalogue");
        assert!(super::payout_ready(&serde_json::json!({ "escape": null }), 1_000_000).is_none());
    }
}
