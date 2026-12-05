// @pipeline reminders
//! Where a profile's reminder files live. Paths are built only from the OS data directory and fixed
//! names plus a validated profile name; nothing from reminder text or a model ever becomes a path.
//!   macOS   ~/Library/Application Support/com.paws.frontend/reminders/<profile>/
//!   Windows %APPDATA%\com.paws.frontend\reminders\<profile>\
//!   Linux   $XDG_DATA_HOME (or ~/.local/share)/com.paws.frontend/reminders/<profile>/
//! `PAWS_REMINDERS_DIR` replaces the base directory (tests, portable setups).
use std::path::PathBuf;

pub struct Paths {
    pub dir: PathBuf,
    pub db: PathBuf,
    pub log: PathBuf,
    pub lock: PathBuf,
    pub mode: PathBuf,
}

impl Paths {
    pub fn for_profile(profile: &str) -> Result<Self, String> {
        let profile = crate::model::validate_profile(profile)?;
        let base = match std::env::var_os("PAWS_REMINDERS_DIR") {
            Some(d) if !d.is_empty() => PathBuf::from(d),
            _ => dirs::data_dir()
                .ok_or("no data directory for this user")?
                .join("com.paws.frontend")
                .join("reminders"),
        };
        let dir = base.join(&profile);
        Ok(Self {
            db: dir.join("reminders.db"),
            log: dir.join("daemon.log"),
            lock: dir.join("daemon.lock"),
            mode: dir.join("storage-mode"),
            dir,
        })
    }

    /// Creates the directory, owner-only on Unix.
    pub fn ensure(&self) -> Result<(), String> {
        std::fs::create_dir_all(&self.dir)
            .map_err(|e| format!("cannot create {}: {e}", self.dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| format!("cannot restrict {}: {e}", self.dir.display()))?;
        }
        Ok(())
    }
}
