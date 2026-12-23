//! Runs a helper process inside a Win32 job object under memory and time ceilings.
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::time::{Duration, Instant};
use windows_sys::Win32::Foundation::*;
use windows_sys::Win32::Security::SECURITY_ATTRIBUTES;
use windows_sys::Win32::Storage::FileSystem::*;
use windows_sys::Win32::System::Console::*;
use windows_sys::Win32::System::Diagnostics::ToolHelp::*;
use windows_sys::Win32::System::Environment::GetCommandLineW;
use windows_sys::Win32::System::JobObjects::*;
use windows_sys::Win32::System::Threading::*;

const ATTR_HANDLE_LIST: usize = 0x0002_0002;
const ATTR_JOB_LIST: usize = 0x0002_000D;
const CODE_TIMEOUT: u32 = 124;
const CODE_PARENT_EXIT: u32 = 125;
const CODE_SPAWN_ERROR: u32 = 126;

#[derive(Debug, Default, PartialEq)]
pub struct GuardArgs {
    pub memory_mb: u64,
    pub timeout_ms: u64,
    pub cwd: Option<String>,
    pub nonce: Option<String>,
    /// Passes our own stdin to the child; without it the child reads from NUL.
    pub stdin: bool,
}

pub fn raw_command_line() -> String {
    unsafe {
        let p = GetCommandLineW();
        let len = (0..).take_while(|&i| *p.add(i) != 0).count();
        String::from_utf16_lossy(std::slice::from_raw_parts(p, len))
    }
}

/// Reads one CommandLineToArgvW-style token; returns (value, was_quoted, rest).
fn next_token(input: &str) -> Option<(String, bool, &str)> {
    let s = input.trim_start_matches([' ', '\t']);
    if s.is_empty() {
        return None;
    }
    let (mut out, mut in_quotes, mut quoted, mut slashes) = (String::new(), false, false, 0usize);
    for (i, c) in s.char_indices() {
        match c {
            '\\' => slashes += 1,
            '"' => {
                out.extend(std::iter::repeat_n('\\', slashes / 2));
                if slashes % 2 == 1 {
                    out.push('"');
                } else {
                    in_quotes = !in_quotes;
                    quoted = true;
                }
                slashes = 0;
            }
            _ => {
                out.extend(std::iter::repeat_n('\\', slashes));
                slashes = 0;
                if !in_quotes && (c == ' ' || c == '\t') {
                    return Some((out, quoted, &s[i..]));
                }
                out.push(c);
            }
        }
    }
    out.extend(std::iter::repeat_n('\\', slashes));
    Some((out, quoted, ""))
}

/// Splits our own raw command line. The part after `--` is returned verbatim so the
/// child receives exactly the quoting the caller wrote.
pub fn parse(command_line: &str) -> Result<(GuardArgs, String), String> {
    let mut args = GuardArgs::default();
    let mut rest = command_line;
    for _ in 0..2 {
        rest = next_token(rest).ok_or("guard: komut satırı eksik")?.2;
    }
    while let Some((flag, quoted, after)) = next_token(rest) {
        if flag == "--" && !quoted {
            let tail = after.trim_start_matches([' ', '\t']);
            if tail.is_empty() {
                return Err("guard: `--` sonrası komut yok".into());
            }
            return Ok((args, tail.to_string()));
        }
        if flag == "--stdin" {
            args.stdin = true;
            rest = after;
            continue;
        }
        let (value, _, after) = next_token(after).ok_or(format!("guard: {flag} değeri eksik"))?;
        let number = || value.parse::<u64>().map_err(|_| format!("guard: {flag} sayı olmalı: {value}"));
        match flag.as_str() {
            "--memory-mb" => args.memory_mb = number()?,
            "--timeout-ms" => args.timeout_ms = number()?,
            "--cwd" => args.cwd = Some(value),
            "--nonce" => args.nonce = Some(value),
            _ => return Err(format!("guard: bilinmeyen seçenek {flag}")),
        }
        rest = after;
    }
    Err("guard: `--` ayracı eksik".into())
}

