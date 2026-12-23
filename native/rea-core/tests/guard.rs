use std::process::Command;
use std::time::Instant;

const EXE: &str = env!("CARGO_BIN_EXE_rea-core");

fn report(stderr: &str) -> serde_json::Value {
    let line = stderr.lines().rev().find_map(|l| l.strip_prefix("__REA_GUARD_t__")).expect(stderr);
    serde_json::from_str(line).unwrap()
}

#[test]
fn passes_output_and_exit_code_through() {
    let out = Command::new(EXE).args(["guard", "--memory-mb", "256", "--nonce", "t", "--", "cmd.exe", "/d", "/c", "echo ok& exit 7"]).output().unwrap();
    assert_eq!(out.status.code(), Some(7));
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "ok");
    assert_eq!(report(&String::from_utf8_lossy(&out.stderr))["reason"], "exit");
}

#[test]
fn timeout_kills_the_whole_tree() {
    let started = Instant::now();
    let tree = "start /b ping -n 60 127.0.0.1 >nul & ping -n 60 127.0.0.1 >nul";
    let out = Command::new(EXE).args(["guard", "--timeout-ms", "500", "--nonce", "t", "--", "cmd.exe", "/d", "/c", tree]).output().unwrap();
    let r = report(&String::from_utf8_lossy(&out.stderr));
    assert_eq!((out.status.code(), r["reason"].as_str()), (Some(124), Some("timeout")));
    assert_eq!(r["activeProcesses"], 0);
    let cleanup = r["elapsedMs"].as_u64().unwrap() - 500;
    assert!(cleanup < 200, "cleanup {cleanup} ms, total {:?}", started.elapsed());
}

#[test]
fn parent_death_kills_the_tree() {
    let log = std::env::temp_dir().join(format!("rea-guard-{}.log", std::process::id()));
    // cmd starts the guard in the background and exits, which orphans the guard.
    let line = format!("start /b \"\" \"{EXE}\" guard --timeout-ms 20000 --nonce t -- ping -n 60 127.0.0.1 >nul 2>\"{}\" & ping -n 2 127.0.0.1 >nul", log.display());
    use std::os::windows::process::CommandExt;
    Command::new("cmd.exe").raw_arg(format!("/d /s /c \"{line}\"")).status().unwrap();
    let until = Instant::now() + std::time::Duration::from_secs(5);
    let mut text = String::new();
    while !text.contains("activeProcesses") && Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(20));
        text = std::fs::read_to_string(&log).unwrap_or_default();
    }
    let r = report(&text);
    let _ = std::fs::remove_file(&log);
    assert_eq!((r["reason"].as_str(), r["activeProcesses"].as_u64()), (Some("parent_exit"), Some(0)));
}

#[test]
fn memory_ceiling_and_spawn_errors_are_visible() {
    let out = Command::new(EXE).args(["guard", "--nonce", "t", "--", "no-such-program-rea.exe"]).output().unwrap();
    assert_eq!(out.status.code(), Some(126));
    assert!(report(&String::from_utf8_lossy(&out.stderr))["error"].is_string());
    let eat = "$l=@(); while($true){ $l += ,(New-Object byte[] 50MB) }";
    let out = Command::new(EXE)
        .args(["guard", "--memory-mb", "300", "--timeout-ms", "20000", "--nonce", "t", "--", "powershell.exe", "-NoProfile", "-Command", &format!("$ErrorActionPreference='Stop'; {eat}")])
        .output()
        .unwrap();
    let r = report(&String::from_utf8_lossy(&out.stderr));
    assert_eq!(r["reason"], "exit");
    assert_ne!(out.status.code(), Some(0));
    // Windows counts the refused 50 MB allocation in the peak.
    assert!(r["peakJobMemoryBytes"].as_u64().unwrap() < 360 << 20);
}

#[test]
fn two_hundred_forced_cancels_leave_no_orphans() {
    use std::io::Read;
    use std::process::Stdio;
    let mut times = Vec::new();
    for round in 0..200 {
        // cmd and ping both hold the write end of our pipe, so end-of-file proves that the whole tree is gone.
        let mut guard = Command::new(EXE)
            .args(["guard", "--timeout-ms", "60000", "--", "cmd.exe", "/d", "/c", "ping -n 60 127.0.0.1"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let mut out = guard.stdout.take().unwrap();
        let mut buffer = [0; 256];
        assert!(out.read(&mut buffer).unwrap() > 0, "ping did not start in round {round}");
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            while out.read(&mut buffer).is_ok_and(|n| n > 0) {}
            let _ = tx.send(());
        });
        let started = Instant::now();
        guard.kill().unwrap();
        rx.recv_timeout(std::time::Duration::from_secs(5)).unwrap_or_else(|_| panic!("orphan left in round {round}"));
        times.push(started.elapsed().as_millis());
        guard.wait().unwrap();
    }
    times.sort_unstable();
    println!("cancel ms: median {}, p95 {}, max {}", times[100], times[190], times[199]);
    assert!(times[190] <= 200, "p95 {} ms", times[190]);
}
