// @pipeline reminders
//! Runs the reminder daemon at login, per user, with no administrator rights:
//!   macOS    launchd LaunchAgent  ~/Library/LaunchAgents/com.paws.reminders.<profile>.plist
//!   Linux    systemd user unit    ~/.config/systemd/user/paws-reminders-<profile>.service
//!            (no systemd: XDG autostart entry ~/.config/autostart/paws-reminders-<profile>.desktop)
//!   Windows  Task Scheduler task  \PAWS\Reminders-<profile> (logon trigger, restart on failure)
//! Every external program is called by a fixed absolute path with an argument array (no shell), and the
//! service files contain only this binary's path, the word `daemon` and the validated profile name: no
//! reminder text, no user input, no model output. The renderers are pure and tested on every OS.
use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::{Value, json};

use crate::paths::Paths;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // used by the macOS adapter; compiled everywhere so its tests run on every OS
pub fn label(profile: &str) -> String {
    format!("com.paws.reminders.{profile}")
}
#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))] // used by the Linux adapter; compiled everywhere so its tests run on every OS
pub fn unit_name(profile: &str) -> String {
    format!("paws-reminders-{profile}.service")
}
#[cfg_attr(not(target_os = "windows"), allow(dead_code))] // used by the Windows adapter; compiled everywhere so its tests run on every OS
pub fn task_name(profile: &str) -> String {
    format!("\\PAWS\\Reminders-{profile}")
}

pub fn xml_escape(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))] // used by the macOS adapter; compiled everywhere so its tests run on every OS
/// launchd: start at login, restart if it crashes (not after a clean exit), logs into the profile dir.
pub fn render_plist(profile: &str, exe: &Path, log: &Path) -> String {
    let e = |p: &Path| xml_escape(&p.to_string_lossy());
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>{label}</string>
  <key>ProgramArguments</key>
  <array><string>{exe}</string><string>--profile</string><string>{profile}</string><string>daemon</string></array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>{log}</string>
  <key>StandardErrorPath</key><string>{log}</string>
</dict>
</plist>
"#,
        label = xml_escape(&label(profile)),
        exe = e(exe),
        profile = xml_escape(profile),
        log = e(log),
    )
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))] // used by the Linux adapter; compiled everywhere so its tests run on every OS
/// systemd: quote the path (C-style escapes; `%` is a specifier and must be doubled).
pub fn systemd_quote(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '%' => out.push_str("%%"),
            '\n' | '\r' => {}
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))] // used by the Linux adapter; compiled everywhere so its tests run on every OS
pub fn render_unit(profile: &str, exe: &Path) -> String {
    format!(
        "[Unit]\nDescription=PAWS personal reminders ({profile})\n\n[Service]\nType=simple\nExecStart={exe} --profile {profile} daemon\nRestart=on-failure\nRestartSec=10\n\n[Install]\nWantedBy=default.target\n",
        exe = systemd_quote(&exe.to_string_lossy()),
    )
}

#[cfg_attr(not(all(unix, not(target_os = "macos"))), allow(dead_code))] // used by the Linux adapter; compiled everywhere so its tests run on every OS
pub fn render_autostart(profile: &str, exe: &Path) -> String {
    // Desktop Entry Exec quoting: double quotes, escaping ", `, $ and \.
    let mut q = String::from("\"");
    for c in exe.to_string_lossy().chars() {
        if matches!(c, '"' | '`' | '$' | '\\') {
            q.push('\\');
        }
        if c != '\n' && c != '\r' {
            q.push(c);
        }
    }
    q.push('"');
    format!(
        "[Desktop Entry]\nType=Application\nName=PAWS reminders ({profile})\nExec={q} --profile {profile} daemon\nX-GNOME-Autostart-enabled=true\nNoDisplay=true\n"
    )
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))] // used by the Windows adapter; compiled everywhere so its tests run on every OS
/// Task Scheduler XML (written as UTF-16LE with BOM, which schtasks requires for /XML).
pub fn render_task_xml(profile: &str, exe: &Path, user: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>PAWS personal reminders ({profile})</Description></RegistrationInfo>
  <Triggers><LogonTrigger><Enabled>true</Enabled><UserId>{user}</UserId></LogonTrigger></Triggers>
  <Principals><Principal id="Author"><UserId>{user}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal></Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure><Interval>PT1M</Interval><Count>999</Count></RestartOnFailure>
    <Enabled>true</Enabled>
  </Settings>
  <Actions Context="Author"><Exec><Command>{exe}</Command><Arguments>--profile {profile} daemon</Arguments></Exec></Actions>
</Task>
"#,
        profile = xml_escape(profile),
        exe = xml_escape(&exe.to_string_lossy()),
        user = xml_escape(user),
    )
}

