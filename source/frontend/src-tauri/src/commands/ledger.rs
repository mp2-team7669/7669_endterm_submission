// @pipeline sign
//! The ledger's export (research/scopes/29-ledger-plan.md): every entry and what verifying it
//! found, as JSON. It holds what the profile's other tables hold (payees, amounts, hashes), never a
//! secret; it is the evidence of what was reviewed, signed and refused.
use tauri::State;

use crate::error::AppError;
use crate::storage::Storage;

/// The ledger as JSON (`storage::ledger::Export`). Needs unlocked local data.
#[tauri::command]
#[specta::specta]
pub async fn ledger_export(storage: State<'_, Storage>) -> Result<String, AppError> {
    let export = storage.ledger_export().await?;
    serde_json::to_string(&export).map_err(|_| AppError::Internal("ledger export".into()))
}
