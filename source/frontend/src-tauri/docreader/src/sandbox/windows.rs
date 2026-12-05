//! Windows (spec §3.2): the launcher (`launch/src/windows.rs`) starts the helper in the AppContainer
//! `com.paws.docreader` with no capabilities, inside a Job Object. Here we refuse to go on unless the token really is
//! an AppContainer token, then switch on the no-child-process mitigation (a second lock beside the job's
//! one-process limit).

use std::{ffi::c_void, path::Path};

use windows::Win32::{
    Foundation::{CloseHandle, HANDLE},
    Security::{GetTokenInformation, TOKEN_QUERY, TokenIsAppContainer},
    System::{
        SystemServices::PROCESS_MITIGATION_CHILD_PROCESS_POLICY,
        Threading::{
            GetCurrentProcess, OpenProcessToken, ProcessChildProcessPolicy,
            SetProcessMitigationPolicy,
        },
    },
};

use super::SandboxError;

fn is_app_container() -> bool {
    let mut token = HANDLE::default();
    // SAFETY: the current-process pseudo handle and a valid out-pointer; the token is closed below.
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) }.is_err() {
        return false;
    }
    let mut value = 0u32;
    let mut len = 0u32;
    // SAFETY: TokenIsAppContainer fills one DWORD.
    let ok = unsafe {
        GetTokenInformation(
            token,
            TokenIsAppContainer,
            Some(&mut value as *mut u32 as *mut c_void),
            size_of::<u32>() as u32,
            &mut len,
        )
    }
    .is_ok();
    // SAFETY: we own the token handle.
    unsafe {
        let _ = CloseHandle(token);
    }
    ok && value != 0
}

pub fn enter(_resources: &Path) -> Result<(), SandboxError> {
    if !is_app_container() {
        return Err(SandboxError::NotRestricted("app_container"));
    }
    let mut policy = PROCESS_MITIGATION_CHILD_PROCESS_POLICY::default();
    // Bit 0: NoChildProcessCreation.
    policy.Anonymous.Flags = 1;
    // SAFETY: the documented struct for ProcessChildProcessPolicy, passed with its size.
    unsafe {
        SetProcessMitigationPolicy(
            ProcessChildProcessPolicy,
            &policy as *const _ as *const c_void,
            size_of::<PROCESS_MITIGATION_CHILD_PROCESS_POLICY>(),
        )
    }
    .map_err(|_| SandboxError::Apply("child_process_policy"))
}

/// Still an AppContainer, and the users' folder (no ALL APPLICATION PACKAGES entry) can't be listed.
pub fn check(_resources: &Path) -> Result<(), SandboxError> {
    if !is_app_container() {
        return Err(SandboxError::NotRestricted("app_container"));
    }
    if std::fs::read_dir(r"C:\Users").is_ok() {
        return Err(SandboxError::NotRestricted("files"));
    }
    Ok(())
}
