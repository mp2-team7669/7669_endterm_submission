//! macOS (spec §3.2): App Sandbox comes from the helper's own code signature, whose entitlements hold only
//! `com.apple.security.app-sandbox` (`docreader/docreader.entitlements`; ad-hoc signed in dev and CI, the team
//! identity in release). The OS applies it at exec, before any of our code runs. Here we refuse to go on unless it is
//! on, and add rlimits: no child processes (App Sandbox would allow them, sandboxed), no files written, a CPU cap.

use std::{os::unix::ffi::OsStrExt, path::Path};

use super::SandboxError;

/// Set by the system in a sandboxed process (it can't come from our parent: the launcher clears the environment).
const CONTAINER_VAR: &str = "APP_SANDBOX_CONTAINER_ID";

pub fn enter(_resources: &Path) -> Result<(), SandboxError> {
    if std::env::var_os(CONTAINER_VAR).is_none() {
        return Err(SandboxError::NotRestricted("app_sandbox"));
    }
    let set = |res, v: libc::rlim_t, what| {
        let lim = libc::rlimit {
            rlim_cur: v,
            rlim_max: v,
        };
        // SAFETY: valid rlimit struct.
        if unsafe { libc::setrlimit(res, &lim) } == 0 {
            Ok(())
        } else {
            Err(SandboxError::Apply(what))
        }
    };
    // On macOS RLIMIT_NPROC counts processes, not threads: 0 means no fork / posix_spawn.
    set(libc::RLIMIT_NPROC, 0, "rlimit_nproc")?;
    // Above the launcher's 30 s wall clock (HELPER_TIMEOUT), so the wall clock is what stops a slow document.
    set(libc::RLIMIT_CPU, 40, "rlimit_cpu")?;
    set(libc::RLIMIT_FSIZE, 0, "rlimit_fsize")?;
    set(libc::RLIMIT_CORE, 0, "rlimit_core")
}

/// The sandbox marker is set and the user's real home directory (outside the container) can't be listed.
pub fn check(_resources: &Path) -> Result<(), SandboxError> {
    if std::env::var_os(CONTAINER_VAR).is_none() {
        return Err(SandboxError::NotRestricted("app_sandbox"));
    }
    // SAFETY: getpwuid returns a pointer into static storage or null; read pw_dir only when non-null.
    let home = unsafe {
        let pw = libc::getpwuid(libc::getuid());
        if pw.is_null() || (*pw).pw_dir.is_null() {
            return Err(SandboxError::NotRestricted("home_unknown"));
        }
        std::ffi::CStr::from_ptr((*pw).pw_dir).to_owned()
    };
    let home = std::path::PathBuf::from(std::ffi::OsStr::from_bytes(home.as_bytes()));
    if std::fs::read_dir(home.join("Documents")).is_ok() || std::fs::read_dir(&home).is_ok() {
        return Err(SandboxError::NotRestricted("files"));
    }
    Ok(())
}
