use serde::Serialize;

/// Error returned by every command. Serialises to `{ kind, message }` in TypeScript.
/// Never put secrets (mnemonics, keys, passphrases) in the message.
#[derive(Debug, thiserror::Error, Serialize, specta::Type)]
#[serde(tag = "kind", content = "message", rename_all = "camelCase")]
pub enum AppError {
    #[error("{0}")]
    Backend(String),
    #[error("{0}")]
    Internal(String),
}

impl From<crate::storage::StorageError> for AppError {
    fn from(error: crate::storage::StorageError) -> Self {
        // Storage errors contain fixed user-facing messages, never SQL, paths or keys.
        Self::Internal(error.to_string())
    }
}
