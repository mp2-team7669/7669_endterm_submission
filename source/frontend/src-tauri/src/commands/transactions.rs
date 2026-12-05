//! Transaction tracking commands (tracked_transactions). They need unlocked local storage.
use tauri::State;

use crate::error::AppError;
use crate::storage::{
    Storage,
    notifications::IncomingTransferView,
    transactions::{self as tx, Inclusion, TrackedTransaction},
};

fn input(e: tx::TxInputError) -> AppError {
    AppError::Internal(e.to_string())
}

/// Saves a signed transaction as `pending`. Call this BEFORE broadcasting it.
#[tauri::command]
#[specta::specta]
pub async fn track_transaction(
    storage: State<'_, Storage>,
    chain_id: String,
    tx_hash: String,
    account_address: String,
    nonce: String,
) -> Result<(), AppError> {
    let chain = tx::chain_id(&chain_id).map_err(input)?;
    let hash = tx::hex_bytes::<32>(&tx_hash).map_err(input)?;
    let account = tx::hex_bytes::<20>(&account_address).map_err(input)?;
    let nonce = tx::nonce(&nonce).map_err(input)?;
    storage
        .track_transaction(chain, hash, account, nonce)
        .await
        .map_err(Into::into)
}

/// Updates the status. `included` / `finalized` need block number (decimal), block hash and receipt status (0/1).
#[tauri::command]
#[specta::specta]
pub async fn update_tracked_transaction(
    storage: State<'_, Storage>,
    chain_id: String,
    tx_hash: String,
    status: String,
    block_number: Option<String>,
    block_hash: Option<String>,
    receipt_status: Option<u8>,
) -> Result<bool, AppError> {
    let chain = tx::chain_id(&chain_id).map_err(input)?;
    let hash = tx::hex_bytes::<32>(&tx_hash).map_err(input)?;
    let status = tx::status(&status).map_err(input)?;
    let included = matches!(status, "included" | "finalized");
    let inclusion = match (included, block_number, block_hash, receipt_status) {
        (true, Some(n), Some(h), Some(r)) if r <= 1 => Some(Inclusion {
            block_number: n
                .parse::<i64>()
                .ok()
                .filter(|n| *n >= 0)
                .ok_or_else(|| input(tx::TxInputError::Inclusion))?,
            block_hash: tx::hex_bytes::<32>(&h).map_err(input)?,
            receipt_status: r,
        }),
        (false, None, None, None) => None,
        _ => return Err(input(tx::TxInputError::Inclusion)),
    };
    storage
        .update_tracked_transaction(chain, hash, status, inclusion)
        .await
        .map_err(Into::into)
}

/// An account's tracked transactions on one chain, newest first.
#[tauri::command]
#[specta::specta]
pub async fn list_tracked_transactions(
    storage: State<'_, Storage>,
    chain_id: String,
    account_address: String,
) -> Result<Vec<TrackedTransaction>, AppError> {
    let chain = tx::chain_id(&chain_id).map_err(input)?;
    let account = tx::hex_bytes::<20>(&account_address).map_err(input)?;
    storage
        .list_tracked_transactions(chain, account)
        .await
        .map_err(Into::into)
}

/// When PAWS first saw this account on this chain (Unix ms), or null. Used only to price an
/// estimated cost on the device (features/portfolio); it never leaves the device.
#[tauri::command]
#[specta::specta]
pub async fn monitored_account_since(
    storage: State<'_, Storage>,
    chain_id: String,
    account_address: String,
) -> Result<Option<f64>, AppError> {
    let chain = tx::chain_id(&chain_id).map_err(input)?;
    let account = tx::hex_bytes::<20>(&account_address).map_err(input)?;
    // f64 like the other views' times (Specta refuses i64); Unix ms stays exact below 2^53.
    Ok(storage
        .monitored_since(chain, account)
        .await?
        .map(|ms| ms as f64))
}

/// An account's received transfers on one chain, newest first.
#[tauri::command]
#[specta::specta]
pub async fn list_incoming_transfers(
    storage: State<'_, Storage>,
    chain_id: String,
    account_address: String,
) -> Result<Vec<IncomingTransferView>, AppError> {
    let chain = tx::chain_id(&chain_id).map_err(input)?;
    let account = tx::hex_bytes::<20>(&account_address).map_err(input)?;
    storage
        .list_incoming_transfers(chain, account)
        .await
        .map_err(Into::into)
}
