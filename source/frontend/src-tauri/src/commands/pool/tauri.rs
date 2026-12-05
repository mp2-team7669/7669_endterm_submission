use std::str::FromStr;

use alloy_primitives::{Address, B256, U256};
use serde_json::{Value, json};
use tauri::State;
use zeroize::Zeroizing;

use crate::commands::backend::Backend;
use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::signing::pool_state::{PoolState, RegistrationStatus};
use crate::storage::Storage;

use super::{TIMEOUT, deposit, global_reviews, ragequit, withdraw_direct};

fn parse_address(raw: &str) -> Result<Address, AppError> {
    Address::from_str(raw.trim()).map_err(|_| AppError::Backend("Invalid Ethereum address.".into()))
}

fn parse_b256(raw: &str, label: &str) -> Result<B256, AppError> {
    B256::from_str(raw.trim()).map_err(|_| AppError::Backend(format!("Invalid {label}.")))
}

fn opt_b256(raw: Option<String>, label: &str) -> Result<Option<B256>, AppError> {
    match raw {
        Some(v) if !v.trim().is_empty() => parse_b256(&v, label).map(Some),
        _ => Ok(None),
    }
}

fn parse_u256(raw: &str, label: &str) -> Result<U256, AppError> {
    U256::from_str(raw.trim()).map_err(|_| AppError::Backend(format!("Invalid {label}.")))
}

fn to_json(value: Value) -> Result<String, AppError> {
    serde_json::to_string(&value).map_err(|e| AppError::Internal(e.to_string()))
}

#[tauri::command]
#[specta::specta]
pub async fn pool_state(backend: State<'_, Backend>) -> Result<String, AppError> {
    let wire = backend.call_internal("internal.pool.state", json!({}), TIMEOUT)?;
    let now_secs = u64::try_from(now_ms() / 1000).unwrap_or_default();
    let state =
        PoolState::validate(wire, now_secs).map_err(|e| AppError::Backend(e.to_string()))?;
    to_json(state.status())
}

#[tauri::command]
#[specta::specta]
pub async fn pool_withdrawal_state(backend: State<'_, Backend>) -> Result<String, AppError> {
    let state = super::withdrawal_state(&backend)?;
    let mut status = state
        .withdrawal_status()
        .map_err(|e| AppError::Backend(e.to_string()))?;
    match super::require_asp_ready(&backend, &state) {
        Ok(()) => status["aspStatus"] = json!("ready"),
        Err(error) => {
            status["aspStatus"] = json!("unavailable");
            status["aspError"] = json!(error.to_string());
        }
    }
    to_json(status)
}

#[tauri::command]
#[specta::specta]
pub async fn pool_registration_status(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    pin: Option<String>,
) -> Result<String, AppError> {
    let identity = super::session::identity(&storage, wallet, pin.map(Zeroizing::new)).await?;
    let query = identity
        .registration_query()
        .map_err(|e| AppError::Internal(e.to_string()))?;
    let q_json = serde_json::to_value(&query).map_err(|e| AppError::Internal(e.to_string()))?;
    let wire = backend.call_internal("internal.pool.registration", q_json, TIMEOUT)?;
    let now_secs = u64::try_from(now_ms() / 1000).unwrap_or_default();
    let state =
        PoolState::validate(wire, now_secs).map_err(|e| AppError::Backend(e.to_string()))?;
    let registration = state
        .registration(&query)
        .map_err(|e| AppError::Backend(e.to_string()))?;
    // Steps still to send: what the pool account must hold for their gas, and what it holds.
    let funding = match registration {
        RegistrationStatus::AuthPolicyMissing | RegistrationStatus::ViewingKeyMissing => {
            let (_, _, balance) = super::terms(&backend, &query)?;
            let needed = super::funding::registration_need(&registration).unwrap_or_default();
            json!({ "balanceWei": balance.to_string(), "neededWei": needed.to_string() })
        }
        _ => Value::Null,
    };
    to_json(json!({
        "owner": query.address,
        "registration": registration,
        "funding": funding,
        "pool": state.status(),
    }))
}

