// @pipeline documents
//! The one way to run `paws-docreader` (spec §3.2): the PDF on stdin, one JSON object back on stdout, a wall-clock
//! timeout that kills the helper, a clean environment, no arguments. On Windows the helper starts inside an
//! AppContainer with no capabilities and a Job Object (`windows.rs`); on Linux and macOS it sandboxes itself as its
//! first act (Landlock + seccomp, App Sandbox entitlement) and refuses to read the PDF unless it can prove it.
//! The app (`src-tauri/src/commands/documents.rs`) and the corpus tests both launch through here.

pub mod protocol;
#[cfg(windows)]
mod windows;

use std::{
    io::{Read, Write},
    path::Path,
    time::Duration,
};

pub use protocol::*;

/// The helper's wall clock (spec §3.2). A real one-page invoice takes ~3 s (release) to ~5 s (dev) on a laptop; 30 s
/// leaves room for slower machines and three-page scans. The sandbox's CPU limit (40 s) stays above it.
pub const HELPER_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Debug, thiserror::Error)]
pub enum LaunchError {
    #[error("the document helper could not start")]
    Spawn(#[source] std::io::Error),
    #[error("the document helper took too long and was stopped")]
    Timeout,
    #[error("the document helper failed")]
    Io(#[source] std::io::Error),
    #[error("the document helper wrote too much output")]
    OutputTooLarge,
}

impl LaunchError {
    pub fn code(&self) -> RejectCode {
        match self {
            Self::Timeout => RejectCode::Timeout,
            _ => RejectCode::HelperFailed,
        }
    }
}

/// What the helper wrote on stdout and its exit code. Rust parses stdout whatever the exit code.
#[derive(Debug)]
pub struct HelperRun {
    pub exit_code: Option<i32>,
    pub stdout: Vec<u8>,
}

/// Runs the helper once on `input`. One helper per document, never reused.
pub fn run_helper(exe: &Path, input: &[u8], timeout: Duration) -> Result<HelperRun, LaunchError> {
    #[cfg(windows)]
    {
        windows::run(exe, input, timeout)
    }
    #[cfg(not(windows))]
    {
        run_unix(exe, input, timeout)
    }
}

#[cfg(not(windows))]
fn run_unix(exe: &Path, input: &[u8], timeout: Duration) -> Result<HelperRun, LaunchError> {
    use std::process::{Command, Stdio};
    let mut child = Command::new(exe)
        .env_clear()
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(LaunchError::Spawn)?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let (Some(stdin), Some(stdout)) = (stdin, stdout) else {
        let _ = child.kill();
        let _ = child.wait();
        return Err(LaunchError::Io(std::io::Error::other("no pipes")));
    };
    let result = exchange(stdin, stdout, input, timeout, || {
        child.try_wait().map(|s| s.map(|s| s.code()))
    });
    if result.is_err() {
        let _ = child.kill();
    }
    let _ = child.wait();
    result
}

/// Feeds stdin and reads stdout on their own threads (so neither pipe can block the other), and polls `exited`
/// until the helper ends or `timeout` passes.
pub(crate) fn exchange<W, R>(
    stdin: W,
    stdout: R,
    input: &[u8],
    timeout: Duration,
    mut exited: impl FnMut() -> std::io::Result<Option<Option<i32>>>,
) -> Result<HelperRun, LaunchError>
where
    W: Write + Send + 'static,
    R: Read + Send + 'static,
{
    let input = input.to_vec();
    let writer = std::thread::spawn(move || {
        let mut stdin = stdin;
        // A helper that refuses early closes its stdin; that's its answer, not our error.
        let _ = stdin.write_all(&input);
    });
    let reader = std::thread::spawn(move || {
        let mut out = Vec::new();
        let read = stdout
            .take(MAX_OUTPUT_BYTES as u64 + 1)
            .read_to_end(&mut out);
        read.map(|_| out)
    });
    let deadline = std::time::Instant::now() + timeout;
    let exit_code = loop {
        match exited().map_err(LaunchError::Io)? {
            Some(code) => break code,
            None if std::time::Instant::now() >= deadline => return Err(LaunchError::Timeout),
            None => std::thread::sleep(Duration::from_millis(10)),
        }
    };
    let _ = writer.join();
    let stdout = reader
        .join()
        .map_err(|_| LaunchError::Io(std::io::Error::other("reader panicked")))?
        .map_err(LaunchError::Io)?;
    if stdout.len() > MAX_OUTPUT_BYTES {
        return Err(LaunchError::OutputTooLarge);
    }
    Ok(HelperRun { exit_code, stdout })
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    fn script(body: &str) -> (tempdir::Dir, std::path::PathBuf) {
        let dir = tempdir::Dir::new();
        let path = dir.0.join("helper.sh");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        (dir, path)
    }

    mod tempdir {
        pub struct Dir(pub std::path::PathBuf);
        impl Dir {
            pub fn new() -> Self {
                let p = std::env::temp_dir().join(format!(
                    "paws-doclaunch-{}-{}",
                    std::process::id(),
                    std::time::SystemTime::now()
                        .duration_since(std::time::UNIX_EPOCH)
                        .unwrap()
                        .as_nanos()
                ));
                std::fs::create_dir_all(&p).unwrap();
                Self(p)
            }
        }
        impl Drop for Dir {
            fn drop(&mut self) {
                let _ = std::fs::remove_dir_all(&self.0);
            }
        }
    }

    /// Tests run in parallel: a script just written can be briefly "text file busy" while another test's fork still
    /// holds its write descriptor (until that child's exec). Retry only that.
    fn run_script(
        exe: &std::path::Path,
        input: &[u8],
        timeout: Duration,
    ) -> Result<HelperRun, LaunchError> {
        for _ in 0..50 {
            match run_helper(exe, input, timeout) {
                Err(LaunchError::Spawn(e)) if e.raw_os_error() == Some(ETXTBSY) => {
                    std::thread::sleep(Duration::from_millis(10))
                }
                other => return other,
            }
        }
        run_helper(exe, input, timeout)
    }

    /// ETXTBSY on Linux and macOS.
    const ETXTBSY: i32 = 26;

    #[test]
    fn a_helper_that_runs_past_the_timeout_is_killed() {
        let (_d, exe) = script("sleep 30");
        let started = std::time::Instant::now();
        let err = run_script(&exe, b"%PDF-1.7", Duration::from_millis(300)).unwrap_err();
        assert!(matches!(err, LaunchError::Timeout));
        assert_eq!(err.code(), RejectCode::Timeout);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn stdin_reaches_the_helper_and_stdout_comes_back_with_a_clean_environment() {
        // SAFETY of the check: a variable set in this test process must not reach the helper.
        let (_d, exe) = script("cat >/dev/null; printf '%s' \"${HOME:-none}\"; exit 3");
        let run = run_script(&exe, &vec![b'x'; 1 << 20], Duration::from_secs(10)).unwrap();
        assert_eq!(run.stdout, b"none");
        assert_eq!(run.exit_code, Some(3));
    }

    #[test]
    fn too_much_output_is_refused() {
        let (_d, exe) = script(&format!("head -c {} /dev/zero", MAX_OUTPUT_BYTES + 10));
        let err = run_script(&exe, b"", Duration::from_secs(10)).unwrap_err();
        assert!(matches!(err, LaunchError::OutputTooLarge));
    }
}