struct Owned(HANDLE);
impl Owned {
    fn new(h: HANDLE) -> Option<Self> {
        (!h.is_null() && h != INVALID_HANDLE_VALUE).then_some(Self(h))
    }
}
impl Drop for Owned {
    fn drop(&mut self) {
        unsafe { CloseHandle(self.0) };
    }
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain([0]).collect()
}

fn last_error(context: &str) -> String {
    format!("{context}: {}", std::io::Error::last_os_error())
}

fn creation_time(process: HANDLE) -> Option<u64> {
    let mut t = [FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 }; 4];
    let p = t.as_mut_ptr();
    let ok = unsafe { GetProcessTimes(process, p, p.add(1), p.add(2), p.add(3)) };
    (ok != 0).then(|| (t[0].dwHighDateTime as u64) << 32 | t[0].dwLowDateTime as u64)
}

fn parent_pid() -> Option<u32> {
    unsafe {
        let snap = Owned::new(CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0))?;
        let me = GetCurrentProcessId();
        let mut e: PROCESSENTRY32W = std::mem::zeroed();
        e.dwSize = size_of::<PROCESSENTRY32W>() as u32;
        let mut ok = Process32FirstW(snap.0, &mut e);
        while ok != 0 {
            if e.th32ProcessID == me {
                return Some(e.th32ParentProcessID);
            }
            ok = Process32NextW(snap.0, &mut e);
        }
        None
    }
}

enum Parent {
    Alive(Owned),
    Dead,
    Unwatchable,
}

