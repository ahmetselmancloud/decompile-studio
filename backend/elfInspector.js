import { createHash } from "node:crypto";
import { ElfReader } from "./elfReader.js";
import { demangleItanium, parseJniExport } from "./itanium.js";
import { normalizeFunctionBytesHash } from "./nativeSymbols.js";

const PT_GNU_EH_FRAME = 0x6474e550;
const MAX_READ = 64 * 1024 * 1024;
const MAX_ENTRIES = 2_000_000;
const CHUNK = 4 * 1024 * 1024;
const FRAGMENT = /\.(cold|part)(\.\d+)*$/;
const JNI_SIG = /^\((?:\[{0,255}(?:[ZBCSIJFD]|L[^;[().]+;))*\)(?:V|\[{0,255}(?:[ZBCSIJFD]|L[^;[().]+;))$/;
const GLOB_DAT = { x64: 6, x86: 6, arm64: 1025, arm: 21 };

const isFunc = (s) => s && (s.type === 2 || s.type === 10);
const limit = (r, code, severity, message) => r.limitations.push({ code, severity, message });
const isPlt = (name) => /^\.i?plt/.test(name ?? "");

function demangle(name) {
  if (name.length > 4096) return name;
  try {
    const d = demangleItanium(name);
    return typeof d === "string" && d ? d : name;
  } catch { return name; }
}

// LEB128: en fazla 10 bayt
function leb(b, p, signed) {
  let v = 0, mul = 1;
  for (let i = 0; i < 10 && p < b.length; i++) {
    const c = b[p++];
    v += (c & 0x7f) * mul;
    mul *= 128;
    if (!(c & 0x80)) return [signed && c & 0x40 ? v - mul : v, p];
  }
  return null;
}

// Ham değer (uygulama bitleri hariç)
function raw(b, p, fmt, is64) {
  if (fmt === 0) fmt = is64 ? 4 : 3;
  if (fmt === 1 || fmt === 9) return leb(b, p, fmt === 9);
  const n = { 2: 2, 3: 4, 4: 8, 10: 2, 11: 4, 12: 8 }[fmt];
  if (!n || p < 0 || p + n > b.length) return null;
  const v = n === 8 ? Number(fmt === 4 ? b.readBigUInt64LE(p) : b.readBigInt64LE(p))
    : fmt < 8 ? b.readUIntLE(p, n) : b.readIntLE(p, n);
  return [v, p + n];
}

function pointer(b, p, enc, base, is64, dataBase) {
  if (enc === 0xff || enc & 0x80) return null;
  const x = raw(b, p, enc & 0x0f, is64);
  if (!x) return null;
  const app = enc & 0x70;
  if (app === 0x10) x[0] += base + p;
  else if (app === 0x30 && dataBase !== undefined) x[0] += dataBase;
  else if (app !== 0) return null;
  if (!is64) x[0] = ((x[0] % 2 ** 32) + 2 ** 32) % 2 ** 32;
  return Number.isSafeInteger(x[0]) && x[0] >= 0 ? x : null;
}

function record(b, p) {
  if (p < 0 || p + 4 > b.length) return null;
  let len = b.readUInt32LE(p), body = p + 4;
  if (len === 0xffffffff) {
    if (p + 12 > b.length) return null;
    len = Number(b.readBigUInt64LE(p + 4));
    body = p + 12;
  }
  if (len < 4 || len > b.length - body) return null;
  return { body, end: body + len, id: b.readUInt32LE(body) };
}

// CIE'nin "R" kodlaması; bozuksa null
function cieEncoding(b, off, base, is64) {
  const rec = record(b, off);
  if (!rec || rec.id !== 0) return null;
  const c = b.subarray(0, rec.end);
  let p = rec.body + 4;
  const version = c[p++];
  const nul = c.indexOf(0, p);
  if (nul < 0 || nul - p > 16) return null;
  const aug = c.toString("latin1", p, nul);
  p = nul + 1;
  if (version === 4) p += 2;
  if (aug === "eh") p += is64 ? 8 : 4;
  if (aug[0] !== "z") return 0;
  for (const signed of [false, true]) {
    const x = leb(c, p, signed);
    if (!x) return null;
    p = x[1];
  }
  const ra = version === 1 ? [0, p + 1] : leb(c, p, false);
  const augLen = ra && leb(c, ra[1], false);
  if (!augLen) return null;
  p = augLen[1];
  for (const ch of aug.slice(1)) {
    if (p >= c.length) return null;
    if (ch === "R") return c[p];
    if (ch === "L") p++;
    else if (ch === "P") {
      const x = raw(c, p + 1, c[p] & 0x0f, is64);
      if (!x) return null;
      p = x[1];
    } else if (!"SBG".includes(ch)) return null;
  }
  return 0;
}

function makeFdeParser(r, b, base, out) {
  const cies = new Map();
  return (off, start) => {
    const rec = record(b, off);
    if (!rec || rec.id === 0) return;
    const cie = rec.body - rec.id;
    if (!cies.has(cie)) cies.set(cie, cieEncoding(b, cie, base, r.is64));
    const enc = cies.get(cie);
    if (enc === null) return;
    const body = b.subarray(0, rec.end);
    let begin, p;
    if (start === undefined) {
      const x = pointer(body, rec.body + 4, enc, base, r.is64);
      if (!x) return;
      [begin, p] = x;
    } else {
      const x = raw(body, rec.body + 4, enc & 0x0f, r.is64);
      if (!x) return;
      begin = start;
      p = x[1];
    }
    let fmt = enc & 0x0f;
    if (fmt >= 9) fmt -= 8;
    const range = raw(body, p, fmt, r.is64)?.[0];
    if (!(range > 0 && range < 2 ** 30)) return;
    if (r.arch === "arm") begin -= begin % 2;
    if (r.isExecutable(begin)) out.set(begin, Math.max(begin + range, out.get(begin) ?? 0));
  };
}

function readFdes(r) {
  const out = new Map();
  const section = r.sections.find((s) => s.name === ".eh_frame" && s.rva);
  const hdr = r.segments.find((s) => s.type === PT_GNU_EH_FRAME);
  let framePtr;
  if (hdr) {
    const h = r.read(hdr.vaddr, Math.min(hdr.memSize, MAX_READ));
    if (h.length >= 4 && h[0] === 1) {
      const fp = pointer(h, 4, h[1], hdr.vaddr, r.is64, hdr.vaddr);
      framePtr = fp?.[0];
      const count = fp && pointer(h, fp[1], h[2], hdr.vaddr, r.is64, hdr.vaddr);
      if (count && h[3] === 0x3b) {
        const n = Math.min(count[0], Math.floor((h.length - count[1]) / 8), MAX_ENTRIES);
        const table = [];
        let base = framePtr;
        for (let i = 0, p = count[1]; i < n; i++, p += 8) {
          const start = hdr.vaddr + h.readInt32LE(p), fde = hdr.vaddr + h.readInt32LE(p + 4);
          table.push([start, fde]);
          if (fde >= 0 && fde < base) base = fde;
        }
        if (table.length) {
          const parse = makeFdeParser(r, r.read(base, MAX_READ), base, out);
          for (const [start, fde] of table) parse(fde - base, start);
          if (out.size) return out;
        }
      }
    }
  }
  const base = section?.rva ?? framePtr;
  if (base !== undefined) {
    const b = r.read(base, Math.min(section?.size ?? MAX_READ, MAX_READ));
    const parse = makeFdeParser(r, b, base, out);
    for (let p = 0, i = 0; i < MAX_ENTRIES; i++) {
      const rec = record(b, p);
      if (!rec) break;
      parse(p);
      p = rec.end;
    }
  }
  if (out.size) limit(r, "eh_frame_hdr_missing", "warning", "eh_frame_hdr tablosu kullanılamadı; doğrusal tarama yapıldı");
  else limit(r, "eh_frame_missing", "warning", "eh_frame bulunamadı");
  return out;
}

function execRanges(r) {
  const secs = r.sections.filter((s) => s.executable && !isPlt(s.name));
  if (r.sections.length) return secs.map((s) => [s.rva, s.size]);
  return r.segments.filter((s) => s.type === 1 && s.flags & 1).map((s) => [s.vaddr, s.fileSize]);
}

function coverage(r, fdes) {
  const total = execRanges(r).reduce((a, [, n]) => a + n, 0);
  let sum = 0, last = 0;
  for (const [a, e] of [...fdes].sort((x, y) => x[0] - y[0])) {
    if (e > last) sum += e - Math.max(a, last);
    last = Math.max(last, e);
  }
  return total > 0 ? Math.min(1, Math.floor((sum / total) * 1000) / 1000) : 0;
}

// GOT adresi → PLT stub adresi
function scanPlt(r) {
  const map = new Map();
  for (const s of r.sections) {
    if (![".plt", ".plt.sec", ".plt.got", ".iplt"].includes(s.name)) continue;
    const b = r.read(s.rva, Math.min(s.size, CHUNK));
    if (r.arch === "x64") {
      for (let i = 0; i + 6 <= b.length; i++) {
        if (b[i] !== 0xff || b[i + 1] !== 0x25) continue;
        const at = s.rva + i, got = at + 6 + b.readInt32LE(i + 2);
        const al = at - (at % 16) - s.rva;
        const endbr = al >= 0 && al + 4 <= b.length && b.readUInt32LE(al) === 0xfa1e0ff3;
        if (!map.has(got)) map.set(got, endbr ? s.rva + al : at);
      }
    } else if (r.arch === "arm64") {
      for (let i = 0; i + 8 <= b.length; i += 4) {
        const w = b.readUInt32LE(i), l = b.readUInt32LE(i + 4);
        if ((w & 0x9f00001f) >>> 0 !== 0x90000010 || (l & 0xffc003ff) >>> 0 !== 0xf9400211) continue;
        const imm = (((w >>> 5) & 0x7ffff) << 2) | ((w >>> 29) & 3);
        const at = s.rva + i;
        const got = at - (at % 4096) + ((imm << 11) >> 11) * 4096 + ((l >>> 10) & 0xfff) * 8;
        const bti = i >= 4 && b.readUInt32LE(i - 4) === 0xd503245f;
        if (!map.has(got)) map.set(got, bti ? at - 4 : at);
      }
    }
  }
  return map;
}

function collectImports(r) {
  const plt = scanPlt(r), seen = new Map();
  const add = (rel, pltRva, globOnly) => {
    const s = rel.symbolIndex ? r.dynamicSymbols[rel.symbolIndex] : null;
    if (!s?.name || seen.has(rel.offset)) return;
    if (globOnly && (rel.type !== GLOB_DAT[r.arch] || s.shndx !== 0 || !isFunc(s))) return;
    seen.set(rel.offset, { symbolName: s.name, gotRva: rel.offset, pltRva });
  };
  for (const rel of r.relocations.plt) add(rel, plt.get(rel.offset) ?? 0, false);
  for (const rel of r.relocations.dyn) add(rel, plt.get(rel.offset) ?? 0, true);
  return [...seen.values()];
}

function collectNatives(r) {
  const rel = r.relocations.relative, p = r.is64 ? 8 : 4;
  const out = [];
  for (const entryRva of [...rel.keys()].sort((a, b) => a - b)) {
    let fn = rel.get(entryRva + 2 * p);
    if (fn === undefined || !rel.has(entryRva + p)) continue;
    if (r.arch === "arm") fn -= fn % 2;
    if (!r.isExecutable(fn)) continue;
    const name = r.cstring(rel.get(entryRva), 256);
    if (!/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    const signature = r.cstring(rel.get(entryRva + p), 1024);
    if (JNI_SIG.test(signature)) out.push({ name, signature, rva: fn, entryRva });
  }
  return out;
}

export function inspectElf(filePath, { maxFunctions = 500_000 } = {}) {
  const r = ElfReader.open(filePath);
  if (!r) return { ok: false, reason: "Geçerli bir little-endian ELF dosyası değil." };
  try {
    const fdes = readFdes(r);
    const clear = (v) => (r.arch === "arm" ? v - (v % 2) : v);
    const defined = (list) => list.filter((s) => isFunc(s) && s.shndx !== 0 && s.name && Number.isSafeInteger(s.value));
    const dyn = defined(r.dynamicSymbols);
    const functions = new Map(), pieces = [], byName = new Map();
    for (const [list, nameSource] of [[dyn, "export"], [defined(r.sectionSymbols), "symtab"]]) {
      for (const s of list) {
        const rva = clear(s.value);
        if (FRAGMENT.test(s.name)) { pieces.push({ ...s, value: rva }); continue; }
        byName.set(s.name, rva);
        if (functions.has(rva) || !r.isExecutable(rva)) continue;
        const endRva = fdes.get(rva) ?? rva + s.size;
        functions.set(rva, { rva, endRva, size: endRva - rva, name: demangle(s.name), nameSource, isExternal: false });
      }
    }
    const fragments = new Map();
    for (const s of pieces) {
      const parentRva = byName.get(s.name.replace(FRAGMENT, ""));
      if (parentRva !== undefined && parentRva !== s.value && !functions.has(s.value)) {
        fragments.set(s.value, { beginRva: s.value, endRva: fdes.get(s.value) ?? s.value + s.size, parentRva });
      }
    }
    for (const [rva, endRva] of fdes) {
      if (functions.has(rva) || fragments.has(rva)) continue;
      functions.set(rva, { rva, endRva, size: endRva - rva, name: `sub_${rva.toString(16)}`, nameSource: "eh_frame", isExternal: false });
    }
    let sorted = [...functions.values()].sort((a, b) => a.rva - b.rva);
    if (sorted.length > maxFunctions) {
      sorted = sorted.slice(0, maxFunctions);
      limit(r, "elf_functions_capped", "warning", `Fonksiyon listesi ${maxFunctions} kayıtta kesildi.`);
    }
    const typeInfos = new Map();
    for (const s of [...r.dynamicSymbols, ...r.sectionSymbols]) {
      if (s.shndx !== 0 && s.name.startsWith("_ZTI")) typeInfos.set(s.value, demangle(s.name).replace(/^typeinfo for /, ""));
    }
    return {
      ok: true, format: "elf", arch: r.arch, is64: r.is64, fileSize: r.fileSize, buildId: r.buildId, soname: r.soname,
      needed: r.neededLibraries, sections: r.sections, functions: sorted, fragments: [...fragments.values()],
      imports: collectImports(r),
      exports: dyn.map((s) => ({ symbolName: s.name, rva: clear(s.value) })),
      rttiTypes: [...typeInfos].map(([rva, name]) => ({ name, rva })),
      jniExports: dyn.flatMap((s) => {
        const parsed = parseJniExport(s.name);
        return parsed ? [{ symbol: s.name, rva: clear(s.value), ...parsed }] : [];
      }),
      registeredNatives: collectNatives(r),
      ehFrameCoverage: coverage(r, fdes),
      limitations: r.limitations,
    };
  } finally {
    r.close();
  }
}

const yieldLoop = () => new Promise(setImmediate);

/** Bağlayıcının değiştirdiği adres alanları sıfırlanmış kod özeti; aynı gövde farklı adreste de aynı özeti verir. */
export function elfBodyHash(code, arch) {
  if (arch === "x64") return normalizeFunctionBytesHash(code, { maxBytes: code.length });
  const copy = Buffer.from(code);
  const pages = new Set(); // ADRP ile sayfa adresi yüklenmiş yazmaçlar
  for (let i = 0; i + 4 <= copy.length; i += 4) {
    const w = copy.readUInt32LE(i);
    let keep = 0xffffffff;
    if ((w & 0x7c000000) === 0x14000000) keep = 0xfc000000; // B, BL
    else if ((w & 0x1f000000) === 0x10000000) {
      keep = 0x9f00001f; // ADR, ADRP
      pages.add(w & 31);
    } else if ((w & 0x3b000000) === 0x18000000) keep = 0xff00001f; // LDR (sabit havuzu)
    else if (pages.has((w >>> 5) & 31) && ((w & 0x7f800000) === 0x11000000 || (w & 0x3b000000) === 0x39000000)) keep = 0xffc003ff; // ADD, LDR/STR :lo12:
    if (keep !== 0xffffffff) copy.writeUInt32LE((w & keep) >>> 0, i);
  }
  return createHash("sha256").update(copy).digest("hex").slice(0, 16);
}

export async function scanElfCalls(filePath, elf, { maxEdges = 5_000_000 } = {}) {
  const none = { edges: [], hashes: [], scannedRatio: 0, capped: false };
  if (elf.arch !== "x64" && elf.arch !== "arm64") return none;
  const r = ElfReader.open(filePath);
  if (!r) return none;
  try {
    const parent = new Map(elf.functions.map((f) => [f.rva, f.rva]));
    const ranges = elf.functions.map((f) => [f.rva, f.endRva]);
    for (const f of elf.fragments) { parent.set(f.beginRva, f.parentRva); ranges.push([f.beginRva, f.endRva]); }
    ranges.sort((a, b) => a[0] - b[0]);
    const plt = new Map(elf.imports.filter((i) => i.pltRva).map((i) => [i.pltRva, i.gotRva]));
    const edges = [], hashes = [];
    let total = 0, scanned = 0, base = 0, b = Buffer.alloc(0);
    for (let k = 0; k < ranges.length; k++) {
      const begin = ranges[k][0];
      // İç içe geçen aralıklar aynı baytları iki kez saymasın
      const end = Math.min(ranges[k][1], ranges[k + 1]?.[0] ?? Infinity);
      total += end - begin;
      if (begin < base || end > base + b.length) {
        await yieldLoop();
        base = begin;
        b = r.read(begin, Math.max(CHUNK, end - begin));
      }
      const from = begin - base, to = Math.min(end - base, b.length);
      if (to <= from) continue;
      scanned += to - from;
      const srcRva = parent.get(begin);
      if (srcRva === begin && to === end - base) hashes.push({ rva: begin, hash: elfBodyHash(b.subarray(from, to), elf.arch) });
      const add = (site, target, confidence) => {
        const got = plt.get(target);
        if (got !== undefined) edges.push({ srcRva, dstRva: got, kind: "call_import", confidence, siteRva: base + site });
        else if (parent.has(target)) edges.push({ srcRva, dstRva: parent.get(target), kind: "call_direct", confidence, siteRva: base + site });
      };
      if (elf.arch === "x64") {
        for (let i = b.indexOf(0xe8, from); i >= 0 && i + 5 <= to; i = b.indexOf(0xe8, i + 1)) add(i, base + i + 5 + b.readInt32LE(i + 1), 0.9);
      } else {
        for (let i = from; i + 4 <= to; i += 4) {
          const w = b.readUInt32LE(i);
          if ((w & 0xfc000000) >>> 0 === 0x94000000) add(i, base + i + ((w << 6) >> 6) * 4, 1);
        }
      }
      if (edges.length >= maxEdges) return { edges: edges.slice(0, maxEdges), hashes, scannedRatio: total ? scanned / total : 0, capped: true };
    }
    return { edges, hashes, scannedRatio: total ? scanned / total : 0, capped: false };
  } finally {
    r.close();
  }
}
