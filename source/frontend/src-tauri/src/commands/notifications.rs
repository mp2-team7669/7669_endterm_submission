//! Notification commands: thin wrappers over storage and the notification manager.
//! There is deliberately no command that creates a notification: records come only from real
//! events (scheduler, monitor, bridge), so the webview cannot fabricate a "payment sent".
use serde::Serialize;
use serde_json::json;
use tauri::{AppHandle, Emitter, State};

use crate::error::AppError;
use crate::notifications::monitor::{Monitor, MonitorStatus};
use crate::notifications::native::NativePermission;
use crate::notifications::{
    CHANGED_EVENT, NotificationManager, NotificationPreferences, catalogue,
};
use crate::scheduler::now_ms;
use crate::storage::Storage;
use crate::storage::notifications::{
    DeliveryCounts, FollowedTokensConfig, NotificationFilter, NotificationView, TokenInputError,
    UnlistedTokenEntry, token_input,
};

fn invalid(message: &str) -> AppError {
    AppError::Internal(message.to_owned())
}

fn id_param(id: &str) -> Result<&str, AppError> {
    let ok = id.len() == 32
        && id
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b));
    ok.then_some(id)
        .ok_or_else(|| invalid("Unknown notification."))
}

fn category_param(category: &Option<String>) -> Result<(), AppError> {
    match category {
        Some(c) if !catalogue().categories.contains(c) => {
            Err(invalid("Unknown notification category."))
        }
        _ => Ok(()),
    }
}

async fn changed(app: &AppHandle, storage: &Storage) {
    if let Ok(unread) = storage.unread_count(None).await {
        let _ = app.emit(CHANGED_EVENT, json!({ "unread": unread }));
    }
}

async fn one(storage: &Storage, id: &str) -> Result<NotificationView, AppError> {
    storage
        .get_notification(id)
        .await?
        .ok_or_else(|| invalid("Unknown notification."))
}

