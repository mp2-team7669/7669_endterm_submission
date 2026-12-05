//! The helper's sandbox (spec §3.2), applied as its first act and proven before the PDF is read. Every OS has a real
//! implementation; none returns `Ok` without restricting the process:
//! - Linux (`linux.rs`): rlimits, no-new-privs, parent-death signal, Landlock (read-only resources), seccomp
//!   allowlist (no sockets, no fork/exec, threads only, `clone3` → ENOSYS, `open` denied unless Landlock enforces).
//! - macOS (`macos.rs`): App Sandbox from the helper's own entitlements (only `app-sandbox`), checked here, plus
//!   rlimits including no child processes.
//! - Windows (`windows.rs`): the launcher's AppContainer (no capabilities) and Job Object, checked here, plus the
//!   no-child-process mitigation.
//!
//! `self_check()` then proves it from the inside: the network and files outside the resources are unreachable, and
//! (Linux) seccomp is on. A helper that can't prove it is sandboxed exits with `doc.sandbox_unavailable`.

use std::path::Path;

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
use linux as os;
#[cfg(target_os = "macos")]
mod macos;
#[cfg(target_os = "macos")]
use macos as os;
#[cfg(windows)]
mod windows;
#[cfg(windows)]
use windows as os;

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
compile_error!("paws-docreader has a sandbox for Linux, macOS and Windows only");

#[derive(Debug, PartialEq, Eq)]
pub enum SandboxError {
    /// Setting a restriction failed.
    Apply(&'static str),
    /// A check after applying it found the process unrestricted.
    NotRestricted(&'static str),
}

pub fn enter_sandbox(resources: &Path) -> Result<(), SandboxError> {
    os::enter(resources)
}

pub fn self_check(resources: &Path) -> Result<(), SandboxError> {
    os::check(resources)?;
    if !network_denied() {
        return Err(SandboxError::NotRestricted("network"));
    }
    Ok(())
}

/// A TCP connect must fail with a permission error (seccomp `EPERM`, App Sandbox, AppContainer `WSAEACCES`), not a
/// refused or unreachable host, which an unsandboxed process can get too.
fn network_denied() -> bool {
    let addr = std::net::SocketAddr::from(([1, 1, 1, 1], 443));
    match std::net::TcpStream::connect_timeout(&addr, std::time::Duration::from_secs(2)) {
        Ok(_) => false,
        Err(e) => e.kind() == std::io::ErrorKind::PermissionDenied,
    }
}

/// What a test build tries after the sandbox is on (feature `test-hooks`): each `true` means it was blocked.
#[cfg(feature = "test-hooks")]
pub fn probe(resources: &Path) -> String {
    let file_blocked = outside_blocked();
    let resource_readable = std::fs::read_dir(resources).is_ok();
    let exe = if cfg!(windows) {
        r"C:\Windows\System32\cmd.exe"
    } else {
        "/bin/sh"
    };
    let exec_blocked = std::process::Command::new(exe)
        .arg(if cfg!(windows) { "/c" } else { "-c" })
        .arg("exit 0")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
        .is_err();
    let thread_ok = std::thread::spawn(|| 2 + 2).join().is_ok_and(|v| v == 4);
    format!(
        r#"{{"file":{file_blocked},"net":{},"exec":{exec_blocked},"threads":{thread_ok},"resources":{resource_readable}}}"#,
        network_denied()
    )
}

/// Something private outside the resources: system files a sandbox may legitimately read (`C:\Windows`, `/etc` on
/// macOS) don't prove anything.
#[cfg(feature = "test-hooks")]
fn outside_blocked() -> bool {
    if cfg!(windows) {
        std::fs::read_dir(r"C:\Users").is_err()
    } else if cfg!(target_os = "macos") {
        std::env::home_dir().is_none_or(|h| std::fs::read_dir(h).is_err())
    } else {
        std::fs::File::open("/etc/passwd").is_err()
    }
}
