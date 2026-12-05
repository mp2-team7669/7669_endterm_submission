//! `safety_preferences` (schema v4, docs/tasks/app-wiring-and-memory.md Phase 4): stricter-only
//! safety settings. `preferences` is unchanged.
//!
//! Closed list of keys and value shapes:
//!   always_full_address  JSON bool
//!   warn_new_recipient   JSON bool
//!   warn_above_wei       JSON string of decimal wei ("5000000000000000")
//!   light_client         JSON bool
//!   stealth_payments     JSON bool (batch payments to contacts go to fresh ERC-5564 stealth addresses)
//!   only_contacts        JSON bool (Rust refuses payments to anyone but saved contacts and own accounts, SG-11)
//!
//! From chat (`source = "chat"`) a setting can only get STRICTER: a bool can't be set to false and a
//! saved limit can't be raised. The pipeline refuses those first with a fixed reply; this is the
//! second line, so a bug there still can't loosen anything. `settings` (a Settings screen, not built
//! yet: PLACEHOLDER(safety-settings-ui)) may do either, except turn `only_contacts` off: that takes the
//! device password (`only_contacts_off`), so a script in the window can't lift it.
use serde::Serialize;

use super::{Storage, StorageError};

pub const KEYS: [&str; 6] = [
    "always_full_address",
    "warn_above_wei",
    "warn_new_recipient",
    "light_client",
    "stealth_payments",
    "only_contacts",
];
pub const ONLY_CONTACTS: &str = "only_contacts";
const MAX_WEI_DIGITS: usize = 38;

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum SafetyInputError {
    #[error("Unknown safety setting.")]
    Key,
    #[error("That value doesn't fit this safety setting.")]
    Value,
    #[error("Unknown source.")]
    Source,
    #[error("A safety setting can only be made stricter from chat.")]
    Looser,
    #[error("Paying only saved contacts can be turned off only with the device password.")]
    NeedsPassword,
}

/// One saved setting, as the webview sees it (ms as f64). `value_json` is checked JSON.
#[derive(Debug, Serialize, specta::Type, PartialEq, Clone)]
#[serde(rename_all = "camelCase")]
pub struct SafetyPreference {
    pub key: String,
    pub value_json: String,
    pub source: String,
    pub updated_at: f64,
}

#[derive(Debug, PartialEq, Clone, Copy)]
pub enum SafetyValue {
    Bool(bool),
    Wei(u128),
}

pub fn key(s: &str) -> Result<&str, SafetyInputError> {
    KEYS.iter()
        .copied()
        .find(|k| *k == s)
        .ok_or(SafetyInputError::Key)
}

pub fn source(s: &str) -> Result<&str, SafetyInputError> {
    match s {
        "chat" | "settings" => Ok(s),
        _ => Err(SafetyInputError::Source),
    }
}

/// Checks `value_json` against the key's shape and returns it in canonical form.
pub fn value(key: &str, value_json: &str) -> Result<(SafetyValue, String), SafetyInputError> {
    let v: serde_json::Value =
        serde_json::from_str(value_json).map_err(|_| SafetyInputError::Value)?;
    match (key, v) {
        (
            "always_full_address"
            | "warn_new_recipient"
            | "light_client"
            | "stealth_payments"
            | "only_contacts",
            serde_json::Value::Bool(b),
        ) => Ok((SafetyValue::Bool(b), b.to_string())),
        ("warn_above_wei", serde_json::Value::String(s)) => {
            let ok = !s.is_empty()
                && s.len() <= MAX_WEI_DIGITS
                && s.bytes().all(|b| b.is_ascii_digit())
                && (s == "0" || !s.starts_with('0'));
            let wei: u128 = if ok {
                s.parse().map_err(|_| SafetyInputError::Value)?
            } else {
                return Err(SafetyInputError::Value);
            };
            Ok((SafetyValue::Wei(wei), format!("\"{wei}\"")))
        }
        _ => Err(SafetyInputError::Value),
    }
}

/// Whether `next` would loosen `current` (a bool turned off, a limit raised).
pub fn loosens(current: Option<SafetyValue>, next: SafetyValue) -> bool {
    match (current, next) {
        (_, SafetyValue::Bool(false)) => true,
        (Some(SafetyValue::Wei(old)), SafetyValue::Wei(new)) => new > old,
        _ => false,
    }
}

#[derive(Debug)]
pub enum SafetyError {
    Storage(StorageError),
    Input(SafetyInputError),
}

impl From<StorageError> for SafetyError {
    fn from(e: StorageError) -> Self {
        Self::Storage(e)
    }
}