fn run(program: &str, args: &[&str]) -> Result<(bool, String), String> {
    let mut cmd = Command::new(program);
    cmd.args(args);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let out = cmd
        .output()
        .map_err(|e| format!("cannot run {program}: {e}"))?;
    let text = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    Ok((out.status.success(), text.chars().take(4000).collect()))
}

fn write_file(path: &Path, contents: &[u8]) -> Result<(), String> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    }
    std::fs::write(path, contents).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

fn exe() -> Result<PathBuf, String> {
    std::env::current_exe()
        .and_then(|p| p.canonicalize())
        .map_err(|e| format!("cannot find this program's path: {e}"))
}

/// The program the service runs: a copy of this binary in the profile folder, so rebuilding or updating
/// PAWS never has to replace a running executable (Windows refuses to). Refreshed on every install (and
/// start, on Windows); a copy in use by the running daemon is kept as it is.
fn service_exe(paths: &Paths) -> Result<PathBuf, String> {
    let src = exe()?;
    let name = src.file_name().ok_or("this program has no file name")?;
    paths.ensure()?;
    let dst = paths.dir.join(name);
    if dst.canonicalize().is_ok_and(|d| d == src) {
        return Ok(dst);
    }
    match std::fs::copy(&src, &dst) {
        Ok(_) => Ok(dst),
        Err(_) if dst.is_file() => Ok(dst),
        Err(e) => Err(format!("cannot copy the helper to {}: {e}", dst.display())),
    }
}

fn tail_log(paths: &Paths, lines: usize) -> String {
    let text = std::fs::read_to_string(&paths.log).unwrap_or_default();
    let all: Vec<&str> = text.lines().collect();
    all[all.len().saturating_sub(lines)..].join("\n")
}

/// install | uninstall | start | stop | restart | status | logs
pub fn action(action: &str, profile: &str, paths: &Paths) -> Result<Value, String> {
    platform::action(action, profile, paths)
}

#[cfg(target_os = "macos")]
mod platform {
    use super::*;
    const LAUNCHCTL: &str = "/bin/launchctl";

    fn uid() -> Result<String, String> {
        let (ok, out) = run("/usr/bin/id", &["-u"])?;
        let u = out.trim().to_string();
        if ok && !u.is_empty() && u.chars().all(|c| c.is_ascii_digit()) {
            Ok(u)
        } else {
            Err("cannot read the user id".into())
        }
    }
    fn plist(profile: &str) -> Result<PathBuf, String> {
        Ok(dirs::home_dir()
            .ok_or("no home directory")?
            .join("Library/LaunchAgents")
            .join(format!("{}.plist", label(profile))))
    }
    fn loaded(target: &str) -> Result<(bool, String), String> {
        run(LAUNCHCTL, &["print", target])
    }

