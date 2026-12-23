//! `inspect-pe`: one JSON document describing a PE file, key-compatible with backend/peInspector.js.
use crate::pe::*;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

const MAX_TABLE: usize = 5000;
const MAX_STRINGS: usize = 120;
const STRING_BUDGET: usize = 8 << 20;
const MAX_EXPLORER: usize = 4000;
const MAX_RTTI: usize = 5000;
const INTERESTING: [&str; 24] = [
    "http://", "https://", "software\\", ".dll", ".exe", ".sys", ".ini", "error", "fail", "invalid", "license",
    "licence", "warning", "copyright", "serial", "register", "trial", "token", "config", "apikey", "api_key",
    "api-key", "\\pipe\\", "127.0.0.1",
];

pub fn limitation(code: &str, severity: &str, message: &str) -> Value {
    json!({ "code": code, "severity": severity, "message": message })
}

pub fn hex(rva: u32) -> String {
    format!("{rva:#x}")
}

/// Sampled Shannon entropy (first, middle and last 64 KiB), in bits per byte.
fn entropy(raw: &[u8]) -> f64 {
    const S: usize = 64 << 10;
    let n = raw.len();
    let spans: Vec<&[u8]> =
        if n <= 3 * S { vec![raw] } else { vec![&raw[..S], &raw[(n - S) / 2..(n - S) / 2 + S], &raw[n - S..]] };
    let mut freq = [0u32; 256];
    spans.iter().flat_map(|s| s.iter()).for_each(|&b| freq[b as usize] += 1);
    let total: f64 = spans.iter().map(|s| s.len() as f64).sum();
    let bits: f64 = freq.iter().filter(|&&c| c > 0).map(|&c| c as f64 / total).map(|p| -p * p.log2()).sum();
    (bits * 100.0).round() / 100.0
}

/// Must stay identical to `computeQuickFingerprint` in peInspector.js: the index reuse check depends on it.
fn fingerprint(data: &[u8], mtime_ms: u64) -> String {
    let len = data.len().min(64 << 10);
    let mut h = Sha256::new();
    h.update(format!("{}:{}", data.len(), mtime_ms));
    h.update(&data[..len]);
    h.update(&data[data.len() - len..]);
    format!("{:x}", h.finalize())[..16].to_string()
}

fn raw_section<'a>(pe: &Pe<'a>, s: &Section) -> &'a [u8] {
    pe.bytes(s.virtual_address, s.raw_size as usize)
}

fn sample_strings(pe: &Pe) -> (Vec<String>, bool) {
    let (mut out, mut seen, mut budget) = (Vec::new(), HashSet::new(), STRING_BUDGET);
    for s in pe.sections.iter().filter(|s| s.holds_strings()) {
        let raw = raw_section(pe, s);
        let raw = &raw[..raw.len().min(budget)];
        budget -= raw.len();
        for run in raw.split(|b| !(0x20..=0x7E).contains(b)).filter(|r| (6..=220).contains(&r.len())) {
            let text = latin1(run).trim().to_string();
            let lower = text.to_ascii_lowercase();
            if text.len() >= 6 && INTERESTING.iter().any(|k| lower.contains(k)) && seen.insert(text.clone()) {
                out.push(text);
                if out.len() >= MAX_STRINGS {
                    return (out, true);
                }
            }
        }
    }
    (out, false)
}

fn find_all<'a>(hay: &'a [u8], needle: &'a [u8]) -> impl Iterator<Item = usize> + 'a {
    let mut at = 0;
    std::iter::from_fn(move || loop {
        let i = at + hay.get(at..)?.iter().position(|&b| b == needle[0])?;
        at = i + 1;
        if hay[i..].starts_with(needle) {
            return Some(i);
        }
    })
}

/// MSVC TypeDescriptor names: `.?AVInner@Outer@@` becomes `Outer::Inner`; templates stay mangled.
fn rtti_types(pe: &Pe) -> (Vec<Value>, bool) {
    let mut out = Vec::new();
    for s in pe.sections.iter().filter(|s| s.holds_strings()) {
        let raw = raw_section(pe, s);
        for i in find_all(raw, b".?A") {
            let tail = &raw[i..raw.len().min(i + 1024)];
            let Some(end) = tail.iter().position(|&b| b == 0) else { continue };
            let mangled = &tail[..end];
            if !matches!(mangled.get(3), Some(b'U' | b'V' | b'T')) || !mangled.ends_with(b"@@") {
                continue;
            }
            if !mangled.iter().all(u8::is_ascii_graphic) {
                continue;
            }
            if out.len() >= MAX_RTTI {
                return (out, true);
            }
            let mangled = latin1(mangled);
            let inner = &mangled[4..mangled.len() - 2];
            let simple = !inner.is_empty() && !inner.contains(['?', '$']);
            let name = if simple { inner.rsplit('@').collect::<Vec<_>>().join("::") } else { mangled.clone() };
            // The descriptor itself starts two pointers before the name.
            let ptrs = if pe.is64 { 16 } else { 8 };
            let rva = s.virtual_address.saturating_add(i as u32).saturating_sub(ptrs);
            out.push(json!({ "name": name, "mangled": mangled, "rva": hex(rva) }));
        }
    }
    (out, false)
}

