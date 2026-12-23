//! `index-l2`: writes the static index of one module into the shared SQLite WAL database.
//! The schema is owned by backend/binaryIndexStore.js; this process only fills it.
use crate::inspect::limitation;
use crate::pe::*;
use crate::scan::*;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::time::{Duration, Instant};

const SCHEMA_VERSION: i64 = 2;
/// Small transactions: the app writes to the same database and must never wait long for the lock.
const TX_ROWS: usize = 10_000;
const FTS_FULL_LIMIT: usize = 50_000;
const NOW: &str = "strftime('%Y-%m-%dT%H:%M:%fZ','now')";
const MAX_TABLE: usize = 65_536;

pub struct Options {
    pub path: String,
    pub db: String,
    pub module_id: i64,
    pub max_code_mb: u64,
    pub max_strings: usize,
    pub l1_only: bool,
}

type Res<T> = Result<T, Box<dyn std::error::Error>>;

struct Writer {
    db: Connection,
    module: i64,
}

impl Writer {
    fn open(o: &Options) -> Res<Self> {
        let db = Connection::open_with_flags(&o.db, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        db.busy_timeout(Duration::from_secs(15))?;
        db.execute_batch("PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-128000; PRAGMA foreign_keys=ON;")?;
        let version: i64 = db.query_row("PRAGMA user_version", [], |r| r.get(0))?;
        if version < SCHEMA_VERSION {
            return Err(format!("indeks şeması eski (v{version}); uygulama önce yükseltmeli").into());
        }
        Ok(Self { db, module: o.module_id })
    }

    fn batches<T>(&mut self, sql: &str, rows: &[T], mut bind: impl FnMut(&mut rusqlite::CachedStatement, &T, i64) -> rusqlite::Result<()>) -> Res<()> {
        let module = self.module;
        for part in rows.chunks(TX_ROWS) {
            let tx = self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            {
                let mut st = tx.prepare_cached(sql)?;
                for row in part {
                    bind(&mut st, row, module)?;
                }
            }
            tx.commit()?;
        }
        Ok(())
    }

    /// Clears a table (and its FTS shadow, by rowid) in short transactions.
    fn clear(&mut self, table: &str, fts: Option<&str>) -> Res<()> {
        let pick = format!("SELECT id FROM {table} WHERE module_id=?1 ORDER BY id LIMIT {TX_ROWS}");
        loop {
            let tx = self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if let Some(fts) = fts {
                tx.execute(&format!("DELETE FROM {fts} WHERE rowid IN ({pick})"), [self.module])?;
            }
            let n = tx.execute(&format!("DELETE FROM {table} WHERE id IN ({pick})"), [self.module])?;
            tx.commit()?;
            if n < TX_ROWS {
                return Ok(());
            }
        }
    }

    fn clear_edges_in(&mut self) -> Res<()> {
        const KEY: &str = "dst_rva,kind,src_rva,site_rva";
        let sql = format!("DELETE FROM edges_in WHERE module_id=?1 AND ({KEY}) IN (SELECT {KEY} FROM edges_in WHERE module_id=?1 LIMIT {TX_ROWS})");
        while self.db.execute(&sql, [self.module])? == TX_ROWS {}
        Ok(())
    }

    fn has_table(&self, name: &str) -> Res<bool> {
        Ok(self.db.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1", [name], |_| Ok(())).optional()?.is_some())
    }

    fn next_id(&self, table: &str) -> Res<i64> {
        Ok(self.db.query_row(&format!("SELECT COALESCE(MAX(seq),0)+1 FROM sqlite_sequence WHERE name='{table}'"), [], |r| r.get(0))?)
    }

    fn stage(&self, stage: &str, status: &str, progress: f64, detail: &str) -> Res<()> {
        self.db
            .prepare_cached(&format!(
                "INSERT INTO stage_progress (module_id,stage,status,progress,detail,updated_at) VALUES (?1,?2,?3,?4,?5,{NOW})
                 ON CONFLICT(module_id,stage) DO UPDATE SET status=excluded.status, progress=excluded.progress, detail=excluded.detail, updated_at=excluded.updated_at"
            ))?
            .execute(params![self.module, stage, status, progress, detail])?;
        emit(json!({ "event": "stage", "stage": stage, "status": status, "progress": progress, "detail": detail }));
        Ok(())
    }

    fn scan_run(&self, stage: &str, chunk: i64, status: &str, flags: &str) -> Res<()> {
        self.db
            .prepare_cached("INSERT INTO scan_runs (module_id,stage,chunk,status,capped_flags) VALUES (?1,?2,?3,?4,?5)")?
            .execute(params![self.module, stage, chunk, status, flags])?;
        Ok(())
    }

    fn write_functions(&mut self, fns: &[NamedFn], imports: &[Import], exports: &[Export]) -> Res<()> {
        self.db.execute("UPDATE modules SET stage_l1=0 WHERE id=?1", [self.module])?;
        let fts = self.has_table("functions_fts")?;
        self.clear("functions", fts.then_some("functions_fts"))?;
        self.clear("links", None)?;
        struct Row<'a> {
            begin: u32,
            end: u32,
            name: std::borrow::Cow<'a, str>,
            source: &'a str,
            external: bool,
        }
        let own = fns.iter().map(|f| Row { begin: f.begin, end: f.end, name: (&f.name).into(), source: f.source, external: false });
        let ext = imports.iter().map(|i| Row {
            begin: 0,
            end: 0,
            name: format!("{}::{}", i.dll, i.name).into(),
            source: if i.delayed { "delay_import" } else { "import" },
            external: true,
        });
        let rows: Vec<Row> = own.chain(ext).collect();
        let named = |r: &Row| !r.name.starts_with("sub_");
        let named_count = rows.iter().filter(|r| named(r)).count();
        let first = self.next_id("functions")?;
        let mut id = first;
        self.batches(
            "INSERT INTO functions (id,module_id,rva,end_rva,size,name,name_source,is_external,sort_rank) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            &rows,
            |st, r, m| {
                let rank = match r.source {
                    _ if r.external => 3,
                    "export" | "entry" => 0,
                    _ if named(r) => 1,
                    _ => 2,
                };
                st.execute(params![id, m, r.begin, r.end, r.end - r.begin, r.name, r.source, r.external, rank])?;
                id += 1;
                Ok(())
            },
        )?;
        if fts {
            let all = rows.len() <= FTS_FULL_LIMIT;
            let picked: Vec<(i64, &Row)> = (first..).zip(&rows).filter(|(_, r)| all || named(r)).collect();
            self.batches("INSERT INTO functions_fts (rowid,module_id,fn_id,name) VALUES (?1,?2,?1,?3)", &picked, |st, (id, r), m| {
                st.execute(params![id, m, r.name]).map(drop)
            })?;
        }
        const LINK: &str = "INSERT INTO links (module_id,direction,target_module,symbol_name,ordinal,rva,iat_rva,kind) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)";
        self.batches(LINK, imports, |st, i, m| {
            let kind = if i.delayed { "delay_import" } else { "import" };
            st.execute(params![m, "import", i.dll, i.name, i.ordinal, 0, i.iat_rva, kind]).map(drop)
        })?;
        self.batches(LINK, exports, |st, e, m| {
            let kind = if e.forwarder.is_some() { "forwarder" } else { "export" };
            st.execute(params![m, "export", None::<&str>, e.name, e.ordinal, e.rva, 0, kind]).map(drop)
        })?;
        self.db.execute(
            &format!("UPDATE modules SET function_count=?2,named_count=?3,external_count=?4,link_count=?5,stage_l1=1,updated_at={NOW} WHERE id=?1"),
            params![self.module, rows.len() as i64, named_count as i64, imports.len() as i64, (imports.len() + exports.len()) as i64],
        )?;
        self.stage("L1", "done", 1.0, &format!("{} fonksiyon", rows.len()))
    }

    fn write_strings(&mut self, strings: &[FoundString]) -> Res<()> {
        let fts = self.has_table("strings_fts")?;
        self.clear("strings", fts.then_some("strings_fts"))?;
        let first = self.next_id("strings")?;
        let rows: Vec<(i64, &FoundString)> = (first..).zip(strings).collect();
        self.batches("INSERT INTO strings (id,module_id,file_offset,rva,encoding,value) VALUES (?1,?2,?3,?4,?5,?6)", &rows, |st, (id, s), m| {
            st.execute(params![id, m, s.file_offset, s.rva, if s.wide { "utf16le" } else { "ascii" }, s.value]).map(drop)
        })?;
        if fts {
            self.batches("INSERT INTO strings_fts (rowid,module_id,string_id,value) VALUES (?1,?2,?1,?3)", &rows, |st, (id, s), m| {
                st.execute(params![id, m, s.value]).map(drop)
            })?;
        }
        self.db.execute("UPDATE modules SET string_count=?2 WHERE id=?1", params![self.module, strings.len() as i64])?;
        Ok(())
    }
}

fn emit(v: Value) {
    use std::io::Write;
    let _ = writeln!(std::io::stdout().lock(), "{v}");
}

fn ratio(part: u64, whole: u64) -> f64 {
    // Rounded down so an incomplete scan can never display as 100 %.
    if whole == 0 { 1.0 } else { (part as f64 / whole as f64 * 1000.0).floor().min(1000.0) / 1000.0 }
}

pub fn run(o: &Options) -> Result<(), String> {
    index(o).map_err(|e| {
        let message = e.to_string();
        if let Ok(w) = Writer::open(o) {
            let _ = w.stage("L2", "failed", 0.0, &message);
        }
        message
    })
}

fn index(o: &Options) -> Res<()> {
    let started = Instant::now();
    let file = std::fs::File::open(&o.path)?;
    let map = unsafe { memmap2::Mmap::map(&file)? };
    let pe = Pe::parse(&map)?;
    let pdata = read_pdata(&pe);
    let (imports, _) = imports(&pe, MAX_TABLE);
    let (exports, _) = exports(&pe, MAX_TABLE);
    let named = named_functions(&pe, &pdata, &exports);

    let mut w = Writer::open(o)?;
    let (l1, old): (bool, String) = w
        .db
        .query_row("SELECT stage_l1, limitations_json FROM modules WHERE id=?1", [o.module_id], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()?
        .ok_or("modül kaydı bulunamadı")?;
    if !l1 {
        w.write_functions(&named, &imports, &exports)?;
    }
    let l1_ms = started.elapsed().as_millis() as u64;
    if o.l1_only {
        emit(json!({ "event": "done", "ok": true, "functionCount": named.len(), "l1Ms": l1_ms, "elapsedMs": l1_ms }));
        return Ok(());
    }

    w.db.execute("UPDATE modules SET stage_l2=0 WHERE id=?1", [o.module_id])?;
    w.clear("scan_runs", None)?;
    w.stage("L2", "running", 0.0, "string taraması")?;
    w.db.execute("DELETE FROM fragments WHERE module_id=?1", [o.module_id])?;
    w.batches("INSERT OR REPLACE INTO fragments (module_id,begin_rva,end_rva,parent_rva) VALUES (?1,?2,?3,?4)", &pdata.fragments, |st, f, m| {
        st.execute(params![m, f.begin, f.end, f.parent]).map(drop)
    })?;

    let strings = scan_strings(&pe, o.max_strings);
    w.write_strings(&strings.items)?;
    w.scan_run("strings", 0, "done", if strings.capped { "l2_strings_capped" } else { "" })?;
    w.stage("L2", "running", 0.3, "çağrı ve referans taraması")?;

    let supported = pe.machine == AMD64;
    let mut code = if supported {
        let index = CodeIndex {
            pe: &pe,
            owners: Owners::new(&pdata),
            starts: named.iter().map(|f| f.begin).collect(),
            iat: imports.iter().map(|i| i.iat_rva).collect(),
            guard: guard_slots(&pe),
            strings: strings.items.iter().map(|s| s.rva).collect(),
            relocs: relocations(&pe),
        };
        let mut done = Vec::new();
        let scan = index.scan(o.max_code_mb << 20, |chunk, total| {
            done.push(chunk);
            emit(json!({ "event": "progress", "stage": "L2", "progress": 0.3 + 0.3 * done.len() as f64 / total as f64 }));
        });
        for chunk in done {
            w.scan_run("code", chunk as i64, "done", "")?;
        }
        scan
    } else {
        CodeScan { edges: vec![], hashes: vec![], scanned: 0, total: 1, capped: false }
    };
    w.stage("L2", "running", 0.6, "ilişkiler yazılıyor")?;
    w.clear("edges", None)?;
    w.clear_edges_in()?;
    // Each table is written in its own key order; random order rewrites most index pages in every transaction.
    code.edges.sort_unstable_by_key(|e| (e.src, e.site));
    w.batches("INSERT INTO edges (module_id,src_rva,dst_rva,kind,confidence,site_rva) VALUES (?1,?2,?3,?4,?5,?6)", &code.edges, |st, e, m| {
        st.execute(params![m, e.src, e.dst, e.kind.name(), e.kind.confidence(), e.site]).map(drop)
    })?;
    code.edges.sort_unstable_by_key(|e| (e.dst, e.kind.name(), e.src, e.site));
    w.batches("INSERT OR IGNORE INTO edges_in (module_id,dst_rva,kind,src_rva,site_rva,confidence) VALUES (?1,?2,?3,?4,?5,?6)", &code.edges, |st, e, m| {
        st.execute(params![m, e.dst, e.kind.name(), e.src, e.site, e.kind.confidence()]).map(drop)
    })?;
    w.batches("UPDATE functions SET body_hash=?3 WHERE module_id=?1 AND rva=?2", &code.hashes, |st, (rva, hash), m| {
        st.execute(params![m, rva, hash]).map(drop)
    })?;

    let (code_ratio, string_ratio) = (ratio(code.scanned, code.total), ratio(strings.scanned, strings.total));
    let mut limits: Vec<Value> = serde_json::from_str(&old).unwrap_or_default();
    limits.retain(|l| !l["code"].as_str().unwrap_or("").starts_with("l2_"));
    let mut flags = Vec::new();
    for (when, code, message) in [
        (code.capped, "l2_code_scan_capped", format!("L2 kod taraması sınırda durdu: kodun %{:.0} kadarı tarandı.", code_ratio * 100.0)),
        (strings.capped, "l2_strings_capped", format!("L2 string taraması sınırda durdu: bölümlerin %{:.0} kadarı tarandı.", string_ratio * 100.0)),
        (!supported, "l2_arch_unsupported", "Bu mimaride çağrı/referans grafiği çıkarılamıyor (yalnızca x64).".into()),
    ] {
        if when {
            flags.push(code);
            limits.push(limitation(code, "info", &message));
        }
    }
    let counts: serde_json::Map<String, Value> = Kind::ALL
        .iter()
        .map(|k| (k.name().to_string(), code.edges.iter().filter(|e| e.kind == *k).count().into()))
        .collect();
    w.db.execute(
        &format!("UPDATE modules SET stage_l2=1,l2_code_ratio=?2,l2_string_ratio=?3,limitations_json=?4,updated_at={NOW} WHERE id=?1"),
        params![o.module_id, code_ratio, string_ratio, Value::from(limits.clone()).to_string()],
    )?;
    w.scan_run("L2", -1, "done", &flags.join(","))?;
    w.stage("L2", "done", 1.0, &format!("{} ilişki · {} string", code.edges.len(), strings.items.len()))?;
    // Keeps the WAL small; harmless when a reader blocks truncation.
    let _ = w.db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()));
    emit(json!({
        "event": "done", "ok": true, "functionCount": named.len(), "fragmentCount": pdata.fragments.len(),
        "stringCount": strings.items.len(), "edgeCount": code.edges.len(), "edgesByKind": counts,
        "codeRatio": code_ratio, "stringRatio": string_ratio, "cappedFlags": flags, "limitations": limits,
        "l1Ms": l1_ms, "elapsedMs": started.elapsed().as_millis() as u64,
    }));
    Ok(())
}