    pub fn action(action: &str, profile: &str, paths: &Paths) -> Result<Value, String> {
        let domain = format!("gui/{}", uid()?);
        let target = format!("{domain}/{}", label(profile));
        let plist = plist(profile)?;
        let p = plist.to_string_lossy().to_string();
        match action {
            "install" => {
                paths.ensure()?;
                write_file(
                    &plist,
                    render_plist(profile, &service_exe(paths)?, &paths.log).as_bytes(),
                )?;
                if loaded(&target)?.0 {
                    let _ = run(LAUNCHCTL, &["bootout", &target]);
                }
                let (ok, out) = run(LAUNCHCTL, &["bootstrap", &domain, &p])?;
                if !ok {
                    return Err(format!("launchctl bootstrap failed: {}", out.trim()));
                }
                Ok(json!({ "installed": true, "file": p, "label": label(profile) }))
            }
            "uninstall" => {
                let _ = run(LAUNCHCTL, &["bootout", &target]);
                if plist.exists() {
                    std::fs::remove_file(&plist).map_err(|e| format!("cannot remove {p}: {e}"))?
                }
                Ok(json!({ "uninstalled": true, "file": p }))
            }
            "start" => {
                if !plist.exists() {
                    return Err(
                        "the service is not installed (run `remind service install`)".into(),
                    );
                }
                if !loaded(&target)?.0 {
                    let (ok, out) = run(LAUNCHCTL, &["bootstrap", &domain, &p])?;
                    if !ok {
                        return Err(format!("launchctl bootstrap failed: {}", out.trim()));
                    }
                }
                let (ok, out) = run(LAUNCHCTL, &["kickstart", &target])?;
                if !ok {
                    return Err(format!("launchctl kickstart failed: {}", out.trim()));
                }
                Ok(json!({ "started": true }))
            }
            // Unload rather than kill: with KeepAlive a killed daemon would be restarted.
            "stop" => {
                let (ok, out) = run(LAUNCHCTL, &["bootout", &target])?;
                if !ok && loaded(&target)?.0 {
                    return Err(format!("launchctl bootout failed: {}", out.trim()));
                }
                Ok(json!({ "stopped": true }))
            }
            "restart" => {
                let (ok, out) = run(LAUNCHCTL, &["kickstart", "-k", &target])?;
                if !ok {
                    return Err(format!(
                        "launchctl kickstart -k failed (is it installed and started?): {}",
                        out.trim()
                    ));
                }
                Ok(json!({ "restarted": true }))
            }
            "status" => {
                let (is_loaded, out) = loaded(&target)?;
                let state = out
                    .lines()
                    .find_map(|l| l.trim().strip_prefix("state = ").map(str::to_string));
                let pid = out
                    .lines()
                    .find_map(|l| l.trim().strip_prefix("pid = ").map(str::to_string));
                Ok(
                    json!({ "manager": "launchd", "installed": plist.exists(), "loaded": is_loaded, "state": state, "pid": pid, "file": p }),
                )
            }
            "logs" => {
                Ok(json!({ "file": paths.log.to_string_lossy(), "tail": tail_log(paths, 100) }))
            }
            _ => Err(format!(
                "unknown service action '{}'",
                crate::model::short(action)
            )),
        }
    }
}

#[cfg(all(unix, not(target_os = "macos")))]
mod platform {
    use super::*;

