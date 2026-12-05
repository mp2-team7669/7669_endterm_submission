//! Native (OS) notification delivery behind one small trait, so the manager never depends on an
//! operating system.
//! - macOS, Windows, Android & iOS: official Tauri plugin (Notification Center / Windows toast /
//!   Android channel "default", POST_NOTIFICATIONS asked at runtime on API 33+).
//! - Linux & BSD: direct freedesktop D-Bus via `notify-rust`, so D-Bus errors are never
//!   swallowed, an invalid dev icon is never sent, and bounded handles stay open for GNOME Shell.
//!
//! The OS decides whether and how a notification is shown. Successful `show` means "handed to
//! the OS", never "the user saw it".
use serde::Serialize;
use std::collections::VecDeque;
#[cfg(all(
    unix,
    not(any(target_os = "macos", target_os = "android", target_os = "ios"))
))]
use std::sync::Mutex;
use tauri::AppHandle;
#[cfg(all(
    unix,
    not(any(target_os = "macos", target_os = "android", target_os = "ios"))
))]
use tauri::Manager;
#[cfg(not(all(
    unix,
    not(any(target_os = "macos", target_os = "android", target_os = "ios"))
)))]
use tauri_plugin_notification::{NotificationExt, PermissionState};

#[cfg_attr(
    not(all(
        unix,
        not(any(target_os = "macos", target_os = "android", target_os = "ios"))
    )),
    allow(dead_code)
)]
const MAX_LINUX_HANDLES: usize = 25;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, specta::Type)]
#[serde(rename_all = "camelCase")]
pub enum NativePermission {
    Granted,
    Denied,
    /// Not decided yet; PAWS asks through the plugin before the first delivery.
    Prompt,
    /// The platform reported an error (e.g. no notification service on a Linux desktop).
    Unavailable,
}

pub trait NativeNotifier: Send + Sync {
    fn permission(&self) -> NativePermission;
    fn request_permission(&self) -> NativePermission;
    /// Hands one notification to the OS. Err only when it could not even be handed over.
    fn show(&self, title: &str, body: &str) -> Result<(), String>;
}

#[cfg(not(all(
    unix,
    not(any(target_os = "macos", target_os = "android", target_os = "ios"))
)))]
fn map(state: tauri_plugin_notification::Result<PermissionState>) -> NativePermission {
    match state {
        Ok(PermissionState::Granted) => NativePermission::Granted,
        Ok(PermissionState::Denied) => NativePermission::Denied,
        Ok(PermissionState::Prompt | PermissionState::PromptWithRationale) => {
            NativePermission::Prompt
        }
        Err(_) => NativePermission::Unavailable,
    }
}

#[cfg_attr(
    not(all(
        unix,
        not(any(target_os = "macos", target_os = "android", target_os = "ios"))
    )),
    allow(dead_code)
)]
fn push_bounded<T>(buf: &mut VecDeque<T>, item: T, cap: usize) {
    while buf.len() >= cap {
        buf.pop_front();
    }
    buf.push_back(item);
}

#[cfg(all(
    unix,
    not(any(target_os = "macos", target_os = "android", target_os = "ios"))
))]
fn resolve_linux_icon(app: &AppHandle) -> Option<String> {
    let dir = app.path().resource_dir().ok()?;
    for rel in ["icons/128x128.png", "icons/32x32.png"] {
        let p = dir.join(rel);
        if p.is_file() {
            return Some(p.to_string_lossy().into_owned());
        }
    }
    None
}

/// Real OS delivery: Tauri plugin on macOS/Windows/mobile; direct D-Bus on Linux/BSD.
pub struct TauriNotifier {
    pub app: AppHandle,
    #[cfg(all(
        unix,
        not(any(target_os = "macos", target_os = "android", target_os = "ios"))
    ))]
    linux_handles: Mutex<VecDeque<notify_rust::NotificationHandle>>,
}

impl TauriNotifier {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            #[cfg(all(
                unix,
                not(any(target_os = "macos", target_os = "android", target_os = "ios"))
            ))]
            linux_handles: Mutex::new(VecDeque::with_capacity(MAX_LINUX_HANDLES)),
        }
    }
}

#[cfg(not(all(
    unix,
    not(any(target_os = "macos", target_os = "android", target_os = "ios"))
)))]
impl NativeNotifier for TauriNotifier {
    fn permission(&self) -> NativePermission {
        map(self.app.notification().permission_state())
    }

    fn request_permission(&self) -> NativePermission {
        map(self.app.notification().request_permission())
    }

    fn show(&self, title: &str, body: &str) -> Result<(), String> {
        self.app
            .notification()
            .builder()
            .title(title)
            .body(body)
            .show()
            .map_err(|e| e.to_string().chars().take(200).collect())
    }
}

#[cfg(all(
    unix,
    not(any(target_os = "macos", target_os = "android", target_os = "ios"))
))]
impl NativeNotifier for TauriNotifier {
    fn permission(&self) -> NativePermission {
        match notify_rust::get_server_information() {
            Ok(_) => NativePermission::Granted,
            Err(_) => NativePermission::Unavailable,
        }
    }

    fn request_permission(&self) -> NativePermission {
        self.permission()
    }

    fn show(&self, title: &str, body: &str) -> Result<(), String> {
        let mut n = notify_rust::Notification::new();
        n.appname("PAWS").summary(title).body(body);
        if let Some(icon) = resolve_linux_icon(&self.app) {
            n.icon(&icon);
        }
        let handle = n
            .show()
            .map_err(|e| e.to_string().chars().take(200).collect::<String>())?;
        let mut guard = self.linux_handles.lock().unwrap_or_else(|e| e.into_inner());
        push_bounded(&mut guard, handle, MAX_LINUX_HANDLES);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bounded_handle_ring_caps_oldest_entries() {
        let mut ring = VecDeque::new();
        for i in 0..(MAX_LINUX_HANDLES + 5) {
            push_bounded(&mut ring, i, MAX_LINUX_HANDLES);
        }
        assert_eq!(ring.len(), MAX_LINUX_HANDLES);
        assert_eq!(ring.front(), Some(&5));
        assert_eq!(ring.back(), Some(&(MAX_LINUX_HANDLES + 4)));
    }
}
