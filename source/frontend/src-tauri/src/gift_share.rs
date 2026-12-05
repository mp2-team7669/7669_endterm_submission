// @pipeline sign
//! The only code that puts a gift link on the clipboard or shows a gift code (commands/gift.rs `Share`).
//!
//! The link is written from Rust, marked the way password managers mark secrets so clipboard history,
//! clipboard managers and cloud clipboards skip it: Windows `ExcludeClipboardContentFromMonitorProcessing`,
//! macOS `org.nspasteboard.ConcealedType`, Linux `x-kde-passwordManagerHint`. Not covered: macOS
//! Universal Clipboard (Handoff), which this crate can't turn off. The code is shown in a native
//! dialog. The page never receives either.
#[cfg(not(target_os = "android"))]
mod imp {
    use std::sync::Mutex;
    use std::time::Duration;

    use tauri::AppHandle;
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    use zeroize::Zeroizing;

    use crate::commands::gift::Share;
    use crate::error::AppError;

    const CLIPBOARD_ATTEMPTS: usize = 4;
    const CLIPBOARD_RETRY_DELAY: Duration = Duration::from_millis(25);

    pub(crate) struct SystemShare {
        app: AppHandle,
        /// Kept for the app's lifetime: on Linux the clipboard's contents live as long as this does.
        clipboard: Mutex<Option<arboard::Clipboard>>,
    }

    impl SystemShare {
        pub(crate) fn new(app: AppHandle) -> Self {
            Self {
                app,
                clipboard: Mutex::new(None),
            }
        }

        fn with<T>(
            &self,
            mut f: impl FnMut(&mut arboard::Clipboard) -> Result<T, arboard::Error>,
        ) -> Result<T, arboard::Error> {
            let mut last = Err(arboard::Error::ClipboardNotSupported);
            for attempt in 0..CLIPBOARD_ATTEMPTS {
                {
                    let mut guard = self.clipboard.lock().unwrap_or_else(|p| p.into_inner());
                    if guard.is_none() {
                        match arboard::Clipboard::new() {
                            Ok(cb) => *guard = Some(cb),
                            Err(e) => {
                                last = Err(e);
                                drop(guard);
                                if attempt + 1 < CLIPBOARD_ATTEMPTS {
                                    std::thread::sleep(CLIPBOARD_RETRY_DELAY);
                                }
                                continue;
                            }
                        }
                    }
                    match guard.as_mut().expect("just initialized").pipe(&mut f) {
                        Ok(v) => return Ok(v),
                        Err(e) => {
                            last = Err(e);
                            // Re-open on the next attempt in case the display server or Windows owner changed.
                            *guard = None;
                        }
                    }
                }
                if attempt + 1 < CLIPBOARD_ATTEMPTS {
                    std::thread::sleep(CLIPBOARD_RETRY_DELAY);
                }
            }
            last
        }
    }

    trait Pipe: Sized {
        fn pipe<R>(self, f: impl FnOnce(Self) -> R) -> R {
            f(self)
        }
    }
    impl<T> Pipe for T {}

    impl Share for SystemShare {
        fn write_secret(&self, text: &str) -> Result<(), AppError> {
            let written = self.with(|c| {
                let set = c.set();
                #[cfg(target_os = "windows")]
                let set = arboard::SetExtWindows::exclude_from_monitoring(set);
                #[cfg(target_os = "macos")]
                let set = arboard::SetExtApple::exclude_from_history(set);
                #[cfg(all(unix, not(target_os = "macos")))]
                let set = arboard::SetExtLinux::exclude_from_history(set);
                set.text(text.to_owned())
            });
            written.map_err(|_| {
                AppError::Backend(
                    "The gift link couldn't be copied: the clipboard isn't available.".into(),
                )
            })
        }

        fn read(&self) -> Option<Zeroizing<String>> {
            self.with(|c| c.get_text()).ok().map(Zeroizing::new)
        }

        fn clear(&self) {
            let _ = self.with(|c| c.clear());
        }

        fn show_code(&self, code: &str) {
            self.app
            .dialog()
            .message(format!(
                "Your gift's code:\n\n{code}\n\nGive it to your friend another way than the link \
                 (say it, or send it in a different app). The link alone can't open the gift."
            ))
            .title("Gift code")
            .kind(MessageDialogKind::Info)
            .blocking_show();
        }
    }
}

#[cfg(target_os = "android")]
mod imp {
    use tauri::AppHandle;
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
    use zeroize::Zeroizing;

    use crate::commands::gift::Share;
    use crate::error::AppError;

    /// A phone has no clipboard API that skips clipboard history, so the link is never copied there: the gift
    /// code dialog works, the link itself needs the desktop (TODO(wallet-owner): the Android share sheet).
    pub(crate) struct SystemShare {
        app: AppHandle,
    }

    impl SystemShare {
        pub(crate) fn new(app: AppHandle) -> Self {
            Self { app }
        }
    }

    impl Share for SystemShare {
        fn write_secret(&self, _text: &str) -> Result<(), AppError> {
            Err(AppError::Backend(
                "A gift link can't be copied on this phone yet: it has no secret clipboard.".into(),
            ))
        }

        fn read(&self) -> Option<Zeroizing<String>> {
            None
        }

        fn clear(&self) {}

        fn show_code(&self, code: &str) {
            self.app
            .dialog()
            .message(format!(
                "Your gift's code:\n\n{code}\n\nGive it to your friend another way than the link \
                 (say it, or send it in a different app). The link alone can't open the gift."
            ))
            .title("Gift code")
            .kind(MessageDialogKind::Info)
            .blocking_show();
        }
    }
}

pub(crate) use imp::SystemShare;