fn go_metadata(pe: &Pe) -> Value {
    for s in pe.sections.iter().filter(|s| !s.executable()) {
        let raw = raw_section(pe, s);
        for (magic, layout) in [(0xF1u8, "1.20+"), (0xF0, "1.18-1.19"), (0xFA, "1.16-1.17"), (0xFB, "1.2-1.15")] {
            for i in find_all(raw, &[magic, 0xFF, 0xFF, 0xFF, 0, 0]) {
                let Some(h) = raw.get(i..i + 16) else { continue };
                let ptr = h[7] as usize;
                if !matches!(h[6], 1 | 2 | 4) || ptr != if pe.is64 { 8 } else { 4 } {
                    continue;
                }
                let count = h[8..8 + ptr].iter().rev().fold(0u64, |n, &b| n << 8 | b as u64);
                if count == 0 || count > 10_000_000 {
                    continue;
                }
                let version = pe.sections.iter().filter(|s| !s.executable()).find_map(|s| {
                    let raw = raw_section(pe, s);
                    let i = find_all(raw, b"go1.").next()?;
                    let len = raw[i + 2..].iter().take(16).take_while(|b| b.is_ascii_digit() || **b == b'.').count();
                    Some(latin1(&raw[i..i + 2 + len]))
                });
                let rva = hex(s.virtual_address.saturating_add(i as u32));
                return json!({ "isGo": true, "goVersion": version, "layout": layout, "pclntabRva": rva, "functionCount": count });
            }
        }
    }
    json!({ "isGo": false })
}

pub struct Summary {
    pub coverage_ratio: f64,
    pub packed_likely: bool,
}

pub fn summarize(pe: &Pe, pdata: &Pdata) -> Summary {
    let code: u64 = pe.sections.iter().filter(|s| s.executable()).map(|s| s.virtual_size as u64).sum();
    let ratio = if code > 0 { (pdata.covered_bytes as f64 / code as f64).min(1.0) } else { 0.0 };
    let packed = pe.sections.iter().any(|s| s.raw_size >= 16384 && entropy(raw_section(pe, s)) >= 7.2);
    Summary { coverage_ratio: (ratio * 1000.0).round() / 1000.0, packed_likely: packed }
}

