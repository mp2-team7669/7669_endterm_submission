//! Windows launch (spec §3.2): `CreateProcessW` + `STARTUPINFOEX` carrying `SECURITY_CAPABILITIES` for the
//! AppContainer `com.paws.docreader` with **no capabilities** (no network, no user files), inside a Job Object
//! (memory cap, one process, killed when the job closes, UI restrictions). The helper's own directory gets
//! read + execute for the AppContainer SID; nothing else is granted. The helper checks `TokenIsAppContainer` itself
//! and refuses to read the PDF without it.

use std::{ffi::c_void, fs::File, os::windows::io::FromRawHandle, path::Path, time::Duration};

use windows::{
    Win32::{
        Foundation::{
            CloseHandle, ERROR_ALREADY_EXISTS, GENERIC_READ, HANDLE, HANDLE_FLAG_INHERIT, HLOCAL,
            LocalFree, SetHandleInformation, WAIT_OBJECT_0, WAIT_TIMEOUT,
        },
        Security::{
            ACL,
            Authorization::{
                EXPLICIT_ACCESS_W, GRANT_ACCESS, GetNamedSecurityInfoW, SE_FILE_OBJECT,
                SetEntriesInAclW, SetNamedSecurityInfoW, TRUSTEE_IS_SID,
                TRUSTEE_IS_WELL_KNOWN_GROUP, TRUSTEE_W,
            },
            DACL_SECURITY_INFORMATION, FreeSid,
            Isolation::{CreateAppContainerProfile, DeriveAppContainerSidFromAppContainerName},
            PSECURITY_DESCRIPTOR, PSID, SECURITY_ATTRIBUTES, SECURITY_CAPABILITIES,
            SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        },
        Storage::FileSystem::FILE_GENERIC_EXECUTE,
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JOB_OBJECT_LIMIT_ACTIVE_PROCESS,
                JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
                JOB_OBJECT_LIMIT_PROCESS_MEMORY, JOB_OBJECT_UILIMIT_DESKTOP,
                JOB_OBJECT_UILIMIT_DISPLAYSETTINGS, JOB_OBJECT_UILIMIT_EXITWINDOWS,
                JOB_OBJECT_UILIMIT_GLOBALATOMS, JOB_OBJECT_UILIMIT_HANDLES,
                JOB_OBJECT_UILIMIT_READCLIPBOARD, JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS,
                JOB_OBJECT_UILIMIT_WRITECLIPBOARD, JOBOBJECT_BASIC_UI_RESTRICTIONS,
                JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JobObjectBasicUIRestrictions,
                JobObjectExtendedLimitInformation, SetInformationJobObject, TerminateJobObject,
            },
            Pipes::CreatePipe,
            Threading::{
                CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
                DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetExitCodeProcess,
                InitializeProcThreadAttributeList, LPPROC_THREAD_ATTRIBUTE_LIST,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES,
                PROCESS_INFORMATION, ResumeThread, STARTF_USESTDHANDLES, STARTUPINFOEXW,
                UpdateProcThreadAttribute, WaitForSingleObject,
            },
        },
    },
    core::{HSTRING, PCWSTR, PWSTR},
};

use crate::{HelperRun, LaunchError, exchange};

const CONTAINER: &str = "com.paws.docreader";
/// The Job Object's per-process memory cap (the Linux helper's address-space limit is the same).
const MEMORY_LIMIT: usize = 1536 * 1024 * 1024;

fn os(e: windows::core::Error) -> LaunchError {
    LaunchError::Spawn(std::io::Error::from_raw_os_error(e.code().0))
}

fn os_at(step: &str, e: windows::core::Error) -> LaunchError {
    LaunchError::Spawn(std::io::Error::other(format!(
        "{step} (0x{:08x}): {}",
        e.code().0 as u32,
        e.message()
    )))
}

/// Owned handle, closed on drop.
struct Owned(HANDLE);
impl Drop for Owned {
    fn drop(&mut self) {
        if !self.0.is_invalid() {
            // SAFETY: we own this handle and close it exactly once.
            unsafe {
                let _ = CloseHandle(self.0);
            }
        }
    }
}

