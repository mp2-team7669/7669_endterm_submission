//! `api_keys` (schema v20, v21): the user's own keys from Settings (NEAR AI, OpenRouter, a web search key), kept inside the
//! encrypted profile so they survive a restart. Only Rust reads them back, to push them to the sidecar
//! (`commands::backend`); no command returns a key to the webview.
use serde_json::Value;
use zeroize::Zeroizing;

use super::{Storage, StorageError};

/// Stored kind → the sidecar method that takes it.
pub const KINDS: [(&str, &str); 3] = [
    ("nearai", "llm.setNearKey"),
    ("openrouter", "llm.setOpenRouterKey"),
    ("websearch", "web.setSearchKey"),
];

/// The services the one web search key can be for (backend/src/web/search.ts `KEYED_PROVIDERS`).
pub const SEARCH_PROVIDERS: [&str; 3] = ["tavily", "exa", "firecrawl"];

/// The longest key accepted from Settings.
pub const MAX_KEY: usize = 512;

/// The kind a sidecar setter method stores, if it is one.
pub fn kind_of(method: &str) -> Option<&'static str> {
    KINDS.iter().find(|(_, m)| *m == method).map(|(k, _)| *k)
}

/// What to store for a setter's params ("" deletes): the trimmed key, or for the web search key `<service>:<key>`.
/// Refuses an over-long key or an unknown search service. Neither error string carries the key.
pub fn stored_value(kind: &str, params: &Value) -> Result<Zeroizing<String>, &'static str> {
    let key = Zeroizing::new(
        params
            .get("key")
            .and_then(Value::as_str)
            .unwrap_or("")
            .trim()
            .to_string(),
    );
    if key.len() > MAX_KEY {
        return Err("That key is too long.");
    }
    if kind != "websearch" || key.is_empty() {
        return Ok(key);
    }
    match params.get("provider").and_then(Value::as_str) {
        Some(p) if SEARCH_PROVIDERS.contains(&p) => {
            Ok(Zeroizing::new(format!("{p}:{}", key.as_str())))
        }
        _ => Err("Unknown web search service."),
    }
}

/// The setter's params for a stored value ("" clears): `{ key }`, or `{ provider, key }` for the web search key.
pub fn setter_params(kind: &str, value: &str) -> Value {
    match (kind, value.split_once(':')) {
        ("websearch", Some((provider, key))) => {
            serde_json::json!({ "provider": provider, "key": key })
        }
        ("websearch", None) => serde_json::json!({ "key": "" }),
        _ => serde_json::json!({ "key": value }),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl Storage {
    /// Saves `key` for `kind`, or deletes it when `key` is empty. `kind` comes from `KINDS`.
    pub async fn api_key_set(&self, kind: &str, key: &str) -> Result<(), StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let query = if key.is_empty() {
            sqlx::query("DELETE FROM api_keys WHERE kind = ?").bind(kind)
        } else {
            sqlx::query(
                "INSERT INTO api_keys (kind, value, updated_at) VALUES (?, ?, ?) \
                 ON CONFLICT(kind) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
            )
            .bind(kind)
            .bind(key)
            .bind(now_ms())
        };
        query
            .execute(&mut session.db)
            .await
            .map_err(|_| StorageError::Database)?;
        Ok(())
    }

    /// Every saved key as (kind, key).
    pub async fn api_keys(&self) -> Result<Vec<(String, Zeroizing<String>)>, StorageError> {
        let mut guard = self.session.lock().await;
        let session = guard.as_mut().ok_or(StorageError::Locked)?;
        let rows: Vec<(String, String)> = sqlx::query_as("SELECT kind, value FROM api_keys")
            .fetch_all(&mut session.db)
            .await
            .map_err(|_| StorageError::Database)?;
        Ok(rows
            .into_iter()
            .map(|(kind, value)| (kind, Zeroizing::new(value)))
            .collect())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn web_search_key_is_stored_with_its_service_and_given_back_split() {
        let p = serde_json::json!({ "provider": "tavily", "key": " tvly-test " });
        let v = stored_value("websearch", &p).unwrap();
        assert_eq!(v.as_str(), "tavily:tvly-test");
        assert_eq!(
            setter_params("websearch", &v),
            serde_json::json!({ "provider": "tavily", "key": "tvly-test" })
        );
        assert_eq!(
            setter_params("websearch", ""),
            serde_json::json!({ "key": "" })
        );
        assert_eq!(
            stored_value("websearch", &serde_json::json!({ "key": "" }))
                .unwrap()
                .as_str(),
            ""
        );
        assert!(
            stored_value(
                "websearch",
                &serde_json::json!({ "provider": "google", "key": "k" })
            )
            .is_err()
        );
        assert!(stored_value("websearch", &serde_json::json!({ "key": "k" })).is_err());
        assert!(
            stored_value(
                "nearai",
                &serde_json::json!({ "key": "k".repeat(MAX_KEY + 1) })
            )
            .is_err()
        );
        assert_eq!(
            setter_params("nearai", "sk-x"),
            serde_json::json!({ "key": "sk-x" })
        );
    }
}
