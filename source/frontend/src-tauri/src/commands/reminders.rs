//! Desktop bridge to the isolated `paws-reminders` helper. The helper owns reminder storage,
//! scheduling and OS notifications; this app only sends already-parsed text over JSON stdin.
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use serde::{Deserialize, Serialize};

use crate::error::AppError;

const PROFILE: &str = "default";

#[derive(Debug, Deserialize, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReminderView {
    id: String,
    title: String,
    status: String,
    rrule: Option<String>,
    start_local: String,
    timezone: String,
    // JavaScript dates use a number; millisecond Unix times are within its exact-integer range.
    next_due_ms: f64,
    missed_policy: String,
}

#[derive(Debug, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub struct ReminderCreateView {
    reminder: ReminderView,
    /// True only when the helper's login-time service is active now.
    background_delivery: bool,
}

#[derive(Deserialize)]
struct HelperReply<T> {
    ok: bool,
    result: Option<T>,
    error: Option<String>,
}

fn err(message: impl Into<String>) -> AppError {
    AppError::Internal(message.into())
}

fn helper_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "paws-reminders.exe"
    } else {
        "paws-reminders"
    }
}

fn executable(path: PathBuf) -> Option<PathBuf> {
    path.is_file().then_some(path)
}

/// The release bundle puts the helper next to the PAWS executable. Development uses the local
/// helper; an explicit absolute path is supported for portable/test installs without putting
/// untrusted text in argv.
fn helper_path() -> Result<PathBuf, AppError> {
    if let Some(path) = std::env::var_os("PAWS_REMINDERS_BIN").map(PathBuf::from) {
        if path.is_absolute() {
            if let Some(path) = executable(path) {
                return Ok(path);
            }
        }
        return Err(err("The configured PAWS reminder helper is unavailable."));
    }
    let name = helper_name();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            if let Some(path) = executable(parent.join(name)) {
                return Ok(path);
            }
        }
    }
    let local = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("reminders")
        .join("target")
        .join("release")
        .join(name);
    if let Some(path) = executable(local) {
        return Ok(path);
    }
    let local = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("reminders")
        .join("target")
        .join("debug")
        .join(name);
    if let Some(path) = executable(local) {
        return Ok(path);
    }
    Err(err(
        "Personal reminders are not installed in this PAWS build.",
    ))
}

fn run_helper<T: for<'a> Deserialize<'a>>(
    helper: &Path,
    args: &[&str],
    input: Option<&serde_json::Value>,
) -> Result<T, AppError> {
    let mut cmd = Command::new(helper);
    cmd.args(args)
        .stdin(if input.is_some() {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd
        .spawn()
        .map_err(|_| err("The PAWS reminder service could not be started."))?;
    if let Some(input) = input {
        let json = serde_json::to_string(input)
            .map_err(|_| err("The reminder request could not be prepared."))?;
        let mut stdin = child
            .stdin
            .take()
            .ok_or_else(|| err("The PAWS reminder service is unavailable."))?;
        stdin
            .write_all(json.as_bytes())
            .map_err(|_| err("The reminder request could not be sent."))?;
        stdin
            .write_all(b"\n")
            .map_err(|_| err("The reminder request could not be sent."))?;
        // `exec` reads JSON Lines until EOF; close the pipe before waiting for its response.
        drop(stdin);
    }
    let output = child
        .wait_with_output()
        .map_err(|_| err("The PAWS reminder service did not respond."))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let line = stdout
        .lines()
        .next()
        .ok_or_else(|| err("The PAWS reminder service gave no response."))?;
    let reply: HelperReply<T> = serde_json::from_str(line)
        .map_err(|_| err("The PAWS reminder service returned an invalid response."))?;
    if reply.ok {
        reply
            .result
            .ok_or_else(|| err("The PAWS reminder service returned no result."))
    } else {
        let _ = reply.error;
        Err(err(
            "The PAWS reminder service could not save that reminder.",
        ))
    }
}

fn service_installed(status: &serde_json::Value) -> bool {
    status.get("installed").and_then(serde_json::Value::as_bool) == Some(true)
}

fn service_running(status: &serde_json::Value) -> bool {
    status.get("running").and_then(serde_json::Value::as_bool) == Some(true)
        || status.get("loaded").and_then(serde_json::Value::as_bool) == Some(true)
        || status.get("active").and_then(serde_json::Value::as_str) == Some("active")
        || (service_installed(status)
            && status.get("status").and_then(serde_json::Value::as_str) == Some("Running"))
}

/// Saves one text-only reminder and enables the helper's per-user service if needed. A failure to
/// install that service never rolls back an already-saved reminder; the caller can state that it
/// won't notify after PAWS closes.
#[tauri::command]
#[specta::specta]
pub async fn reminder_create(
    title: String,
    start_local: String,
    timezone: String,
    rrule: Option<String>,
) -> Result<ReminderCreateView, AppError> {
    let helper = helper_path()?;
    let request = serde_json::json!({
        "id": 1,
        "op": "create",
        "title": title,
        "startLocal": start_local,
        "timezone": timezone,
        "rrule": rrule,
    });
    let reminder =
        run_helper::<ReminderView>(&helper, &["--profile", PROFILE, "exec"], Some(&request))?;
    let status = run_helper::<serde_json::Value>(
        &helper,
        &["--profile", PROFILE, "service", "status"],
        None,
    )
    .ok();
    if !status.as_ref().is_some_and(service_running) {
        let action = if status.as_ref().is_some_and(service_installed) {
            "start"
        } else {
            "install"
        };
        let _ = run_helper::<serde_json::Value>(
            &helper,
            &["--profile", PROFILE, "service", action],
            None,
        );
    }
    let status = run_helper::<serde_json::Value>(
        &helper,
        &["--profile", PROFILE, "service", "status"],
        None,
    )
    .ok();
    Ok(ReminderCreateView {
        reminder,
        background_delivery: status.as_ref().is_some_and(service_running),
    })
}
