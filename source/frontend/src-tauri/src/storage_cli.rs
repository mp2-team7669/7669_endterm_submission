//! `paws-storage`: the app's encrypted local storage (SQLCipher, `storage.rs`) for the terminal
//! harness (`pnpm harness`), so the terminal uses exactly the app's code and the app's database
//! instead of a second implementation. Same profile directory as the app
//! (`<app data>/com.paws.frontend/profiles`), so history written from the terminal is the app's.
//!
//! Protocol: one JSON request per line on stdin, `{"id": n, "method": "...", "params": {...}}`, one
//! JSON reply per line on stdout, `{"id": n, "ok": true, "result": ...}` or `{"id": n, "ok": false,
//! "error": "..."}`. stdout is protocol only; nothing is logged. When stdin closes, the session is
//! locked (the key is zeroized and the profile's OS lock released) and the process exits.
//!
//! Secrets: the device password arrives only in `create` / `unlock` params, and the wallet PIN only
//! in wallet and schedule methods, over the pipe (never an argument). Each is moved into a `Zeroizing<String>`
//! and the request line is wiped after parsing.
//! Wallet backups require the PIN. The helper exposes named operations over the profile.
//! `prefs.*` reach only the three chat-settable preferences (storage/preferences.rs).
//!
//! Scheduled payments (`pnpm harness schedule`) use the app's own code, unchanged: `validate`,
//! `create_with` and the views from commands/schedules.rs and storage/schedules.rs, and the app's
//! scheduler loop (scheduler.rs) hosted here by `scheduler::terminal::TerminalContext`. The Node
//! bridge is the app's `Backend` (internal.* methods), started on first use.
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use zeroize::{Zeroize, Zeroizing};

use crate::commands::backend::Backend;
use crate::commands::schedules::{
    CreateScheduleInput, cancel_with, create_reviewed, first_run_at, id_param,
    review_schedule_with, validate,
};
use crate::commands::signing;
use crate::error::AppError;
use crate::notifications::monitor::Monitor;
use crate::scheduler::{self, Bridge, Scheduler, hex0x, now_ms, terminal::TerminalContext};
use crate::storage::{
    Storage, StorageError,
    notifications::{TokenInputError, token_input},
    preferences as prefs,
    transactions::{self as tx, Inclusion},
};

/// Everything one helper process holds: the profile, and (on first use) the Node bridge and the
/// scheduler.
struct Session {
    storage: Arc<Storage>,
    backend: Arc<Backend>,
    scheduler: Arc<Scheduler>,
    monitor: Arc<Monitor>,
    claims: crate::commands::gift::Claims,
    pool_reviews: crate::commands::pool::PoolReviews,
}

/// How long `scheduler.stop` waits at most for a payment in flight (bridge calls time out at 120 s).
const STOP_WAIT_MAX_MS: u64 = 300_000;

/// Runs the protocol loop until stdin closes. `root` is the profiles directory.
pub fn run(root: PathBuf) {
    let session = Session {
        storage: Arc::new(Storage::new(root)),
        backend: Arc::default(),
        scheduler: Arc::default(),
        monitor: Arc::default(),
        claims: Default::default(),
        pool_reviews: Default::default(),
    };
    let storage = session.storage.as_ref();
    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut line = String::new();
    loop {
        line.zeroize();
        line.clear();
        match stdin.lock().read_line(&mut line) {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let parsed: Result<Value, _> = serde_json::from_str(line.trim());
        line.zeroize(); // the line may hold the device password
        let reply = match parsed {
            Ok(mut req) => {
                let id = req.get("id").cloned().unwrap_or(Value::Null);
                let method = req
                    .get("method")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_owned();
                let mut params = req
                    .get_mut("params")
                    .map(Value::take)
                    .unwrap_or(Value::Null);
                let result = if method.starts_with("schedule.") || method.starts_with("scheduler.")
                {
                    schedules(&session, &method, &mut params)
                } else if method.starts_with("wallet.") {
                    wallet(&session, &method, &mut params)
                } else if method.starts_with("paymentRequest.")
                    || method.starts_with("paymentLinks.")
                    || method.starts_with("paymentReplay.")
                {
                    payments(&session, &method, &mut params)
                } else {
                    tauri::async_runtime::block_on(handle(storage, &method, &mut params))
                };
                match result {
                    Ok(result) => json!({ "id": id, "ok": true, "result": result }),
                    Err(error) => json!({ "id": id, "ok": false, "error": error }),
                }
            }
            Err(_) => json!({ "id": Value::Null, "ok": false, "error": "Not a JSON request." }),
        };
        if writeln!(stdout, "{reply}")
            .and_then(|_| stdout.flush())
            .is_err()
        {
            break;
        }
    }
    // stdin closed (the CLI ended, or was killed): no new passes, let a payment in flight finish its
    // broadcast, then lock. If it can't finish in time, recovery settles it on the next unlock
    // (saved bytes are re-sent, never re-signed).
    session
        .scheduler
        .stop_and_wait(Duration::from_millis(STOP_WAIT_MAX_MS));
    let _ = tauri::async_runtime::block_on(storage.lock());
}

fn text(params: &Value, key: &str) -> Result<String, String> {
    params
        .get(key)
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| format!("'{key}' is required."))
}

/// Moves a secret out of the request (no copy is left in `params`).
fn secret(params: &mut Value, key: &str) -> Result<Zeroizing<String>, String> {
    match params.get_mut(key).map(Value::take) {
        Some(Value::String(s)) => Ok(Zeroizing::new(s)),
        _ => Err(format!("'{key}' is required.")),
    }
}

fn parse_b256(params: &Value, key: &str) -> Result<alloy_primitives::B256, String> {
    text(params, key)?
        .parse()
        .map_err(|_| format!("'{key}' must be a 32-byte hex value."))
}

fn opt_b256(params: &Value, key: &str) -> Result<Option<alloy_primitives::B256>, String> {
    params
        .get(key)
        .filter(|v| !v.is_null())
        .map(|v| {
            v.as_str()
                .ok_or_else(|| format!("'{key}' must be a 32-byte hex value."))?
                .parse()
                .map_err(|_| format!("'{key}' must be a 32-byte hex value."))
        })
        .transpose()
}

fn parse_address(params: &Value, key: &str) -> Result<alloy_primitives::Address, String> {
    text(params, key)?
        .parse()
        .map_err(|_| format!("'{key}' must be an address."))
}

fn parse_u256(params: &Value, key: &str) -> Result<alloy_primitives::U256, String> {
    alloy_primitives::U256::from_str_radix(&text(params, key)?, 10)
        .map_err(|_| format!("'{key}' must be an integer wei amount."))
}

