//! Read-only, bounds-checked PE/COFF parsing over a memory-mapped file.
use std::collections::HashMap;

pub const AMD64: u16 = 0x8664;
pub const ARM64: u16 = 0xAA64;
const MAX_CHAIN: usize = 4;

pub struct Section {
    pub name: String,
    pub virtual_size: u32,
    pub virtual_address: u32,
    pub raw_size: u32,
    pub raw_pointer: u32,
    pub characteristics: u32,
}

impl Section {
    pub fn executable(&self) -> bool {
        self.characteristics & 0x2000_0000 != 0
    }
    /// Bytes that exist both on disk and in memory.
    pub fn mapped_size(&self) -> u32 {
        if self.virtual_size == 0 { self.raw_size } else { self.raw_size.min(self.virtual_size) }
    }
    pub fn holds_strings(&self) -> bool {
        let n = self.name.to_ascii_lowercase();
        !self.executable() && matches!(n.strip_prefix('.').unwrap_or(&n), "rdata" | "data" | "rodata")
    }
}

pub struct Pe<'a> {
    pub data: &'a [u8],
    pub machine: u16,
    pub is64: bool,
    pub image_base: u64,
    pub entry: u32,
    pub size_of_headers: u32,
    pub time_date_stamp: u32,
    pub dirs: [(u32, u32); 16],
    pub sections: Vec<Section>,
}

fn le16(d: &[u8], o: usize) -> Option<u16> {
    Some(u16::from_le_bytes(d.get(o..o.checked_add(2)?)?.try_into().ok()?))
}
fn le32(d: &[u8], o: usize) -> Option<u32> {
    Some(u32::from_le_bytes(d.get(o..o.checked_add(4)?)?.try_into().ok()?))
}
fn le64(d: &[u8], o: usize) -> Option<u64> {
    Some(u64::from_le_bytes(d.get(o..o.checked_add(8)?)?.try_into().ok()?))
}

impl<'a> Pe<'a> {
    pub fn parse(data: &'a [u8]) -> Result<Self, String> {
        if le16(data, 0) != Some(0x5A4D) {
            return Err("not an MZ executable".into());
        }
        let pe = le32(data, 0x3C).ok_or("truncated DOS header")? as usize;
        if le32(data, pe) != Some(0x4550) {
            return Err("missing PE signature".into());
        }
        Self::headers(data, pe).ok_or("truncated PE headers")?
    }

    fn headers(data: &'a [u8], pe: usize) -> Option<Result<Self, String>> {
        let opt = pe + 24;
        let magic = le16(data, opt)?;
        let is64 = magic == 0x20B;
        if !is64 && magic != 0x10B {
            return Some(Err(format!("unsupported optional header magic {magic:#x}")));
        }
        let table = opt + le16(data, pe + 20)? as usize;
        let dir_base = opt + if is64 { 112 } else { 96 };
        let dir_count = le32(data, dir_base - 4)? as usize;
        let mut dirs = [(0, 0); 16];
        for (i, d) in dirs.iter_mut().enumerate().take(dir_count) {
            let p = dir_base + i * 8;
            if p + 8 <= table {
                *d = (le32(data, p)?, le32(data, p + 4)?);
            }
        }
        let mut sections = Vec::new();
        for i in 0..le16(data, pe + 6)?.min(96) as usize {
            let p = table + i * 40;
            let name = data.get(p..p + 8)?;
            let end = name.iter().position(|&b| b == 0).unwrap_or(8);
            sections.push(Section {
                name: latin1(&name[..end]),
                virtual_size: le32(data, p + 8)?,
                virtual_address: le32(data, p + 12)?,
                raw_size: le32(data, p + 16)?,
                raw_pointer: le32(data, p + 20)?,
                characteristics: le32(data, p + 36)?,
            });
        }
        Some(Ok(Self {
            data,
            machine: le16(data, pe + 4)?,
            is64,
            image_base: if is64 { le64(data, opt + 24)? } else { le32(data, opt + 28)? as u64 },
            entry: le32(data, opt + 16)?,
            size_of_headers: le32(data, opt + 60)?,
            time_date_stamp: le32(data, pe + 8)?,
            dirs,
            sections,
        }))
    }