/// The AppContainer SID, freed on drop.
struct Sid(PSID);
impl Drop for Sid {
    fn drop(&mut self) {
        // SAFETY: the SID came from CreateAppContainerProfile / DeriveAppContainerSidFromAppContainerName, which
        // document FreeSid as its release.
        unsafe {
            FreeSid(self.0);
        }
    }
}

fn container_sid() -> Result<Sid, LaunchError> {
    let name = HSTRING::from(CONTAINER);
    let display = HSTRING::from("PAWS document reader");
    // SAFETY: valid, NUL-terminated strings; no capabilities passed.
    match unsafe { CreateAppContainerProfile(&name, &display, &display, None) } {
        Ok(sid) => Ok(Sid(sid)),
        Err(e) if e.code() == ERROR_ALREADY_EXISTS.to_hresult() => {
            // SAFETY: same name as above.
            unsafe { DeriveAppContainerSidFromAppContainerName(&name) }
                .map(Sid)
                .map_err(|e| os_at("DeriveAppContainerSidFromAppContainerName", e))
        }
        Err(e) => Err(os_at("CreateAppContainerProfile", e)),
    }
}

/// Read + execute on the helper's directory (PDFium DLL, models) for the AppContainer. Program Files already grants
/// ALL APPLICATION PACKAGES read + execute, so a failure here (no right to change the ACL) is not fatal: the helper
/// fails closed if it can't read its resources.
fn grant_dir(dir: &Path, sid: &Sid) {
    let path = HSTRING::from(dir.as_os_str());
    let mut old: *mut ACL = std::ptr::null_mut();
    let mut sd = PSECURITY_DESCRIPTOR::default();
    // SAFETY: out-pointers are valid; `sd` is freed with LocalFree below.
    let got = unsafe {
        GetNamedSecurityInfoW(
            &path,
            SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION,
            None,
            None,
            Some(&mut old),
            None,
            &mut sd,
        )
    };
    if got.is_err() {
        return;
    }
    let access = EXPLICIT_ACCESS_W {
        grfAccessPermissions: GENERIC_READ.0 | FILE_GENERIC_EXECUTE.0,
        grfAccessMode: GRANT_ACCESS,
        grfInheritance: SUB_CONTAINERS_AND_OBJECTS_INHERIT,
        Trustee: TRUSTEE_W {
            TrusteeForm: TRUSTEE_IS_SID,
            TrusteeType: TRUSTEE_IS_WELL_KNOWN_GROUP,
            ptstrName: PWSTR(sid.0.0 as *mut u16),
            ..Default::default()
        },
    };
    let mut new: *mut ACL = std::ptr::null_mut();
    // SAFETY: `old` is the DACL just read (or null); `new` is allocated by the call and freed below.
    unsafe {
        if SetEntriesInAclW(Some(&[access]), Some(old), &mut new).is_ok() {
            let _ = SetNamedSecurityInfoW(
                &path,
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION,
                None,
                None,
                Some(new),
                None,
            );
            let _ = LocalFree(Some(HLOCAL(new as *mut c_void)));
        }
        let _ = LocalFree(Some(HLOCAL(sd.0)));
    }
}

fn job() -> Result<Owned, LaunchError> {
    // SAFETY: an unnamed job with default security.
    let job = Owned(unsafe { CreateJobObjectW(None, PCWSTR::null()) }.map_err(os)?);
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_PROCESS_MEMORY
        | JOB_OBJECT_LIMIT_ACTIVE_PROCESS
        | JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
    limits.BasicLimitInformation.ActiveProcessLimit = 1;
    limits.ProcessMemoryLimit = MEMORY_LIMIT;
    let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
        UIRestrictionsClass: JOB_OBJECT_UILIMIT_DESKTOP
            | JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
            | JOB_OBJECT_UILIMIT_EXITWINDOWS
            | JOB_OBJECT_UILIMIT_GLOBALATOMS
            | JOB_OBJECT_UILIMIT_HANDLES
            | JOB_OBJECT_UILIMIT_READCLIPBOARD
            | JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
            | JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
    };
    // SAFETY: the structs are the documented types for these information classes, passed with their sizes.
    unsafe {
        SetInformationJobObject(
            job.0,
            JobObjectExtendedLimitInformation,
            &limits as *const _ as *const c_void,
            size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
        )
        .map_err(os)?;
        SetInformationJobObject(
            job.0,
            JobObjectBasicUIRestrictions,
            &ui as *const _ as *const c_void,
            size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32,
        )
        .map_err(os)?;
    }
    Ok(job)
}

