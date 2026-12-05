//! A short Privacy Pools session: after a PIN, the wallet's pool identity stays in this process for
//! five minutes so status checks, scans and reviews don't each ask again. Signing never uses it:
//! every approve command opens the secret with its own PIN. The identity is dropped (and zeroized)
//! on expiry, and it is used only while local data is unlocked, like the bridge's held PIN.
// @pipeline sign
use std::collections::HashMap;
use std::sync::{Arc, LazyLock, Mutex};

use zeroize::Zeroizing;

use crate::error::AppError;
use crate::scheduler::now_ms;
use crate::secrets;
use crate::signing::pool_identity::PoolIdentity;
use crate::storage::{Storage, StorageError};
use crate::wallet::store;

use super::refuse;

const TTL_MS: i64 = 5 * 60_000;

/// The exact message the app matches to ask for the PIN.
pub(crate) const LOCKED: &str = "Privacy Pools is locked. Enter your PIN to continue.";

/// Wallet name → (expiry in ms, identity).
type Sessions = HashMap<String, (i64, Arc<PoolIdentity>)>;

static SESSIONS: LazyLock<Mutex<Sessions>> = LazyLock::new(Mutex::default);

fn remember(wallet: &str, identity: PoolIdentity) -> Result<Arc<PoolIdentity>, AppError> {
    let identity = Arc::new(identity);
    SESSIONS.lock().map_err(refuse)?.insert(
        wallet.to_owned(),
        (now_ms() + TTL_MS, Arc::clone(&identity)),
    );
    Ok(identity)
}

fn cached(wallet: &str) -> Result<Option<Arc<PoolIdentity>>, AppError> {
    let mut sessions = SESSIONS.lock().map_err(refuse)?;
    let now = now_ms();
    sessions.retain(|_, (expires, _)| *expires > now);
    Ok(sessions
        .get(wallet)
        .map(|(_, identity)| Arc::clone(identity)))
}

/// Starts the session from the PIN alone: Argon2id and key derivation, no network.
pub(crate) async fn unlock(
    storage: &Storage,
    wallet: String,
    pin: Zeroizing<String>,
) -> Result<serde_json::Value, AppError> {
    let identity = identity(storage, wallet.clone(), Some(pin)).await?;
    Ok(serde_json::json!({
        "owner": identity.owner(),
        "expiresAtMs": expires_at(&wallet)?,
    }))
}

/// When this wallet's session ends, or None when there is none.
pub(crate) fn expires_at(wallet: &str) -> Result<Option<i64>, AppError> {
    let mut sessions = SESSIONS.lock().map_err(refuse)?;
    let now = now_ms();
    sessions.retain(|_, (expires, _)| *expires > now);
    Ok(sessions.get(wallet).map(|(expires, _)| *expires))
}

pub(crate) fn forget(wallet: &str) -> Result<(), AppError> {
    SESSIONS.lock().map_err(refuse)?.remove(wallet);
    Ok(())
}

/// The wallet's pool identity: from the PIN when one is given (which starts a session), else from
/// a live session. Local data must be unlocked either way.
pub(crate) async fn identity(
    storage: &Storage,
    wallet: String,
    pin: Option<Zeroizing<String>>,
) -> Result<Arc<PoolIdentity>, AppError> {
    let name = wallet.clone();
    let opened = storage
        .wallet_files(false, move |dir, profile, _| {
            let profile = profile.ok_or(StorageError::Locked)?;
            let Some(pin) = pin else {
                return Ok(None);
            };
            let file = store::key_file(dir, &name).map_err(refuse)?;
            let secret = secrets::open(&file, profile, &pin).map_err(refuse)?;
            PoolIdentity::derive(&secret).map(Some).map_err(refuse)
        })
        .await?;
    match opened {
        Some(identity) => remember(&wallet, identity),
        None => cached(&wallet)?.ok_or_else(|| refuse(LOCKED)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secrets::Secret;
    use crate::signing::sign;

    fn test_identity() -> PoolIdentity {
        // anvil's public test phrase
        let phrase =
            sign::parse_phrase("test test test test test test test test test test test junk")
                .unwrap();
        PoolIdentity::derive(&Secret::Mnemonic(phrase)).unwrap()
    }

    #[test]
    fn expired_sessions_are_dropped() {
        let wallet = "session-test-expired";
        let identity = test_identity();
        SESSIONS
            .lock()
            .unwrap()
            .insert(wallet.to_owned(), (now_ms() - 1, Arc::new(identity)));
        assert!(cached(wallet).unwrap().is_none());
        assert!(expires_at(wallet).unwrap().is_none());
    }

    #[test]
    fn a_live_session_is_returned_until_forgotten() {
        let wallet = "session-test-live";
        remember(wallet, test_identity()).unwrap();
        assert!(cached(wallet).unwrap().is_some());
        assert!(expires_at(wallet).unwrap().unwrap() > now_ms());
        forget(wallet).unwrap();
        assert!(cached(wallet).unwrap().is_none());
    }
}
