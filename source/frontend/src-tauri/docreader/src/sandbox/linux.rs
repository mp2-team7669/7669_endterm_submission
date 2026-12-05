//! Linux (spec §3.2, GOAL decision on the Linux sandbox). Order: rlimits, parent-death signal, no-new-privs,
//! Landlock (read-only on the resource dir, best effort for the running kernel), then seccomp, which is mandatory.
//! PDFium is already loaded by then, so the filter can deny `open`/`openat` outright when Landlock isn't enforced.

use std::{collections::BTreeMap, path::Path, sync::OnceLock};

use landlock::{
    ABI, Access, AccessFs, Ruleset, RulesetAttr, RulesetCreatedAttr, RulesetStatus,
    path_beneath_rules,
};
use seccompiler::{
    SeccompAction, SeccompCmpArgLen, SeccompCmpOp, SeccompCondition, SeccompFilter, SeccompRule,
    TargetArch,
};

use super::SandboxError;

/// Set once by `enter`: whether Landlock is fully enforced (decides whether `open` stays allowed).
static LANDLOCK_ENFORCED: OnceLock<bool> = OnceLock::new();

const ADDRESS_SPACE: libc::rlim_t = 1536 * 1024 * 1024;
/// Above the launcher's 30 s wall clock (`HELPER_TIMEOUT`), so the wall clock is what stops a slow document.
const CPU_SECONDS: libc::rlim_t = 40;

pub fn enter(resources: &Path) -> Result<(), SandboxError> {
    rlimits()?;
    // SAFETY: plain prctl calls with constant arguments.
    unsafe {
        if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) != 0 {
            return Err(SandboxError::Apply("pdeathsig"));
        }
        // The parent may have died before PDEATHSIG was set.
        if libc::getppid() == 1 {
            return Err(SandboxError::Apply("orphaned"));
        }
        if libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 {
            return Err(SandboxError::Apply("no_new_privs"));
        }
    }
    let enforced = landlock(resources)?;
    let _ = LANDLOCK_ENFORCED.set(enforced);
    seccomp(enforced)
}

fn rlimits() -> Result<(), SandboxError> {
    let set = |res, v: libc::rlim_t, what| {
        let lim = libc::rlimit {
            rlim_cur: v,
            rlim_max: v,
        };
        // SAFETY: valid rlimit struct.
        if unsafe { libc::setrlimit(res, &lim) } == 0 {
            Ok(())
        } else {
            Err(SandboxError::Apply(what))
        }
    };
    set(libc::RLIMIT_AS, ADDRESS_SPACE, "rlimit_as")?;
    set(libc::RLIMIT_CPU, CPU_SECONDS, "rlimit_cpu")?;
    // No new files: writing any file fails (stdout is a pipe, which FSIZE doesn't limit).
    set(libc::RLIMIT_FSIZE, 0, "rlimit_fsize")?;
    // A write past FSIZE (stderr redirected to a file) then fails with EFBIG instead of killing the helper.
    // SAFETY: setting a signal to SIG_IGN has no handler code to run.
    if unsafe { libc::signal(libc::SIGXFSZ, libc::SIG_IGN) } == libc::SIG_ERR {
        return Err(SandboxError::Apply("sigxfsz"));
    }
    set(libc::RLIMIT_CORE, 0, "rlimit_core")?;
    set(libc::RLIMIT_NOFILE, 64, "rlimit_nofile")
}

/// Read-only access beneath the resource dir and nothing else. Returns whether the kernel enforces it fully.
fn landlock(resources: &Path) -> Result<bool, SandboxError> {
    let abi = ABI::V5;
    let status = Ruleset::default()
        .handle_access(AccessFs::from_all(abi))
        .and_then(|r| r.create())
        .and_then(|r| r.add_rules(path_beneath_rules([resources], AccessFs::from_read(abi))))
        .and_then(|r| r.restrict_self())
        .map_err(|_| SandboxError::Apply("landlock"))?;
    Ok(status.ruleset == RulesetStatus::FullyEnforced)
}

fn arch() -> TargetArch {
    if cfg!(target_arch = "aarch64") {
        TargetArch::aarch64
    } else {
        TargetArch::x86_64
    }
}

fn cond(arg: u8, op: SeccompCmpOp, value: u64) -> Result<SeccompCondition, SandboxError> {
    SeccompCondition::new(arg, SeccompCmpArgLen::Qword, op, value)
        .map_err(|_| SandboxError::Apply("seccomp_cond"))
}

fn rule(conds: Vec<SeccompCondition>) -> Result<SeccompRule, SandboxError> {
    SeccompRule::new(conds).map_err(|_| SandboxError::Apply("seccomp_rule"))
}

