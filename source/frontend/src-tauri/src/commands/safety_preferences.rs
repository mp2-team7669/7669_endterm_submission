//! Safety settings commands (docs/tasks/app-wiring-and-memory.md §2.3, Phase 4). Both need unlocked
//! local storage. Inputs are validated here; from chat, a looser value is refused
//! (storage/safety_preferences.rs).
use tauri::State;

use crate::error::AppError;
use crate::storage::{
    Storage,
    safety_preferences::{self as s, SafetyError, SafetyPreference},
};

fn input(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}

/// Every saved safety setting.
#[tauri::command]
#[specta::specta]
pub async fn safety_prefs_get(
    storage: State<'_, Storage>,
) -> Result<Vec<SafetyPreference>, AppError> {
    storage.safety_prefs_get().await.map_err(Into::into)
}

/// Saves one safety setting. `value_json` is a JSON bool, or a JSON string of decimal wei for
/// `warn_above_wei`. `source` is "chat" (stricter only) or "settings".
#[tauri::command]
#[specta::specta]
pub async fn safety_prefs_set(
    storage: State<'_, Storage>,
    key: String,
    value_json: String,
    source: String,
) -> Result<SafetyPreference, AppError> {
    let key = s::key(&key).map_err(input)?;
    let source = s::source(&source).map_err(input)?;
    let (value, canonical) = s::value(key, &value_json).map_err(input)?;
    storage
        .safety_prefs_set(key, value, &canonical, source)
        .await
        .map_err(|e| match e {
            SafetyError::Storage(e) => e.into(),
            SafetyError::Input(e) => input(e),
        })
}

/// Turns "Only pay saved contacts" off. Takes the device password, so a script in the window can't lift it (SG-11).
#[tauri::command]
#[specta::specta]
pub async fn safety_only_contacts_off(
    storage: State<'_, Storage>,
    password: String,
) -> Result<SafetyPreference, AppError> {
    storage
        .only_contacts_off(zeroize::Zeroizing::new(password))
        .await
        .map_err(Into::into)
}
