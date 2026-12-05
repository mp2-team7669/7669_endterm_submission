//! Registers the `paws://` URI scheme at runtime for platforms that need it outside a packaged
//! installer: Windows dev builds (`HKCU\Software\Classes\paws`) and Linux (`.desktop` +
//! `xdg-mime`, covering both `pnpm dev` and AppImages).
//!
//! Done in pure Rust rather than `tauri-plugin-deep-link`, because that plugin emits every opened
//! URL to the webview (`deep-link://new-url`), whereas `paws://gift/` links carry private keys and
//! stay inside Rust (`lib.rs`). Release installers on Windows/Linux also declare
//! `"schemes": ["paws"]` in `tauri.conf.json`.

#[cfg(any(target_os = "linux", all(windows, debug_assertions), test))]
fn strip_verbatim_prefix(path: &str) -> &str {
    path.strip_prefix(r"\\?\").unwrap_or(path)
}

#[cfg(any(all(windows, debug_assertions), test))]
fn win_open_command(exe: &str) -> String {
    let exe = strip_verbatim_prefix(exe);
    format!("\"{exe}\" \"%1\"")
}

#[cfg(any(target_os = "linux", test))]
fn desktop_filename(identifier: &str) -> String {
    let safe: String = identifier
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_') {
                c
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = safe.trim_matches(['.', '-', '_']);
    let stem = if trimmed.is_empty() { "paws" } else { trimmed };
    format!("{stem}-handler.desktop")
}

#[cfg(any(target_os = "linux", test))]
fn escape_desktop_exec(exe: &str) -> String {
    let mut out = String::with_capacity(exe.len());
    for ch in exe.chars() {
        if matches!(ch, '\\' | '"' | '$' | '`') {
            out.push('\\');
        }
        out.push(ch);
    }
    out
}

#[cfg(any(target_os = "linux", test))]
fn linux_desktop_entry(app_name: &str, exe: &str) -> String {
    let clean_name: String = app_name.chars().filter(|c| !c.is_control()).collect();
    let name = if clean_name.trim().is_empty() {
        "PAWS"
    } else {
        clean_name.trim()
    };
    let exec = escape_desktop_exec(strip_verbatim_prefix(exe));
    format!(
        "[Desktop Entry]\n\
         Type=Application\n\
         Name={name}\n\
         Exec=\"{exec}\" %u\n\
         StartupNotify=false\n\
         MimeType=x-scheme-handler/paws;\n\
         NoDisplay=true\n"
    )
}

#[cfg(all(windows, debug_assertions))]
pub(crate) fn register(_app: &tauri::AppHandle) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?;
    let exe = exe.to_str().ok_or("executable path is not valid UTF-8")?;
    let command = win_open_command(exe);
    let hkcu = winreg::RegKey::predef(winreg::enums::HKEY_CURRENT_USER);
    let (proto, _) = hkcu
        .create_subkey(r"Software\Classes\paws")
        .map_err(|e| format!("HKCU paws key: {e}"))?;
    proto
        .set_value("", &"URL:paws")
        .map_err(|e| format!("URL description: {e}"))?;
    proto
        .set_value("URL Protocol", &"")
        .map_err(|e| format!("URL Protocol marker: {e}"))?;
    let (cmd, _) = proto
        .create_subkey(r"shell\open\command")
        .map_err(|e| format!("shell open command key: {e}"))?;
    cmd.set_value("", &command)
        .map_err(|e| format!("open command value: {e}"))?;
    Ok(())
}

#[cfg(target_os = "linux")]
pub(crate) fn register(app: &tauri::AppHandle) -> Result<(), String> {
    let exe = match std::env::var_os("APPIMAGE").filter(|v| !v.is_empty()) {
        Some(path) => std::path::PathBuf::from(path),
        None => std::env::current_exe().map_err(|e| format!("current_exe: {e}"))?,
    };
    let exe = exe.to_str().ok_or("executable path is not valid UTF-8")?;
    let apps_dir = std::env::var_os("XDG_DATA_HOME")
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
        .or_else(|| {
            std::env::var_os("HOME")
                .filter(|v| !v.is_empty())
                .map(|h| std::path::PathBuf::from(h).join(".local").join("share"))
        })
        .ok_or("neither XDG_DATA_HOME nor HOME is set")?
        .join("applications");
    std::fs::create_dir_all(&apps_dir).map_err(|e| format!("create applications dir: {e}"))?;
    let filename = desktop_filename(&app.config().identifier);
    let desktop_path = apps_dir.join(&filename);
    let name = app.config().product_name.as_deref().unwrap_or("PAWS");
    let content = linux_desktop_entry(name, exe);
    std::fs::write(&desktop_path, content).map_err(|e| format!("write desktop file: {e}"))?;
    let status = std::process::Command::new("xdg-mime")
        .args(["default", &filename, "x-scheme-handler/paws"])
        .status()
        .map_err(|e| format!("xdg-mime: {e}"))?;
    if !status.success() {
        return Err(format!("xdg-mime exited with {status}"));
    }
    let _ = std::process::Command::new("update-desktop-database")
        .arg(&apps_dir)
        .status();
    Ok(())
}

#[cfg(not(any(target_os = "linux", all(windows, debug_assertions))))]
pub(crate) fn register(_app: &tauri::AppHandle) -> Result<(), String> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn windows_command_strips_verbatim_prefix_and_quotes_exe_and_arg() {
        assert_eq!(
            win_open_command(r"\\?\C:\Users\Alice Smith\PAWS\frontend.exe"),
            r#""C:\Users\Alice Smith\PAWS\frontend.exe" "%1""#
        );
        assert_eq!(
            win_open_command(r"C:\PAWS\paws.exe"),
            r#""C:\PAWS\paws.exe" "%1""#
        );
    }

    #[test]
    fn linux_desktop_entry_includes_scheme_mime_and_percent_u() {
        let entry = linux_desktop_entry("PAWS\n", r#"/opt/My Apps/PAWS$1.AppImage"#);
        assert!(entry.contains("Name=PAWS\n"));
        assert!(entry.contains("MimeType=x-scheme-handler/paws;\n"));
        assert!(entry.contains("Exec=\"/opt/My Apps/PAWS\\$1.AppImage\" %u\n"));
    }

    #[test]
    fn desktop_filename_stays_safe() {
        assert_eq!(
            desktop_filename("com.paws.frontend"),
            "com.paws.frontend-handler.desktop"
        );
        assert_eq!(desktop_filename("../bad/id"), "bad-id-handler.desktop");
        assert_eq!(desktop_filename("..."), "paws-handler.desktop");
    }
}
