// @pipeline reminders
//! The reminders database key, kept in the OS credential store (macOS Keychain, Windows Credential
//! Manager, Linux Secret Service) under service `com.paws.reminders`. This is a reminder-only key: the
//! wallet database, its device password and the wallet PIN are never read, stored or derived here.
//!
//! Storage modes (file `storage-mode` in the profile directory):
//!   `encrypted`   SQLCipher with a random 256-bit key from the credential store (the default)
//!   `plaintext`   only if the user ran `init --allow-unencrypted` (no credential store available)
use zeroize::Zeroizing;

use crate::paths::Paths;

const SERVICE: &str = "com.paws.reminders";

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Mode {
    Encrypted,
    Plaintext,
}

fn entry(profile: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, &format!("db-key:{profile}"))
        .map_err(|e| format!("credential store unavailable: {e}"))
}

pub fn mode(paths: &Paths) -> Option<Mode> {
    match std::fs::read_to_string(&paths.mode).ok()?.trim() {
        "encrypted" => Some(Mode::Encrypted),
        "plaintext" => Some(Mode::Plaintext),
        _ => None,
    }
}

/// First use: create the key (or record plaintext mode when explicitly allowed).
pub fn init(paths: &Paths, profile: &str, allow_unencrypted: bool) -> Result<Mode, String> {
    if let Some(m) = mode(paths) {
        return Ok(m);
    }
    paths.ensure()?;
    if paths.db.exists() {
        return Err(
            "a reminders database exists but its storage mode is unknown; refusing to guess".into(),
        );
    }
    let created = (|| -> Result<(), String> {
        let e = entry(profile)?;
        let mut raw = Zeroizing::new([0u8; 32]);
        getrandom::fill(raw.as_mut()).map_err(|e| format!("no secure random source: {e}"))?;
        let hex = Zeroizing::new(raw.iter().map(|b| format!("{b:02x}")).collect::<String>());
        e.set_password(&hex)
            .map_err(|e| format!("cannot save the key in the credential store: {e}"))?;
        // Read it back: some stores accept a write they cannot serve later (e.g. a locked Linux keyring).
        let back = Zeroizing::new(
            e.get_password()
                .map_err(|e| format!("cannot read the key back: {e}"))?,
        );
        if *back != *hex {
            Err("the credential store returned a different key".into())
        } else {
            Ok(())
        }
    })();
    let m = match created {
        Ok(()) => Mode::Encrypted,
        Err(e) if allow_unencrypted => {
            eprintln!("warning: {e}; storing reminders WITHOUT encryption (--allow-unencrypted)");
            Mode::Plaintext
        }
        Err(e) => {
            return Err(format!(
                "{e}. Reminders were not set up. Fix the credential store, or re-run with --allow-unencrypted to accept an unencrypted reminders file."
            ));
        }
    };
    std::fs::write(
        &paths.mode,
        if m == Mode::Encrypted {
            "encrypted\n"
        } else {
            "plaintext\n"
        },
    )
    .map_err(|e| format!("cannot record the storage mode: {e}"))?;
    Ok(m)
}

/// The key for an initialised encrypted profile. A missing key is an error, never a reason to make a new
/// one: that would silently orphan the existing reminders.
pub fn load(profile: &str) -> Result<Zeroizing<String>, String> {
    let e = entry(profile)?;
    match e.get_password() {
        Ok(k) if k.len() == 64 && k.chars().all(|c| c.is_ascii_hexdigit()) => Ok(Zeroizing::new(k)),
        Ok(_) => Err("the reminders key in the credential store is malformed".into()),
        Err(keyring::Error::NoEntry) => Err("the reminders key is missing from the credential store; the reminders file cannot be opened".into()),
        Err(err) => Err(format!("cannot read the reminders key: {err}")),
    }
}

/// `remind reset`-style cleanup for tests and uninstall: removes the key (the caller removes the files).
pub fn forget(profile: &str) -> Result<(), String> {
    match entry(profile)?.delete_credential() {
        Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
        Err(e) => Err(format!("cannot delete the reminders key: {e}")),
    }
}