impl From<SafetyInputError> for SafetyError {
    fn from(e: SafetyInputError) -> Self {
        Self::Input(e)
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn db(_: sqlx::Error) -> StorageError {
    StorageError::Database
}

type Row = (String, String, String, i64);

fn to_pref((key, value_json, source, updated): Row) -> SafetyPreference {
    SafetyPreference {
        key,
        value_json,
        source,
        updated_at: updated as f64,
    }
}

impl Storage {
    /// Every saved safety setting, by key.
    pub async fn safety_prefs_get(&self) -> Result<Vec<SafetyPreference>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<Row> = sqlx::query_as(
            "SELECT key, value_json, source, updated_at FROM safety_preferences ORDER BY key",
        )
        .fetch_all(&mut session.db)
        .await
        .map_err(db)?;
        Ok(rows.into_iter().map(to_pref).collect())
    }

    /// Saves one setting. `key`, `source` and `value_json` must already be validated (key(),
    /// source(), value()). From chat, a looser value is refused and nothing changes.
    pub async fn safety_prefs_set(
        &self,
        key: &str,
        value: SafetyValue,
        value_json: &str,
        source: &str,
    ) -> Result<SafetyPreference, SafetyError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        if key == ONLY_CONTACTS && value == SafetyValue::Bool(false) {
            return Err(SafetyInputError::NeedsPassword.into());
        }
        if source == "chat" {
            let saved: Option<(String,)> =
                sqlx::query_as("SELECT value_json FROM safety_preferences WHERE key = ?")
                    .bind(key)
                    .fetch_optional(&mut session.db)
                    .await
                    .map_err(db)?;
            // A row that no longer parses counts as nothing saved (only a stricter value can follow).
            let current = saved
                .and_then(|(j,)| self::value(key, &j).ok())
                .map(|(v, _)| v);
            if loosens(current, value) {
                return Err(SafetyInputError::Looser.into());
            }
        }
        let now = now_ms();
        sqlx::query(
            "INSERT INTO safety_preferences (key, value_json, source, updated_at) VALUES (?, ?, ?, ?) \
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, source = excluded.source, \
             updated_at = excluded.updated_at",
        )
        .bind(key)
        .bind(value_json)
        .bind(source)
        .bind(now)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(SafetyPreference {
            key: key.to_owned(),
            value_json: value_json.to_owned(),
            source: source.to_owned(),
            updated_at: now as f64,
        })
    }
}