    /// Up to `len` file-backed bytes at `rva`, never crossing the section end.
    pub fn bytes(&self, rva: u32, len: usize) -> &'a [u8] {
        let hit = self.sections.iter().find(|s| {
            rva >= s.virtual_address && ((rva - s.virtual_address) as u64) < s.virtual_size.max(s.raw_size) as u64
        });
        let (start, end) = match hit {
            Some(s) => {
                let raw = s.raw_pointer as usize;
                (raw + (rva - s.virtual_address) as usize, raw + s.raw_size as usize)
            }
            None => (rva as usize, self.size_of_headers as usize),
        };
        let end = end.min(self.data.len()).min(start.saturating_add(len));
        self.data.get(start..end).unwrap_or(&[])
    }
    pub fn u32_at(&self, rva: u32) -> Option<u32> {
        le32(self.bytes(rva, 4), 0)
    }
    fn u64_at(&self, rva: u32) -> Option<u64> {
        le64(self.bytes(rva, 8), 0)
    }
    pub fn cstr(&self, rva: u32) -> String {
        let b = self.bytes(rva, 4096);
        latin1(&b[..b.iter().position(|&c| c == 0).unwrap_or(b.len())])
    }
}

pub fn latin1(b: &[u8]) -> String {
    b.iter().map(|&c| c as char).collect()
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Range {
    pub begin: u32,
    pub end: u32,
}
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Fragment {
    pub begin: u32,
    pub end: u32,
    pub parent: u32,
}

#[derive(Default)]
pub struct Pdata {
    /// Sorted by `begin`, unique.
    pub functions: Vec<Range>,
    pub fragments: Vec<Fragment>,
    pub raw_count: usize,
    pub unresolved_chains: usize,
    pub covered_bytes: u64,
}

/// Next RUNTIME_FUNCTION in the unwind chain, or None when `unwind` belongs to a root.
fn chain_parent(pe: &Pe, unwind: u32) -> Option<[u32; 3]> {
    let read = |rva: u32| {
        let b = pe.bytes(rva, 12);
        Some([le32(b, 0)?, le32(b, 4)?, le32(b, 8)?])
    };
    // Low bit set: the field points at another RUNTIME_FUNCTION, not at UNWIND_INFO.
    if unwind & 1 != 0 {
        return read(unwind & !1);
    }
    let info = pe.bytes(unwind, 4);
    if info.len() < 4 || (info[0] >> 3) & 4 == 0 {
        return None;
    }
    let codes = (info[2] as u32 + 1) & !1;
    read(unwind.checked_add(4 + codes * 2)?)
}

pub fn read_pdata(pe: &Pe) -> Pdata {
    let mut out = Pdata::default();
    let (rva, size) = pe.dirs[3];
    if rva == 0 {
        return out;
    }
    let table = pe.bytes(rva, size as usize);
    if pe.machine == AMD64 {
        for e in table.chunks_exact(12) {
            let (begin, end, unwind) = (le32(e, 0).unwrap(), le32(e, 4).unwrap(), le32(e, 8).unwrap());
            if end <= begin {
                continue;
            }
            out.raw_count += 1;
            out.covered_bytes += (end - begin) as u64;
            let Some(mut link) = chain_parent(pe, unwind) else {
                out.functions.push(Range { begin, end });
                continue;
            };
            let mut root = None;
            for _ in 0..MAX_CHAIN {
                match chain_parent(pe, link[2]) {
                    Some(next) => link = next,
                    None => {
                        root = Some(link[0]);
                        break;
                    }
                }
            }
            match root {
                Some(parent) if parent != begin && parent != 0 => out.fragments.push(Fragment { begin, end, parent }),
                _ => out.unresolved_chains += 1,
            }
        }
    } else if pe.machine == ARM64 {
        for e in table.chunks_exact(8) {
            let (begin, data) = (le32(e, 0).unwrap(), le32(e, 4).unwrap());
            if begin == 0 {
                continue;
            }
            // Packed records carry an 11-bit length; unpacked ones point at .xdata (18-bit length).
            let words = if data & 3 != 0 { (data >> 2) & 0x7FF } else { pe.u32_at(data).unwrap_or(0) & 0x3_FFFF };
            let end = begin.saturating_add(words * 4);
            out.raw_count += 1;
            out.covered_bytes += (end - begin) as u64;
            out.functions.push(Range { begin, end });
        }
    }
    out.functions.sort_by_key(|f| f.begin);
    out.functions.dedup_by_key(|f| f.begin);
    out.fragments.sort_by_key(|f| f.begin);
    out.fragments.dedup_by_key(|f| f.begin);
    out
}

pub struct Import {
    pub dll: String,
    pub name: String,
    pub ordinal: Option<u16>,
    pub iat_rva: u32,
    pub delayed: bool,
}

/// Regular and delay-load imports; the flag is true when `max` cut the list.
pub fn imports(pe: &Pe, max: usize) -> (Vec<Import>, bool) {
    let mut out = Vec::new();
    for (dir, delayed, step) in [(1, false, 20u32), (13, true, 32)] {
        let base = pe.dirs[dir].0;
        if base == 0 {
            continue;
        }
        for d in 0..4096u32 {
            let desc = pe.bytes(base.saturating_add(d * step), step as usize);
            if desc.len() < step as usize || desc.iter().all(|&b| b == 0) {
                break;
            }
            let field = |o: usize| le32(desc, o).unwrap_or(0);
            let by_va = delayed && !pe.is64 && field(0) & 1 == 0;
            let fix = |v: u32| if v != 0 && by_va { v.wrapping_sub(pe.image_base as u32) } else { v };
            let (name, iat, int) = if delayed { (4, 12, 16) } else { (12, 16, 0) };
            let dll = pe.cstr(fix(field(name)));
            let iat = fix(field(iat));
            let thunks = match fix(field(int)) {
                0 => iat,
                t => t,
            };
            if dll.is_empty() || thunks == 0 {
                continue;
            }
            let width = if pe.is64 { 8 } else { 4 };
            for i in 0..65536u32 {
                let at = thunks.saturating_add(i * width);
                let Some(v) = (if pe.is64 { pe.u64_at(at) } else { pe.u32_at(at).map(u64::from) }) else { break };
                if v == 0 {
                    break;
                }
                if out.len() >= max {
                    return (out, true);
                }
                let ordinal = (v >> (width * 8 - 1) == 1).then_some(v as u16);
                let name = match ordinal {
                    Some(o) => format!("#{o}"),
                    None => pe.cstr(fix(v as u32).saturating_add(2)),
                };
                if !name.is_empty() {
                    out.push(Import { dll: dll.clone(), name, ordinal, iat_rva: iat.saturating_add(i * width), delayed });
                }
            }
        }
    }
    (out, false)
}

pub struct Export {
    pub name: String,
    pub ordinal: u32,
    pub rva: u32,
    pub forwarder: Option<String>,
}

pub fn exports(pe: &Pe, max: usize) -> (Vec<Export>, bool) {
    let (dir, size) = pe.dirs[0];
    let d = pe.bytes(dir, 40);
    if dir == 0 || d.len() < 40 {
        return (Vec::new(), false);
    }
    let field = |o: usize| le32(d, o).unwrap_or(0);
    let (base, nf, nn) = (field(16), field(20) as usize, field(24) as usize);
    let mut capped = nf > 65536 || nn > 65536;
    let funcs = pe.bytes(field(28), nf.min(65536) * 4);
    let names = pe.bytes(field(32), nn.min(65536) * 4);
    let ords = pe.bytes(field(36), nn.min(65536) * 2);
    let mut by_index: HashMap<u16, Vec<u32>> = HashMap::new();
    for (n, o) in names.chunks_exact(4).zip(ords.chunks_exact(2)) {
        by_index.entry(le16(o, 0).unwrap()).or_default().push(le32(n, 0).unwrap());
    }
    let mut out = Vec::new();
    for (i, f) in funcs.chunks_exact(4).enumerate() {
        let rva = le32(f, 0).unwrap();
        if rva == 0 {
            continue;
        }
        let ordinal = base.wrapping_add(i as u32);
        let forwarder = (rva >= dir && rva - dir < size).then(|| pe.cstr(rva));
        for &n in by_index.get(&(i as u16)).map_or(&[0][..], |v| v) {
            if out.len() >= max {
                capped = true;
                return (out, capped);
            }
            let name = Some(pe.cstr(n)).filter(|s| n != 0 && !s.is_empty()).unwrap_or(format!("#{ordinal}"));
            out.push(Export { name, ordinal, rva, forwarder: forwarder.clone() });
        }
    }
    (out, capped)
}

pub struct NamedFn {
    pub begin: u32,
    pub end: u32,
    pub name: String,
    pub source: &'static str,
}

/// `.pdata` functions plus exports and the entry point, named; entry/exports without a known end have `end == begin`.
pub fn named_functions(pe: &Pe, pdata: &Pdata, exports: &[Export]) -> Vec<NamedFn> {
    let mut names: HashMap<u32, &str> = HashMap::new();
    for e in exports.iter().filter(|e| e.forwarder.is_none()) {
        names.insert(e.rva, &e.name);
    }
    let make = |begin: u32, end: u32, fallback: &'static str| match names.get(&begin) {
        Some(n) => NamedFn { begin, end, name: n.to_string(), source: "export" },
        None if fallback == "entry" => NamedFn { begin, end, name: "entry_point".into(), source: fallback },
        None => NamedFn { begin, end, name: format!("sub_{begin:x}"), source: fallback },
    };
    let known = |rva: u32| pdata.functions.binary_search_by_key(&rva, |f| f.begin).is_ok();
    let mut out: Vec<NamedFn> = pdata.functions.iter().map(|f| make(f.begin, f.end, "pdata")).collect();
    let mut extra: Vec<u32> = names.keys().copied().filter(|&r| !known(r)).collect();
    extra.sort_unstable();
    out.extend(extra.into_iter().map(|r| make(r, r, "export")));
    if pe.entry != 0 && !known(pe.entry) && !names.contains_key(&pe.entry) {
        out.insert(0, make(pe.entry, pe.entry, "entry"));
    }
    out
}