fn open_parent() -> Parent {
    let Some(pid) = parent_pid() else { return Parent::Unwatchable };
    unsafe {
        let h = OpenProcess(PROCESS_SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
        let Some(h) = Owned::new(h) else {
            return if GetLastError() == ERROR_ACCESS_DENIED { Parent::Unwatchable } else { Parent::Dead };
        };
        // A "parent" younger than us means its pid was reused.
        match (creation_time(h.0), creation_time(GetCurrentProcess())) {
            (Some(p), Some(me)) if p > me => Parent::Dead,
            _ => Parent::Alive(h),
        }
    }
}

fn create_job(memory_mb: u64) -> Result<Owned, String> {
    unsafe {
        let job = Owned::new(CreateJobObjectW(null(), null())).ok_or_else(|| last_error("CreateJobObject"))?;
        let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = std::mem::zeroed();
        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        if memory_mb > 0 {
            info.BasicLimitInformation.LimitFlags |= JOB_OBJECT_LIMIT_JOB_MEMORY;
            info.JobMemoryLimit = memory_mb.saturating_mul(1 << 20) as usize;
        }
        let size = size_of_val(&info) as u32;
        if SetInformationJobObject(job.0, JobObjectExtendedLimitInformation, (&raw const info).cast(), size) == 0 {
            return Err(last_error("SetInformationJobObject"));
        }
        Ok(job)
    }
}

fn open_nul(access: u32) -> Result<Owned, String> {
    let sa = SECURITY_ATTRIBUTES {
        nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
        lpSecurityDescriptor: null_mut(),
        bInheritHandle: 1,
    };
    let share = FILE_SHARE_READ | FILE_SHARE_WRITE;
    let h = unsafe { CreateFileW(wide("NUL").as_ptr(), access, share, &sa, OPEN_EXISTING, 0, null_mut()) };
    Owned::new(h).ok_or_else(|| last_error("NUL"))
}

fn inheritable_std(id: STD_HANDLE) -> Result<Owned, String> {
    unsafe {
        let (me, mut out) = (GetCurrentProcess(), null_mut());
        let own = GetStdHandle(id);
        let usable = !own.is_null() && own != INVALID_HANDLE_VALUE;
        if usable && DuplicateHandle(me, own, me, &mut out, 0, 1, DUPLICATE_SAME_ACCESS) != 0 {
            return Ok(Owned(out));
        }
    }
    open_nul(if id == STD_INPUT_HANDLE { GENERIC_READ } else { GENERIC_WRITE })
}

/// Starts the child already inside `job`, so it can never escape before assignment.
fn spawn(job: &Owned, command: &str, args: &GuardArgs) -> Result<Owned, String> {
    let stdin = if args.stdin { inheritable_std(STD_INPUT_HANDLE) } else { open_nul(GENERIC_READ) }?;
    let std_handles = [stdin, inheritable_std(STD_OUTPUT_HANDLE)?, inheritable_std(STD_ERROR_HANDLE)?];
    let handles: Vec<HANDLE> = std_handles.iter().map(|h| h.0).collect();
    let jobs = [job.0];
    unsafe {
        let mut bytes = 0usize;
        InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes);
        let mut buffer = vec![0usize; bytes.div_ceil(size_of::<usize>())];
        let list: LPPROC_THREAD_ATTRIBUTE_LIST = buffer.as_mut_ptr().cast();
        if InitializeProcThreadAttributeList(list, 2, 0, &mut bytes) == 0 {
            return Err(last_error("InitializeProcThreadAttributeList"));
        }
        let set = |attr: usize, value: &[HANDLE]| {
            let data = value.as_ptr().cast::<c_void>();
            UpdateProcThreadAttribute(list, 0, attr, data, size_of_val(value), null_mut(), null()) != 0
        };
        let result = if set(ATTR_JOB_LIST, &jobs) && set(ATTR_HANDLE_LIST, &handles) {
            let mut si: STARTUPINFOEXW = std::mem::zeroed();
            si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
            si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
            si.StartupInfo.hStdInput = handles[0];
            si.StartupInfo.hStdOutput = handles[1];
            si.StartupInfo.hStdError = handles[2];
            si.lpAttributeList = list;
            let mut pi: PROCESS_INFORMATION = std::mem::zeroed();
            let mut line = wide(command);
            let dir = args.cwd.as_deref().map(wide);
            // Sharing our own hidden console saves starting a second conhost (~20 ms).
            let no_window = if GetConsoleCP() == 0 { CREATE_NO_WINDOW } else { 0 };
            let flags = EXTENDED_STARTUPINFO_PRESENT | no_window | CREATE_UNICODE_ENVIRONMENT;
            let ok = CreateProcessW(
                null(),
                line.as_mut_ptr(),
                null(),
                null(),
                1,
                flags,
                null(),
                dir.as_ref().map_or(null(), |d| d.as_ptr()),
                &si.StartupInfo,
                &mut pi,
            );
            if ok == 0 {
                Err(last_error("CreateProcess"))
            } else {
                drop(Owned(pi.hThread));
                Ok(Owned(pi.hProcess))
            }
        } else {
            Err(last_error("UpdateProcThreadAttribute"))
        };
        DeleteProcThreadAttributeList(list);
        result
    }
}

fn query<T>(job: &Owned, class: JOBOBJECTINFOCLASS) -> T {
    unsafe {
        let mut info: T = std::mem::zeroed();
        QueryInformationJobObject(job.0, class, (&raw mut info).cast(), size_of::<T>() as u32, null_mut());
        info
    }
}

fn active_processes(job: &Owned) -> u32 {
    query::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>(job, JobObjectBasicAccountingInformation).ActiveProcesses
}

#[derive(Default)]
struct Outcome {
    reason: &'static str,
    code: u32,
    peak: usize,
    active: u32,
    error: Option<String>,
}

