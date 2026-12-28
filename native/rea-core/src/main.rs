mod diff;
mod disasm;
mod guard;
mod index;
mod inspect;
mod libmatch;
mod pe;
mod scan;

use serde_json::json;
use std::collections::HashMap;

const USAGE: &str = "rea-core guard --memory-mb <N> --timeout-ms <N> [--cwd <dir>] [--stdin] -- <cmd> [args...]
rea-core inspect-pe <path> [--max-functions <N>]
rea-core index-l2 <path> --db <sqlite> --module-id <id> [--max-code-mb <N>] [--max-strings <N>] [--stage l1|l2] [--chunk-kb <N>] [--lib-db <sqlite>]
rea-core check-db <sqlite>
rea-core disasm <path> --rva <hex> [--size <bytes>]
rea-core diff <old-db> --new-db <new-db> [--old-module <id>] [--new-module <id>] [--limit <N>]";

struct Args {
    path: String,
    flags: HashMap<String, String>,
}

impl Args {
    fn parse(argv: &[String], allowed: &[&str]) -> Result<Self, String> {
        let (path, rest) = argv.split_first().ok_or(USAGE)?;
        let mut flags = HashMap::new();
        for pair in rest.chunks(2) {
            match pair {
                [k, v] if allowed.contains(&k.as_str()) => flags.insert(k.clone(), v.clone()),
                _ => return Err(format!("geçersiz seçenek: {}\n{USAGE}", pair[0])),
            };
        }
        Ok(Self { path: path.clone(), flags })
    }
    fn number(&self, flag: &str) -> Result<Option<u64>, String> {
        let parse = |v: &String| match v.strip_prefix("0x") {
            Some(h) => u64::from_str_radix(h, 16),
            None => v.parse(),
        };
        self.flags.get(flag).map(|v| parse(v).map_err(|_| format!("{flag} sayı olmalı: {v}"))).transpose()
    }
}

fn dispatch(command: &str, argv: &[String]) -> Result<(), String> {
    match command {
        "inspect-pe" => {
            let a = Args::parse(argv, &["--max-functions"])?;
            let max = a.number("--max-functions")?.map_or(usize::MAX, |n| n as usize);
            println!("{}", inspect::run(&a.path, max)?);
        }
        "index-l2" => {
            let a = Args::parse(argv, &["--db", "--module-id", "--max-code-mb", "--max-strings", "--stage", "--chunk-kb", "--lib-db"])?;
            index::run(&index::Options {
                db: a.flags.get("--db").ok_or("--db gerekli")?.clone(),
                lib_db: a.flags.get("--lib-db").cloned(),
                module_id: a.number("--module-id")?.ok_or("--module-id gerekli")? as i64,
                max_code_mb: a.number("--max-code-mb")?.unwrap_or(0),
                max_strings: a.number("--max-strings")?.unwrap_or(2_000_000) as usize,
                l1_only: a.flags.get("--stage").is_some_and(|s| s == "l1"),
                chunk_bytes: a.number("--chunk-kb")?.map_or(scan::CHUNK_BYTES, |kb| kb.max(1) << 10),
                path: a.path,
            })?;
        }
        "disasm" => {
            let a = Args::parse(argv, &["--rva", "--size"])?;
            let rva = a.flags.get("--rva").ok_or("--rva gerekli")?;
            let rva = u32::from_str_radix(rva.trim_start_matches("0x"), 16).map_err(|_| format!("--rva hex olmalı: {rva}"))?;
            println!("{}", disasm::run(&a.path, rva, a.number("--size")?.map(|n| n.min(u32::MAX as u64) as u32))?);
        }
        "check-db" => {
            let a = Args::parse(argv, &[])?;
            println!("{}", json!({ "ok": true, "intact": index::quick_check(&a.path) }));
        }
        "diff" => {
            let a = Args::parse(argv, &["--new-db", "--old-module", "--new-module", "--limit"])?;
            let new_db = a.flags.get("--new-db").ok_or("--new-db gerekli")?.clone();
            println!(
                "{}",
                diff::run(&diff::Options {
                    new_db,
                    old_module: a.number("--old-module")?.map(|n| n as i64),
                    new_module: a.number("--new-module")?.map(|n| n as i64),
                    limit: a.number("--limit")?.map_or(500, |n| n as usize),
                    old_db: a.path,
                })?
            );
        }
        _ => return Err(USAGE.into()),
    }
    Ok(())
}

fn main() {
    let argv: Vec<String> = std::env::args_os().skip(1).map(|a| a.to_string_lossy().into_owned()).collect();
    let command = argv.first().map_or("", |s| s.as_str());
    if command == "guard" {
        std::process::exit(guard::run(&guard::raw_command_line()));
    }
    if let Err(e) = dispatch(command, argv.get(1..).unwrap_or(&[])) {
        println!("{}", json!({ "event": "error", "ok": false, "reason": e }));
        std::process::exit(1);
    }
}