async fn handle(storage: &Storage, method: &str, params: &mut Value) -> Result<Value, String> {
    let e = |error: crate::storage::StorageError| error.to_string();
    let input = |error: tx::TxInputError| error.to_string();
    let token = |error: TokenInputError| error.to_string();
    match method {
        "status" => {
            let s = storage.status().await;
            let id = params.get("id").and_then(Value::as_str);
            Ok(json!({
                "unlocked": s.unlocked,
                "loginId": s.login_id,
                "profileExists": id.map(|id| storage.profile_exists(id)),
            }))
        }
        "create" => {
            let id = text(params, "id")?;
            let password = secret(params, "password")?;
            storage.create_profile(id, password).await.map_err(e)?;
            Ok(Value::Null)
        }
        "unlock" => {
            let id = text(params, "id")?;
            let password = secret(params, "password")?;
            storage.unlock(id, password).await.map_err(e)?;
            Ok(Value::Null)
        }
        "lock" => {
            storage.lock().await.map_err(e)?;
            Ok(Value::Null)
        }
        "track" => {
            let chain = text(params, "chainId")?;
            let chain = tx::chain_id(&chain).map_err(input)?;
            let hash = tx::hex_bytes::<32>(&text(params, "txHash")?).map_err(input)?;
            let account = tx::hex_bytes::<20>(&text(params, "accountAddress")?).map_err(input)?;
            let nonce = text(params, "nonce")?;
            let nonce = tx::nonce(&nonce).map_err(input)?;
            storage
                .track_transaction(chain, hash, account, nonce)
                .await
                .map_err(e)?;
            Ok(Value::Null)
        }
        "update" => {
            let chain = text(params, "chainId")?;
            let chain = tx::chain_id(&chain).map_err(input)?;
            let hash = tx::hex_bytes::<32>(&text(params, "txHash")?).map_err(input)?;
            let status = text(params, "status")?;
            let status = tx::status(&status).map_err(input)?;
            let included = matches!(status, "included" | "finalized");
            let block_number = params.get("blockNumber").and_then(Value::as_str);
            let block_hash = params.get("blockHash").and_then(Value::as_str);
            let receipt = params.get("receiptStatus").and_then(Value::as_u64);
            // Same rule as commands/transactions.rs: inclusion data exactly when included/finalized.
            let inclusion = match (included, block_number, block_hash, receipt) {
                (true, Some(n), Some(h), Some(r)) if r <= 1 => Some(Inclusion {
                    block_number: n
                        .parse::<i64>()
                        .ok()
                        .filter(|n| *n >= 0)
                        .ok_or_else(|| input(tx::TxInputError::Inclusion))?,
                    block_hash: tx::hex_bytes::<32>(h).map_err(input)?,
                    receipt_status: r as u8,
                }),
                (false, None, None, None) => None,
                _ => return Err(input(tx::TxInputError::Inclusion)),
            };
            let found = storage
                .update_tracked_transaction(chain, hash, status, inclusion)
                .await
                .map_err(e)?;
            Ok(json!(found))
        }
        "list" => {
            let chain = text(params, "chainId")?;
            let chain = tx::chain_id(&chain).map_err(input)?;
            let account = tx::hex_bytes::<20>(&text(params, "accountAddress")?).map_err(input)?;
            let rows = storage
                .list_tracked_transactions(chain, account)
                .await
                .map_err(e)?;
            serde_json::to_value(rows).map_err(|_| "Unable to read the history.".to_owned())
        }
        "prefs.get" => {
            let saved = storage.preferences_get().await.map_err(e)?;
            serde_json::to_value(saved).map_err(|_| "Unable to read the settings.".to_owned())
        }
        "prefs.set" => {
            let key = text(params, "key")?;
            let value = text(params, "value")?;
            let value = prefs::value(&key, &value).map_err(|error| error.to_string())?;
            storage.preferences_set(&key, value).await.map_err(e)?;
            Ok(Value::Null)
        }
        "prefs.clear" => {
            let key = text(params, "key")?;
            let key = prefs::key(&key).map_err(|error| error.to_string())?;
            storage.preferences_clear(key).await.map_err(e)?;
            Ok(Value::Null)
        }
        // The zkAPI note's operations for the terminal's LLM calls (zkapi/wallet.rs), driven by the harness with
        // backend/src/llm/zkapiFlow.ts as the app's step loop drives them. The note never leaves this process.
        "zkapi" => {
            let pins = crate::zkapi::pins::pins().map_err(|e| e.to_string())?;
            let id = &pins.deployment.deployment_id;
            let (path, login, profile) = storage.zkapi_journal(id).await.map_err(e)?;
            let store = crate::zkapi::journal::Store::new(&path, &profile, &login, id)
                .map_err(|e| e.to_string())?;
            let w = crate::zkapi::wallet::Wallet {
                store,
                pins,
                request_pk: crate::commands::backend::backend_dir()
                    .join("native")
                    .join("zkapi")
                    .join("request.pk"),
                now_ms: u64::try_from(now_ms()).unwrap_or(0),
            };
            crate::zkapi::wallet::handle(&w, params.take())
        }
        "tokens.followed" => {
            let cfg = storage.followed_tokens().await.map_err(e)?;
            json_of(cfg)
        }
        "tokens.follow" => {
            let chain = text(params, "chainId")?;
            let decimals = match params.get("decimals") {
                None | Some(Value::Null) => None,
                Some(v) => Some(v.as_i64().ok_or(TokenInputError::Decimals).map_err(token)?),
            };
            let (chain, addr, decimals) =
                token_input(&chain, &text(params, "address")?, decimals).map_err(token)?;
            let symbol = params.get("symbol").and_then(Value::as_str);
            let cfg = storage
                .follow_token(chain, &addr, symbol, decimals)
                .await
                .map_err(e)?;
            json_of(cfg)
        }
        "tokens.unfollow" => {
            let chain = text(params, "chainId")?;
            let (chain, addr, _) =
                token_input(&chain, &text(params, "address")?, None).map_err(token)?;
            let cfg = storage.unfollow_token(chain, &addr).await.map_err(e)?;
            json_of(cfg)
        }
        "tokens.unlisted" => {
            let list = storage.unlisted_tokens().await.map_err(e)?;
            json_of(list)
        }
        "tokens.unlisted.dismiss" => {
            let chain = text(params, "chainId")?;
            let (chain, addr, _) =
                token_input(&chain, &text(params, "address")?, None).map_err(token)?;
            let list = storage
                .dismiss_unlisted_token(chain, &addr)
                .await
                .map_err(e)?;
            json_of(list)
        }
        _ => Err(format!("Unknown method '{method}'.")),
    }
}