fn supervise(args: &GuardArgs, command: &str) -> Result<Outcome, String> {
    let parent = match open_parent() {
        Parent::Dead => return Ok(Outcome { reason: "parent_exit", code: CODE_PARENT_EXIT, ..Default::default() }),
        Parent::Alive(h) => Some(h),
        Parent::Unwatchable => None,
    };
    let job = create_job(args.memory_mb)?;
    let child = spawn(&job, command, args)?;
    if args.stdin {
        // Our copy would keep the pipe's read end open after the child is gone.
        unsafe { CloseHandle(GetStdHandle(STD_INPUT_HANDLE)) };
    }
    let mut waits = vec![child.0];
    waits.extend(parent.as_ref().map(|p| p.0));
    let timeout = if args.timeout_ms == 0 { INFINITE } else { args.timeout_ms.min(0xFFFF_FFFE) as u32 };
    let (reason, code) = unsafe {
        match WaitForMultipleObjects(waits.len() as u32, waits.as_ptr(), 0, timeout) {
            WAIT_OBJECT_0 => {
                let mut code = 0;
                GetExitCodeProcess(child.0, &mut code);
                ("exit", code)
            }
            WAIT_TIMEOUT => ("timeout", CODE_TIMEOUT),
            WAIT_FAILED => {
                let error = last_error("WaitForMultipleObjects");
                TerminateJobObject(job.0, CODE_SPAWN_ERROR);
                return Err(error);
            }
            _ => ("parent_exit", CODE_PARENT_EXIT),
        }
    };
    // Also after a normal exit: grandchildren must not outlive the root child.
    unsafe { TerminateJobObject(job.0, code) };
    let until = Instant::now() + Duration::from_millis(150);
    while active_processes(&job) > 0 && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(1));
    }
    let limits: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = query(&job, JobObjectExtendedLimitInformation);
    Ok(Outcome { reason, code, peak: limits.PeakJobMemoryUsed, active: active_processes(&job), error: None })
}

pub fn run(command_line: &str) -> i32 {
    let started = Instant::now();
    let (args, command) = match parse(command_line) {
        Ok(v) => v,
        Err(e) => {
            eprintln!("{e}");
            return 2;
        }
    };
    let out = supervise(&args, &command).unwrap_or_else(|e| Outcome {
        reason: "spawn_error",
        code: CODE_SPAWN_ERROR,
        error: Some(e),
        ..Default::default()
    });
    use std::io::Write;
    let mut stderr = std::io::stderr().lock();
    if let Some(nonce) = &args.nonce {
        let json = serde_json::json!({
            "reason": out.reason, "code": out.code, "peakJobMemoryBytes": out.peak,
            "activeProcesses": out.active, "elapsedMs": started.elapsed().as_millis() as u64, "error": out.error,
        });
        let _ = writeln!(stderr, "\n__REA_GUARD_{nonce}__{json}");
    } else if let Some(e) = &out.error {
        let _ = writeln!(stderr, "rea-core guard: {e}");
    }
    out.code as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_child_quoting_verbatim() {
        let line = r#""C:\a b\rea-core.exe" guard --memory-mb 512 --timeout-ms 1000 --cwd "C:\x -- y" --nonce n1 --stdin -- cmd.exe /d /s /c ""C:\p q\t.bat" "a""""#;
        let (a, rest) = parse(line).unwrap();
        assert_eq!((a.memory_mb, a.timeout_ms), (512, 1000));
        assert_eq!(a.cwd.as_deref(), Some(r"C:\x -- y"));
        assert_eq!((a.nonce.as_deref(), a.stdin), (Some("n1"), true));
        assert_eq!(rest, r#"cmd.exe /d /s /c ""C:\p q\t.bat" "a""""#);
    }

    #[test]
    fn rejects_bad_input_and_defaults_to_unlimited() {
        assert_eq!(parse("r guard -- x").unwrap(), (GuardArgs::default(), "x".into()));
        for bad in ["r guard x", "r guard --", "r guard --memory-mb a -- x", "r guard --what 1 -- x", "r guard --cwd"] {
            assert!(parse(bad).is_err(), "{bad}");
        }
    }
}