/// A pipe whose `child` end is inheritable and whose `parent` end is not.
fn pipe(child_reads: bool) -> Result<(Owned, Owned), LaunchError> {
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: std::ptr::null_mut(),
        bInheritHandle: true.into(),
    };
    let (mut read, mut write) = (HANDLE::default(), HANDLE::default());
    // SAFETY: out-pointers are valid.
    unsafe { CreatePipe(&mut read, &mut write, Some(&sa), 0) }.map_err(os)?;
    let (read, write) = (Owned(read), Owned(write));
    let (child, parent) = if child_reads {
        (read, write)
    } else {
        (write, read)
    };
    // SAFETY: `parent` is a handle we own.
    unsafe { SetHandleInformation(parent.0, HANDLE_FLAG_INHERIT.0, Default::default()) }
        .map_err(os)?;
    Ok((child, parent))
}

/// The process attribute list, deleted on drop.
struct Attributes {
    buf: Vec<u8>,
}
impl Attributes {
    fn list(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        LPPROC_THREAD_ATTRIBUTE_LIST(self.buf.as_mut_ptr() as *mut c_void)
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: initialised by InitializeProcThreadAttributeList in `run`.
        unsafe { DeleteProcThreadAttributeList(self.list()) };
    }
}

pub(crate) fn run(exe: &Path, input: &[u8], timeout: Duration) -> Result<HelperRun, LaunchError> {
    let dir = exe
        .parent()
        .ok_or_else(|| LaunchError::Spawn(std::io::Error::other("helper has no directory")))?;
    let sid = container_sid()?;
    grant_dir(dir, &sid);
    let job = job()?;

    let (stdin_child, stdin_parent) = pipe(true)?;
    let (stdout_child, stdout_parent) = pipe(false)?;
    // stderr carries no content (spec hard rule 10); its own pipe, drained and dropped, keeps stdout pure JSON.
    let (stderr_child, stderr_parent) = pipe(false)?;

    let mut size = 0usize;
    // SAFETY: the documented two-call pattern: the first call only reports the size.
    unsafe {
        let _ = InitializeProcThreadAttributeList(None, 2, None, &mut size);
    }
    let mut attrs = Attributes {
        buf: vec![0u8; size],
    };
    // SAFETY: `buf` is `size` bytes, as requested.
    unsafe { InitializeProcThreadAttributeList(Some(attrs.list()), 2, None, &mut size) }
        .map_err(os)?;

    let caps = SECURITY_CAPABILITIES {
        AppContainerSid: sid.0,
        Capabilities: std::ptr::null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    };
    let inherit = [stdin_child.0, stdout_child.0, stderr_child.0];
    // SAFETY: `caps` and `inherit` outlive CreateProcessW below (they live until the end of this function).
    unsafe {
        UpdateProcThreadAttribute(
            attrs.list(),
            0,
            PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
            Some(&caps as *const _ as *const c_void),
            size_of::<SECURITY_CAPABILITIES>(),
            None,
            None,
        )
        .map_err(|e| os_at("UpdateProcThreadAttribute(SECURITY_CAPABILITIES)", e))?;
        UpdateProcThreadAttribute(
            attrs.list(),
            0,
            PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
            Some(inherit.as_ptr() as *const c_void),
            size_of_val(&inherit),
            None,
            None,
        )
        .map_err(|e| os_at("UpdateProcThreadAttribute(HANDLE_LIST)", e))?;
    }

    let mut si = STARTUPINFOEXW::default();
    si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    si.StartupInfo.hStdInput = stdin_child.0;
    si.StartupInfo.hStdOutput = stdout_child.0;
    si.StartupInfo.hStdError = stderr_child.0;
    si.lpAttributeList = attrs.list();

    let app = HSTRING::from(exe.as_os_str());
    let mut cmdline: Vec<u16> = format!("\"{}\"", exe.display())
        .encode_utf16()
        .chain([0])
        .collect();
    // Only Windows system/AppContainer loader vars; nothing from the app's secrets/environment.
    let system_root = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
    let system_drive = std::env::var("SystemDrive").unwrap_or_else(|_| "C:".into());
    let local_app_data =
        std::env::var("LOCALAPPDATA").unwrap_or_else(|_| r"C:\Windows\Temp".into());
    let user_profile = std::env::var("USERPROFILE").unwrap_or_else(|_| r"C:\Windows\Temp".into());
    let env: Vec<u16> = format!(
        "LOCALAPPDATA={local_app_data}\0SystemDrive={system_drive}\0SystemRoot={system_root}\0USERPROFILE={user_profile}\0WINDIR={system_root}\0\0"
    )
    .encode_utf16()
    .collect();
    let cwd = HSTRING::from(dir.as_os_str());
    let mut pi = PROCESS_INFORMATION::default();
    // SAFETY: all pointers are valid for the call; the child starts suspended so it is in the job before it runs.
    unsafe {
        CreateProcessW(
            &app,
            Some(PWSTR(cmdline.as_mut_ptr())),
            None,
            None,
            true,
            EXTENDED_STARTUPINFO_PRESENT
                | CREATE_SUSPENDED
                | CREATE_NO_WINDOW
                | CREATE_UNICODE_ENVIRONMENT,
            Some(env.as_ptr() as *const c_void),
            &cwd,
            &si.StartupInfo,
            &mut pi,
        )
    }
    .map_err(|e| os_at("CreateProcessW", e))?;
    let process = Owned(pi.hProcess);
    let thread = Owned(pi.hThread);
    drop((stdin_child, stdout_child, stderr_child));

    // SAFETY: both handles are valid; a child that isn't in the job never runs (it is killed instead).
    unsafe {
        if let Err(e) = AssignProcessToJobObject(job.0, process.0) {
            let _ = TerminateJobObject(job.0, 1);
            let _ = windows::Win32::System::Threading::TerminateProcess(process.0, 1);
            return Err(os_at("AssignProcessToJobObject", e));
        }
        if ResumeThread(thread.0) == u32::MAX {
            let _ = TerminateJobObject(job.0, 1);
            return Err(LaunchError::Spawn(std::io::Error::last_os_error()));
        }
    }

    // SAFETY: we own the parent pipe ends; ownership moves into the Files (closed on drop), so forget the wrappers.
    let (stdin, stdout, stderr) = unsafe {
        let files = (
            File::from_raw_handle(stdin_parent.0.0),
            File::from_raw_handle(stdout_parent.0.0),
            File::from_raw_handle(stderr_parent.0.0),
        );
        std::mem::forget((stdin_parent, stdout_parent, stderr_parent));
        files
    };
    std::thread::spawn(move || {
        let _ = std::io::copy(
            &mut std::io::Read::take(stderr, 1 << 20),
            &mut std::io::sink(),
        );
    });

    let process_handle = process.0;
    let result = exchange(stdin, stdout, input, timeout, move || {
        // SAFETY: the process handle stays open until `process` drops at the end of `run`.
        match unsafe { WaitForSingleObject(process_handle, 0) } {
            WAIT_OBJECT_0 => {
                let mut code = 0u32;
                unsafe { GetExitCodeProcess(process_handle, &mut code) }
                    .map_err(|e| std::io::Error::from_raw_os_error(e.code().0))?;
                Ok(Some(Some(code as i32)))
            }
            WAIT_TIMEOUT => Ok(None),
            _ => Err(std::io::Error::last_os_error()),
        }
    });
    if result.is_err() {
        // SAFETY: valid job handle; kills the helper (KILL_ON_JOB_CLOSE would too, when `job` drops).
        unsafe {
            let _ = TerminateJobObject(job.0, 1);
        }
    }
    drop(attrs);
    result
}