/// IAT-like slots the loader fills with Control Flow Guard dispatchers (PE32+ LoadConfig).
/// `call [slot]` through these is an unknown indirect call, not an import.
pub fn guard_slots(pe: &Pe) -> Vec<u32> {
    let (rva, _) = pe.dirs[10];
    let Some(size) = pe.u32_at(rva).filter(|_| rva != 0 && pe.is64) else { return Vec::new() };
    // GuardCFDispatch, GuardXFGDispatch, GuardXFGTableDispatch
    [0x78u32, 0x120, 0x128]
        .into_iter()
        .filter(|o| o + 8 <= size)
        .filter_map(|o| pe.u64_at(rva.wrapping_add(o))?.checked_sub(pe.image_base)?.try_into().ok())
        .filter(|&v: &u32| v != 0)
        .collect()
}

/// Sorted (rva, width) of every absolute-address relocation.
pub fn relocations(pe: &Pe) -> Vec<(u32, u8)> {
    let mut out = Vec::new();
    let (rva, size) = pe.dirs[5];
    let mut b = if rva == 0 { &[][..] } else { pe.bytes(rva, size as usize) };
    while let (Some(page), Some(len)) = (le32(b, 0), le32(b, 4)) {
        let len = len as usize;
        if len < 8 || len > b.len() {
            break;
        }
        for e in b[8..len].chunks_exact(2) {
            let e = le16(e, 0).unwrap();
            let width = match e >> 12 {
                3 => 4,
                10 => 8,
                _ => continue,
            };
            out.push((page.wrapping_add((e & 0xFFF) as u32), width));
        }
        b = &b[len..];
    }
    out.sort_unstable();
    out
}

