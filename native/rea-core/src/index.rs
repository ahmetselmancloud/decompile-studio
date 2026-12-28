//! `index-l2`: writes the static index of one module into the shared SQLite WAL database.
//! The schema is owned by backend/binaryIndexStore.js; this process only fills it.
use crate::inspect::limitation;
use crate::libmatch;
use crate::pe::*;
use crate::scan::*;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::time::{Duration, Instant};

const SCHEMA_VERSION: i64 = 7;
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
    /// Shared store of body hashes learned from functions whose library is known by path.
    pub lib_db: Option<String>,
    pub chunk_bytes: u64,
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
        if version != SCHEMA_VERSION {
            return Err(format!("indeks şeması uyumsuz (v{version}, beklenen v{SCHEMA_VERSION})").into());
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

    /// Like `batches`, but records progress in the same transaction so an interrupted run continues where it stopped.
    /// `rows` must have the same content and order in every run.
    fn resumable<T>(&mut self, step: &str, sql: &str, rows: &[T], mut bind: impl FnMut(&mut rusqlite::CachedStatement, &T, i64) -> rusqlite::Result<()>) -> Res<()> {
        let module = self.module;
        let mut done = self.mark(step)?.unwrap_or(0) as usize;
        while done < rows.len() {
            let part = &rows[done..rows.len().min(done + TX_ROWS)];
            let tx = self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            {
                let mut st = tx.prepare_cached(sql)?;
                for row in part {
                    bind(&mut st, row, module)?;
                }
            }
            done += part.len();
            set_mark(&tx, module, step, done as i64)?;
            tx.commit()?;
        }
        Ok(())
    }

    fn mark(&self, step: &str) -> Res<Option<i64>> {
        Ok(self.db.query_row("SELECT chunk FROM scan_runs WHERE module_id=?1 AND stage=?2", params![self.module, step], |r| r.get(0)).optional()?)
    }

    /// Fills an external-content FTS table from its base table, resuming after the last indexed row.
    /// `+module_id` keeps SQLite on the rowid; the module index would be scanned in full for every batch.
    fn fill_fts(&mut self, step: &str, table: &str, column: &str, only: &str) -> Res<()> {
        let fts = format!("{table}_fts");
        if !self.has_table(&fts)? {
            return Ok(());
        }
        let mut last = self.mark(step)?.unwrap_or(0);
        loop {
            let tx = self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            let end: Option<i64> = tx.query_row(
                &format!("SELECT MAX(id) FROM (SELECT id FROM {table} WHERE +module_id=?1 AND id>?2 ORDER BY id LIMIT {TX_ROWS})"),
                [self.module, last],
                |r| r.get(0),
            )?;
            let Some(end) = end else { return Ok(()) };
            tx.execute(
                &format!("INSERT INTO {fts} (rowid,{column}) SELECT id,{column} FROM {table} WHERE +module_id=?1 AND id>?2 AND id<=?3 {only}"),
                [self.module, last, end],
            )?;
            set_mark(&tx, self.module, step, end)?;
            tx.commit()?;
            last = end;
        }
    }

    /// Clears a table (and its external-content FTS entries) in short transactions.
    fn clear(&mut self, table: &str, fts_column: Option<&str>) -> Res<()> {
        let pick = format!("SELECT id FROM {table} WHERE +module_id=?1 ORDER BY id LIMIT {TX_ROWS}");
        loop {
            let tx = self.db.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
            if let Some(column) = fts_column {
                // Only rows that were really indexed may be removed, otherwise the FTS index is damaged.
                let sql = format!(
                    "INSERT INTO {table}_fts ({table}_fts,rowid,{column}) SELECT 'delete',id,{column} FROM {table}
                     WHERE id IN ({pick}) AND id IN (SELECT id FROM {table}_fts_docsize)"
                );
                tx.execute(&sql, [self.module])?;
            }
            let n = tx.execute(&format!("DELETE FROM {table} WHERE id IN ({pick})"), [self.module])?;
            tx.commit()?;
            if n < TX_ROWS {
                return Ok(());
            }
        }
    }

    fn clear_edges(&mut self) -> Res<()> {
        for (table, key) in [("edges", "src_rva,kind,dst_rva,site_rva"), ("edges_in", "dst_rva,kind,src_rva,site_rva")] {
            let sql = format!("DELETE FROM {table} WHERE module_id=?1 AND ({key}) IN (SELECT {key} FROM {table} WHERE module_id=?1 LIMIT {TX_ROWS})");
            while self.db.execute(&sql, [self.module])? == TX_ROWS {}
        }
        Ok(())
    }

    /// Query statistics and one FTS segment instead of many. Merges in small steps: a single 'optimize'
    /// would hold the write lock while the app waits for it on its main thread.
    fn optimize(&mut self) -> Res<()> {
        self.db.execute_batch("PRAGMA optimize")?;
        for fts in ["strings_fts", "functions_fts"] {
            if !self.has_table(fts)? {
                continue;
            }
            let mut st = self.db.prepare(&format!("INSERT INTO {fts}({fts},rank) VALUES('merge',?1)"))?;
            let mut pages = -500; // negative: collects every segment first, as 'optimize' does
            loop {
                let before = self.db.total_changes();
                st.execute([pages])?;
                if self.db.total_changes() - before < 2 {
                    break;
                }
                pages = 500;
            }
        }
        Ok(())
    }

    fn has_table(&self, name: &str) -> Res<bool> {
        Ok(self.db.query_row("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1", [name], |_| Ok(())).optional()?.is_some())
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
        self.clear("functions", fts.then_some("name"))?;
        self.clear("links", None)?;
        self.clear("scan_runs", None)?;
        // Filling an empty table is 1.5 s faster on 830k functions without this index; `index` builds it afterwards.
        if self.db.query_row("SELECT 1 FROM functions LIMIT 1", [], |_| Ok(())).optional()?.is_none() {
            self.db.execute_batch("DROP INDEX IF EXISTS idx_fn_name")?;
        }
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
        self.batches(
            "INSERT INTO functions (module_id,rva,end_rva,size,name,name_source,is_external,sort_rank) VALUES (?1,?2,?3,?4,?5,?6,?7,?8)",
            &rows,
            |st, r, m| {
                let rank = match r.source {
                    _ if r.external => 3,
                    "export" | "entry" => 0,
                    _ if named(r) => 1,
                    _ => 2,
                };
                st.execute(params![m, r.begin, r.end, r.end - r.begin, r.name, r.source, r.external, rank]).map(drop)
            },
        )?;
        self.fill_fts("functions_fts", "functions", "name", if rows.len() <= FTS_FULL_LIMIT { "" } else { "AND substr(name,1,4)<>'sub_'" })?;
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
        self.resumable("strings_rows", "INSERT INTO strings (module_id,file_offset,rva,encoding,value) VALUES (?1,?2,?3,?4,?5)", strings, |st, s, m| {
            st.execute(params![m, s.file_offset, s.rva, if s.wide { "utf16le" } else { "ascii" }, s.value]).map(drop)
        })?;
        self.fill_fts("strings_fts", "strings", "value", "")?;
        self.db.execute("UPDATE modules SET string_count=?2 WHERE id=?1", params![self.module, strings.len() as i64])?;
        Ok(())
    }

    fn write_lib_matches(&mut self, named: &[NamedFn], strings: &[FoundString], code: &CodeScan, lib_db: Option<&str>) -> Res<usize> {
        let mut functions: Vec<_> = named.iter().map(|f| libmatch::Func { rva: f.begin, size: f.end - f.begin, name: &f.name }).collect();
        functions.sort_unstable_by_key(|f| f.rva);
        functions.dedup_by_key(|f| f.rva);
        let mut values: Vec<_> = strings.iter().map(|s| (s.rva, s.value.as_str())).collect();
        values.sort_unstable();
        let pick = |kinds: &[Kind]| code.edges.iter().filter(|e| kinds.contains(&e.kind)).map(|e| (e.src, e.dst)).collect::<Vec<_>>();
        // The library store is an extra: without it only the hash layer is lost.
        let store = lib_db.and_then(|p| open_lib_db(p).ok());
        let known = store.as_ref().and_then(|db| known_hashes(db, &code.hashes).ok()).unwrap_or_default();
        let input = libmatch::Input {
            functions: &functions,
            strings: &values,
            string_refs: &pick(&[Kind::StringXref]),
            calls: &pick(&[Kind::CallDirect, Kind::TailCall, Kind::LeafCandidate]),
            hashes: &code.hashes,
            known: &known,
        };
        let tags = libmatch::tag(&input);
        while self.db.execute(
            &format!("UPDATE functions SET lib_match=NULL WHERE id IN (SELECT id FROM functions WHERE module_id=?1 AND lib_match IS NOT NULL LIMIT {TX_ROWS})"),
            [self.module],
        )? == TX_ROWS {}
        self.batches("UPDATE functions SET lib_match=?3 WHERE module_id=?1 AND rva=?2", &tags, |st, t, m| {
            let confidence = (f64::from(t.confidence) * 100.0).round() / 100.0;
            let value = json!({ "lib": t.lib, "layer": t.layer, "confidence": confidence, "candidates": t.candidates });
            st.execute(params![m, t.rva, value.to_string()]).map(drop)
        })?;
        if let Some(mut db) = store {
            let _ = learn(&mut db, &libmatch::learnable(&input, &tags));
        }
        Ok(tags.iter().filter(|t| !t.lib.is_empty()).count())
    }

    /// Scan pieces saved by an interrupted run.
    fn saved_chunks(&self) -> Res<HashMap<usize, Chunk>> {
        let mut st = self.db.prepare("SELECT chunk,data FROM scan_runs WHERE module_id=?1 AND stage='code' AND data IS NOT NULL")?;
        let rows = st.query_map([self.module], |r| Ok((r.get::<_, i64>(0)? as usize, r.get::<_, Vec<u8>>(1)?)))?;
        let mut out = HashMap::new();
        for row in rows {
            let (index, data) = row?;
            if let Some(chunk) = Chunk::decode(index, &data) {
                out.insert(index, chunk);
            }
        }
        Ok(out)
    }
}