/// The allowlist: everything not listed fails with EPERM (sockets, fork, exec, ptrace, mount …).
fn allowlist(open_allowed: bool) -> Result<BTreeMap<i64, Vec<SeccompRule>>, SandboxError> {
    let mut rules: BTreeMap<i64, Vec<SeccompRule>> = BTreeMap::new();
    let always = [
        libc::SYS_read,
        libc::SYS_write,
        libc::SYS_readv,
        libc::SYS_writev,
        libc::SYS_pread64,
        libc::SYS_close,
        libc::SYS_lseek,
        libc::SYS_fstat,
        libc::SYS_newfstatat,
        libc::SYS_statx,
        libc::SYS_fcntl,
        libc::SYS_mmap,
        libc::SYS_munmap,
        libc::SYS_mprotect,
        libc::SYS_mremap,
        libc::SYS_madvise,
        libc::SYS_brk,
        libc::SYS_rt_sigaction,
        libc::SYS_rt_sigprocmask,
        libc::SYS_rt_sigreturn,
        libc::SYS_sigaltstack,
        libc::SYS_futex,
        libc::SYS_set_robust_list,
        libc::SYS_rseq,
        libc::SYS_sched_yield,
        libc::SYS_sched_getaffinity,
        libc::SYS_getrandom,
        libc::SYS_clock_gettime,
        libc::SYS_clock_getres,
        libc::SYS_clock_nanosleep,
        libc::SYS_nanosleep,
        libc::SYS_gettimeofday,
        libc::SYS_exit,
        libc::SYS_exit_group,
        libc::SYS_getpid,
        libc::SYS_gettid,
        libc::SYS_tgkill,
        libc::SYS_prlimit64,
        libc::SYS_sysinfo,
        libc::SYS_membarrier,
        // Allowed here so the ENOSYS filter alone decides it (glibc then falls back to clone).
        libc::SYS_clone3,
    ];
    for nr in always {
        rules.insert(nr, vec![]);
    }
    #[cfg(target_arch = "x86_64")]
    for nr in [libc::SYS_arch_prctl, libc::SYS_getrlimit, libc::SYS_poll] {
        rules.insert(nr, vec![]);
    }
    // Threads only: clone must carry CLONE_VM | CLONE_THREAD (a new process would not).
    let thread = (libc::CLONE_VM | libc::CLONE_THREAD) as u64;
    rules.insert(
        libc::SYS_clone,
        vec![rule(vec![cond(
            0,
            SeccompCmpOp::MaskedEq(thread),
            thread,
        )?])?],
    );
    // prctl only to read the seccomp mode (self_check) and to name threads.
    rules.insert(
        libc::SYS_prctl,
        [libc::PR_GET_SECCOMP, libc::PR_SET_NAME, libc::PR_GET_NAME]
            .into_iter()
            .map(|op| rule(vec![cond(0, SeccompCmpOp::Eq, op as u64)?]))
            .collect::<Result<_, _>>()?,
    );
    if open_allowed {
        // Read-only opens, and only where Landlock allows (the resource dir).
        let mask = (libc::O_ACCMODE | libc::O_CREAT | libc::O_TRUNC) as u64;
        rules.insert(
            libc::SYS_openat,
            vec![rule(vec![cond(
                2,
                SeccompCmpOp::MaskedEq(mask),
                libc::O_RDONLY as u64,
            )?])?],
        );
        #[cfg(target_arch = "x86_64")]
        rules.insert(
            libc::SYS_open,
            vec![rule(vec![cond(
                1,
                SeccompCmpOp::MaskedEq(mask),
                libc::O_RDONLY as u64,
            )?])?],
        );
    }
    Ok(rules)
}

fn install(
    rules: BTreeMap<i64, Vec<SeccompRule>>,
    mismatch: SeccompAction,
    matched: SeccompAction,
) -> Result<(), SandboxError> {
    let filter = SeccompFilter::new(rules, mismatch, matched, arch())
        .map_err(|_| SandboxError::Apply("seccomp_build"))?;
    let program: seccompiler::BpfProgram = filter
        .try_into()
        .map_err(|_| SandboxError::Apply("seccomp_compile"))?;
    // All threads (TSYNC): PDFium's loader may have started some.
    seccompiler::apply_filter_all_threads(&program)
        .map_err(|_| SandboxError::Apply("seccomp_apply"))
}

fn seccomp(landlock_enforced: bool) -> Result<(), SandboxError> {
    // clone3 → ENOSYS so glibc retries with clone, whose flags the allowlist can inspect. Installed first: installing a
    // filter calls prctl(PR_SET_NO_NEW_PRIVS), which the allowlist then forbids. Order doesn't change the result: the
    // kernel takes the strictest answer, and ERRNO beats the allowlist's ALLOW for clone3.
    install(
        BTreeMap::from([(libc::SYS_clone3, vec![])]),
        SeccompAction::Allow,
        SeccompAction::Errno(libc::ENOSYS as u32),
    )?;
    install(
        allowlist(landlock_enforced)?,
        SeccompAction::Errno(libc::EPERM as u32),
        SeccompAction::Allow,
    )
}

/// Seccomp is in filter mode, files outside the resources can't be opened, and either Landlock is enforced or no
/// file at all can be opened (the resource dir included).
pub fn check(resources: &Path) -> Result<(), SandboxError> {
    // SAFETY: PR_GET_SECCOMP takes no pointers.
    if unsafe { libc::prctl(libc::PR_GET_SECCOMP, 0, 0, 0, 0) } != 2 {
        return Err(SandboxError::NotRestricted("seccomp"));
    }
    if can_open(Path::new("/")) {
        return Err(SandboxError::NotRestricted("files"));
    }
    let enforced = LANDLOCK_ENFORCED.get().copied().unwrap_or(false);
    if !enforced && can_open(resources) {
        return Err(SandboxError::NotRestricted("open"));
    }
    Ok(())
}

fn can_open(path: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else {
        return false;
    };
    // SAFETY: valid NUL-terminated path; the fd is closed if the open succeeds.
    unsafe {
        let fd = libc::openat(
            libc::AT_FDCWD,
            c.as_ptr(),
            libc::O_RDONLY | libc::O_CLOEXEC | libc::O_DIRECTORY,
        );
        if fd >= 0 {
            libc::close(fd);
            true
        } else {
            false
        }
    }
}