    fn systemctl() -> Option<&'static str> {
        ["/usr/bin/systemctl", "/bin/systemctl"]
            .into_iter()
            .find(|p| Path::new(p).exists())
    }
    fn journalctl() -> Option<&'static str> {
        ["/usr/bin/journalctl", "/bin/journalctl"]
            .into_iter()
            .find(|p| Path::new(p).exists())
    }
    fn config_dir() -> Result<PathBuf, String> {
        dirs::config_dir().ok_or_else(|| "no config directory".to_string())
    }
    fn user_manager_works(sc: &str) -> bool {
        run(sc, &["--user", "show-environment"])
            .map(|(ok, _)| ok)
            .unwrap_or(false)
    }

    pub fn action(action: &str, profile: &str, paths: &Paths) -> Result<Value, String> {
        let unit = unit_name(profile);
        let unit_file = config_dir()?.join("systemd/user").join(&unit);
        let autostart = config_dir()?
            .join("autostart")
            .join(format!("paws-reminders-{profile}.desktop"));
        let sc = systemctl().filter(|s| user_manager_works(s));
        match (action, sc) {
            ("install", Some(sc)) => {
                paths.ensure()?;
                write_file(&unit_file, render_unit(profile, &service_exe(paths)?).as_bytes())?;
                run(sc, &["--user", "daemon-reload"])?;
                let (ok, out) = run(sc, &["--user", "enable", "--now", &unit])?;
                if !ok { return Err(format!("systemctl --user enable failed: {}", out.trim())) }
                Ok(json!({ "installed": true, "manager": "systemd-user", "file": unit_file.to_string_lossy() }))
            }
            ("install", None) => {
                paths.ensure()?;
                write_file(&autostart, render_autostart(profile, &service_exe(paths)?).as_bytes())?;
                Ok(json!({ "installed": true, "manager": "xdg-autostart", "file": autostart.to_string_lossy(),
                    "note": "no systemd user manager: the daemon starts at your next desktop login; `remind service start` starts it now; it is not restarted if it crashes" }))
            }
            ("uninstall", _) => {
                if let Some(sc) = sc {
                    let _ = run(sc, &["--user", "disable", "--now", &unit]);
                }
                for f in [&unit_file, &autostart] {
                    if f.exists() { std::fs::remove_file(f).map_err(|e| format!("cannot remove {}: {e}", f.display()))? }
                }
                if let Some(sc) = sc { let _ = run(sc, &["--user", "daemon-reload"]); }
                Ok(json!({ "uninstalled": true }))
            }
            ("start" | "stop" | "restart", Some(sc)) => {
                let (ok, out) = run(sc, &["--user", action, &unit])?;
                if !ok { return Err(format!("systemctl --user {action} failed: {}", out.trim())) }
                Ok(json!({ action: true }))
            }
            ("start", None) => {
                std::process::Command::new(service_exe(paths)?).args(["--profile", profile, "daemon"]).stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).spawn().map_err(|e| format!("cannot start the daemon: {e}"))?;
                Ok(json!({ "started": true, "manager": "detached process" }))
            }
            ("stop" | "restart", None) => Err("no systemd user manager: stop the daemon by ending the `paws-reminders ... daemon` process (it holds daemon.lock)".into()),
            ("status", Some(sc)) => {
                let (_, active) = run(sc, &["--user", "is-active", &unit])?;
                let (_, enabled) = run(sc, &["--user", "is-enabled", &unit])?;
                Ok(json!({ "manager": "systemd-user", "installed": unit_file.exists(), "active": active.trim(), "enabled": enabled.trim(), "file": unit_file.to_string_lossy() }))
            }
            ("status", None) => Ok(json!({ "manager": "xdg-autostart", "installed": autostart.exists(), "running": daemon_running(paths) })),
            ("logs", _) => {
                let journal = match (sc, journalctl()) {
                    (Some(_), Some(j)) => run(j, &["--user", "-u", &unit, "-n", "100", "--no-pager"]).map(|(_, o)| o).unwrap_or_default(),
                    _ => String::new(),
                };
                Ok(json!({ "file": paths.log.to_string_lossy(), "tail": tail_log(paths, 100), "journal": journal }))
            }
            _ => Err(format!("unknown service action '{}'", crate::model::short(action))),
        }
    }

    fn daemon_running(paths: &Paths) -> bool {
        std::fs::OpenOptions::new()
            .write(true)
            .open(&paths.lock)
            .map(|f| matches!(f.try_lock(), Err(std::fs::TryLockError::WouldBlock)))
            .unwrap_or(false)
    }
}

#[cfg(target_os = "windows")]
mod platform {
    use super::*;

    fn schtasks() -> PathBuf {
        let root = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
        root.join("System32").join("schtasks.exe")
    }
    fn user() -> Result<String, String> {
        let name = std::env::var("USERNAME").map_err(|_| "USERNAME is not set")?;
        let domain = std::env::var("USERDOMAIN").unwrap_or_default();
        Ok(if domain.is_empty() {
            name
        } else {
            format!("{domain}\\{name}")
        })
    }