fn open_lib_db(path: &str) -> rusqlite::Result<Connection> {
    let db = Connection::open(path)?;
    db.busy_timeout(Duration::from_secs(5))?;
    db.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
         CREATE TABLE IF NOT EXISTS libhash (hash TEXT NOT NULL, lib TEXT NOT NULL, name TEXT NOT NULL, PRIMARY KEY (hash,lib)) WITHOUT ROWID;",
    )?;
    Ok(db)
}

fn known_hashes(db: &Connection, hashes: &[(u32, String)]) -> rusqlite::Result<HashMap<String, Vec<(String, String)>>> {
    let own: std::collections::HashSet<&str> = hashes.iter().map(|h| h.1.as_str()).collect();
    let mut out: HashMap<String, Vec<(String, String)>> = HashMap::new();
    let mut st = db.prepare("SELECT hash,lib,name FROM libhash")?;
    let mut rows = st.query([])?;
    while let Some(row) = rows.next()? {
        let hash = row.get_ref(0)?.as_str()?;
        if own.contains(hash) {
            out.entry(hash.to_string()).or_default().push((row.get(1)?, row.get(2)?));
        }
    }
    Ok(out)
}

fn learn(db: &mut Connection, rows: &[(&str, String, &str)]) -> rusqlite::Result<()> {
    let tx = db.transaction()?;
    {
        let mut st = tx.prepare("INSERT OR IGNORE INTO libhash (hash,lib,name) VALUES (?1,?2,?3)")?;
        for (hash, lib, name) in rows {
            st.execute(params![hash, lib, name])?;
        }
    }
    tx.commit()
}

