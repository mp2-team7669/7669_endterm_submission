use crate::{
    error::AppError,
    scheduler::Scheduler,
    storage::{Storage, StorageStatus, preferences as prefs},
};
use tauri::State;
use zeroize::Zeroizing;

#[tauri::command]
#[specta::specta]
pub async fn storage_status(storage: State<'_, Storage>) -> Result<StorageStatus, AppError> {
    Ok(storage.status().await)
}

#[tauri::command]
#[specta::specta]
pub async fn create_storage_profile(
    storage: State<'_, Storage>,
    scheduler: State<'_, Scheduler>,
    id: String,
    password: String,
) -> Result<(), AppError> {
    storage.create_profile(id, Zeroizing::new(password)).await?;
    scheduler.wake();
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn unlock_storage(
    storage: State<'_, Storage>,
    scheduler: State<'_, Scheduler>,
    backend: State<'_, super::backend::Backend>,
    id: String,
    password: String,
) -> Result<(), AppError> {
    storage.unlock(id, Zeroizing::new(password)).await?;
    backend.forget_api_keys();
    scheduler.wake();
    Ok(())
}

#[tauri::command]
#[specta::specta]
pub async fn lock_storage(
    storage: State<'_, Storage>,
    backend: State<'_, super::backend::Backend>,
) -> Result<(), AppError> {
    // The paid AI connection (and its heartbeat) ends with the app's lock, its records saved while data is open.
    if backend.running() {
        super::zkapi::end_connection(&backend, &storage).await;
    }
    backend.forget_api_keys();
    storage.lock().await.map_err(Into::into)
}

/// Forgot-password reset: erases the device profile (transaction history, schedules, contacts, local
/// preferences, wallet-key records). Irreversible, so the webview must send the word `ERASE`.
#[tauri::command]
#[specta::specta]
pub async fn erase_local_data(
    storage: State<'_, Storage>,
    confirm: String,
) -> Result<(), AppError> {
    if confirm != "ERASE" {
        return Err(AppError::Internal("Type ERASE to confirm.".into()));
    }
    storage.erase_profile("device").await.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn change_storage_password(
    storage: State<'_, Storage>,
    old_password: String,
    new_password: String,
) -> Result<(), AppError> {
    storage
        .change_password(Zeroizing::new(old_password), Zeroizing::new(new_password))
        .await
        .map_err(Into::into)
}

/// The webview and the agent worker reach the kv table only for the keys they own:
///   - `chain:...`: the chain cache (`backend/src/chain/cache.ts`);
///   - `history.tx:eip155:<id>:0x<64 hex>`: one transaction's details for Transaction history (features/history);
///   - `onboarding.prefs` and `wallet.<name>.phraseVerified`: onboarding's saved choices.
/// Every other kv row, like the notification settings, belongs to Rust and is refused.
fn webview_kv_key(key: &str) -> Result<&str, AppError> {
    if webview_owns(key) {
        Ok(key)
    } else {
        Err(AppError::Backend(
            "That value can't be stored or read here.".into(),
        ))
    }
}

fn webview_owns(key: &str) -> bool {
    if key.starts_with("chain:") || key == "onboarding.prefs" {
        return true;
    }
    if let Some(rest) = key.strip_prefix("history.tx:eip155:") {
        return rest.split_once(":0x").is_some_and(|(chain, hash)| {
            !chain.is_empty()
                && chain.bytes().all(|b| b.is_ascii_digit())
                && hash.len() == 64
                && hash
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        });
    }
    key.strip_prefix("wallet.")
        .and_then(|rest| rest.strip_suffix(".phraseVerified"))
        .is_some_and(|name| (1..=64).contains(&name.len()) && !name.chars().any(char::is_control))
}

#[tauri::command]
#[specta::specta]
pub async fn storage_get(
    storage: State<'_, Storage>,
    key: String,
) -> Result<Option<String>, AppError> {
    storage.get(webview_kv_key(&key)?).await.map_err(Into::into)
}

#[tauri::command]
#[specta::specta]
pub async fn storage_set(
    storage: State<'_, Storage>,
    key: String,
    value: String,
) -> Result<(), AppError> {
    storage
        .set(webview_kv_key(&key)?, &value)
        .await
        .map_err(Into::into)
}

/// The saved display currency, default network and default account (only those keys).
#[tauri::command]
#[specta::specta]
pub async fn preferences_get(
    storage: State<'_, Storage>,
) -> Result<std::collections::BTreeMap<String, String>, AppError> {
    storage.preferences_get().await.map_err(Into::into)
}

/// Saves one of them. The key and value are checked here (storage/preferences.rs) and by the table.
#[tauri::command]
#[specta::specta]
pub async fn preferences_set(
    storage: State<'_, Storage>,
    key: String,
    value: String,
) -> Result<(), AppError> {
    let value = prefs::value(&key, &value).map_err(pref_input)?;
    storage
        .preferences_set(&key, value)
        .await
        .map_err(Into::into)
}

/// Removes one of them.
#[tauri::command]
#[specta::specta]
pub async fn preferences_clear(storage: State<'_, Storage>, key: String) -> Result<(), AppError> {
    let key = prefs::key(&key).map_err(pref_input)?;
    storage.preferences_clear(key).await.map_err(Into::into)
}

fn pref_input(e: prefs::PrefInputError) -> AppError {
    AppError::Internal(e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_webview_owns_only_its_own_kv_keys() {
        let hash = "ab".repeat(32);
        for ok in [
            "chain:saved".to_string(),
            "onboarding.prefs".to_string(),
            format!("history.tx:eip155:11155111:0x{hash}"),
            "wallet.My wallet.phraseVerified".to_string(),
        ] {
            assert!(webview_owns(&ok), "{ok}");
        }
        for bad in [
            crate::notifications::PREFERENCES_KEY.to_string(),
            "history.tx:eip155:11155111:0xabc".to_string(),
            format!("history.tx:eip155:11155111:0x{}", "AB".repeat(32)),
            format!("history.tx:eip155:x:0x{hash}"),
            format!("history.tx:solana:1:0x{hash}"),
            "wallet..phraseVerified".to_string(),
            "wallet.x.other".to_string(),
            "onboarding.prefs.extra".to_string(),
            String::new(),
        ] {
            assert!(!webview_owns(&bad), "{bad}");
        }
    }

    use serde_json::{Value, json};

    #[test]
    fn ipc_dispatch_preserves_login_arguments_json_storage_and_lock_errors() {
        let directory = tempfile::tempdir().unwrap();
        let app = tauri::test::mock_builder()
            .manage(Storage::new(directory.path().join("profiles")))
            .manage(crate::commands::backend::Backend::default())
            .manage(crate::scheduler::Scheduler::default())
            .manage(crate::notifications::NotificationManager::default())
            .manage(crate::commands::documents::Documents::default())
            .invoke_handler(tauri::generate_handler![
                storage_status,
                crate::commands::backend::backend_call,
                create_storage_profile,
                unlock_storage,
                lock_storage,
                change_storage_password,
                storage_get,
                storage_set,
            ])
            .build(tauri::test::mock_context(tauri::test::noop_assets()))
            .unwrap();
        let webview = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
            .build()
            .unwrap();
        let invoke = |command: &str, body: Value| {
            tauri::test::get_ipc_response(
                &webview,
                tauri::webview::InvokeRequest {
                    cmd: command.into(),
                    callback: tauri::ipc::CallbackFn(0),
                    error: tauri::ipc::CallbackFn(1),
                    url: if cfg!(any(windows, target_os = "android")) {
                        "https://tauri.localhost"
                    } else {
                        "tauri://localhost"
                    }
                    .parse()
                    .unwrap(),
                    body: tauri::ipc::InvokeBody::Json(body),
                    headers: Default::default(),
                    invoke_key: tauri::test::INVOKE_KEY.into(),
                },
            )
            .map(|body| body.deserialize::<Value>().unwrap())
        };
        assert_eq!(
            invoke("storage_status", json!({})).unwrap(),
            json!({"unlocked": false, "loginId": null, "deviceProfileExists": false})
        );
        assert!(invoke("storage_get", json!({"key": "chain:saved"})).is_err());
        invoke(
            "create_storage_profile",
            json!({"id": "alice", "password": "test-only long password"}),
        )
        .unwrap();
        let wallet = |method: &str, params: Value| {
            let response = invoke(
                "backend_call",
                json!({ "method": method, "params": params.to_string() }),
            )?;
            Ok::<Value, Value>(serde_json::from_str(response.as_str().unwrap()).unwrap())
        };
        let created = wallet(
            "wallet.create",
            json!({ "name": "ipc-test", "passphrase": "4927" }),
        )
        .unwrap();
        assert_eq!(created["accounts"].as_array().unwrap().len(), 1);
        assert_eq!(
            wallet("wallet.accounts", json!({ "name": "ipc-test" })).unwrap(),
            created
        );
        assert!(
            wallet(
                "wallet.unlock",
                json!({ "name": "ipc-test", "passphrase": "0000" })
            )
            .is_err()
        );
        invoke(
            "storage_set",
            json!({"key": "chain:saved", "value": "{\"a\":1}"}),
        )
        .unwrap();
        // The webview can't reach Rust's own kv rows, e.g. switching off native alerts.
        let silenced = r#"{"nativeEnabled":false,"transaction":false,"receive":false,"schedule":false,"swap":false,"security":false}"#;
        assert!(
            invoke(
                "storage_set",
                json!({"key": crate::notifications::PREFERENCES_KEY, "value": silenced})
            )
            .is_err()
        );
        assert!(
            invoke(
                "storage_get",
                json!({"key": crate::notifications::PREFERENCES_KEY})
            )
            .is_err()
        );
        assert_eq!(
            invoke("storage_get", json!({"key": "chain:saved"})).unwrap(),
            json!("{\"a\":1}")
        );
        invoke("change_storage_password", json!({
            "oldPassword": "test-only long password", "newPassword": "test-only changed password"
        })).unwrap();
        invoke("lock_storage", json!({})).unwrap();
        assert!(invoke("storage_get", json!({"key": "chain:saved"})).is_err());
        invoke(
            "unlock_storage",
            json!({"id": "alice", "password": "test-only changed password"}),
        )
        .unwrap();
        assert_eq!(
            invoke("storage_get", json!({"key": "chain:saved"})).unwrap(),
            json!("{\"a\":1}")
        );
        invoke("lock_storage", json!({})).unwrap();
        if let Some(binary) = std::env::var_os("PAWS_TEST_STORAGE_BIN") {
            use std::io::Write;
            use std::process::{Command, Stdio};
            let mut helper = Command::new(binary)
                .arg(directory.path().join("profiles"))
                .stdin(Stdio::piped())
                .stdout(Stdio::piped())
                .spawn()
                .unwrap();
            let mut pipe = helper.stdin.take().unwrap();
            let requests = [
                (
                    "unlock",
                    json!({ "id": "alice", "password": "test-only changed password" }),
                ),
                (
                    "wallet.unlock",
                    json!({ "name": "ipc-test", "passphrase": "4927" }),
                ),
                (
                    "wallet.create",
                    json!({ "name": "terminal-test", "passphrase": "4927" }),
                ),
            ];
            for (id, (method, params)) in requests.into_iter().enumerate() {
                writeln!(
                    pipe,
                    "{}",
                    json!({ "id": id, "method": method, "params": params })
                )
                .unwrap();
            }
            drop(pipe);
            let result = helper.wait_with_output().unwrap();
            assert!(result.status.success());
            let replies: Vec<Value> = String::from_utf8(result.stdout)
                .unwrap()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect();
            assert_eq!(replies.len(), 3);
            assert!(replies.iter().all(|reply| reply["ok"] == true));
            assert_eq!(replies[1]["result"], created);
            invoke(
                "unlock_storage",
                json!({ "id": "alice", "password": "test-only changed password" }),
            )
            .unwrap();
            let opened = wallet(
                "wallet.unlock",
                json!({ "name": "terminal-test", "passphrase": "4927" }),
            )
            .unwrap();
            assert_eq!(opened, replies[2]["result"]);
        }
        // The runtime is mocked; the command dispatcher and SQLCipher files are real.
    }
}