/// Newest first; dismissed ones hidden unless `includeDismissed`. At most 200 per page.
#[tauri::command]
#[specta::specta]
pub async fn list_notifications(
    storage: State<'_, Storage>,
    filter: Option<NotificationFilter>,
) -> Result<Vec<NotificationView>, AppError> {
    let filter = filter.unwrap_or_default();
    category_param(&filter.category)?;
    if let Some(n) = &filter.network_id {
        crate::storage::transactions::chain_id(n).map_err(|_| invalid("Unknown network."))?;
    }
    Ok(storage.list_notifications(&filter).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn get_notification(
    storage: State<'_, Storage>,
    id: String,
) -> Result<NotificationView, AppError> {
    one(&storage, id_param(&id)?).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_unread_count(
    storage: State<'_, Storage>,
    category: Option<String>,
) -> Result<u32, AppError> {
    category_param(&category)?;
    Ok(storage.unread_count(category.as_deref()).await?)
}

#[tauri::command]
#[specta::specta]
pub async fn mark_notification_read(
    app: AppHandle,
    storage: State<'_, Storage>,
    id: String,
) -> Result<NotificationView, AppError> {
    let id = id_param(&id)?;
    if !storage.mark_notification_read(id, now_ms()).await? {
        return Err(invalid("Unknown notification."));
    }
    changed(&app, &storage).await;
    one(&storage, id).await
}

/// Returns how many were marked read.
#[tauri::command]
#[specta::specta]
pub async fn mark_all_notifications_read(
    app: AppHandle,
    storage: State<'_, Storage>,
    category: Option<String>,
) -> Result<u32, AppError> {
    category_param(&category)?;
    let n = storage
        .mark_all_notifications_read(category.as_deref(), now_ms())
        .await?;
    changed(&app, &storage).await;
    Ok(n)
}

/// Hides a notification. It never cancels or changes what the notification is about.
#[tauri::command]
#[specta::specta]
pub async fn dismiss_notification(
    app: AppHandle,
    storage: State<'_, Storage>,
    id: String,
) -> Result<NotificationView, AppError> {
    let id = id_param(&id)?;
    if !storage.dismiss_notification(id, now_ms()).await? {
        return Err(invalid("Unknown notification."));
    }
    changed(&app, &storage).await;
    one(&storage, id).await
}

#[tauri::command]
#[specta::specta]
pub async fn get_notification_preferences(
    storage: State<'_, Storage>,
) -> Result<NotificationPreferences, AppError> {
    Ok(storage.notification_preferences().await?)
}

/// Category switches control native delivery and whether new notifications start unread; every
/// notification is still recorded. Security notifications always start unread.
#[tauri::command]
#[specta::specta]
pub async fn update_notification_preferences(
    storage: State<'_, Storage>,
    preferences: NotificationPreferences,
) -> Result<NotificationPreferences, AppError> {
    storage.set_notification_preferences(&preferences).await?;
    Ok(storage.notification_preferences().await?)
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct NotificationDeliveryStatus {
    pub native_enabled: bool,
    /// Last permission the OS reported (None until the first delivery attempt).
    pub native_permission: Option<NativePermission>,
    pub counts: DeliveryCounts,
    /// Events waiting in memory because local data is locked.
    pub buffered_while_locked: u32,
    pub last_error: Option<String>,
    /// Incoming-payment monitoring per network: backlog and last error.
    pub monitor: Vec<MonitorStatus>,
    pub note: String,
}

/// Asks the OS for permission to show notifications, from the app's own screen while it is in front (Android 13+ asks
/// at runtime; the background worker never prompts on a phone), then hands it the notifications waiting for that answer.
#[tauri::command]
#[specta::specta]
pub async fn request_notification_permission(
    app: AppHandle,
    manager: State<'_, NotificationManager>,
) -> Result<NativePermission, AppError> {
    use crate::notifications::native::{NativeNotifier, TauriNotifier};
    // The plugin call blocks until the user answers, and Android draws the prompt on the main thread: never block it.
    let permission = tauri::async_runtime::spawn_blocking(move || {
        let notifier = TauriNotifier::new(app);
        match notifier.permission() {
            NativePermission::Prompt => notifier.request_permission(),
            other => other,
        }
    })
    .await
    .map_err(|_| invalid("The notification permission request did not finish."))?;
    manager.note_permission(permission);
    manager.submit(crate::notifications::Job::Deliver);
    Ok(permission)
}

#[tauri::command]
#[specta::specta]
pub async fn get_notification_delivery_status(
    storage: State<'_, Storage>,
    manager: State<'_, NotificationManager>,
    monitor: State<'_, Monitor>,
) -> Result<NotificationDeliveryStatus, AppError> {
    Ok(NotificationDeliveryStatus {
        native_enabled: storage.notification_preferences().await?.native_enabled,
        native_permission: manager.native_permission(),
        counts: storage.delivery_counts().await?,
        buffered_while_locked: manager.buffered() as u32,
        last_error: manager.last_error(),
        monitor: monitor.status(),
        note: "Native delivery hands notifications to the operating system; it cannot confirm they were seen. \
               Every notification stays in this list whatever happens to native delivery."
            .to_owned(),
    })
}

impl From<TokenInputError> for AppError {
    fn from(error: TokenInputError) -> Self {
        invalid(&error.to_string())
    }
}

#[tauri::command]
#[specta::specta]
pub async fn get_followed_tokens(
    storage: State<'_, Storage>,
) -> Result<FollowedTokensConfig, AppError> {
    Ok(storage.followed_tokens().await?)
}

#[tauri::command]
#[specta::specta]
pub async fn follow_token(
    app: AppHandle,
    storage: State<'_, Storage>,
    chain_id: String,
    address: String,
    symbol: Option<String>,
    decimals: Option<u8>,
) -> Result<FollowedTokensConfig, AppError> {
    let (chain, addr, decimals) = token_input(&chain_id, &address, decimals.map(i64::from))?;
    let cfg = storage
        .follow_token(chain, &addr, symbol.as_deref(), decimals)
        .await?;
    let _ = app.emit("token_registry_updated", ());
    Ok(cfg)
}

#[tauri::command]
#[specta::specta]
pub async fn unfollow_token(
    app: AppHandle,
    storage: State<'_, Storage>,
    chain_id: String,
    address: String,
) -> Result<FollowedTokensConfig, AppError> {
    let (chain, addr, _) = token_input(&chain_id, &address, None)?;
    let cfg = storage.unfollow_token(chain, &addr).await?;
    let _ = app.emit("token_registry_updated", ());
    Ok(cfg)
}

#[tauri::command]
#[specta::specta]
pub async fn list_unlisted_tokens(
    storage: State<'_, Storage>,
) -> Result<Vec<UnlistedTokenEntry>, AppError> {
    Ok(storage.unlisted_tokens().await?)
}

#[tauri::command]
#[specta::specta]
pub async fn dismiss_unlisted_token(
    app: AppHandle,
    storage: State<'_, Storage>,
    chain_id: String,
    address: String,
) -> Result<Vec<UnlistedTokenEntry>, AppError> {
    let (chain, addr, _) = token_input(&chain_id, &address, None)?;
    let res = storage.dismiss_unlisted_token(chain, &addr).await?;
    let _ = app.emit("token_registry_updated", ());
    Ok(res)
}