#[tauri::command]
#[specta::specta]
pub async fn pool_prepare_registration(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    pin: Option<String>,
) -> Result<String, AppError> {
    to_json(
        super::prepare(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            pin.map(Zeroizing::new),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_approve_registration(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    digest: String,
    pin: String,
) -> Result<String, AppError> {
    to_json(
        super::approve(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_b256(&digest, "digest")?,
            Zeroizing::new(pin),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_submit_registration(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    hash: String,
    retry: Option<bool>,
) -> Result<String, AppError> {
    to_json(
        super::send(
            &backend,
            &storage,
            wallet,
            parse_b256(&hash, "transaction hash")?,
            retry.unwrap_or(false),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_prepare_deposit(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    from: String,
    amount_wei: String,
    pin: Option<String>,
) -> Result<String, AppError> {
    to_json(
        deposit::prepare(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_address(&from)?,
            match amount_wei.trim() {
                // the most the stealth address can deposit, worked out by the wallet core
                "max" => None,
                amount => Some(parse_u256(amount, "amountWei")?),
            },
            pin.map(Zeroizing::new),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_approve_deposit(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    digest: String,
    pin: String,
) -> Result<String, AppError> {
    to_json(
        deposit::approve(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_b256(&digest, "digest")?,
            Zeroizing::new(pin),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_submit_deposit(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    hash: String,
    retry: Option<bool>,
) -> Result<String, AppError> {
    to_json(
        deposit::submit(
            &backend,
            &storage,
            wallet,
            parse_b256(&hash, "transaction hash")?,
            retry.unwrap_or(false),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_scan(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    pin: Option<String>,
    from_block: u32,
    to_block: u32,
) -> Result<String, AppError> {
    to_json(
        super::scan(
            &backend,
            &storage,
            wallet,
            pin.map(Zeroizing::new),
            u64::from(from_block),
            u64::from(to_block),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_note_status(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    tx_hash: String,
    commitment: Option<String>,
    pin: Option<String>,
) -> Result<String, AppError> {
    to_json(
        super::note_status(
            &backend,
            &storage,
            wallet,
            parse_b256(&tx_hash, "txHash")?,
            opt_b256(commitment, "commitment")?,
            pin.map(Zeroizing::new),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_prepare_direct_withdraw(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    tx_hash: String,
    commitment: Option<String>,
    amount_wei: String,
    pin: Option<String>,
) -> Result<String, AppError> {
    to_json(
        withdraw_direct::prepare(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_b256(&tx_hash, "txHash")?,
            opt_b256(commitment, "commitment")?,
            parse_u256(&amount_wei, "amountWei")?,
            pin.map(Zeroizing::new),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_approve_direct_withdraw(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    digest: String,
    pin: String,
) -> Result<String, AppError> {
    to_json(
        withdraw_direct::approve(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_b256(&digest, "digest")?,
            Zeroizing::new(pin),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_submit_direct_withdraw(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    hash: String,
    retry: Option<bool>,
) -> Result<String, AppError> {
    to_json(
        withdraw_direct::submit(
            &backend,
            &storage,
            wallet,
            parse_b256(&hash, "transaction hash")?,
            retry.unwrap_or(false),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_prepare_ragequit(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    tx_hash: String,
    commitment: Option<String>,
    pin: Option<String>,
) -> Result<String, AppError> {
    to_json(
        ragequit::prepare(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_b256(&tx_hash, "txHash")?,
            opt_b256(commitment, "commitment")?,
            pin.map(Zeroizing::new),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_approve_ragequit(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    digest: String,
    pin: String,
) -> Result<String, AppError> {
    to_json(
        ragequit::approve(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_b256(&digest, "digest")?,
            Zeroizing::new(pin),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_submit_ragequit(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    hash: String,
    retry: Option<bool>,
) -> Result<String, AppError> {
    to_json(
        ragequit::submit(
            &backend,
            &storage,
            wallet,
            parse_b256(&hash, "transaction hash")?,
            retry.unwrap_or(false),
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_reconcile(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    notifications: State<'_, crate::notifications::NotificationManager>,
    wallet: String,
) -> Result<String, AppError> {
    let result = super::reconcile(&backend, &storage, wallet).await?;
    if result.get("notified") == Some(&Value::Bool(true)) {
        notifications.submit(crate::notifications::Job::Deliver);
    }
    to_json(result)
}

#[tauri::command]
#[specta::specta]
pub async fn pool_discard(
    storage: State<'_, Storage>,
    wallet: String,
    hash: String,
) -> Result<String, AppError> {
    to_json(super::discard(&storage, wallet, parse_b256(&hash, "transaction hash")?).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn pool_pending(storage: State<'_, Storage>, wallet: String) -> Result<String, AppError> {
    to_json(super::pending_summary(&storage, wallet).await?)
}

/// Submits the wallet's saved pool transaction, whatever its kind (read from the transaction).
#[tauri::command]
#[specta::specta]
pub async fn pool_submit(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    hash: String,
    retry: Option<bool>,
) -> Result<String, AppError> {
    to_json(
        super::submit(
            &backend,
            &storage,
            wallet,
            parse_b256(&hash, "transaction hash")?,
            retry.unwrap_or(false),
        )
        .await?,
    )
}

/// The wallet's pool notes and their verified state. Needs the PIN or a live session.
#[tauri::command]
#[specta::specta]
pub async fn pool_notes(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    pin: Option<String>,
) -> Result<String, AppError> {
    to_json(super::notes(&backend, &storage, wallet, pin.map(Zeroizing::new)).await?)
}

/// Reviews sending the pool account's missing registration gas from one stealth address.
#[tauri::command]
#[specta::specta]
pub async fn pool_prepare_funding(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    from: String,
) -> Result<String, AppError> {
    to_json(
        super::funding::prepare(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_address(&from)?,
        )
        .await?,
    )
}

#[tauri::command]
#[specta::specta]
pub async fn pool_approve_funding(
    backend: State<'_, Backend>,
    storage: State<'_, Storage>,
    wallet: String,
    digest: String,
    pin: String,
) -> Result<String, AppError> {
    to_json(
        super::funding::approve(
            &backend,
            &storage,
            global_reviews(),
            wallet,
            parse_b256(&digest, "digest")?,
            Zeroizing::new(pin),
        )
        .await?,
    )
}

/// Unlocks Privacy Pools for five minutes with the PIN; local only, so it answers at once.
#[tauri::command]
#[specta::specta]
pub async fn pool_unlock(
    storage: State<'_, Storage>,
    wallet: String,
    pin: String,
) -> Result<String, AppError> {
    to_json(super::session::unlock(&storage, wallet, Zeroizing::new(pin)).await?)
}

/// When the wallet's Privacy Pools session ends (null when locked).
#[tauri::command]
#[specta::specta]
pub async fn pool_session(wallet: String) -> Result<String, AppError> {
    to_json(json!({ "expiresAtMs": super::session::expires_at(&wallet)? }))
}

/// Ends the wallet's Privacy Pools session now.
#[tauri::command]
#[specta::specta]
pub async fn pool_lock(wallet: String) -> Result<String, AppError> {
    super::session::forget(&wallet)?;
    to_json(json!({ "locked": true }))
}