#[cfg(test)]
pub mod tests {
    use super::*;

    /// One-section PE32+ image: section at RVA 0x1000 / file 0x400 with `body`.
    pub fn image(machine: u16, dirs: &[(usize, u32, u32)], body: &[u8]) -> Vec<u8> {
        let mut d = vec![0u8; 0x400];
        let mut put = |o: usize, b: &[u8]| d[o..o + b.len()].copy_from_slice(b);
        put(0, b"MZ");
        put(0x3C, &0x80u32.to_le_bytes());
        put(0x80, b"PE\0\0");
        put(0x84, &machine.to_le_bytes());
        put(0x86, &1u16.to_le_bytes());
        put(0x94, &240u16.to_le_bytes());
        let opt = 0x98;
        put(opt, &0x20Bu16.to_le_bytes());
        put(opt + 24, &0x1_4000_0000u64.to_le_bytes());
        put(opt + 60, &0x400u32.to_le_bytes());
        put(opt + 108, &16u32.to_le_bytes());
        for &(i, rva, size) in dirs {
            put(opt + 112 + i * 8, &rva.to_le_bytes());
            put(opt + 116 + i * 8, &size.to_le_bytes());
        }
        let s = opt + 240;
        put(s, b".text");
        for (o, v) in [(8, body.len() as u32), (12, 0x1000), (16, body.len() as u32), (20, 0x400), (36, 0x6000_0020)] {
            put(s + o, &v.to_le_bytes());
        }
        d.extend_from_slice(body);
        d
    }

