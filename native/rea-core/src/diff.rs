//! İki analiz veritabanı arasında fonksiyon düzeyinde fark (diff).

use rusqlite::{types::Value as Sql, Connection, OpenFlags, Params, Row};
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::time::Duration;

const MAX_STRINGS: usize = 16;
const MAX_CALLEES: usize = 24;
const MAX_CANDIDATES: usize = 2000;
const THRESHOLD: f64 = 0.55;

pub struct Options {
    pub old_db: String,
    pub new_db: String,
    pub old_module: Option<i64>,
    pub new_module: Option<i64>,
    pub limit: usize,
}

#[derive(Default)]
struct Func {
    rva: i64,
    size: i64,
    name: String,
    meaningful: bool,
    hash: String,
    lib: Value,
    callers: i64,
    strings: BTreeSet<String>,
    callees: Vec<(i64, Option<String>)>,
}

struct Side {
    meta: Value,
    funcs: Vec<Func>,
}

struct Match {
    old: Option<usize>,
    new: Option<usize>,
    status: &'static str,
    method: Option<&'static str>,
    confidence: f64,
}

fn err(e: rusqlite::Error) -> String {
    format!("sqlite: {e}")
}

fn to_json(v: Sql) -> Value {
    match v {
        Sql::Integer(i) => json!(i),
        Sql::Real(f) => json!(f),
        Sql::Text(s) => json!(s),
        _ => Value::Null,
    }
}

fn parse_lib(v: Sql) -> Value {
    match v {
        Sql::Text(s) => serde_json::from_str(&s).unwrap_or_else(|_| json!(s)),
        other => to_json(other),
    }
}

fn each<P: Params>(c: &Connection, sql: &str, p: P, mut f: impl FnMut(&Row) -> rusqlite::Result<()>) -> Result<(), String> {
    let mut stmt = c.prepare(sql).map_err(err)?;
    let mut rows = stmt.query(p).map_err(err)?;
    while let Some(row) = rows.next().map_err(err)? {
        f(row).map_err(err)?;
    }
    Ok(())
}

fn meaningful(name: &str, source: &str) -> bool {
    !name.is_empty() && !name.starts_with("sub_") && source != "auto"
}

fn load(path: &str, module: Option<i64>) -> Result<Side, String> {
    let c = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY).map_err(|e| format!("{path}: {e}"))?;
    c.busy_timeout(Duration::from_millis(5000)).map_err(err)?;
    let (id, name, fingerprint) = c
        .query_row(
            "SELECT id, COALESCE(display_name, path, ''), quick_fingerprint FROM modules WHERE ?1 IS NULL OR id = ?1 ORDER BY id LIMIT 1",
            [module],
            |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Sql>(2)?)),
        )
        .map_err(|e| format!("{path}: modül bulunamadı: {e}"))?;

    let mut funcs = Vec::new();
    let mut names = HashMap::new();
    each(&c, "SELECT rva, COALESCE(size, end_rva - rva, 0), COALESCE(name, ''), COALESCE(name_source, ''), COALESCE(body_hash, ''), lib_match, COALESCE(is_external, 0) FROM functions WHERE module_id = ?1 ORDER BY rva", [id], |r| {
        let (rva, name, source): (i64, String, String) = (r.get(0)?, r.get(2)?, r.get(3)?);
        let good = meaningful(&name, &source);
        if good {
            names.insert(rva, name.clone());
        }
        if r.get::<_, i64>(6)? == 0 {
            funcs.push(Func { rva, size: r.get(1)?, name, meaningful: good, hash: r.get(4)?, lib: parse_lib(r.get(5)?), ..Func::default() });
        }
        Ok(())
    })?;
    let index: HashMap<i64, usize> = funcs.iter().enumerate().map(|(i, f)| (f.rva, i)).collect();

    each(&c, "SELECT dst_rva, COUNT(*) FROM edges_in WHERE module_id = ?1 AND kind IN ('call_direct','tail_call') GROUP BY dst_rva", [id], |r| {
        if let Some(&i) = index.get(&r.get(0)?) {
            funcs[i].callers = r.get(1)?;
        }
        Ok(())
    })?;
    each(&c, "SELECT e.src_rva, s.value FROM edges e JOIN strings s ON s.module_id = e.module_id AND s.rva = e.dst_rva WHERE e.module_id = ?1 AND e.kind = 'string_xref' AND s.value IS NOT NULL ORDER BY e.src_rva, s.value", [id], |r| {
        if let Some(&i) = index.get(&r.get(0)?) {
            if funcs[i].strings.len() < MAX_STRINGS {
                funcs[i].strings.insert(r.get(1)?);
            }
        }
        Ok(())
    })?;
    each(&c, "SELECT DISTINCT src_rva, dst_rva FROM edges WHERE module_id = ?1 AND kind IN ('call_direct','tail_call') AND dst_rva IS NOT NULL ORDER BY src_rva, dst_rva", [id], |r| {
        if let Some(&i) = index.get(&r.get(0)?) {
            if funcs[i].callees.len() < MAX_CALLEES {
                let dst = r.get(1)?;
                funcs[i].callees.push((dst, names.get(&dst).cloned()));
            }
        }
        Ok(())
    })?;
    let meta = json!({"moduleId": id, "name": name, "fingerprint": to_json(fingerprint), "functionCount": funcs.len()});
    Ok(Side { meta, funcs })
}

