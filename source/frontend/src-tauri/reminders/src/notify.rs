// @pipeline reminders
//! OS notifications without a Tauri window, behind one trait so the scheduler never touches an OS API.
//!
//! What "success" means here: the notification was **handed to the OS**. No platform lets an unbundled
//! background process confirm the user saw it, and none of these adapters claim it.
//!   Linux    freedesktop Notifications over the session D-Bus (notify-rust/zbus). Needs a running
//!            notification daemon; `status` reports it.
//!   Windows  toast notification (notify-rust/WinRT) under PowerShell's AppUserModelID, because PAWS has
//!            no registered AUMID yet (no installer). Limitation: shown as coming from Windows PowerShell.
//!   macOS    notify-rust (mac-notification-sys, NSUserNotification); if that fails, `osascript`
//!            `display notification` with the text passed as **arguments** (never spliced into the
//!            script). Limitation: without a signed app bundle, macOS attributes the notification to
//!            another app (e.g. Script Editor) and may require allowing it in System Settings.
//! Proper per-OS native notifications (signed bundle / registered AUMID) are part of the completion
//! criteria and need PAWS packaging first (docs/reminders/README.md, "Known limitations").
use serde::Serialize;

pub const TITLE: &str = "PAWS reminder";

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub struct NotifyStatus {
    pub adapter: &'static str,
    /// available | unavailable | unknown
    pub availability: &'static str,
    pub detail: String,
}

pub trait Notifier {
    fn name(&self) -> &'static str;
    fn show(&self, body: &str) -> Result<(), String>;
    fn status(&self) -> NotifyStatus;
}

pub struct SystemNotifier;

impl Notifier for SystemNotifier {
    fn name(&self) -> &'static str {
        if cfg!(target_os = "macos") {
            "macos"
        } else if cfg!(target_os = "windows") {
            "windows-toast"
        } else {
            "freedesktop-dbus"
        }
    }

    fn show(&self, body: &str) -> Result<(), String> {
        let shown = notify_rust::Notification::new()
            .summary(TITLE)
            .body(body)
            .appname("PAWS")
            .show();
        match shown {
            Ok(_) => Ok(()),
            #[cfg(target_os = "macos")]
            Err(e) => {
                macos_osascript(body).map_err(|f| format!("notify-rust: {e}; osascript: {f}"))
            }
            #[cfg(not(target_os = "macos"))]
            Err(e) => Err(format!("{e}").chars().take(200).collect()),
        }
    }

    fn status(&self) -> NotifyStatus {
        #[cfg(all(unix, not(target_os = "macos")))]
        {
            match notify_rust::get_server_information() {
                Ok(info) => NotifyStatus {
                    adapter: self.name(),
                    availability: "available",
                    detail: format!("notification daemon: {} {}", info.name, info.version),
                },
                Err(e) => NotifyStatus {
                    adapter: self.name(),
                    availability: "unavailable",
                    detail: format!(
                        "no freedesktop notification daemon on the session bus ({e}); reminders are logged and kept for retry"
                    ),
                },
            }
        }
        #[cfg(target_os = "macos")]
        {
            NotifyStatus {
                adapter: self.name(),
                availability: "unknown",
                detail: "macOS decides; an unbundled process cannot read its notification permission. Run `remind notifications test` and check System Settings > Notifications (Script Editor / Terminal) if nothing appears".into(),
            }
        }
        #[cfg(target_os = "windows")]
        {
            NotifyStatus {
                adapter: self.name(),
                availability: "unknown",
                detail: "toasts are sent under Windows PowerShell's app id (PAWS has no registered AppUserModelID yet); Focus Assist or notification settings may hide them".into(),
            }
        }
    }
}

/// `osascript` with a fixed script; title and body are argv items, so reminder text can never become code.
#[cfg(target_os = "macos")]
fn macos_osascript(body: &str) -> Result<(), String> {
    let out = std::process::Command::new("/usr/bin/osascript")
        .args([
            "-e",
            "on run argv",
            "-e",
            "display notification (item 2 of argv) with title (item 1 of argv)",
            "-e",
            "end run",
            TITLE,
            body,
        ])
        .output()
        .map_err(|e| format!("cannot run osascript: {e}"))?;
    if out.status.success() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr)
            .chars()
            .filter(|c| !c.is_control())
            .take(200)
            .collect())
    }
}

/// Test double: records what would have been shown, or fails on demand.
#[cfg(test)]
pub struct FakeNotifier {
    pub shown: std::cell::RefCell<Vec<String>>,
    pub fail: bool,
}

#[cfg(test)]
impl Notifier for FakeNotifier {
    fn name(&self) -> &'static str {
        "fake"
    }
    fn show(&self, body: &str) -> Result<(), String> {
        if self.fail {
            return Err("no notification service".into());
        }
        self.shown.borrow_mut().push(body.to_string());
        Ok(())
    }
    fn status(&self) -> NotifyStatus {
        NotifyStatus {
            adapter: "fake",
            availability: "available",
            detail: String::new(),
        }
    }
}