fn block<F: std::future::Future>(f: F) -> F::Output {
    tauri::async_runtime::block_on(f)
}

fn json_of(view: impl serde::Serialize) -> Result<Value, String> {
    serde_json::to_value(view).map_err(|_| "Unable to read the schedule.".to_owned())
}

/// The create input, moved out of the request (validated by `validate`, unknown fields refused).
fn schedule_input(params: &mut Value) -> Result<CreateScheduleInput, String> {
    let raw = params
        .get_mut("input")
        .map(Value::take)
        .unwrap_or(Value::Null);
    serde_json::from_value(raw).map_err(|e| format!("Invalid schedule: {e}"))
}

/// Terminal sends and swap steps signed by the wallet core, exactly as the app's (commands/signing.rs `sign_send`):
/// the wallet's key file, its spending policy, and
/// `sign_approved`. `params` carry the prepared send as the bridge described it
/// (`internal.send.unsigned`), the wallet name and the PIN for this one signature. Returns only the
/// signed bytes: the caller's bridge verifies them again before broadcasting.
fn wallet(s: &Session, method: &str, params: &mut Value) -> Result<Value, String> {
    match method {
        "wallet.poolPrepareRegistration" => block(crate::commands::pool::prepare(
            &s.backend,
            &s.storage,
            &s.pool_reviews,
            text(params, "name")?,
            Some(secret(params, "pin")?),
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolApproveRegistration" => block(crate::commands::pool::approve(
            &s.backend,
            &s.storage,
            &s.pool_reviews,
            text(params, "name")?,
            text(params, "digest")?
                .parse()
                .map_err(|_| "Invalid approval digest.")?,
            secret(params, "pin")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolSubmitRegistration" => block(crate::commands::pool::send(
            &s.backend,
            &s.storage,
            text(params, "name")?,
            text(params, "hash")?
                .parse()
                .map_err(|_| "Invalid pool transaction hash.")?,
            params.get("retry").and_then(Value::as_bool) == Some(true),
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolDiscard" => block(crate::commands::pool::discard(
            &s.storage,
            text(params, "name")?,
            text(params, "hash")?
                .parse()
                .map_err(|_| "Invalid pool transaction hash.")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolReconcile" => block(crate::commands::pool::reconcile(
            &s.backend,
            &s.storage,
            text(params, "name")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolState" => {
            let wire = s
                .backend
                .call_internal("internal.pool.state", json!({}), Duration::from_secs(120))
                .map_err(|error| error.to_string())?;
            let now_secs = u64::try_from(now_ms() / 1000).unwrap_or_default();
            let state = crate::signing::pool_state::PoolState::validate(wire, now_secs)
                .map_err(|error| error.to_string())?;
            Ok(state.status())
        }
        "wallet.poolWithdrawalState" => {
            let state = crate::commands::pool::withdrawal_state(&s.backend)
                .map_err(|error| error.to_string())?;
            let mut status = state
                .withdrawal_status()
                .map_err(|error| error.to_string())?;
            match crate::commands::pool::require_asp_ready(&s.backend, &state) {
                Ok(()) => status["aspStatus"] = json!("ready"),
                Err(error) => {
                    status["aspStatus"] = json!("unavailable");
                    status["aspError"] = json!(error.to_string());
                }
            }
            Ok(status)
        }
        "wallet.poolScan" => {
            let block_number = |key| {
                params
                    .get(key)
                    .and_then(Value::as_u64)
                    .ok_or_else(|| format!("'{key}' must be a block number."))
            };
            let from_block = block_number("fromBlock")?;
            let to_block = block_number("toBlock")?;
            let wallet = text(params, "name")?;
            let pin = secret(params, "pin")?;
            block(crate::commands::pool::scan(
                &s.backend,
                &s.storage,
                wallet,
                Some(pin),
                from_block,
                to_block,
            ))
            .map_err(|error| error.to_string())
        }
        "wallet.poolRegistration" => {
            let wallet = text(params, "name")?;
            let pin = secret(params, "pin")?;
            let query = block(s.storage.wallet_files(false, move |dir, profile, _| {
                use crate::{secrets, signing::pool_identity::PoolIdentity, wallet::store};

                let profile = profile.ok_or(StorageError::Locked)?;
                let key_file = store::key_file(dir, &wallet)
                    .map_err(|error| AppError::Internal(error.to_string()))?;
                let secret = secrets::open(&key_file, profile, &pin)
                    .map_err(|error| AppError::Internal(error.to_string()))?;
                let identity = PoolIdentity::derive(&secret)
                    .map_err(|error| AppError::Internal(error.to_string()))?;
                identity
                    .registration_query()
                    .map_err(|error| AppError::Internal(error.to_string()))
            }))
            .map_err(|error| error.to_string())?;
            let wire = s
                .backend
                .call_internal(
                    "internal.pool.registration",
                    json_of(&query)?,
                    Duration::from_secs(120),
                )
                .map_err(|error| error.to_string())?;
            let now_secs = u64::try_from(now_ms() / 1000).unwrap_or_default();
            let state = crate::signing::pool_state::PoolState::validate(wire, now_secs)
                .map_err(|error| error.to_string())?;
            Ok(json!({
                "owner": query.address,
                "registration": state.registration(&query).map_err(|error| error.to_string())?,
                "pool": state.status(),
            }))
        }
        "wallet.poolNoteStatus" => block(crate::commands::pool::note_status(
            &s.backend,
            &s.storage,
            text(params, "name")?,
            parse_b256(params, "txHash")?,
            opt_b256(params, "commitment")?,
            Some(secret(params, "pin")?),
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolPrepareDeposit" => block(crate::commands::pool::deposit::prepare(
            &s.backend,
            &s.storage,
            &s.pool_reviews,
            text(params, "name")?,
            parse_address(params, "from")?,
            Some(parse_u256(params, "amountWei")?),
            Some(secret(params, "pin")?),
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolApproveDeposit" => block(crate::commands::pool::deposit::approve(
            &s.backend,
            &s.storage,
            &s.pool_reviews,
            text(params, "name")?,
            parse_b256(params, "digest")?,
            secret(params, "pin")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolSubmitDeposit" => block(crate::commands::pool::deposit::submit(
            &s.backend,
            &s.storage,
            text(params, "name")?,
            parse_b256(params, "hash")?,
            params.get("retry").and_then(Value::as_bool) == Some(true),
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolPrepareWithdraw" => block(crate::commands::pool::withdraw::prepare(
            &s.backend,
            &s.storage,
            &s.pool_reviews,
            text(params, "name")?,
            parse_b256(params, "txHash")?,
            opt_b256(params, "commitment")?,
            parse_u256(params, "amountWei")?,
            secret(params, "pin")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolApproveWithdraw" => block(crate::commands::pool::withdraw::approve(
            &s.backend,
            &s.storage,
            &s.pool_reviews,
            text(params, "name")?,
            parse_b256(params, "digest")?,
            secret(params, "pin")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolSubmitWithdraw" => block(crate::commands::pool::withdraw::submit(
            &s.backend,
            &s.storage,
            text(params, "name")?,
            parse_b256(params, "payloadHash")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolDiscardRelay" => block(crate::commands::pool::withdraw::discard_relay(
            &s.storage,
            text(params, "name")?,
            parse_b256(params, "payloadHash")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolPrepareDirectWithdraw" => {
            block(crate::commands::pool::withdraw_direct::prepare(
                &s.backend,
                &s.storage,
                &s.pool_reviews,
                text(params, "name")?,
                parse_b256(params, "txHash")?,
                opt_b256(params, "commitment")?,
                parse_u256(params, "amountWei")?,
                Some(secret(params, "pin")?),
            ))
            .map_err(|error| error.to_string())
        }
        "wallet.poolApproveDirectWithdraw" => {
            block(crate::commands::pool::withdraw_direct::approve(
                &s.backend,
                &s.storage,
                &s.pool_reviews,
                text(params, "name")?,
                parse_b256(params, "digest")?,
                secret(params, "pin")?,
            ))
            .map_err(|error| error.to_string())
        }
        "wallet.poolSubmitDirectWithdraw" => block(crate::commands::pool::withdraw_direct::submit(
            &s.backend,
            &s.storage,
            text(params, "name")?,
            parse_b256(params, "hash")?,
            params.get("retry").and_then(Value::as_bool) == Some(true),
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolPrepareRagequit" => block(crate::commands::pool::ragequit::prepare(
            &s.backend,
            &s.storage,
            &s.pool_reviews,
            text(params, "name")?,
            parse_b256(params, "txHash")?,
            opt_b256(params, "commitment")?,
            Some(secret(params, "pin")?),
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolApproveRagequit" => block(crate::commands::pool::ragequit::approve(
            &s.backend,
            &s.storage,
            &s.pool_reviews,
            text(params, "name")?,
            parse_b256(params, "digest")?,
            secret(params, "pin")?,
        ))
        .map_err(|error| error.to_string()),
        "wallet.poolSubmitRagequit" => block(crate::commands::pool::ragequit::submit(
            &s.backend,
            &s.storage,
            text(params, "name")?,
            parse_b256(params, "hash")?,
            params.get("retry").and_then(Value::as_bool) == Some(true),
        ))
        .map_err(|error| error.to_string()),
        "wallet.network" => {
            let method = text(params, "method")?;
            let payload = params
                .get_mut("payload")
                .map(Value::take)
                .unwrap_or_else(|| json!({}));
            if matches!(
                method.as_str(),
                "internal.send.unsigned"
                    | "internal.send.attachSigned"
                    | "internal.swap.unsigned"
                    | "internal.swap.attachSigned"
            ) {
                return s
                    .backend
                    .call_internal(&method, payload, Duration::from_secs(30))
                    .map_err(|e| e.to_string());
            }
            if !matches!(
                method.as_str(),
                "status"
                    | "network.health"
                    | "network.read"
                    | "network.resolveEns"
                    | "balances"
                    | "send.prepare"
                    | "send.broadcast"
                    | "send.status"
                    | "swap.quote"
                    | "swap.prepare"
                    | "swap.broadcast"
                    | "swap.atomicStatus"
                    | "batch.broadcast"
                    | "tx.state"
            ) {
                return Err("Unsupported wallet network operation.".into());
            }
            if method == "send.prepare" {
                block(crate::commands::wallet::check_sender_or_agent(
                    &s.storage, &payload,
                ))
                .map_err(|e| e.to_string())?;
            }
            block(s.backend.network.authorize(&s.storage, &method, &payload))
                .map_err(|e| e.to_string())?;
            if method == "swap.atomicStatus" {
                return block(crate::commands::batch::atomic_status(
                    &s.backend, &s.storage, &payload,
                ))
                .map_err(|e| e.to_string());
            }
            let atomic = if method == "swap.prepare" {
                block(crate::commands::batch::prepare_swap(
                    &s.backend, &s.storage, &payload,
                ))
                .map_err(|e| e.to_string())?
            } else {
                None
            };
            let mut result = match atomic {
                Some(prepared) => prepared,
                None => {
                    if method == "swap.prepare" {
                        block(crate::commands::wallet::check_sender_or_agent(
                            &s.storage, &payload,
                        ))
                        .map_err(|e| e.to_string())?;
                    }
                    block(s.backend.call(&method, payload)).map_err(|e| e.to_string())?
                }
            };
            s.backend.network.annotate(&method, &mut result);
            Ok(result)
        }
        "wallet.reviewSend" => {
            let wallet = text(params, "wallet")?;
            let expected: Option<crate::signing::review::model::ReviewExpectation> = params
                .get_mut("expected")
                .map(Value::take)
                .filter(|v| !v.is_null())
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| format!("Invalid 'expected': {e}"))?;
            let review = match params.get("id").and_then(Value::as_str) {
                Some(id) if !id.is_empty() => match params.get("purpose").and_then(Value::as_str) {
                    None | Some("send") => block(signing::review_send_inner(
                        &s.backend, &s.storage, &wallet, id, expected,
                    )),
                    Some(step) => block(signing::review_swap_step_inner(
                        &s.backend, &s.storage, &wallet, id, step, expected,
                    )),
                }
                .map_err(|e| e.to_string())?,
                _ => {
                    let prepared =
                        signing::Prepared::from_json(params).map_err(|e| e.to_string())?;
                    let step = params.get("purpose").and_then(Value::as_str);
                    let purpose = match step {
                        None | Some("send") => crate::signing::Purpose::Send,
                        Some(s) => signing::swap_purpose(s).map_err(|e| e.to_string())?,
                    };
                    block(signing::review_prepared(
                        &s.backend, &s.storage, &wallet, "direct", step, prepared, purpose,
                        expected,
                    ))
                    .map_err(|e| e.to_string())?
                }
            };
            json_of(review)
        }
        "wallet.signSend" => {
            let pin = secret(params, "pin")?;
            let wallet = text(params, "wallet")?;
            let digest_hex = text(params, "digest")?;
            let digest: alloy_primitives::B256 = digest_hex
                .trim()
                .parse()
                .map_err(|_| "'digest' must be a 32-byte hex hash.".to_owned())?;
            let purpose = match params.get("purpose").and_then(Value::as_str) {
                None | Some("send") => crate::signing::Purpose::Send,
                Some(step) => signing::swap_purpose(step).map_err(|e| e.to_string())?,
            };
            let store = crate::signing::review::global_store();
            let entry = store
                .get_send_swap(digest, now_ms() as u64)
                .map_err(str::to_owned)?;
            if entry.wallet != wallet || entry.purpose != purpose {
                return Err(
                    "This review does not match the transaction or wallet being signed.".to_owned(),
                );
            }
            if let Some(req_id) = params.get("id").and_then(Value::as_str)
                && !req_id.is_empty()
                && entry.id != req_id
            {
                return Err("This review does not match the prepared transaction id.".to_owned());
            }
            if let Some(protect) = signing::gift_param(params).map_err(|e| e.to_string())? {
                if purpose != crate::signing::Purpose::Send {
                    return Err("Only a plain send can fund a gift.".to_owned());
                }
                let prepared = signing::Prepared {
                    unsigned: entry.unsigned,
                    digest: entry.digest,
                    from: entry.from,
                    expires_at_ms: entry.expires_at_ms,
                    paired_swap: None,
                };
                let tx = crate::signing::decode::unsigned_eip1559(&prepared.unsigned)
                    .map_err(|e| e.to_string())?;
                let from = prepared.from;
                let (signed, issued) = block(signing::sign_gift_send(
                    &*s.backend,
                    &s.storage,
                    &wallet,
                    pin,
                    prepared,
                    protect,
                ))
                .map_err(|e| e.to_string())?;
                store.consume(digest);
                block(crate::commands::gift::record_funded(
                    &s.storage, &wallet, &issued, &signed, from, &tx,
                ))
                .map_err(|e| e.to_string())?;
                block(
                    s.backend
                        .network
                        .record_signed(&s.storage, &json!({ "hash": signed.hash })),
                );
                return Ok(json!({
                    "raw": hex0x(&signed.raw),
                    "gift": {
                        "index": issued.index,
                        "address": issued.address.to_checksum(None),
                        "protected": issued.code.is_some(),
                        "link": issued.link.as_str(),
                        "code": issued.code.as_deref(),
                    },
                }));
            }
            let ens_payee = entry.ens_payee.clone();
            let raw = block(signing::sign_reviewed_send_swap(&s.storage, entry, pin))
                .map_err(|e| e.to_string())?;
            block(signing::remember_ens_payee(&s.storage, ens_payee.as_ref()));
            block(s.backend.network.record_signed(
                &s.storage,
                &json!({
                    "hash": alloy_primitives::keccak256(&raw)
                }),
            ));
            Ok(json!({ "raw": hex0x(&raw) }))
        }
        // Batch payments from the terminal (no address book): addresses the user typed, paid from the
        // wallet's agent account (chosen here). With `stealth: true`, looks up each recipient's
        // ERC-6538 meta-address and pays one-time stealth addresses + announcements.
        "wallet.batchPrepare" => {
            let wallet = text(params, "wallet")?;
            let from = block(crate::commands::wallet::agent_account(&s.storage, &wallet))
                .map_err(|e| e.to_string())?;
            let resolved =
                crate::commands::batch::resolve_addresses(params).map_err(|e| e.to_string())?;
            if params.get("stealth").and_then(Value::as_bool) == Some(true) {
                let stealth = crate::commands::stealth::to_stealth(&s.backend, resolved)
                    .map_err(|e| e.to_string())?;
                crate::commands::batch::prepare_with(
                    &s.backend,
                    &wallet,
                    from,
                    stealth.payments,
                    stealth.announcements,
                    stealth.payees,
                )
                .map_err(|e| e.to_string())
            } else {
                crate::commands::batch::prepare_resolved(&s.backend, &wallet, from, resolved)
                    .map_err(|e| e.to_string())
            }
        }
        // The wallet core's ledger, verified (commands/ledger.rs).
        "ledger.export" => block(s.storage.ledger_export())
            .map_err(|e| e.to_string())
            .and_then(json_of),
        // Stealth addresses (commands/stealth.rs): terminal access through the same Rust handlers.
        "wallet.stealthMeta" => block(crate::commands::stealth::meta(
            &s.backend, &s.storage, params,
        ))
        .map_err(|e| e.to_string()),
        "wallet.stealthRegister" => {
            let result = block(crate::commands::stealth::register(
                &s.backend, &s.storage, params,
            ))
            .map_err(|e| e.to_string())?;
            block(s.backend.network.record_signed(&s.storage, &result));
            Ok(result)
        }
        "wallet.stealthLookup" => {
            let address: alloy_primitives::Address = text(params, "address")?
                .parse()
                .map_err(|_| "'address' must be an address.".to_owned())?;
            let meta = crate::commands::stealth::registered(&s.backend, address)
                .map_err(|e| e.to_string())?;
            Ok(json!({
                "address": address.to_checksum(None),
                "meta": meta.map(|m| m.uri()),
            }))
        }
        "wallet.stealthScan" => block(crate::commands::stealth::scan(
            &s.backend, &s.storage, params,
        ))
        .map_err(|e| e.to_string()),
        // The zkAPI note's transactions (commands/zkapi.rs): the same Rust handlers as the app.
        "wallet.zkapiStatus" => {
            block(crate::commands::zkapi::status(&s.storage)).map_err(|e| e.to_string())
        }
        "wallet.zkapiDeposit" => block(crate::commands::zkapi::deposit(
            &s.backend, &s.storage, params,
        ))
        .map_err(|e| e.to_string()),
        "wallet.zkapiClose" => block(crate::commands::zkapi::close(
            &s.backend, &s.storage, params,
        ))
        .map_err(|e| e.to_string()),
        "wallet.zkapiEscape" => block(crate::commands::zkapi::escape(
            &s.backend, &s.storage, params,
        ))
        .map_err(|e| e.to_string()),
        "wallet.zkapiFinishEscape" => block(crate::commands::zkapi::finish_escape(
            &s.backend, &s.storage, params,
        ))
        .map_err(|e| e.to_string()),
        "wallet.stealthList" => block(crate::commands::stealth::list(
            &*s.backend,
            &s.storage,
            params,
        ))
        .map_err(|e| e.to_string()),
        "wallet.stealthSweep" => {
            let result = block(crate::commands::stealth::sweep_found_terminal(
                &*s.backend,
                &s.storage,
                params,
            ))
            .map_err(|e| e.to_string())?;
            block(s.backend.network.record_signed(&s.storage, &result));
            Ok(result)
        }
        // ETH gift links (commands/gift.rs): terminal access through the same Rust handlers.
        "wallet.giftNextAddress" => {
            let address = block(crate::commands::gift::next_gift_address(
                &*s.backend,
                &s.storage,
                &text(params, "wallet")?,
            ))
            .map_err(|e| e.to_string())?;
            Ok(json!({ "address": address }))
        }
        // Restore recovery when pending, else past any used gift account (`gift.recheck`): PIN required.
        "wallet.giftRecover" => {
            let pin = secret(params, "pin")?;
            let wallet = text(params, "wallet")?;
            let wallet = signing::wallet_name(&wallet).map_err(|e| e.to_string())?;
            let done = block(crate::commands::gift::lifecycle::recheck(
                &*s.backend,
                &s.storage,
                wallet,
                pin,
            ))
            .map_err(|e| e.to_string())?;
            json_of(done)
        }
        "wallet.giftList" => {
            let wallet = text(params, "wallet")?;
            let wallet = signing::wallet_name(&wallet).map_err(|e| e.to_string())?;
            let rows = block(crate::commands::gift::sync_sent_gifts(
                &*s.backend,
                &s.storage,
                wallet,
            ))
            .map_err(|e| e.to_string())?;
            json_of(rows)
        }
        "wallet.giftClaimedList" => {
            let wallet = text(params, "wallet")?;
            let wallet = signing::wallet_name(&wallet).map_err(|e| e.to_string())?;
            block(crate::commands::gift::lifecycle::settle_claims(
                &*s.backend,
                &s.storage,
                wallet,
                None,
            ))
            .ok();
            let rows = block(s.storage.claimed_gifts_list(wallet))
                .map_err(|e: StorageError| e.to_string())?;
            json_of(rows)
        }
        "wallet.giftShareAgain" => {
            let pin = secret(params, "pin")?;
            let wallet = text(params, "wallet")?;
            let index: u32 = params
                .get("index")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| "'index' must be a gift index.".to_owned())?;
            let issued = block(crate::commands::gift::reissue_for_wallet(
                &s.storage, &wallet, index, pin,
            ))
            .map_err(|e| e.to_string())?;
            Ok(json!({
                "index": issued.index,
                "address": issued.address.to_checksum(None),
                "protected": issued.code.is_some(),
                "link": issued.link.as_str(),
                "code": issued.code.as_deref(),
            }))
        }
        "wallet.giftOpenClaim" => {
            let link = secret(params, "link")?;
            let opened = crate::commands::gift::open_claim(&s.claims, link.trim(), now_ms() as u64)
                .map_err(|e| e.to_string())?;
            json_of(opened)
        }
        "wallet.giftUnlockClaim" => {
            let claim_id = text(params, "claimId")?;
            let code = secret(params, "code")?;
            crate::commands::gift::unlock_claim(&s.claims, &claim_id, &code, now_ms() as u64)
                .map_err(|e| e.to_string())?;
            Ok(Value::Null)
        }
        "wallet.giftClaimView" => {
            let claim_id = text(params, "claimId")?;
            let wallet = params.get("wallet").and_then(Value::as_str);
            let view = block(crate::commands::gift::claim_view_for_wallet(
                &*s.backend,
                &s.storage,
                &s.claims,
                &claim_id,
                wallet,
                now_ms() as u64,
            ))
            .map_err(|e| e.to_string())?;
            json_of(view)
        }
        "wallet.giftClaim" => {
            let pin = secret(params, "pin")?;
            let claim_id = text(params, "claimId")?;
            let wallet = text(params, "wallet")?;
            let to: alloy_primitives::Address = text(params, "to")?
                .parse()
                .map_err(|_| "'to' is not an address.".to_owned())?;
            let done = block(crate::commands::gift::claim(
                &*s.backend,
                &s.storage,
                &s.claims,
                &claim_id,
                &wallet,
                to,
                pin,
                now_ms() as u64,
            ))
            .map_err(|e| e.to_string())?;
            block(
                s.backend
                    .network
                    .record_signed(&s.storage, &json!({ "hash": done.hash })),
            );
            json_of(done)
        }
        "wallet.giftTakeBack" => {
            let pin = secret(params, "pin")?;
            let wallet = text(params, "wallet")?;
            let index: u32 = params
                .get("index")
                .and_then(Value::as_u64)
                .and_then(|n| u32::try_from(n).ok())
                .ok_or_else(|| "'index' must be a gift index.".to_owned())?;
            let done = block(crate::commands::gift::take_back(
                &*s.backend,
                &s.storage,
                &wallet,
                index,
                pin,
            ))
            .map_err(|e| e.to_string())?;
            block(
                s.backend
                    .network
                    .record_signed(&s.storage, &json!({ "hash": done.hash })),
            );
            json_of(done)
        }
        // Whether another wallet delegated main (checked whenever a wallet is opened).
        "wallet.mainStatus" => block(crate::commands::wallet::main_status(
            &s.backend,
            &s.storage,
            &text(params, "wallet")?,
        ))
        .map_err(|e| e.to_string()),
        "wallet.agentStatus" => block(crate::commands::wallet::agent_status(
            &s.backend,
            &s.storage,
            &text(params, "wallet")?,
        ))
        .map_err(|e| e.to_string()),
        // Undo an account's batch upgrade (any account): signed with wallet.batchSign.
        "wallet.batchRevoke" => {
            let wallet = text(params, "wallet")?;
            block(crate::commands::wallet::check_sender(&s.storage, params))
                .map_err(|e| e.to_string())?;
            let from: alloy_primitives::Address = text(params, "from")?
                .parse()
                .map_err(|_| "'from' must be an address.".to_owned())?;
            crate::commands::batch::prepare_revoke(&s.backend, &wallet, from)
                .map_err(|e| e.to_string())
        }
        // Lane B: revoke a cancelled schedule's grants on chain, or freeze every grant; signed with
        // wallet.batchSign and broadcast as a batch.
        "wallet.revokePrepare" => block(crate::commands::batch::prepare_grant_revocation(
            &s.backend,
            &s.storage,
            &text(params, "wallet")?,
            &text(params, "schedule")?,
        ))
        .map_err(|e| e.to_string()),
        // The wallet's agent account (public): scheduled payments and batches come from it.
        "wallet.agent" => block(crate::commands::wallet::agent_address(
            &s.storage,
            &text(params, "wallet")?,
            false,
        ))
        .map(|a| json!({ "address": a.to_checksum(None) }))
        .map_err(|e| e.to_string()),
        "wallet.gasFloatPrepare" => block(crate::commands::batch::prepare_gas_float(
            &s.backend,
            &s.storage,
            &text(params, "wallet")?,
        ))
        .map_err(|e| e.to_string()),
        "wallet.freezePrepare" => block(crate::commands::batch::prepare_freeze(
            &s.backend,
            &s.storage,
            &text(params, "wallet")?,
        ))
        .map_err(|e| e.to_string()),
        "wallet.reviewBatch" => {
            let (wallet, id) = (text(params, "wallet")?, text(params, "id")?);
            let expected: Option<crate::signing::review::model::ReviewExpectation> = params
                .get_mut("expected")
                .map(Value::take)
                .filter(|v| !v.is_null())
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| format!("Invalid 'expected': {e}"))?;
            let review = block(crate::commands::batch::review_inner(
                &s.backend, &s.storage, &wallet, &id, expected,
            ))
            .map_err(|e| e.to_string())?;
            json_of(review)
        }
        "wallet.batchSign" => {
            let pin = secret(params, "pin")?;
            let (wallet, id, digest) = (
                text(params, "wallet")?,
                text(params, "id")?,
                text(params, "digest")?,
            );
            let result = block(crate::commands::batch::sign(
                &s.backend, &s.storage, &wallet, &id, &digest, pin,
            ))
            .map_err(|e| e.to_string())?;
            block(s.backend.network.record_signed(&s.storage, &result));
            Ok(result)
        }
        // The CLI's transfer-policy approval (pnpm paws policy sign): Rust builds the text itself.
        "wallet.signTransferPolicy" => {
            let pin = secret(params, "pin")?;
            let wallet = text(params, "wallet")?;
            let from: alloy_primitives::Address = text(params, "from")?
                .parse()
                .map_err(|_| "'from' must be an address.".to_owned())?;
            let fields = serde_json::from_value(params.get("policy").cloned().unwrap_or(Value::Null))
                .map_err(|_| "'policy' must be { allowedChainIds, maxValueEth, allowContractCalls, maxLlmRetries }.".to_owned())?;
            let signature = block(signing::sign_transfer_policy(
                &s.storage, &wallet, pin, from, fields,
            ))
            .map_err(|e| e.to_string())?;
            Ok(json!({ "signature": signature }))
        }
        _ => block(crate::commands::wallet::manage(
            &s.storage,
            method.to_owned(),
            params.take(),
        ))
        .map_err(|e| e.to_string()),
    }
}

