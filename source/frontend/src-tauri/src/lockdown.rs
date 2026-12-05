//! The webview behaves like a desktop app, not a browser tab (docs/tasks/pipeline-improvements.md
//! Part C). The window itself comes from tauri.conf.json, which turns off the zoom hotkeys and browser
//! extensions, and hands drag and drop to Tauri (`dragDropEnabled`): a dropped file goes to Rust
//! (`commands::documents::on_drag_drop`), so the webview never navigates to it or reads it.
//!
//! - `plugin()`: a navigation allowlist ([`is_allowed`]) for every webview, config-built ones included.
//!   It is registered first in lib.rs. Plugins have no new-window hook in this Tauri version, so
//!   `window.open` is a no-op in the webview's lockdown.ts instead.
//! - `apply()`: WebView2's own browser functions on Windows (accelerator keys, context menus, zoom,
//!   pinch, swipe navigation, password autosave, autofill, devtools). SmartScreen is left as Tauri
//!   sets it (wry turns it off with `--disable-features=…msSmartScreenProtection`).
//! - Developer escape hatch: `PAWS_ALLOW_DEVTOOLS=1`, read only in debug builds. It keeps devtools
//!   and sets `window.__PAWS_ALLOW_DEVTOOLS__` so lockdown.ts leaves the devtools keys and the context
//!   menu alone. Release builds have no devtools at all (no `devtools` feature), except a shipped test
//!   build (`PAWS_SHIP=1`, feature `ship-devtools`), which always keeps them.
//!
//! TODO(lockdown): macOS back/forward swipe and magnification (WKWebView, objc), and the Linux context
//! menu and gestures (webkit2gtk) are not set natively; lockdown.ts blocks the keys, the menu,
//! ctrl+wheel and the mouse buttons, and the allowlist stops navigation leaving the app.
//! docs/decisions-pending.md `lockdown-native`.

use tauri::plugin::{Builder, TauriPlugin};
use tauri::{Runtime, Url};

/// True in a shipped test build (`ship-devtools`), or a debug build started with
/// `PAWS_ALLOW_DEVTOOLS=1`. Always false in any other release build.
pub fn devtools_allowed() -> bool {
    // SG-12: off by default in debug builds too; a developer opts in for the session.
    cfg!(feature = "ship-devtools")
        || (cfg!(debug_assertions)
            && std::env::var_os("PAWS_ALLOW_DEVTOOLS").is_some_and(|v| v == "1"))
}

/// May the webview navigate to `url`? Only the app itself: `tauri://localhost` (macOS, Linux),
/// `http(s)://tauri.localhost` (Windows), and in a debug build the dev server's origin.
pub fn is_allowed(url: &Url, dev_url: Option<&Url>) -> bool {
    let host = url.host_str();
    match url.scheme() {
        "tauri" => host == Some("localhost"),
        "http" | "https" if host == Some("tauri.localhost") => true,
        _ => dev_url.is_some_and(|dev| dev.origin() == url.origin()),
    }
}

/// The navigation allowlist (and the devtools flag for lockdown.ts), for every webview.
pub fn plugin<R: Runtime>(dev_url: Option<Url>) -> TauriPlugin<R> {
    // The dev server counts only in a debug build.
    let dev_url = if cfg!(debug_assertions) {
        dev_url
    } else {
        None
    };
    let builder = Builder::new("lockdown").on_navigation(move |_, url| {
        let ok = is_allowed(url, dev_url.as_ref());
        if !ok {
            eprintln!(
                "[lockdown] blocked navigation to {}://{}",
                url.scheme(),
                url.host_str().unwrap_or("")
            );
        }
        ok
    });
    if devtools_allowed() {
        builder
            .js_init_script("window.__PAWS_ALLOW_DEVTOOLS__ = true;")
            .build()
    } else {
        builder.build()
    }
}

/// WebView2's browser functions off (Windows). A setting the installed WebView2 is too old for is
/// skipped and said on stderr; nothing here stops the app.
#[cfg(windows)]
pub fn apply<R: Runtime>(window: &tauri::WebviewWindow<R>) {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2Settings3, ICoreWebView2Settings4, ICoreWebView2Settings5,
        ICoreWebView2Settings6,
    };
    use windows_core::Interface;

    let devtools = devtools_allowed();
    let result = window.with_webview(move |webview| unsafe {
        let settings = match webview
            .controller()
            .CoreWebView2()
            .and_then(|core| core.Settings())
        {
            Ok(s) => s,
            Err(e) => return eprintln!("[lockdown] WebView2 settings unavailable: {e}"),
        };
        let report = |what: &str, r: windows_core::Result<()>| {
            if let Err(e) = r {
                eprintln!("[lockdown] WebView2 {what} not set: {e}");
            }
        };
        report(
            "context menus",
            settings.SetAreDefaultContextMenusEnabled(devtools),
        );
        report("devtools", settings.SetAreDevToolsEnabled(devtools));
        report("status bar", settings.SetIsStatusBarEnabled(false));
        report("zoom control", settings.SetIsZoomControlEnabled(false));
        report(
            "accelerator keys",
            settings
                .cast::<ICoreWebView2Settings3>()
                .and_then(|s| s.SetAreBrowserAcceleratorKeysEnabled(false)),
        );
        match settings.cast::<ICoreWebView2Settings4>() {
            Ok(s) => {
                report("password autosave", s.SetIsPasswordAutosaveEnabled(false));
                report("general autofill", s.SetIsGeneralAutofillEnabled(false));
            }
            Err(e) => report("autofill", Err(e)),
        }
        report(
            "pinch zoom",
            settings
                .cast::<ICoreWebView2Settings5>()
                .and_then(|s| s.SetIsPinchZoomEnabled(false)),
        );
        report(
            "swipe navigation",
            settings
                .cast::<ICoreWebView2Settings6>()
                .and_then(|s| s.SetIsSwipeNavigationEnabled(false)),
        );
    });
    if let Err(e) = result {
        eprintln!("[lockdown] WebView2 settings could not be applied: {e}");
    }
}

/// Nothing native to set outside Windows yet (TODO(lockdown) above).
#[cfg(not(windows))]
pub fn apply<R: Runtime>(_window: &tauri::WebviewWindow<R>) {}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(s: &str) -> Url {
        Url::parse(s).expect("test url")
    }

    #[test]
    fn allows_only_the_app() {
        assert!(is_allowed(&url("tauri://localhost/index.html#/chat"), None));
        assert!(is_allowed(&url("http://tauri.localhost/"), None));
        assert!(is_allowed(&url("https://tauri.localhost/#/send"), None));
        for blocked in [
            "https://example.com/",
            "http://localhost:1420/",
            "tauri://evil.com/",
            "http://tauri.localhost.evil.com/",
            "file:///etc/passwd",
            "data:text/html,hi",
            "javascript:alert(1)",
            "about:blank",
        ] {
            assert!(
                !is_allowed(&url(blocked), None),
                "{blocked} should be blocked"
            );
        }
    }

    #[test]
    fn the_dev_server_only_by_exact_origin() {
        let dev = url("http://localhost:1420");
        assert!(is_allowed(&url("http://localhost:1420/#/chat"), Some(&dev)));
        assert!(!is_allowed(&url("http://localhost:1421/"), Some(&dev)));
        assert!(!is_allowed(&url("https://localhost:1420/"), Some(&dev)));
        assert!(!is_allowed(&url("http://127.0.0.1:1420/"), Some(&dev)));
        assert!(!is_allowed(&url("https://example.com/"), Some(&dev)));
    }
}
