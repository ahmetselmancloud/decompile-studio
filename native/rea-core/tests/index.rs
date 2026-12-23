//! Runs `index-l2` on this test program's own executable: a real PE with .pdata and strings.
use rusqlite::Connection;
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::process::Command;

const EXE: &str = env!("CARGO_BIN_EXE_rea-core");

/// The schema owner is Node; the statements are read from it so the two cannot drift apart.
fn database(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!("rea-index-{}-{name}.db", std::process::id()));
    let store = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../backend/binaryIndexStore.js");
    let script = format!(
        "import({}).then(({{BinaryIndexStore}}) => {{ const s = new BinaryIndexStore({}); s.upsertModule({{path:'x', quickFingerprint:'f'}}); s.close(); }})",
        serde_json::to_string(&format!("file:///{}", store.display().to_string().replace('\\', "/"))).unwrap(),
        serde_json::to_string(&path).unwrap(),
    );
    assert!(Command::new("node").args(["--no-warnings", "-e", &script]).status().unwrap().success());
    path
}

fn index(db: &Path, stop_after: Option<&str>) -> Option<Value> {
    let mut cmd = Command::new(EXE);
    cmd.args(["index-l2", EXE, "--module-id", "1", "--chunk-kb", "64", "--db"]).arg(db);
    if let Some(n) = stop_after {
        cmd.env("REA_CORE_TEST_STOP_AFTER", n);
    }
    let out = cmd.output().unwrap();
    out.status.success().then(|| serde_json::from_slice(out.stdout.split(|&b| b == b'\n').rev().nth(1).unwrap()).unwrap())
}

fn content(db: &Path) -> Vec<(i64, i64)> {
    let db = Connection::open(db).unwrap();
    ["strings", "edges", "edges_in", "fragments", "strings_fts_docsize", "functions_fts_docsize"]
        .iter()
        .map(|t| db.query_row(&format!("SELECT COUNT(*), 0 FROM {t}"), [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap())
        .chain([db.query_row("SELECT SUM(src_rva), SUM(dst_rva+site_rva) FROM edges", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap()])
        .collect()
}

#[test]
#[cfg(debug_assertions)]
fn a_killed_scan_continues_from_its_checkpoints() {
    let (whole, resumed) = (database("whole"), database("resumed"));
    let full = index(&whole, None).unwrap();
    assert!(full["edgeCount"].as_u64().unwrap() > 1000 && full["resumed"] == false, "{full}");
    assert!(index(&resumed, Some("3")).is_none(), "the run must stop halfway");
    let rest = index(&resumed, None).unwrap();
    assert_eq!(rest["resumed"], true);
    assert_eq!(rest["edgesByKind"], full["edgesByKind"]);
    // Three finished chunks are not decoded again.
    let saved = full["decodedBytes"].as_u64().unwrap() - rest["decodedBytes"].as_u64().unwrap();
    assert!(saved >= 3 * (64 << 10), "only {saved} bytes were reused");
    assert_eq!(content(&whole), content(&resumed));
    for db in [whole, resumed] {
        let c = Connection::open(&db).unwrap();
        c.execute_batch("INSERT INTO strings_fts(strings_fts) VALUES('integrity-check')").unwrap();
        drop(c);
        let _ = std::fs::remove_file(db);
    }
}

#[test]
fn check_db_reports_damage() {
    let path = std::env::temp_dir().join(format!("rea-damaged-{}.db", std::process::id()));
    let intact = |p: &Path| {
        let out = Command::new(EXE).arg("check-db").arg(p).output().unwrap();
        serde_json::from_slice::<Value>(&out.stdout).unwrap()["intact"] == true
    };
    let db = Connection::open(&path).unwrap();
    db.execute_batch("CREATE TABLE t(v); INSERT INTO t SELECT randomblob(3000) FROM (VALUES(1),(2),(3),(4),(5),(6));").unwrap();
    drop(db);
    assert!(intact(&path));
    let mut bytes = std::fs::read(&path).unwrap();
    bytes[4096..8192].fill(0xFF);
    std::fs::write(&path, bytes).unwrap();
    assert!(!intact(&path));
    let _ = std::fs::remove_file(path);
}