fn set_mark(db: &Connection, module: i64, step: &str, value: i64) -> rusqlite::Result<()> {
    let n = db.prepare_cached("UPDATE scan_runs SET chunk=?3 WHERE module_id=?1 AND stage=?2")?.execute(params![module, step, value])?;
    if n == 0 {
        db.prepare_cached("INSERT INTO scan_runs (module_id,stage,chunk,status) VALUES (?1,?2,?3,'done')")?.execute(params![module, step, value])?;
    }
    Ok(())
}

/// False for a damaged file. Runs here because a large index takes seconds to check.
pub fn quick_check(path: &str) -> bool {
    Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_WRITE)
        .and_then(|db| {
            db.busy_timeout(Duration::from_secs(5))?;
            db.query_row("PRAGMA quick_check(1)", [], |r| r.get::<_, String>(0))
        })
        .is_ok_and(|r| r == "ok")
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
    w.db.execute_batch("CREATE INDEX IF NOT EXISTS idx_fn_name ON functions (module_id, name COLLATE NOCASE)")?;
    if o.l1_only {
        emit(json!({ "event": "done", "ok": true, "functionCount": named.len(), "l1Ms": l1_ms, "elapsedMs": l1_ms }));
        return Ok(());
    }

    w.db.execute("UPDATE modules SET stage_l2=0 WHERE id=?1", [o.module_id])?;
    // A run with other limits produces other rows, so its partial result cannot be continued.
    let config = format!("{}|{}|{}|{}", env!("CARGO_PKG_VERSION"), o.max_code_mb, o.max_strings, o.chunk_bytes);
    let resumed = w
        .db
        .query_row("SELECT 1 FROM scan_runs WHERE module_id=?1 AND stage='config' AND capped_flags=?2", params![o.module_id, config], |_| Ok(()))
        .optional()?
        .is_some();
    if !resumed {
        w.clear("scan_runs", None)?;
        let fts = w.has_table("strings_fts")?;
        w.clear("strings", fts.then_some("value"))?;
        w.clear_edges()?;
        w.db.execute("DELETE FROM fragments WHERE module_id=?1", [o.module_id])?;
        w.scan_run("config", 0, "done", &config)?;
    }
    w.stage("L2", "running", 0.0, "string taraması")?;
    w.resumable("fragments", "INSERT OR REPLACE INTO fragments (module_id,begin_rva,end_rva,parent_rva) VALUES (?1,?2,?3,?4)", &pdata.fragments, |st, f, m| {
        st.execute(params![m, f.begin, f.end, f.parent]).map(drop)
    })?;

    let strings = scan_strings(&pe, o.max_strings);
    w.write_strings(&strings.items)?;
    w.stage("L2", "running", 0.3, "çağrı ve referans taraması")?;

    let supported = pe.machine == AMD64;
    let mut string_ranges: Vec<_> = strings.items.iter().map(|s| s.range()).collect();
    string_ranges.sort_unstable();
    let mut code = if supported {
        let index = CodeIndex {
            pe: &pe,
            owners: Owners::new(&pdata),
            starts: named.iter().map(|f| f.begin).collect(),
            iat: imports.iter().map(|i| i.iat_rva).collect(),
            guard: guard_slots(&pe),
            strings: string_ranges,
            relocs: relocations(&pe),
        };
        let saved = w.saved_chunks()?;
        let mut finished = saved.len();
        #[cfg(debug_assertions)]
        let stop_after: Option<usize> = std::env::var("REA_CORE_TEST_STOP_AFTER").ok().and_then(|v| v.parse().ok());
        index.scan(o.max_code_mb << 20, o.chunk_bytes, saved, |chunk, total| -> Res<()> {
            w.db.prepare_cached("INSERT INTO scan_runs (module_id,stage,chunk,status,data) VALUES (?1,'code',?2,'done',?3)")?
                .execute(params![o.module_id, chunk.index as i64, chunk.encode()])?;
            finished += 1;
            #[cfg(debug_assertions)]
            if stop_after == Some(finished) {
                std::process::exit(9);
            }
            emit(json!({ "event": "progress", "stage": "L2", "progress": 0.3 + 0.3 * finished as f64 / total as f64 }));
            Ok(())
        })?
    } else {
        CodeScan { edges: vec![], hashes: vec![], scanned: 0, total: 1, capped: false, decoded: 0 }
    };
    w.stage("L2", "running", 0.6, "ilişkiler yazılıyor")?;
    // Each table is written in its own key order; random order rewrites most index pages in every transaction.
    code.edges.sort_unstable_by_key(|e| (e.src, e.kind.name(), e.dst, e.site));
    w.resumable("edges", "INSERT OR IGNORE INTO edges (module_id,src_rva,dst_rva,kind,confidence,site_rva) VALUES (?1,?2,?3,?4,?5,?6)", &code.edges, |st, e, m| {
        st.execute(params![m, e.src, e.dst, e.kind.name(), e.kind.confidence(), e.site]).map(drop)
    })?;
    code.edges.sort_unstable_by_key(|e| (e.dst, e.kind.name(), e.src, e.site));
    w.resumable("edges_in", "INSERT OR IGNORE INTO edges_in (module_id,dst_rva,kind,src_rva,site_rva,confidence) VALUES (?1,?2,?3,?4,?5,?6)", &code.edges, |st, e, m| {
        st.execute(params![m, e.dst, e.kind.name(), e.src, e.site, e.kind.confidence()]).map(drop)
    })?;
    w.resumable("hashes", "UPDATE functions SET body_hash=?3 WHERE module_id=?1 AND rva=?2", &code.hashes, |st, (rva, hash), m| {
        st.execute(params![m, rva, hash]).map(drop)
    })?;
    // Built after the updates: "is this body unique?" otherwise scans the whole table (190 ms on 830k functions).
    w.db.execute_batch("CREATE INDEX IF NOT EXISTS idx_fn_hash ON functions (module_id, body_hash)").map_err(|e| e.to_string())?;
    w.stage("L2", "running", 0.95, "kütüphane kodu ayırt ediliyor")?;
    let lib_count = w.write_lib_matches(&named, &strings.items, &code, o.lib_db.as_deref())?;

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
    w.db.execute("DELETE FROM scan_runs WHERE module_id=?1 AND stage='code'", [o.module_id])?;
    w.scan_run("L2", -1, "done", &flags.join(","))?;
    w.stage("L2", "done", 1.0, &format!("{} ilişki · {} string", code.edges.len(), strings.items.len()))?;
    let done_at = Instant::now();
    // The index is already complete; a busy database only leaves it less compact.
    let _ = w.optimize();
    let optimize_ms = done_at.elapsed().as_millis() as u64;
    // Keeps the WAL small; harmless when a reader blocks truncation.
    let _ = w.db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()));
    emit(json!({
        "event": "done", "ok": true, "functionCount": named.len(), "fragmentCount": pdata.fragments.len(),
        "libraryFunctions": lib_count, "stringCount": strings.items.len(), "edgeCount": code.edges.len(), "edgesByKind": counts,
        "decodedBytes": code.decoded, "resumed": resumed, "codeRatio": code_ratio, "stringRatio": string_ratio, "cappedFlags": flags, "limitations": limits,
        "l1Ms": l1_ms, "optimizeMs": optimize_ms, "peakRssBytes": peak_rss(), "elapsedMs": started.elapsed().as_millis() as u64,
    }));
    Ok(())
}

/// Largest physical memory use of this process, mapped input file included.
fn peak_rss() -> usize {
    use windows_sys::Win32::System::{ProcessStatus::*, Threading::GetCurrentProcess};
    let mut m: PROCESS_MEMORY_COUNTERS = unsafe { std::mem::zeroed() };
    unsafe { K32GetProcessMemoryInfo(GetCurrentProcess(), &mut m, size_of::<PROCESS_MEMORY_COUNTERS>() as u32) };
    m.PeakWorkingSetSize
}
