//! Pure static-relation scanning: strings, call edges, string references and function byte hashes.
use crate::pe::*;
use iced_x86::{Code, Decoder, DecoderOptions, Instruction, Mnemonic, OpKind};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;

pub const CHUNK_BYTES: u64 = 16 << 20;
const MIN_STRING: usize = 5;
const MAX_STRING: usize = 1024;

pub struct FoundString {
    pub file_offset: u32,
    pub rva: u32,
    pub wide: bool,
    pub value: String,
}

pub struct Strings {
    pub items: Vec<FoundString>,
    pub scanned: u64,
    pub total: u64,
    pub capped: bool,
}

impl FoundString {
    pub fn range(&self) -> (u32, u32) {
        let bytes = self.value.chars().count() as u32 * if self.wide { 2 } else { 1 };
        (self.rva, self.rva.saturating_add(bytes))
    }
}

/// ASCII and UTF-16LE runs. Runs longer than MAX_STRING are truncated, never dropped.
pub fn scan_strings(pe: &Pe, max: usize) -> Strings {
    let printable = |b: u8| (0x20..=0x7E).contains(&b) || b == 9;
    let mut out = Strings { items: Vec::new(), scanned: 0, total: 0, capped: false };
    let targets: Vec<&Section> = pe.sections.iter().filter(|s| s.holds_strings()).collect();
    out.total = targets.iter().map(|s| s.mapped_size() as u64).sum();
    for s in targets {
        let raw = pe.bytes(s.virtual_address, s.mapped_size() as usize);
        let mut add = |start: usize, bytes: Vec<u8>, wide| {
            out.items.push(FoundString {
                file_offset: s.raw_pointer.saturating_add(start as u32),
                rva: s.virtual_address.saturating_add(start as u32),
                wide,
                value: latin1(&bytes),
            });
            out.items.len() >= max
        };
        let mut i = 0;
        while i < raw.len() {
            if !printable(raw[i]) {
                i += 1;
                continue;
            }
            let ascii = raw[i..].iter().take_while(|&&b| printable(b)).count();
            if ascii >= MIN_STRING && add(i, raw[i..i + ascii.min(MAX_STRING)].to_vec(), false) {
                out.scanned += (i + ascii) as u64;
                out.capped = true;
                return out;
            }
            // A UTF-16 run looks like isolated one-byte ASCII runs; only aligned ones count.
            if ascii == 1 && i % 2 == 0 {
                let units = raw[i..].chunks_exact(2).take_while(|c| printable(c[0]) && c[1] == 0).count();
                if units >= MIN_STRING {
                    let text = raw[i..].chunks_exact(2).take(units.min(MAX_STRING)).map(|c| c[0]).collect();
                    if add(i, text, true) {
                        out.scanned += (i + units * 2) as u64;
                        out.capped = true;
                        return out;
                    }
                    i += units * 2;
                    continue;
                }
            }
            i += ascii;
        }
        out.scanned += raw.len() as u64;
    }
    out
}

/// Every known code range with the function it belongs to; ranges of `fragments` map to their parent.
pub struct Owners(Vec<Fragment>);