impl Storage {
    /// Whether payments may go only to saved contacts and the user's own accounts (off unless set).
    pub async fn only_contacts(&self) -> Result<bool, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let saved: Option<(String,)> =
            sqlx::query_as("SELECT value_json FROM safety_preferences WHERE key = ?")
                .bind(ONLY_CONTACTS)
                .fetch_optional(&mut session.db)
                .await
                .map_err(db)?;
        Ok(saved.is_some_and(|(j,)| j == "true"))
    }

    /// Turns `only_contacts` off after checking the device password.
    pub async fn only_contacts_off(
        &self,
        password: zeroize::Zeroizing<String>,
    ) -> Result<SafetyPreference, StorageError> {
        self.check_password(password).await?;
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let now = now_ms();
        sqlx::query(
            "INSERT INTO safety_preferences (key, value_json, source, updated_at) VALUES (?, 'false', 'settings', ?) \
             ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, source = excluded.source, \
             updated_at = excluded.updated_at",
        )
        .bind(ONLY_CONTACTS)
        .bind(now)
        .execute(&mut session.db)
        .await
        .map_err(db)?;
        Ok(SafetyPreference {
            key: ONLY_CONTACTS.to_owned(),
            value_json: "false".into(),
            source: "settings".into(),
            updated_at: now as f64,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use zeroize::Zeroizing;

    #[test]
    fn validates_inputs() {
        assert_eq!(key("warn_above_wei"), Ok("warn_above_wei"));
        assert_eq!(key("skip_pin"), Err(SafetyInputError::Key));
        assert_eq!(source("chat"), Ok("chat"));
        assert_eq!(source("model"), Err(SafetyInputError::Source));
        assert_eq!(
            value("always_full_address", "true"),
            Ok((SafetyValue::Bool(true), "true".into()))
        );
        assert_eq!(
            value("warn_above_wei", "\"5000000000000000\""),
            Ok((
                SafetyValue::Wei(5_000_000_000_000_000),
                "\"5000000000000000\"".into()
            ))
        );
        assert_eq!(
            value("warn_above_wei", "\"0\""),
            Ok((SafetyValue::Wei(0), "\"0\"".into()))
        );
        for bad in [
            "\"-1\"", "\"1.5\"", "\"01\"", "\"\"", "5", "true", "\"1e18\"", "not json",
        ] {
            assert_eq!(
                value("warn_above_wei", bad),
                Err(SafetyInputError::Value),
                "{bad}"
            );
        }
        assert_eq!(
            value("warn_above_wei", &format!("\"{}\"", "9".repeat(39))),
            Err(SafetyInputError::Value)
        );
        assert_eq!(
            value("warn_new_recipient", "\"true\""),
            Err(SafetyInputError::Value)
        );
        assert!(loosens(None, SafetyValue::Bool(false)));
        assert!(!loosens(
            Some(SafetyValue::Bool(true)),
            SafetyValue::Bool(true)
        ));
        assert!(loosens(Some(SafetyValue::Wei(5)), SafetyValue::Wei(9)));
        assert!(!loosens(Some(SafetyValue::Wei(5)), SafetyValue::Wei(5)));
        assert!(!loosens(Some(SafetyValue::Wei(5)), SafetyValue::Wei(3)));
        assert!(!loosens(None, SafetyValue::Wei(u128::MAX)));
    }

    async fn set(
        storage: &Storage,
        k: &str,
        json: &str,
        src: &str,
    ) -> Result<SafetyPreference, SafetyError> {
        let (v, canon) = value(k, json).unwrap();
        storage.safety_prefs_set(k, v, &canon, src).await
    }

    #[test]
    fn stealth_payments_is_a_bool_setting_the_table_accepts() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();
            set(&storage, "stealth_payments", "true", "settings")
                .await
                .unwrap();
            assert!(
                storage
                    .safety_prefs_get()
                    .await
                    .unwrap()
                    .iter()
                    .any(|r| r.key == "stealth_payments" && r.value_json == "true")
            );
            assert!(value("stealth_payments", "\"true\"").is_err());
        });
    }

    #[test]
    fn only_contacts_turns_on_freely_and_off_only_with_the_device_password() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();
            assert!(!storage.only_contacts().await.unwrap());
            set(&storage, ONLY_CONTACTS, "true", "chat").await.unwrap();
            assert!(storage.only_contacts().await.unwrap());
            for src in ["chat", "settings"] {
                assert!(matches!(
                    set(&storage, ONLY_CONTACTS, "false", src).await,
                    Err(SafetyError::Input(SafetyInputError::NeedsPassword))
                ));
            }
            assert!(
                storage
                    .only_contacts_off(Zeroizing::new("not the password at all".into()))
                    .await
                    .is_err()
            );
            assert!(storage.only_contacts().await.unwrap());
            storage
                .only_contacts_off(Zeroizing::new("test-only long password".into()))
                .await
                .unwrap();
            assert!(!storage.only_contacts().await.unwrap());
        });
    }

    #[test]
    fn saves_and_refuses_looser_values_from_chat() {
        tauri::async_runtime::block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let storage = Storage::new(dir.path().join("profiles"));
            assert!(matches!(
                storage.safety_prefs_get().await,
                Err(StorageError::Locked)
            ));
            assert!(matches!(
                set(&storage, "always_full_address", "true", "chat").await,
                Err(SafetyError::Storage(StorageError::Locked))
            ));
            storage
                .create_profile(
                    "alice".into(),
                    Zeroizing::new("test-only long password".into()),
                )
                .await
                .unwrap();
            assert!(storage.safety_prefs_get().await.unwrap().is_empty());

            set(&storage, "warn_above_wei", "\"5000000000000000\"", "chat")
                .await
                .unwrap();
            set(&storage, "always_full_address", "true", "chat")
                .await
                .unwrap();
            // Raising the limit or turning a setting off from chat: refused, nothing changes
            assert!(matches!(
                set(&storage, "warn_above_wei", "\"9000000000000000\"", "chat").await,
                Err(SafetyError::Input(SafetyInputError::Looser))
            ));
            assert!(matches!(
                set(&storage, "always_full_address", "false", "chat").await,
                Err(SafetyError::Input(SafetyInputError::Looser))
            ));
            assert!(matches!(
                set(&storage, "warn_new_recipient", "false", "chat").await,
                Err(SafetyError::Input(SafetyInputError::Looser))
            ));
            let rows = storage.safety_prefs_get().await.unwrap();
            assert_eq!(
                rows.iter()
                    .map(|r| (r.key.as_str(), r.value_json.as_str(), r.source.as_str()))
                    .collect::<Vec<_>>(),
                vec![
                    ("always_full_address", "true", "chat"),
                    ("warn_above_wei", "\"5000000000000000\"", "chat")
                ]
            );
            // Lowering it is fine
            set(&storage, "warn_above_wei", "\"3000000000000000\"", "chat")
                .await
                .unwrap();
            // The Settings screen (not built yet) may loosen
            set(
                &storage,
                "warn_above_wei",
                "\"9000000000000000\"",
                "settings",
            )
            .await
            .unwrap();
            set(&storage, "always_full_address", "false", "settings")
                .await
                .unwrap();
            let rows = storage.safety_prefs_get().await.unwrap();
            assert_eq!(rows[0].value_json, "false");
            assert_eq!(
                (rows[1].value_json.as_str(), rows[1].source.as_str()),
                ("\"9000000000000000\"", "settings")
            );
        });
    }
}
