// @pipeline price-alerts
//! Price-alert commands (goal 261130-price-alerts): thin wrappers; every value is checked again in
//! storage/price_alerts.rs. They need unlocked local data. The chat saves an alert only after the user
//! pressed Create on its card.
use tauri::State;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::storage::Storage;
use crate::storage::price_alerts::{PriceAlertError, PriceAlertView};

fn fail(e: PriceAlertError) -> AppError {
    match e {
        PriceAlertError::Storage(s) => s.into(),
        other => AppError::Internal(other.to_string()),
    }
}

/// Saves a new active alert (token ETH/WETH/USDC/USDT/DAI, direction below/above, an exact positive
/// decimal threshold, currency USD/INR). At most 20 active alerts.
#[tauri::command]
#[specta::specta]
pub async fn price_alert_create(
    storage: State<'_, Storage>,
    token: String,
    direction: String,
    threshold: String,
    currency: String,
) -> Result<PriceAlertView, AppError> {
    storage
        .create_price_alert(&token, &direction, &threshold, &currency, now_ms())
        .await
        .map_err(fail)
}

/// Active alerts, oldest first.
#[tauri::command]
#[specta::specta]
pub async fn price_alert_list(
    storage: State<'_, Storage>,
) -> Result<Vec<PriceAlertView>, AppError> {
    storage.active_price_alerts().await.map_err(Into::into)
}

/// Moves an active alert to a new level; null when it isn't active any more.
#[tauri::command]
#[specta::specta]
pub async fn price_alert_update(
    storage: State<'_, Storage>,
    id: String,
    direction: String,
    threshold: String,
) -> Result<Option<PriceAlertView>, AppError> {
    storage
        .update_price_alert(&id, &direction, &threshold, now_ms())
        .await
        .map_err(fail)
}

/// Deletes an active alert; false when it isn't active any more.
#[tauri::command]
#[specta::specta]
pub async fn price_alert_delete(storage: State<'_, Storage>, id: String) -> Result<bool, AppError> {
    storage
        .delete_price_alert(&id, now_ms())
        .await
        .map_err(Into::into)
}