/// Anahtar -> indeks; anahtar birden fazla kez geçiyorsa `None`.
fn unique<'a>(funcs: &'a [Func], used: &[bool], key: fn(&Func) -> Option<&str>) -> HashMap<&'a str, Option<usize>> {
    let mut map = HashMap::new();
    for (i, f) in funcs.iter().enumerate().filter(|(i, _)| !used[*i]) {
        if let Some(k) = key(f) {
            map.entry(k).and_modify(|v| *v = None).or_insert(Some(i));
        }
    }
    map
}

fn jaccard(a: &BTreeSet<String>, b: &BTreeSet<String>) -> f64 {
    let common = a.intersection(b).count();
    let total = a.len() + b.len() - common;
    if total == 0 { 0.0 } else { common as f64 / total as f64 }
}

fn bucket(size: i64) -> u32 {
    64 - (size.max(0) as u64).leading_zeros()
}

/// Callee'leri sürümler arası karşılaştırılabilir belirteçlere çevirir.
fn tokens(f: &Func, matched: &HashMap<i64, i64>) -> BTreeSet<String> {
    f.callees.iter().filter_map(|(rva, name)| matched.get(rva).map(|m| format!("@{m}")).or_else(|| name.clone())).collect()
}

fn structural(old: &[Func], new: &[Func], used_old: &[bool], used_new: &[bool], matches: &[Match]) -> Vec<(usize, usize, f64)> {
    let (mut old_map, mut new_map) = (HashMap::new(), HashMap::new());
    for (o, n) in matches.iter().filter_map(|m| Some((m.old?, m.new?))) {
        old_map.insert(old[o].rva, old[o].rva);
        new_map.insert(new[n].rva, old[o].rva);
    }
    let mut by_string: HashMap<&str, Vec<usize>> = HashMap::new();
    let mut by_size: HashMap<u32, Vec<usize>> = HashMap::new();
    let mut new_tokens = HashMap::new();
    for (n, f) in new.iter().enumerate().filter(|(n, _)| !used_new[*n]).take(MAX_CANDIDATES) {
        f.strings.iter().for_each(|s| by_string.entry(s).or_default().push(n));
        by_size.entry(bucket(f.size)).or_default().push(n);
        new_tokens.insert(n, tokens(f, &new_map));
    }
    let mut best_old: HashMap<usize, (usize, f64)> = HashMap::new();
    let mut best_new: HashMap<usize, (usize, f64)> = HashMap::new();
    for (o, f) in old.iter().enumerate().filter(|(o, _)| !used_old[*o]).take(MAX_CANDIDATES) {
        let b = bucket(f.size);
        let mut candidates: BTreeSet<usize> = f.strings.iter().filter_map(|s| by_string.get(s.as_str())).flatten().copied().collect();
        candidates.extend((b.saturating_sub(1)..=b + 1).filter_map(|k| by_size.get(&k)).flatten().copied());
        let callees = tokens(f, &old_map);
        for n in candidates {
            let g = &new[n];
            let max = f.size.max(g.size);
            let ratio = if max > 0 { f.size.min(g.size).max(0) as f64 / max as f64 } else { 0.0 };
            let score = 0.55 * jaccard(&f.strings, &g.strings) + 0.25 * ratio + 0.20 * new_tokens.get(&n).map_or(0.0, |t| jaccard(&callees, t));
            if score < THRESHOLD {
                continue;
            }
            if best_old.get(&o).map_or(true, |&(_, s)| score > s) {
                best_old.insert(o, (n, score));
            }
            if best_new.get(&n).map_or(true, |&(_, s)| score > s) {
                best_new.insert(n, (o, score));
            }
        }
    }
    let mut out: Vec<_> = best_old.into_iter().filter(|(o, (n, _))| best_new.get(n).is_some_and(|b| b.0 == *o)).map(|(o, (n, s))| (o, n, s)).collect();
    out.sort_by_key(|p| p.0);
    out
}