    /// (Re)registers the task to run the profile's copy of the helper (service_exe).
    fn register(profile: &str, paths: &Paths, st: &str, tn: &str) -> Result<(), String> {
        let xml = render_task_xml(profile, &service_exe(paths)?, &user()?);
        let mut bytes = vec![0xFF, 0xFE];
        for u in xml.encode_utf16() {
            bytes.extend_from_slice(&u.to_le_bytes());
        }
        let file = paths.dir.join("task.xml");
        write_file(&file, &bytes)?;
        let (ok, out) = run(
            st,
            &["/Create", "/TN", tn, "/XML", &file.to_string_lossy(), "/F"],
        )?;
        if !ok {
            return Err(format!("schtasks /Create failed: {}", out.trim()));
        }
        Ok(())
    }

    pub fn action(action: &str, profile: &str, paths: &Paths) -> Result<Value, String> {
        let st = schtasks();
        let st = st.to_string_lossy().to_string();
        let tn = task_name(profile);
        match action {
            "install" => {
                register(profile, paths, &st, &tn)?;
                let _ = run(&st, &["/Run", "/TN", &tn]);
                Ok(json!({ "installed": true, "manager": "task-scheduler", "task": tn }))
            }
            "uninstall" => {
                let _ = run(&st, &["/End", "/TN", &tn]);
                let (ok, out) = run(&st, &["/Delete", "/TN", &tn, "/F"])?;
                if !ok && !out.contains("cannot find") {
                    return Err(format!("schtasks /Delete failed: {}", out.trim()));
                }
                Ok(json!({ "uninstalled": true }))
            }
            "start" | "stop" | "restart" => {
                if action != "start" {
                    let _ = run(&st, &["/End", "/TN", &tn]);
                }
                if action != "stop" {
                    // A task registered by an older build may still point at the build output.
                    if run(&st, &["/Query", "/TN", &tn])?.0 {
                        register(profile, paths, &st, &tn)?;
                    }
                    let (ok, out) = run(&st, &["/Run", "/TN", &tn])?;
                    if !ok {
                        return Err(format!("schtasks /Run failed: {}", out.trim()));
                    }
                }
                Ok(json!({ action: true }))
            }
            "status" => {
                let (ok, out) = run(&st, &["/Query", "/TN", &tn, "/FO", "LIST", "/V"])?;
                let status = out
                    .lines()
                    .find_map(|l| l.strip_prefix("Status:").map(|s| s.trim().to_string()));
                Ok(
                    json!({ "manager": "task-scheduler", "installed": ok, "status": status, "task": tn }),
                )
            }
            "logs" => {
                Ok(json!({ "file": paths.log.to_string_lossy(), "tail": tail_log(paths, 100) }))
            }
            _ => Err(format!(
                "unknown service action '{}'",
                crate::model::short(action)
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn service_files_escape_paths_and_hold_no_user_text() {
        let exe = Path::new("/Users/a b/PAWS & co/<x>/paws-reminders");
        let plist = render_plist("default", exe, Path::new("/tmp/l.log"));
        assert!(plist.contains("/Users/a b/PAWS &amp; co/&lt;x&gt;/paws-reminders"));
        assert!(plist.contains("<string>daemon</string>"));
        let unit = render_unit("work", Path::new("/opt/p\"q%/paws-reminders"));
        assert!(unit.contains("ExecStart=\"/opt/p\\\"q%%/paws-reminders\" --profile work daemon"));
        let desk = render_autostart("w", Path::new("/opt/$x`y/paws"));
        assert!(desk.contains("Exec=\"/opt/\\$x\\`y/paws\" --profile w daemon"));
        let xml = render_task_xml(
            "default",
            Path::new(r"C:\Users\A&B\paws-reminders.exe"),
            r"DOM\a<b",
        );
        assert!(xml.contains(r"C:\Users\A&amp;B\paws-reminders.exe"));
        assert!(xml.contains(r"DOM\a&lt;b"));
        assert!(
            xml.contains("<RunLevel>LeastPrivilege</RunLevel>"),
            "never needs administrator rights"
        );
    }

    #[test]
    fn names_are_derived_only_from_the_validated_profile() {
        assert_eq!(label("default"), "com.paws.reminders.default");
        assert_eq!(unit_name("work"), "paws-reminders-work.service");
        assert_eq!(task_name("work"), "\\PAWS\\Reminders-work");
    }
}
