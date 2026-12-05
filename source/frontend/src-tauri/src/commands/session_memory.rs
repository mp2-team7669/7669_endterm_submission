//! Session memory commands (docs/tasks/app-wiring-and-memory.md §2.3, Phase 3). All need unlocked
//! local storage. Every input is validated here; responses carry no secrets (only what the user
//! typed as names, addresses, ENS names and token symbols, which stay in the encrypted database).
use tauri::State;

use crate::error::AppError;
use crate::storage::{
    Storage,
    session_memory::{self as s, MentionInput, SessionError, SessionRecent},
};

fn input(e: impl std::fmt::Display) -> AppError {
    AppError::Internal(e.to_string())
}

fn from(e: SessionError) -> AppError {
    match e {
        SessionError::Storage(e) => e.into(),
        SessionError::Input(e) => input(e),
    }
}

/// Starts (or restarts) the current chat's memory; any other chat's memory is deleted.
#[tauri::command]
#[specta::specta]
pub async fn session_start(
    storage: State<'_, Storage>,
    session_id: String,
    retention_ms: f64,
) -> Result<(), AppError> {
    let id = s::session_id(&session_id).map_err(input)?;
    let ms = s::retention(retention_ms).map_err(input)?;
    storage.session_start(id, ms).await.map_err(Into::into)
}

/// Extends the expiry. False when the session doesn't exist or had expired.
#[tauri::command]
#[specta::specta]
pub async fn session_touch(
    storage: State<'_, Storage>,
    session_id: String,
    retention_ms: f64,
) -> Result<bool, AppError> {
    let id = s::session_id(&session_id).map_err(input)?;
    let ms = s::retention(retention_ms).map_err(input)?;
    storage.session_touch(id, ms).await.map_err(Into::into)
}

/// Deletes the chat's memory (new chat). False when there was none.
#[tauri::command]
#[specta::specta]
pub async fn session_end(
    storage: State<'_, Storage>,
    session_id: String,
) -> Result<bool, AppError> {
    let id = s::session_id(&session_id).map_err(input)?;
    storage.session_end(id).await.map_err(Into::into)
}

/// Adds what the user mentioned in `turn`; returns the new mentions' seqs.
#[tauri::command]
#[specta::specta]
pub async fn session_add_mentions(
    storage: State<'_, Storage>,
    session_id: String,
    turn: f64,
    mentions: Vec<MentionInput>,
) -> Result<Vec<f64>, AppError> {
    let id = s::session_id(&session_id).map_err(input)?;
    let turn = s::index(turn).map_err(input)?;
    let seqs = storage
        .session_add_mentions(id, turn, &mentions)
        .await
        .map_err(from)?;
    Ok(seqs.into_iter().map(|x| x as f64).collect())
}

/// Records a turn: intents (taxonomy names), outcome, and the mention seqs it added or used.
#[tauri::command]
#[specta::specta]
pub async fn session_add_turn(
    storage: State<'_, Storage>,
    session_id: String,
    turn: f64,
    intents: Vec<String>,
    outcome: String,
    mention_seqs: Vec<f64>,
) -> Result<(), AppError> {
    let id = s::session_id(&session_id).map_err(input)?;
    let turn = s::index(turn).map_err(input)?;
    let intents = s::intents(&intents).map_err(input)?;
    let outcome = s::outcome(&outcome).map_err(input)?;
    let seqs = mention_seqs
        .into_iter()
        .map(s::index)
        .collect::<Result<Vec<_>, _>>()
        .map_err(input)?;
    storage
        .session_add_turn(id, turn, &intents, outcome, &seqs)
        .await
        .map_err(from)
}

/// The last `window_turns` turns and their mentions, oldest first.
#[tauri::command]
#[specta::specta]
pub async fn session_recent(
    storage: State<'_, Storage>,
    session_id: String,
    window_turns: f64,
) -> Result<SessionRecent, AppError> {
    let id = s::session_id(&session_id).map_err(input)?;
    let window = s::index(window_turns).map_err(input)?;
    storage.session_recent(id, window).await.map_err(from)
}