pub fn run(o: &Options) -> Result<String, String> {
    let a = load(&o.old_db, o.old_module)?;
    let b = load(&o.new_db, o.new_module)?;
    let (old, new) = (&a.funcs, &b.funcs);
    let (mut used_old, mut used_new) = (vec![false; old.len()], vec![false; new.len()]);
    let mut matches = Vec::new();
    let mut ambiguous = HashSet::new();

    type Stage = (fn(&Func) -> Option<&str>, &'static str, f64);
    let stages: [Stage; 2] = [
        (|f| Some(f.hash.as_str()).filter(|h| !h.is_empty()), "body_hash", 1.0),
        (|f| Some(f.name.as_str()).filter(|_| f.meaningful), "symbol_name", 0.95),
    ];
    for (key, method, confidence) in stages {
        let left = unique(old, &used_old, key);
        let right = unique(new, &used_new, key);
        if method == "body_hash" {
            ambiguous.extend(left.iter().chain(&right).filter(|(_, v)| v.is_none()).map(|(k, _)| *k));
        }
        for (i, f) in old.iter().enumerate() {
            let Some(k) = key(f) else { continue };
            if let (false, Some(Some(_)), Some(&Some(j))) = (used_old[i], left.get(k), right.get(k)) {
                let same = !f.hash.is_empty() && f.hash == new[j].hash;
                let status = if !same { "changed" } else if f.rva == new[j].rva { "exact" } else { "moved" };
                (used_old[i], used_new[j]) = (true, true);
                matches.push(Match { old: Some(i), new: Some(j), status, method: Some(method), confidence });
            }
        }
    }
    for (i, j, score) in structural(old, new, &used_old, &used_new, &matches) {
        (used_old[i], used_new[j]) = (true, true);
        matches.push(Match { old: Some(i), new: Some(j), status: "changed", method: Some("structural"), confidence: score });
    }
    matches.extend((0..old.len()).filter(|&i| !used_old[i]).map(|i| Match { old: Some(i), new: None, status: "removed", method: None, confidence: 0.0 }));
    matches.extend((0..new.len()).filter(|&j| !used_new[j]).map(|j| Match { old: None, new: Some(j), status: "added", method: None, confidence: 0.0 }));

    let order = ["changed", "added", "removed", "moved", "exact"];
    matches.sort_by_key(|m| (order.iter().position(|s| *s == m.status), m.old.map(|i| old[i].rva), m.new.map(|j| new[j].rva)));
    let count = |s: &str| matches.iter().filter(|m| m.status == s).count();
    let items: Vec<Value> = matches.iter().take(o.limit.max(1)).map(|m| {
        let (x, y) = (m.old.map(|i| &old[i]), m.new.map(|j| &new[j]));
        let any = y.or(x);
        json!({
            "status": m.status, "method": m.method, "confidence": m.confidence,
            "oldRva": x.map(|f| f.rva), "newRva": y.map(|f| f.rva),
            "oldName": x.map(|f| &f.name), "newName": y.map(|f| &f.name),
            "oldSize": x.map(|f| f.size), "newSize": y.map(|f| f.size),
            "oldCallers": x.map(|f| f.callers), "newCallers": y.map(|f| f.callers),
            "callerDelta": x.zip(y).map(|(x, y)| y.callers - x.callers),
            "bodyHash": any.map(|f| &f.hash).filter(|h| !h.is_empty()), "lib": any.map(|f| &f.lib),
        })
    }).collect();
    let summary = json!({"exact": count("exact"), "moved": count("moved"), "changed": count("changed"),
        "added": count("added"), "removed": count("removed"), "ambiguousHashes": ambiguous.len()});
    Ok(json!({"ok": true, "engine": "rea-core", "old": a.meta, "new": b.meta, "summary": summary, "items": items}).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db(tag: &str, data: &str) -> String {
        let path = std::env::temp_dir().join(format!("rea_diff_{}_{tag}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let c = Connection::open(&path).expect("open");
        c.execute_batch("CREATE TABLE modules(id INTEGER, path TEXT, display_name TEXT, quick_fingerprint TEXT);
            CREATE TABLE functions(module_id INTEGER, rva INTEGER, end_rva INTEGER, size INTEGER, name TEXT, name_source TEXT, is_external INTEGER, body_hash TEXT, lib_match TEXT);
            CREATE TABLE edges(module_id INTEGER, src_rva INTEGER, dst_rva INTEGER, kind TEXT, confidence REAL, site_rva INTEGER);
            CREATE TABLE edges_in(module_id INTEGER, dst_rva INTEGER, kind TEXT, src_rva INTEGER, site_rva INTEGER, confidence REAL);
            CREATE TABLE strings(module_id INTEGER, rva INTEGER, value TEXT);
            INSERT INTO modules VALUES(1,'m.dll','m','fp');").expect("schema");
        c.execute_batch(data).expect("data");
        path.to_string_lossy().into_owned()
    }

    fn func(rva: i64, name: &str, hash: &str) -> String {
        let source = if name.starts_with("sub_") { "auto" } else { "symbol" };
        format!("INSERT INTO functions VALUES(1,{rva},{},32,'{name}','{source}',0,'{hash}',NULL);", rva + 32)
    }

    fn diff(tag: &str, old: &str, new: &str) -> Value {
        let o = Options { old_db: db(&format!("{tag}_old"), old), new_db: db(&format!("{tag}_new"), new), old_module: None, new_module: None, limit: 100 };
        let out = serde_json::from_str(&run(&o).expect("run")).expect("json");
        let _ = (std::fs::remove_file(&o.old_db), std::fs::remove_file(&o.new_db));
        out
    }

    #[test]
    fn classifies_all_statuses() {
        let old = [func(16, "sub_a", "h1"), func(64, "sub_b", "h2"), func(128, "parse", "h3"), func(900, "gone", "h4")].concat();
        let new = [func(16, "sub_a", "h1"), func(80, "sub_b", "h2"), func(128, "parse", "h9"), func(999, "fresh", "h5")].concat();
        let out = diff("all", &old, &new);
        for key in ["exact", "moved", "changed", "added", "removed"] {
            assert_eq!(out["summary"][key], 1, "{key}");
        }
        assert_eq!(out["items"][0]["status"], "changed");
    }

    #[test]
    fn counts_ambiguous_hashes() {
        let data = [func(16, "sub_a", "dup"), func(64, "sub_b", "dup")].concat();
        let out = diff("amb", &data, &data);
        assert_eq!(out["summary"]["ambiguousHashes"], 1);
        assert_eq!(out["summary"]["exact"], 0);
    }

    #[test]
    fn matches_structurally() {
        let xref = |rva| format!("INSERT INTO strings VALUES(1,500,'config.ini'); INSERT INTO edges VALUES(1,{rva},500,'string_xref',1.0,{rva});");
        let out = diff("struct", &(func(16, "sub_10", "a") + &xref(16)), &(func(48, "sub_30", "b") + &xref(48)));
        assert_eq!(out["summary"]["changed"], 1);
        assert_eq!(out["items"][0]["method"], "structural");
    }
}