/// Scheduled payments, synchronously: `create_with` and the scheduler block on storage themselves.
/// Payment links v2 (`payment_links.rs`), the same Rust as the app's commands. `paymentRequest.create`
/// needs the PIN (it signs the request); nothing here prepares, signs or broadcasts a payment.
/// `paymentLinks.enqueue` stands in for the OS handing over a link (the terminal has no URL handler).
fn payments(s: &Session, method: &str, params: &mut Value) -> Result<Value, String> {
    let id_of = |p: &Value| {
        crate::commands::payment_requests::request_id_of(&text(p, "requestId")?)
            .map_err(|e| e.to_string())
    };
    let address = |p: &Value, key: &str| {
        text(p, key)?
            .parse::<alloy_primitives::Address>()
            .map_err(|_| format!("'{key}' must be an address."))
    };
    let now = now_ms();
    match method {
        "paymentRequest.create" => {
            let pin = secret(params, "pin")?;
            let amount_wei = crate::payment_request::parse_eth(&text(params, "amount")?)
                .map_err(|e| e.to_string())?;
            let validity = params.get("validitySecs").and_then(Value::as_u64);
            let payer = params
                .get("payer")
                .and_then(Value::as_str)
                .map(|p| p.parse())
                .transpose()
                .map_err(|_| "'payer' must be an address.".to_owned())?;
            let req = crate::payment_links::NewRequest {
                wallet: text(params, "wallet")?,
                requester: address(params, "address")?,
                amount_wei,
                validity_secs: validity,
                payer,
            };
            json_of(
                block(crate::payment_links::create(
                    &s.backend, &s.storage, req, pin, now as u64,
                ))
                .map_err(|e| e.to_string())?,
            )
        }
        "paymentRequest.open" => {
            let code = params
                .get("code")
                .is_some()
                .then(|| secret(params, "code"))
                .transpose()?;
            json_of(
                block(crate::payment_links::open(
                    &s.storage,
                    &text(params, "link")?,
                    code.as_deref().map(String::as_str),
                    now as u64,
                ))
                .map_err(|e| e.to_string())?,
            )
        }
        "paymentRequest.status" => json_of(
            block(
                s.storage
                    .payment_request_status(id_of(params)?, now as u64 / 1000),
            )
            .map_err(|e| e.to_string())?,
        ),
        "paymentRequest.list" => {
            let mut out = Vec::new();
            for r in block(s.storage.payment_requests()).map_err(|e| e.to_string())? {
                out.push(
                    block(
                        s.storage
                            .payment_request_status(r.fields.request_id, now as u64 / 1000),
                    )
                    .map_err(|e| e.to_string())?,
                );
            }
            json_of(out)
        }
        "paymentRequest.cancel" => json_of(
            block(s.storage.cancel_payment_request(id_of(params)?, now / 1000))
                .map_err(|e| e.to_string())?,
        ),
        "paymentLinks.enqueue" => {
            let link = text(params, "link")?;
            crate::payment_links::check_shape(&link).map_err(|e| e.to_string())?;
            json_of(block(s.storage.enqueue_payment_link(&link, now)).map_err(|e| e.to_string())?)
        }
        "paymentLinks.pending" => {
            json_of(block(s.storage.pending_payment_links()).map_err(|e| e.to_string())?)
        }
        "paymentLinks.get" => {
            let id = params
                .get("id")
                .and_then(Value::as_i64)
                .ok_or("'id' must be a number.")?;
            json_of(block(s.storage.payment_link(id)).map_err(|e| e.to_string())?)
        }
        "paymentLinks.settle" => {
            let id = params
                .get("id")
                .and_then(Value::as_i64)
                .ok_or("'id' must be a number.")?;
            let dismissed = params.get("dismissed").and_then(Value::as_bool) == Some(true);
            json_of(
                block(s.storage.settle_payment_link(id, dismissed, now))
                    .map_err(|e| e.to_string())?,
            )
        }
        "paymentLinks.take" => {
            json_of(block(s.storage.take_payment_link(now)).map_err(|e| e.to_string())?)
        }
        "paymentReplay.advance" => {
            let state: crate::storage::payment_links::ReplayState =
                serde_json::from_value(params.get("state").cloned().unwrap_or(Value::Null))
                    .map_err(|_| "'state' is not a payment state.".to_owned())?;
            let tx: Option<[u8; 32]> = params
                .get("txHash")
                .and_then(Value::as_str)
                .map(|h| {
                    hex::decode(h.trim_start_matches("0x"))
                        .ok()
                        .and_then(|b| b.try_into().ok())
                        .ok_or("'txHash' must be a 32-byte hash.")
                })
                .transpose()?;
            json_of(
                block(s.storage.advance_replay(
                    address(params, "requester")?,
                    id_of(params)?,
                    state,
                    tx,
                    now,
                ))
                .map_err(|e| e.to_string())?,
            )
        }
        "paymentReplay.get" => json_of(
            block(
                s.storage
                    .replay_record(address(params, "requester")?, id_of(params)?),
            )
            .map_err(|e| e.to_string())?,
        ),
        _ => Err(format!("Unknown method '{method}'.")),
    }
}