pub fn run(path: &str, max_functions: usize) -> Result<Value, String> {
    let file = std::fs::File::open(path).map_err(|e| format!("read failed: {e}"))?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    let map = unsafe { memmap2::Mmap::map(&file) }.map_err(|e| format!("map failed: {e}"))?;
    let mtime = meta.modified().ok().and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok());
    let mtime_ms = mtime.map_or(0.0, |d| d.as_nanos() as f64 / 1e6);

    let pe = Pe::parse(&map)?;
    let pdata = read_pdata(&pe);
    let (imports, imports_capped) = imports(&pe, MAX_TABLE);
    let (exports, exports_capped) = exports(&pe, MAX_TABLE);
    let functions = named_functions(&pe, &pdata, &exports);
    let (strings, strings_capped) = sample_strings(&pe);
    let (rtti, rtti_capped) = rtti_types(&pe);
    let sum = summarize(&pe, &pdata);

    let low = pe.machine == AMD64 && pdata.raw_count > 0 && sum.coverage_ratio < 0.2;
    let few = sum.packed_likely && (functions.len() < 20 || imports.len() < 15);
    let unsupported = pe.machine != AMD64 && pe.machine != ARM64;
    let chains = format!("{} zincirli .pdata kaydının kökü 4 adımda çözülemedi.", pdata.unresolved_chains);
    let limitations: Vec<Value> = [
        (sum.packed_likely, "packed_high_entropy", "warning", "Yüksek entropili PE bölümü tespit edildi: dosya paketli veya şifreli olabilir."),
        (few || low, "packed_low_coverage", "warning", "Statik kapsam yetersiz: dosya paketli/korumalı olabilir veya .pdata kapsamı düşük."),
        (pe.machine == AMD64 && pdata.raw_count > 0, "no_pdata_leaf_gap", "info", "x64 leaf fonksiyonları .pdata tablosunda yer almayabilir."),
        (unsupported, "no_pdata_for_arch", "info", "Bu mimaride .pdata yok; yalnızca export ve giriş noktası listelenir."),
        (pdata.unresolved_chains > 0, "pdata_chain_unresolved", "info", &chains),
        (imports_capped, "imports_capped", "info", "imports listesi üst sınır nedeniyle kesildi."),
        (exports_capped, "exports_capped", "info", "exports listesi üst sınır nedeniyle kesildi."),
        (strings_capped, "strings_capped", "info", "strings listesi üst sınır nedeniyle kesildi."),
        (rtti_capped, "rtti_capped", "info", "RTTI tip listesi üst sınır nedeniyle kesildi."),
    ]
    .into_iter()
    .filter(|l| l.0)
    .map(|(_, code, severity, message)| limitation(code, severity, message))
    .collect();

    let mut dlls: Vec<&str> = Vec::new();
    for i in &imports {
        if !dlls.contains(&i.dll.as_str()) {
            dlls.push(&i.dll);
        }
    }
    let import_json = |delayed: bool| -> Vec<Value> {
        let list = imports.iter().filter(|i| i.delayed == delayed);
        list.map(|i| json!({ "dll": i.dll, "name": i.name, "ordinal": i.ordinal, "delayed": delayed, "iatRva": hex(i.iat_rva) })).collect()
    };
    let mut seen = HashSet::new();
    let explorer: Vec<Value> = exports
        .iter()
        .filter(|e| e.forwarder.is_none())
        .map(|e| (e.rva, &e.name, None))
        .chain(functions.iter().map(|f| (f.begin, &f.name, Some(f.end - f.begin))))
        .filter(|f| seen.insert(f.0))
        .map(|(rva, name, size)| match size {
            Some(size) => json!({ "name": name, "address": hex(rva), "size": size, "external": false }),
            None => json!({ "name": name, "address": hex(rva), "external": false }),
        })
        .chain(imports.iter().map(|i| {
            json!({ "name": format!("{}::{}", i.dll, i.name), "address": format!("EXTERNAL:{}!{}", i.dll, i.name), "external": true })
        }))
        .take(MAX_EXPLORER)
        .collect();
    let arch = match pe.machine {
        0x14C => "x86".into(),
        AMD64 => "x64".into(),
        0x1C0 => "arm".into(),
        0x1C4 => "armnt".into(),
        ARM64 => "arm64".into(),
        m => format!("{m:#x}"),
    };
    let print = fingerprint(&map, mtime_ms as u64);
    let sections: Vec<Value> = pe
        .sections
        .iter()
        .map(|s| {
            json!({
                "name": s.name, "virtualSize": s.virtual_size, "virtualAddress": s.virtual_address,
                "rawSize": s.raw_size, "rawPointer": s.raw_pointer, "rawOffset": s.raw_pointer,
                "characteristics": s.characteristics, "executable": s.executable(),
                "entropy": Some(raw_section(&pe, s)).filter(|r| !r.is_empty()).map_or(0.0, entropy),
            })
        })
        .collect();
    Ok(json!({
        "ok": true, "engine": "rea-core", "arch": arch, "machine": pe.machine, "is64": pe.is64,
        "imageBase": pe.image_base, "imageBaseHex": format!("{:#x}", pe.image_base),
        "timeDateStamp": pe.time_date_stamp, "entryPointRva": hex(pe.entry), "entryPointRvaNum": pe.entry,
        "fileSize": map.len(), "size": map.len(), "mtimeMs": mtime_ms, "quickFingerprint": print, "fingerprint": print,
        "isClr": pe.dirs[14].0 > 0 && pe.dirs[14].1 > 0, "packedLikely": sum.packed_likely, "sections": sections,
        "importedDlls": dlls, "imports": import_json(false), "delayImports": import_json(true),
        "exports": exports.iter().map(|e| json!({ "name": e.name, "ordinal": e.ordinal, "rva": hex(e.rva), "rvaNum": e.rva, "forwarder": e.forwarder })).collect::<Vec<_>>(),
        "functions": functions.iter().take(max_functions).map(|f| json!({ "rva": f.begin, "rvaHex": hex(f.begin), "endRva": f.end, "size": f.end - f.begin, "name": f.name, "nameSource": f.source })).collect::<Vec<_>>(),
        "fragments": pdata.fragments.iter().take(max_functions).map(|f| json!({ "begin_rva": f.begin, "end_rva": f.end, "parent_rva": f.parent })).collect::<Vec<_>>(),
        "listsTruncated": functions.len().max(pdata.fragments.len()) > max_functions,
        "pdataStats": { "rawCount": pdata.raw_count, "chainedFiltered": pdata.fragments.len() + pdata.unresolved_chains, "fragmentCount": pdata.fragments.len(), "functionCount": functions.len(), "coverageRatio": sum.coverage_ratio },
        "strings": strings, "rttiTypes": rtti, "go": go_metadata(&pe), "explorerProcedures": explorer, "limitations": limitations,
    }))
}