    fn put(b: &mut [u8], o: usize, words: &[u32]) {
        for (i, w) in words.iter().enumerate() {
            b[o + i * 4..o + i * 4 + 4].copy_from_slice(&w.to_le_bytes());
        }
    }

    #[test]
    fn chained_unwind_becomes_fragment_of_root() {
        let mut b = vec![0u8; 0x400];
        // .pdata at 0x1200: root, fragment->root, fragment->fragment->root, indirect->root, self-loop
        put(&mut b, 0x200, &[0x1000, 0x1040, 0x1300]);
        put(&mut b, 0x20C, &[0x1080, 0x10A0, 0x1310]);
        put(&mut b, 0x218, &[0x10C0, 0x10D0, 0x1330]);
        put(&mut b, 0x224, &[0x10E0, 0x10F0, 0x1201]);
        put(&mut b, 0x230, &[0x1100, 0x1110, 0x1350]);
        b[0x300] = 1;
        b[0x310] = 1 | 4 << 3;
        b[0x312] = 1; // one unwind code, padded to two
        put(&mut b, 0x318, &[0x1000, 0x1040, 0x1300]);
        b[0x330] = 1 | 4 << 3;
        put(&mut b, 0x334, &[0x1080, 0x10A0, 0x1310]);
        b[0x350] = 1 | 4 << 3;
        put(&mut b, 0x354, &[0x1100, 0x1110, 0x1350]);
        let img = image(AMD64, &[(3, 0x1200, 60)], &b);
        let p = read_pdata(&Pe::parse(&img).unwrap());
        assert_eq!(p.functions, [Range { begin: 0x1000, end: 0x1040 }]);
        assert_eq!(p.fragments.iter().map(|f| (f.begin, f.parent)).collect::<Vec<_>>(), [
            (0x1080, 0x1000),
            (0x10C0, 0x1000),
            (0x10E0, 0x1000)
        ]);
        assert_eq!((p.raw_count, p.unresolved_chains), (5, 1));
    }

    #[test]
    fn arm64_length_comes_from_xdata_when_unpacked() {
        let mut b = vec![0u8; 0x100];
        put(&mut b, 0x40, &[0x1000, 0x1080, 0x1020, 1 | 8 << 2]);
        put(&mut b, 0x80, &[0x1234_0000 & !0x3_FFFF | 5]);
        let img = image(ARM64, &[(3, 0x1040, 16)], &b);
        let p = read_pdata(&Pe::parse(&img).unwrap());
        assert_eq!(p.functions, [Range { begin: 0x1000, end: 0x1014 }, Range { begin: 0x1020, end: 0x1040 }]);
    }

    #[test]
    fn truncated_files_never_panic() {
        let img = image(AMD64, &[(0, 0x1000, 40), (1, 0x1000, 40), (3, 0x1000, 0xFFFF_FFF0), (5, 0x1000, 64), (10, 0x1000, 64)], &[0xFF; 0x80]);
        for n in 0..img.len() {
            if let Ok(pe) = Pe::parse(&img[..n]) {
                let p = read_pdata(&pe);
                let (e, _) = exports(&pe, 100);
                named_functions(&pe, &p, &e);
                imports(&pe, 100);
                guard_slots(&pe);
                relocations(&pe);
            }
        }
    }
}