fn schedules(s: &Session, method: &str, params: &mut Value) -> Result<Value, String> {
    let app = |error: AppError| error.to_string();
    let st = |error: StorageError| error.to_string();
    let unlocked = || block(s.storage.status()).unlocked;
    match method {
        // Validation and the first payment's exact instant; nothing is stored or authorized.
        "schedule.preview" => {
            let input = schedule_input(params)?;
            let now = now_ms();
            let v = validate(&input, now).map_err(app)?;
            let first = first_run_at(s.backend.as_ref(), &v, now).map_err(app)?;
            let platform =
                Bridge::call(s.backend.as_ref(), "internal.status", json!({})).map_err(app)?;
            Ok(json!({
                "firstRunAt": first,
                "account": hex0x(&v.account),
                "recipient": hex0x(&v.recipient),
                "amountWei": v.amount_wei.to_string(),
                "maxTotalWei": v.max_total_wei.map(|w| w.to_string()),
                "maxPayments": v.max_payments,
                "feeCapWei": v.fee_cap_wei.to_string(),
                "validUntil": v.valid_until,
                "graceMs": v.grace_ms,
                "platform": platform,
            }))
        }
        "schedule.review" => {
            let input = schedule_input(params)?;
            let expected: Option<crate::signing::review::model::ReviewExpectation> = params
                .get_mut("expected")
                .map(Value::take)
                .filter(|v| !v.is_null())
                .map(serde_json::from_value)
                .transpose()
                .map_err(|e| format!("Invalid 'expected': {e}"))?;
            let now = now_ms();
            let v = validate(&input, now).map_err(app)?;
            if !unlocked() {
                return Err(StorageError::Locked.to_string());
            }
            let review =
                review_schedule_with(&s.storage, s.backend.as_ref(), &v, expected.as_ref(), now)
                    .map_err(app)?;
            block(crate::commands::signing::record_review(
                &s.storage,
                &input.wallet,
                &review,
            ));
            json_of(review)
        }
        // The desktop command's steps (commands/schedules.rs create_schedule), requiring `digest`
        // from `schedule.review` and the PIN typed now.
        "schedule.create" => {
            let input = schedule_input(params)?;
            let digest = text(params, "digest")?;
            let pin = secret(params, "pin")?;
            let now = now_ms();
            let v = validate(&input, now).map_err(app)?;
            if !unlocked() {
                return Err(StorageError::Locked.to_string());
            }
            let view = create_reviewed(&s.storage, v, &digest, &pin, now).map_err(app)?;
            s.scheduler.wake();
            json_of(view)
        }
        "schedule.list" => json_of(block(s.storage.list_schedules()).map_err(st)?),
        "schedule.show" => {
            let id = text(params, "id")?;
            let id = id_param(&id).map_err(app)?;
            let schedule = block(s.storage.get_schedule(id))
                .map_err(st)?
                .ok_or_else(|| "No schedule with that id.".to_owned())?;
            let occurrences = block(s.storage.list_occurrences(id)).map_err(st)?;
            Ok(json!({ "schedule": json_of(schedule)?, "occurrences": json_of(occurrences)? }))
        }
        "schedule.cancel" => {
            let id = text(params, "id")?;
            let view = block(cancel_with(&s.storage, &id, now_ms())).map_err(app)?;
            s.scheduler.wake();
            json_of(view)
        }
        "scheduler.start" => {
            if !unlocked() {
                return Err(StorageError::Locked.to_string());
            }
            // A stop still finishing would mark the new loop as not running when it ends.
            let until = Instant::now() + Duration::from_millis(STOP_WAIT_MAX_MS);
            while s.scheduler.is_stopping() && Instant::now() < until {
                std::thread::sleep(Duration::from_millis(100));
            }
            if s.scheduler.is_stopping() {
                return Err("The scheduler is still stopping; try again shortly.".into());
            }
            if !s.scheduler.status(true).running {
                let host = TerminalContext {
                    storage: s.storage.clone(),
                    backend: s.backend.clone(),
                    scheduler: s.scheduler.clone(),
                    monitor: s.monitor.clone(),
                };
                if !scheduler::start_loop(host) {
                    let why = s.scheduler.status(true).last_error;
                    return Err(why.unwrap_or_else(|| "The scheduler could not start.".into()));
                }
            }
            json_of(s.scheduler.status(true))
        }
        // Ends the loop, then waits for payments in flight to finish their broadcast.
        "scheduler.stop" => {
            let wait = params
                .get("timeoutMs")
                .and_then(Value::as_u64)
                .unwrap_or(STOP_WAIT_MAX_MS)
                .min(STOP_WAIT_MAX_MS);
            let idle = s.scheduler.stop_and_wait(Duration::from_millis(wait));
            Ok(json!({ "idle": idle }))
        }
        "scheduler.status" => {
            let open = unlocked();
            let status = json_of(s.scheduler.status(open))?;
            if !open {
                return Ok(json!({ "scheduler": status, "schedules": null, "occurrences": null }));
            }
            let schedules = block(s.storage.list_schedules()).map_err(st)?;
            let mut occurrences = Vec::new();
            for sc in &schedules {
                occurrences.extend(block(s.storage.list_occurrences(&sc.id)).map_err(st)?);
            }
            Ok(json!({
                "scheduler": status,
                "schedules": json_of(schedules)?,
                "occurrences": json_of(occurrences)?,
            }))
        }
        _ => Err(format!("Unknown method '{method}'.")),
    }
}