impl Owners {
    pub fn new(pdata: &Pdata) -> Self {
        let own = pdata.functions.iter().map(|f| Fragment { begin: f.begin, end: f.end, parent: f.begin });
        let mut all: Vec<Fragment> = own.chain(pdata.fragments.iter().copied()).collect();
        all.sort_by_key(|r| r.begin);
        Self(all)
    }
    /// Binary search over functions and fragments together.
    pub fn find_containing_function_rva(&self, rva: u32) -> Option<u32> {
        let r = self.0[..self.0.partition_point(|r| r.begin <= rva)].last()?;
        (rva < r.end).then_some(r.parent)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Kind {
    CallDirect,
    CallIat,
    IndirectUnknown,
    LeafCandidate,
    StringXref,
    TailCall,
}

impl Kind {
    pub const ALL: [Kind; 6] =
        [Kind::CallDirect, Kind::CallIat, Kind::IndirectUnknown, Kind::LeafCandidate, Kind::StringXref, Kind::TailCall];
    pub fn name(self) -> &'static str {
        ["call_direct", "call_iat", "indirect_unknown", "leaf_candidate", "string_xref", "tail_call"][self as usize]
    }
    pub fn confidence(self) -> f64 {
        [0.95, 0.95, 0.3, 0.6, 0.95, 0.9][self as usize]
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Edge {
    pub src: u32,
    pub kind: Kind,
    pub dst: u32,
    pub site: u32,
}

pub struct CodeIndex<'a> {
    pub pe: &'a Pe<'a>,
    pub owners: Owners,
    /// Function starts including exports and the entry point.
    pub starts: HashSet<u32>,
    pub iat: HashSet<u32>,
    pub guard: Vec<u32>,
    /// `begin..end` of every string, sorted.
    pub strings: Vec<(u32, u32)>,
    pub relocs: Vec<(u32, u8)>,
}

#[derive(Debug, Default, PartialEq)]
pub struct Chunk {
    pub index: usize,
    pub edges: Vec<Edge>,
    pub hashes: Vec<(u32, String)>,
}

impl Chunk {
    /// Compact checkpoint form: edge count, 13 bytes per edge, 20 bytes per hash.
    pub fn encode(&self) -> Vec<u8> {
        let mut out = (self.edges.len() as u32).to_le_bytes().to_vec();
        for e in &self.edges {
            for v in [e.src, e.dst, e.site] {
                out.extend(v.to_le_bytes());
            }
            out.push(e.kind as u8);
        }
        for (rva, hash) in &self.hashes {
            out.extend(rva.to_le_bytes());
            out.extend(hash.as_bytes());
        }
        out
    }

    /// None when the checkpoint is damaged; the chunk is then scanned again.
    pub fn decode(index: usize, data: &[u8]) -> Option<Self> {
        let word = |b: &[u8]| u32::from_le_bytes(b[..4].try_into().unwrap());
        let count = word(data.get(..4)?) as usize;
        let edges = data.get(4..4 + count.checked_mul(13)?)?;
        let hashes = &data[4 + edges.len()..];
        if hashes.len() % 20 != 0 {
            return None;
        }
        Some(Self {
            index,
            edges: edges
                .chunks_exact(13)
                .map(|b| Some(Edge { src: word(b), dst: word(&b[4..]), site: word(&b[8..]), kind: *Kind::ALL.get(b[12] as usize)? }))
                .collect::<Option<_>>()?,
            hashes: hashes.chunks_exact(20).map(|b| (word(b), latin1(&b[4..]))).collect(),
        })
    }
}

pub struct CodeScan {
    pub edges: Vec<Edge>,
    pub hashes: Vec<(u32, String)>,
    pub scanned: u64,
    pub total: u64,
    pub capped: bool,
    /// Bytes decoded in this run; chunks restored from a checkpoint are not counted.
    pub decoded: u64,
}

impl CodeIndex<'_> {
    /// Printable bytes before a string join its run, so a reference may point past the recorded start.
    fn string_at(&self, rva: u32) -> Option<u32> {
        let &(begin, end) = self.strings[..self.strings.partition_point(|s| s.0 <= rva)].last()?;
        (rva < end).then_some(begin)
    }

    fn scan_range(&self, r: &Fragment, edges: &mut Vec<Edge>, hashes: &mut Vec<(u32, String)>) {
        let raw = self.pe.bytes(r.begin, (r.end - r.begin) as usize);
        let mut masked = raw.to_vec();
        let mut mask = |at: usize, len: usize| {
            let end = (at + len).min(raw.len());
            if at < end {
                masked[at..end].fill(0);
            }
        };
        // RVAs as instruction pointers make every decoded target an RVA too.
        let mut decoder = Decoder::with_ip(64, raw, r.begin as u64, DecoderOptions::NONE);
        let mut ins = Instruction::default();
        while decoder.can_decode() {
            decoder.decode_out(&mut ins);
            let site = ins.ip() as u32;
            let at = (site - r.begin) as usize;
            let mut add = |kind, dst| edges.push(Edge { src: r.parent, kind, dst, site });
            if ins.op0_kind() == OpKind::NearBranch64 && ins.len() >= 5 {
                mask(at + ins.len() - 4, 4);
                let Ok(target) = u32::try_from(ins.near_branch_target()) else { continue };
                match ins.code() {
                    Code::Call_rel32_64 => {
                        if let Some(slot) = self.iat_thunk_target(target) {
                            add(Kind::CallIat, slot);
                        } else if self.starts.contains(&target) {
                            add(Kind::CallDirect, target);
                        } else if self.owners.find_containing_function_rva(target).is_none() && self.is_code(target) {
                            add(Kind::LeafCandidate, target);
                        }
                    }
                    Code::Jmp_rel32_64 if target != r.parent => {
                        if let Some(slot) = self.iat_thunk_target(target) {
                            add(Kind::CallIat, slot);
                        } else if self.starts.contains(&target) {
                            add(Kind::TailCall, target);
                        }
                    }
                    _ => {}
                }
            } else if ins.code() == Code::Jmp_rel8_64 {
                // Neighbouring functions are often reached by a two-byte jump.
                let Ok(target) = u32::try_from(ins.near_branch_target()) else { continue };
                if target != r.parent && self.starts.contains(&target) {
                    add(Kind::TailCall, target);
                }
            } else if ins.is_ip_rel_memory_operand() {
                let c = decoder.get_constant_offsets(&ins);
                mask(at + c.displacement_offset(), c.displacement_size());
                let Ok(target) = u32::try_from(ins.ip_rel_memory_address()) else { continue };
                if ins.code() == Code::Call_rm64 || ins.code() == Code::Jmp_rm64 {
                    let import = self.iat.contains(&target) && !self.guard.contains(&target);
                    add(if import { Kind::CallIat } else { Kind::IndirectUnknown }, target);
                } else if ins.mnemonic() == Mnemonic::Lea {
                    if let Some(string) = self.string_at(target) {
                        add(Kind::StringXref, string);
                    }
                }
            }
        }
        if r.parent == r.begin && !raw.is_empty() {
            for &(rva, width) in &self.relocs[self.relocs.partition_point(|x| x.0 < r.begin)..] {
                if rva >= r.end {
                    break;
                }
                mask((rva - r.begin) as usize, width as usize);
            }
            hashes.push((r.begin, format!("{:x}", Sha256::digest(&masked))[..16].to_string()));
        }
    }

    fn iat_thunk_target(&self, rva: u32) -> Option<u32> {
        if !self.is_code(rva) {
            return None;
        }
        let b = self.pe.bytes(rva, 6);
        if b.len() == 6 && b[0] == 0xFF && b[1] == 0x25 {
            let disp = i32::from_le_bytes([b[2], b[3], b[4], b[5]]) as i64;
            let slot = u32::try_from(rva as i64 + 6 + disp).ok()?;
            if self.iat.contains(&slot) && !self.guard.contains(&slot) {
                return Some(slot);
            }
        }
        None
    }

    fn is_code(&self, rva: u32) -> bool {
        self.pe.sections.iter().any(|s| {
            s.executable() && rva >= s.virtual_address && rva - s.virtual_address < s.mapped_size()
        })
    }

    /// Decodes known code ranges in `chunk_bytes` pieces on several threads. `max_bytes` 0 means no limit.
    /// Pieces already present in `done` are reused; `on_chunk` sees every newly decoded one.
    pub fn scan<E>(&self, max_bytes: u64, chunk_bytes: u64, mut done: HashMap<usize, Chunk>, mut on_chunk: impl FnMut(&Chunk, usize) -> Result<(), E>) -> Result<CodeScan, E> {
        let code: u64 = self.pe.sections.iter().filter(|s| s.executable()).map(|s| s.mapped_size() as u64).sum();
        let (mut chunks, mut current, mut scanned, mut in_chunk) = (Vec::new(), Vec::new(), 0u64, 0u64);
        let (mut capped, mut high) = (false, 0u32);
        for r in self.owners.0.iter().filter(|r| r.end > r.begin) {
            // Damaged tables can overlap; only count and size bytes that really exist.
            let size = self.pe.bytes(r.begin, (r.end - r.begin) as usize).len() as u64;
            if size == 0 || r.begin < high || !self.is_code(r.begin) {
                continue;
            }
            if max_bytes > 0 && scanned + size > max_bytes {
                capped = true;
                break;
            }
            high = r.end;
            scanned += size;
            in_chunk += size;
            current.push(*r);
            if in_chunk >= chunk_bytes {
                chunks.push(std::mem::take(&mut current));
                in_chunk = 0;
            }
        }
        if !current.is_empty() {
            chunks.push(current);
        }
        let workers = std::thread::available_parallelism().map_or(1, |n| (n.get() / 2).clamp(1, 8));
        let next = AtomicUsize::new(0);
        let (tx, rx) = mpsc::channel();
        let size = |ranges: &[Fragment]| ranges.iter().map(|r| (r.end - r.begin) as u64).sum::<u64>();
        done.retain(|i, _| *i < chunks.len());
        let todo: Vec<usize> = (0..chunks.len()).filter(|i| !done.contains_key(i)).collect();
        let decoded = todo.iter().map(|&i| size(&chunks[i])).sum();
        let (mut edges, mut hashes) = (Vec::new(), Vec::new());
        for c in done.into_values() {
            edges.extend(c.edges);
            hashes.extend(c.hashes);
        }
        std::thread::scope(|scope| {
            for _ in 0..workers.min(todo.len()) {
                let (tx, chunks, todo, next) = (tx.clone(), &chunks, &todo, &next);
                scope.spawn(move || {
                    loop {
                        let Some(&index) = todo.get(next.fetch_add(1, Ordering::Relaxed)) else { return };
                        let mut c = Chunk { index, ..Default::default() };
                        chunks[index].iter().for_each(|r| self.scan_range(r, &mut c.edges, &mut c.hashes));
                        dedupe(&mut c.edges);
                        if tx.send(c).is_err() {
                            return;
                        }
                    }
                });
            }
            drop(tx);
            for c in rx {
                on_chunk(&c, chunks.len())?;
                edges.extend(c.edges);
                hashes.extend(c.hashes);
            }
            Ok(())
        })?;
        dedupe(&mut edges);
        hashes.sort_unstable();
        Ok(CodeScan { edges, hashes, scanned, total: code, capped, decoded })
    }
}

/// Keeps the first call site of each (source, kind, target).
fn dedupe(edges: &mut Vec<Edge>) {
    edges.sort_unstable();
    edges.dedup_by_key(|e| (e.src, e.kind, e.dst));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pe::tests::image;

    fn rel(b: &mut [u8], at: usize, op: &[u8], target: u32) {
        b[at..at + op.len()].copy_from_slice(op);
        let end = at + op.len() + 4;
        b[at + op.len()..end].copy_from_slice(&target.wrapping_sub(0x1000 + end as u32).to_le_bytes());
    }

    fn scan(body: &[u8], pdata: &Pdata, guard: Vec<u32>, max: u64) -> CodeScan {
        let img = image(AMD64, &[], body);
        let pe = Pe::parse(&img).unwrap();
        CodeIndex {
            pe: &pe,
            owners: Owners::new(pdata),
            starts: pdata.functions.iter().map(|f| f.begin).collect(),
            iat: [0x1300, 0x1308].into(),
            guard,
            strings: vec![(0x137E, 0x1390)],
            relocs: vec![],
        }
        .scan::<()>(max, CHUNK_BYTES, HashMap::new(), |_, _| Ok(())).unwrap()
    }

    fn fixture() -> (Vec<u8>, Pdata) {
        let mut b = vec![0x90u8; 0x400];
        rel(&mut b, 0x00, &[0xE8], 0x1100); // direct call
        rel(&mut b, 0x05, &[0xE8], 0x1200); // target not indexed
        rel(&mut b, 0x0A, &[0xFF, 0x15], 0x1300); // import call
        rel(&mut b, 0x10, &[0xFF, 0x15], 0x1308); // CFG dispatch slot
        rel(&mut b, 0x16, &[0x48, 0x8D, 0x0D], 0x1380); // string reference
        b[0x1D..0x24].copy_from_slice(&[0x48, 0xB8, 0xE8, 0, 0, 0, 0]); // E8 inside an immediate is not a call
        b[0x24..0x27].fill(0);
        rel(&mut b, 0x27, &[0xE9], 0x1100); // tail call
        rel(&mut b, 0x40, &[0xE8], 0x1100); // call from a cold fragment
        rel(&mut b, 0x45, &[0xE9], 0x1010); // jump back into the parent is not a tail call
        b[0x100..0x102].copy_from_slice(&[0xEB, 0x1E]); // short tail call to 0x1120
        let pdata = Pdata {
            functions: vec![Range { begin: 0x1000, end: 0x102C }, Range { begin: 0x1100, end: 0x1110 }, Range { begin: 0x1120, end: 0x1130 }],
            fragments: vec![Fragment { begin: 0x1040, end: 0x104A, parent: 0x1120 }],
            ..Default::default()
        };
        (b, pdata)
    }

    #[test]
    fn classifies_every_relation_kind() {
        let (b, pdata) = fixture();
        let r = scan(&b, &pdata, vec![0x1308], 0);
        let got: Vec<_> = r.edges.iter().map(|e| (e.src, e.kind, e.dst)).collect();
        assert_eq!(got, [
            (0x1000, Kind::CallDirect, 0x1100),
            (0x1000, Kind::CallIat, 0x1300),
            (0x1000, Kind::IndirectUnknown, 0x1308),
            (0x1000, Kind::LeafCandidate, 0x1200),
            (0x1000, Kind::StringXref, 0x137E),
            (0x1000, Kind::TailCall, 0x1100),
            (0x1100, Kind::TailCall, 0x1120),
            (0x1120, Kind::CallDirect, 0x1100),
        ]);
        assert!(!r.capped);
    }

    #[test]
    fn body_hash_ignores_relocated_targets_only() {
        let (mut b, pdata) = fixture();
        let hash = |b: &[u8]| scan(b, &pdata, vec![], 0).hashes[0].1.clone();
        let before = hash(&b);
        rel(&mut b, 0x00, &[0xE8], 0x1120);
        rel(&mut b, 0x16, &[0x48, 0x8D, 0x0D], 0x1390);
        assert_eq!(hash(&b), before);
        b[0x2B] ^= 1; // still part of the E9 displacement
        assert_eq!(hash(&b), before);
        b[0x1F] ^= 1; // a real immediate
        assert_ne!(hash(&b), before);
    }

    #[test]
    fn resumed_scan_equals_a_full_scan_and_damage_is_detected() {
        let (b, pdata) = fixture();
        let img = image(AMD64, &[], &b);
        let pe = Pe::parse(&img).unwrap();
        let index = CodeIndex {
            pe: &pe,
            owners: Owners::new(&pdata),
            starts: pdata.functions.iter().map(|f| f.begin).collect(),
            iat: [0x1300].into(),
            guard: vec![],
            strings: vec![(0x137E, 0x1390)],
            relocs: vec![],
        };
        let mut saved = Vec::new();
        let full = index.scan::<()>(0, 1, HashMap::new(), |c, _| Ok(saved.push((c.index, c.encode())))).unwrap();
        assert_eq!(saved.len(), 4);
        let done = saved[..3].iter().map(|(i, d)| (*i, Chunk::decode(*i, d).unwrap())).collect();
        let mut again = Vec::new();
        let resumed = index.scan::<()>(0, 1, done, |c, _| Ok(again.push(c.index))).unwrap();
        assert_eq!((resumed.edges, resumed.hashes), (full.edges, full.hashes));
        assert_eq!(again, [saved[3].0]);
        assert!(resumed.decoded < full.decoded);
        assert!(index.scan(0, 1, HashMap::new(), |_, _| Err("disk")).is_err());
        assert_eq!(Chunk::decode(0, &saved[0].1[..saved[0].1.len() - 1]), None);
        assert_eq!(Chunk::decode(0, &[9, 0, 0, 0]), None);
    }

    #[test]
    fn reports_a_code_limit() {
        let (b, pdata) = fixture();
        let r = scan(&b, &pdata, vec![], 0x30);
        assert!(r.capped && r.scanned == 0x2C && r.total == 0x400);
    }

    #[test]
    fn owner_search_covers_functions_and_fragments() {
        let o = Owners::new(&fixture().1);
        for (rva, want) in [(0xFFF, None), (0x1000, Some(0x1000)), (0x102B, Some(0x1000)), (0x102C, None), (0x1049, Some(0x1120)), (0x104A, None), (0x1130, None)] {
            assert_eq!(o.find_containing_function_rva(rva), want, "{rva:#x}");
        }
    }

    #[test]
    fn finds_ascii_wide_and_oversized_strings() {
        let mut body = b"\0\0hello\0".to_vec();
        body.extend("wide!".bytes().flat_map(|b| [b, 0]));
        body.extend([0, 0]);
        body.extend([b'x'; 3000]);
        let mut img = image(AMD64, &[], &body);
        img[0x98 + 240..0x98 + 246].copy_from_slice(b".rdata");
        img[0x98 + 240 + 36..0x98 + 240 + 40].copy_from_slice(&0x4000_0040u32.to_le_bytes());
        let pe = Pe::parse(&img).unwrap();
        let s = scan_strings(&pe, 100);
        let got: Vec<_> = s.items.iter().map(|s| (s.rva, s.wide, s.value.len())).collect();
        assert_eq!(got, [(0x1002, false, 5), (0x1008, true, 5), (0x1014, false, 1024)]);
        assert!(!s.capped && s.scanned == s.total);
        let cut = scan_strings(&pe, 1);
        assert!(cut.capped && cut.scanned < cut.total);
    }

    #[test]
    fn jmp_rm64_iat_produces_call_iat_edge() {
        // jmp qword ptr [rip + 0x2FA] at RVA 0x1000 -> IAT slot 0x1300
        let mut body = vec![0x90u8; 0x20];
        rel(&mut body, 0x00, &[0xFF, 0x25], 0x1300);
        let pdata = Pdata {
            functions: vec![Range { begin: 0x1000, end: 0x1006 }],
            ..Default::default()
        };
        let r = scan(&body, &pdata, vec![], 0);
        assert!(
            r.edges.iter().any(|e| e.src == 0x1000 && e.kind == Kind::CallIat && e.dst == 0x1300 && e.site == 0x1000),
            "expected CallIat edge for jmp [IAT], got {:?}",
            r.edges
        );
    }

    #[test]
    fn call_to_leaf_iat_thunk_resolves_directly_to_call_iat() {
        // Function at 0x1000 calls leaf thunk at 0x1040 (outside .pdata); 0x1040 has jmp qword ptr [rip + ...] -> IAT 0x1300
        let mut body = vec![0x90u8; 0x80];
        rel(&mut body, 0x00, &[0xE8], 0x1040);
        rel(&mut body, 0x40, &[0xFF, 0x25], 0x1300);
        let pdata = Pdata {
            functions: vec![Range { begin: 0x1000, end: 0x1010 }],
            ..Default::default()
        };
        let r = scan(&body, &pdata, vec![], 0);
        assert!(
            r.edges.iter().any(|e| e.src == 0x1000 && e.kind == Kind::CallIat && e.dst == 0x1300 && e.site == 0x1000),
            "expected CallIat via 6-byte thunk, got {:?}",
            r.edges
        );
    }
}
