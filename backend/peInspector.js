import fs from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";

const KB = 1024;
const MB = 1024 * KB;
const MACHINES = { 0x14c: "x86", 0x8664: "x64", 0x1c0: "arm", 0x1c4: "armnt", 0xaa64: "arm64" };
const INTERESTING = /https?:\/\/|software\\|\.(?:dll|exe|sys|ini)\b|error|fail|invalid|licen[cs]e|warning|copyright|serial|register|trial|token|config|api[_-]?key/i;
const hex = (n) => `0x${(Number(n) >>> 0).toString(16)}`;
const hex64 = (n) => `0x${BigInt(n).toString(16)}`;

async function readAt(fh, off, len) {
  if (off < 0 || len <= 0) return Buffer.alloc(0);
  const buf = Buffer.alloc(len);
  let n = 0;
  while (n < buf.length) {
    const { bytesRead } = await fh.read(buf, n, buf.length - n, off + n);
    if (!bytesRead) break;
    n += bytesRead;
  }
  return buf.subarray(0, n);
}

function pageCache(fh, size, page, max) {
  const pages = new Map();
  return async (off, len) => {
    const end = Math.min(off + len, size);
    if (off < 0 || off >= end) return Buffer.alloc(0);
    const parts = [];
    for (let i = Math.floor(off / page); i * page < end; i++) {
      let p = pages.get(i);
      if (p) {
        pages.delete(i);
      } else {
        p = await readAt(fh, i * page, Math.min(page, size - i * page));
      }
      pages.set(i, p);
      if (pages.size > max) pages.delete(pages.keys().next().value);
      parts.push(p.subarray(Math.max(0, off - i * page), end - i * page));
    }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts);
  };
}

async function fingerprintHandle(fh, size, mtimeMs) {
  const len = Math.min(64 * KB, size);
  return createHash("sha256")
    .update(`${size}:${Math.trunc(mtimeMs)}`)
    .update(await readAt(fh, 0, len))
    .update(await readAt(fh, Math.max(0, size - len), len))
    .digest("hex")
    .slice(0, 16);
}

export async function computeQuickFingerprint(filePath) {
  const fh = await open(filePath, "r");
  try {
    const { size, mtimeMs } = await fh.stat();
    return await fingerprintHandle(fh, size, mtimeMs);
  } finally {
    await fh.close();
  }
}

async function parseHeaders(fh, size) {
  let h = await readAt(fh, 0, Math.min(64 * KB, size));
  if (h.length < 64 || h.readUInt16LE(0) !== 0x5a4d) throw new Error("not an MZ executable");
  const pe = h.readUInt32LE(0x3c);
  const opt = pe + 24;
  if (pe > 16 * MB || opt > size) throw new Error("invalid PE offset");
  if (opt + 256 > h.length) h = await readAt(fh, 0, Math.min(pe + 8 * KB, size));
  if (pe + 4 > h.length || h.readUInt32LE(pe) !== 0x4550) throw new Error("missing PE signature");

  const machine = h.readUInt16LE(pe + 4);
  const numSections = Math.min(h.readUInt16LE(pe + 6), 96);
  const timeDateStamp = h.readUInt32LE(pe + 8);
  const sizeOfOpt = h.readUInt16LE(pe + 20);
  const table = opt + sizeOfOpt;
  const need = table + numSections * 40;
  if (need > size) throw new Error("truncated PE headers");
  if (need > h.length) h = await readAt(fh, 0, need);

  const magic = h.readUInt16LE(opt);
  const is64 = magic === 0x20b;
  if (!is64 && magic !== 0x10b) {
    throw new Error(`unsupported optional header magic 0x${magic.toString(16)}`);
  }
  const dirBase = opt + (is64 ? 112 : 96);
  const dirCount = h.readUInt32LE(dirBase - 4);
  const dataDir = (i) =>
    i < dirCount && dirBase + i * 8 + 8 <= table
      ? { rva: h.readUInt32LE(dirBase + i * 8), size: h.readUInt32LE(dirBase + i * 8 + 4) }
      : { rva: 0, size: 0 };

  const sections = Array.from({ length: numSections }, (_, i) => {
    const p = table + i * 40;
    const characteristics = h.readUInt32LE(p + 36);
    const rawPointer = h.readUInt32LE(p + 20);
    return {
      name: h.toString("latin1", p, p + 8).replace(/\0[\s\S]*$/, ""),
      virtualSize: h.readUInt32LE(p + 8),
      virtualAddress: h.readUInt32LE(p + 12),
      rawSize: h.readUInt32LE(p + 16),
      rawPointer,
      rawOffset: rawPointer,
      characteristics,
      executable: (characteristics & 0x20000000) !== 0,
      entropy: 0,
    };
  });

  return {
    machine,
    timeDateStamp,
    is64,
    sections,
    dataDir,
    entryPointRva: h.readUInt32LE(opt + 16),
    sizeOfHeaders: h.readUInt32LE(opt + 60),
    imageBase: is64 ? h.readBigUInt64LE(opt + 24) : BigInt(h.readUInt32LE(opt + 28)),
  };
}

async function sampleEntropy(fh, sec, size) {
  const n = Math.max(0, Math.min(sec.rawSize, size - sec.rawPointer));
  if (n <= 0) return 0;
  const S = 64 * KB;
  const spans = n <= 3 * S ? [[0, n]] : [[0, S], [Math.floor((n - S) / 2), S], [n - S, S]];
  const freq = new Uint32Array(256);
  let total = 0;
  for (const [off, len] of spans) {
    const b = await readAt(fh, sec.rawPointer + off, len);
    for (let i = 0; i < b.length; i++) freq[b[i]]++;
    total += b.length;
  }
  if (!total) return 0;
  let e = 0;
  for (let i = 0; i < 256; i++) {
    const c = freq[i];
    if (c) {
      const p = c / total;
      e -= p * Math.log2(p);
    }
  }
  return Math.round(e * 100) / 100;
}

/** Yalnızca başlığa bakar: PE'nin CLR (.NET) dizini var mı? */
export function hasClrHeader(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const head = Buffer.alloc(4096);
    const size = fs.readSync(fd, head, 0, head.length, 0);
    if (size < 64 || head.toString("latin1", 0, 2) !== "MZ") return false;
    const opt = Buffer.alloc(256);
    const optSize = fs.readSync(fd, opt, 0, opt.length, head.readUInt32LE(0x3c) + 24);
    const dirs = opt.readUInt16LE(0) === 0x20b ? 112 : 96;
    const clr = dirs + 14 * 8;
    return optSize >= clr + 8 && opt.readUInt32LE(dirs - 4) > 14 && opt.readUInt32LE(clr) > 0;
  } finally {
    fs.closeSync(fd);
  }
}

export async function inspectPeBinary(filePath, opts = {}) {
  const {
    maxImports = 5000,
    maxExports = 5000,
    maxStrings = 120,
    maxFunctions = 2_000_000,
    maxExplorerProcedures = 4000,
    extractStrings = true,
    sampleStringBytes = 8 * MB,
  } = opts;

  let fh;
  try {
    fh = await open(filePath, "r");
  } catch (err) {
    return { ok: false, reason: `read failed: ${err.message}` };
  }

  try {
    const { size, mtimeMs } = await fh.stat();
    const {
      machine,
      timeDateStamp,
      is64,
      sections,
      dataDir,
      entryPointRva,
      sizeOfHeaders,
      imageBase,
    } = await parseHeaders(fh, size);

    for (const s of sections) s.entropy = await sampleEntropy(fh, s, size);

    const limits = new Set();
    const secOf = (rva) =>
      sections.find(
        (s) => rva >= s.virtualAddress && rva < s.virtualAddress + Math.max(s.virtualSize, s.rawSize),
      );
    const rvaToOffset = (rva) => {
      const s = secOf(rva);
      if (!s) return rva >= 0 && rva < Math.min(sizeOfHeaders, size) ? rva : -1;
      const d = rva - s.virtualAddress;
      const off = s.rawPointer + d;
      return d < s.rawSize && off < size ? off : -1;
    };
    const readRva = (rva, len) => {
      const off = rvaToOffset(rva);
      const s = secOf(rva);
      if (off < 0) return Buffer.alloc(0);
      const bound = s ? s.rawPointer + s.rawSize - off : len;
      return readAt(fh, off, Math.min(len, size - off, Math.max(0, bound)));
    };

    const names = pageCache(fh, size, 64 * KB, 32);
    const xdata = pageCache(fh, size, 4 * MB, 4);
    const cstr = async (rva) => {
      const off = rvaToOffset(rva);
      if (off < 0) return "";
      const b = await names(off, 512);
      const end = b.indexOf(0);
      return b.toString("latin1", 0, end < 0 ? b.length : end);
    };

    // Exports (dataDir 0)
    const exports = [];
    const expDir = dataDir(0);
    const ed = expDir.rva ? await readRva(expDir.rva, 40) : Buffer.alloc(0);
    if (ed.length === 40) {
      const base = ed.readUInt32LE(16);
      const nf = ed.readUInt32LE(20);
      const nn = ed.readUInt32LE(24);
      const funcs = await readRva(ed.readUInt32LE(28), Math.min(nf, 65536) * 4);
      const nameRvas = await readRva(ed.readUInt32LE(32), Math.min(nn, 65536) * 4);
      const ords = await readRva(ed.readUInt32LE(36), Math.min(nn, 65536) * 2);
      const byIndex = new Map();
      const pairCount = Math.min(nameRvas.length >> 2, ords.length >> 1);
      for (let i = 0; i < pairCount; i++) {
        const idx = ords.readUInt16LE(i * 2);
        if (!byIndex.has(idx)) byIndex.set(idx, []);
        byIndex.get(idx).push(nameRvas.readUInt32LE(i * 4));
      }
      if (nf > 65536 || nn > 65536) limits.add("exports_capped");
      scanExports: for (let i = 0; i < funcs.length >> 2; i++) {
        const rva = funcs.readUInt32LE(i * 4);
        if (!rva) continue;
        const forwarder =
          rva >= expDir.rva && rva < expDir.rva + expDir.size ? await cstr(rva) : null;
        for (const nameRva of byIndex.get(i) ?? [0]) {
          if (exports.length >= maxExports) {
            limits.add("exports_capped");
            break scanExports;
          }
          const name = (nameRva && (await cstr(nameRva))) || `#${base + i}`;
          exports.push({ name, ordinal: base + i, rva: hex(rva), rvaNum: rva, forwarder });
        }
      }
    }

    // Imports (dataDir 1) & Delay-Load Imports (dataDir 13)
    const importedDlls = [];
    const dllSeen = new Set();
    const imports = [];
    const delayImports = [];
    const tableCache = pageCache(fh, size, 64 * KB, 32);

    async function readImports(dir, delayed) {
      if (!dir?.rva) return;
      const out = delayed ? delayImports : imports;
      const step = delayed ? 32 : 20;
      const width = is64 ? 8 : 4;
      const full = () => imports.length + delayImports.length >= maxImports;

      for (let d = 0; d < 4096; d++) {
        const descOff = rvaToOffset(dir.rva + d * step);
        if (descOff < 0) break;
        const desc = await tableCache(descOff, step);
        if (desc.length < step) break;
        let allZero = true;
        for (let k = 0; k < step; k++) {
          if (desc[k] !== 0) {
            allZero = false;
            break;
          }
        }
        if (allZero) break;

        const isVa = delayed && !is64 && (desc.readUInt32LE(0) & 1) === 0;
        const fix = (v) => (v && isVa ? v - Number(imageBase) : v);
        const nameRva = fix(desc.readUInt32LE(delayed ? 4 : 12));
        const iat = fix(desc.readUInt32LE(delayed ? 12 : 16));
        const thunks = fix(desc.readUInt32LE(delayed ? 16 : 0)) || iat;
        const dll = nameRva > 0 ? await cstr(nameRva) : "";
        if (!dll) continue;
        if (!dllSeen.has(dll)) {
          dllSeen.add(dll);
          importedDlls.push(dll);
        }
        const thunkBaseOff = thunks > 0 ? rvaToOffset(thunks) : -1;
        if (thunkBaseOff < 0) continue;

        for (let i = 0; i < 65536; i++) {
          const t = await tableCache(thunkBaseOff + i * width, width);
          if (t.length < width) break;
          const v = is64 ? t.readBigUInt64LE(0) : BigInt(t.readUInt32LE(0));
          if (v === 0n) break;
          if (full()) {
            limits.add("imports_capped");
            return;
          }
          const byOrdinal = (v & (1n << BigInt(width * 8 - 1))) !== 0n;
          const ordinal = byOrdinal ? Number(v & 0xffffn) : null;
          const name = byOrdinal ? `#${ordinal}` : await cstr(fix(Number(v & 0xffffffffn)) + 2);
          if (name) {
            out.push({ dll, name, ordinal, delayed, iatRva: hex(iat + i * width) });
          }
        }
      }
    }

    await readImports(dataDir(1), false);
    await readImports(dataDir(13), true);
    const clrDir = dataDir(14);
    const isClr = clrDir.rva > 0 && clrDir.size > 0;

    // .pdata Exception Directory (dataDir 3) + UNW_FLAG_CHAININFO filter
    const exportNames = new Map();
    for (const e of exports) {
      if (!e.forwarder && e.name) exportNames.set(e.rvaNum, e.name);
    }

    const functions = [];
    let rawCount = 0;
    let chainedFiltered = 0;
    let functionCount = 0;
    let coveredBytes = 0;
    let hasEntry = false;

    const makeFn = (begin, end, source = "pdata") => {
      const exported = exportNames.get(begin);
      const rvaHex = hex(begin);
      return {
        rva: begin,
        rvaHex,
        endRva: end,
        size: Math.max(0, end - begin),
        name: exported ?? (source === "entry" ? "entry_point" : `sub_${begin.toString(16)}`),
        nameSource: exported ? "export" : source,
      };
    };

    const seenFnRvas = new Set();
    const addFn = (begin, end) => {
      functionCount++;
      seenFnRvas.add(begin);
      if (begin === entryPointRva) hasEntry = true;
      if (functions.length < maxFunctions) functions.push(makeFn(begin, end));
    };

    const pdataDir = dataDir(3);
    const pdata =
      pdataDir.rva && (machine === 0x8664 || machine === 0xaa64)
        ? await readRva(pdataDir.rva, Math.min(pdataDir.size, 32 * MB))
        : null;

    if (pdata && machine === 0x8664) {
      const n = Math.floor(pdata.length / 12);
      const offsets = new Float64Array(n).fill(-1);
      let lastSec = null;
      let minOff = Infinity;
      let maxOff = -1;
      for (let i = 0; i < n; i++) {
        const uRva = pdata.readUInt32LE(i * 12 + 8);
        if (!uRva || (uRva & 1) !== 0) continue;
        if (
          !lastSec ||
          uRva < lastSec.virtualAddress ||
          uRva >= lastSec.virtualAddress + lastSec.rawSize
        ) {
          lastSec =
            sections.find((s) => uRva >= s.virtualAddress && uRva < s.virtualAddress + s.rawSize) ||
            null;
          if (!lastSec) continue;
        }
        const off = uRva - lastSec.virtualAddress + lastSec.rawPointer;
        offsets[i] = off;
        if (off < minOff) minOff = off;
        if (off > maxOff) maxOff = off;
      }

      const unwindSpan = maxOff >= minOff ? Math.min(maxOff - minOff + 1, 64 * MB) : 0;
      const unwindBuf = unwindSpan > 0 ? await readAt(fh, minOff, unwindSpan) : Buffer.alloc(0);

      for (let i = 0; i < n; i++) {
        const base = i * 12;
        const begin = pdata.readUInt32LE(base);
        const end = pdata.readUInt32LE(base + 4);
        if (end <= begin) continue;
        rawCount++;
        coveredBytes += end - begin;

        // Low bit of UnwindInfoAddress marks an indirect/chained entry.
        if ((pdata[base + 8] & 1) !== 0) {
          chainedFiltered++;
          continue;
        }
        const off = offsets[i];
        let byte0;
        if (off >= minOff && off - minOff < unwindBuf.length) {
          byte0 = unwindBuf[off - minOff];
        } else if (off >= 0) {
          const fallback = await xdata(off, 1);
          byte0 = fallback[0];
        }
        if (byte0 !== undefined && ((byte0 >>> 3) & 0x4) !== 0) {
          chainedFiltered++;
        } else {
          addFn(begin, end);
        }
      }
    } else if (pdata && machine === 0xaa64) {
      for (let p = 0; p + 8 <= pdata.length; p += 8) {
        const begin = pdata.readUInt32LE(p);
        const data = pdata.readUInt32LE(p + 4);
        if (!begin) continue;
        let len = ((data >>> 2) & 0x7ff) * 4;
        if ((data & 3) === 0) {
          // Paketlenmemiş kayıt: uzunluk .xdata başlığının alt 18 bitindedir.
          const header = await readRva(data, 4);
          len = header?.length >= 4 ? (header.readUInt32LE(0) & 0x3ffff) * 4 : 0;
        }
        if (!len) continue;
        rawCount++;
        coveredBytes += len;
        addFn(begin, begin + len);
      }
    }

    for (const e of exports) {
      if (!e.forwarder && e.rvaNum > 0 && !seenFnRvas.has(e.rvaNum)) {
        addFn(e.rvaNum, e.rvaNum);
      }
    }

    if (entryPointRva && !hasEntry) {
      functionCount++;
      functions.unshift(makeFn(entryPointRva, entryPointRva, "entry"));
      if (functions.length > maxFunctions) functions.pop();
    }

    const codeBytes = sections.reduce((sum, s) => sum + (s.executable ? s.virtualSize : 0), 0);
    const coverageRatio = codeBytes > 0 ? Math.min(1, Math.round((coveredBytes / codeBytes) * 1000) / 1000) : 0;
    const pdataStats = { rawCount, chainedFiltered, functionCount, coverageRatio };
    const packedLikely = sections.some((s) => s.entropy >= 7.2 && s.rawSize >= 16384);

    // Sampled interesting strings from .rdata/.data (never reads whole binary)
    const strings = [];
    if (extractStrings !== false && maxStrings > 0) {
      const seenStr = new Set();
      let budget = sampleStringBytes;
      const targetSecs = sections.filter(
        (x) => /^\.?(?:rdata|data|rodata)$/i.test(x.name) && x.rawSize > 0,
      );
      const scanSecs = targetSecs.length ? targetSecs : sections.filter((x) => !x.executable && x.rawSize > 0);
      for (const s of scanSecs) {
        if (budget <= 0 || strings.length >= maxStrings) break;
        const total = Math.min(s.rawSize, budget);
        let carry = "";
        for (let done = 0; done < total && strings.length < maxStrings; ) {
          const buf = await readAt(fh, s.rawPointer + done, Math.min(2 * MB, total - done));
          if (!buf.length) break;
          done += buf.length;
          budget -= buf.length;
          const text = carry + buf.toString("latin1");
          carry = "";
          for (const m of text.matchAll(/[\x20-\x7e]{6,220}/g)) {
            if (done < total && m.index + m[0].length === text.length) {
              carry = m[0].slice(-256);
              break;
            }
            const clean = m[0].trim();
            if (clean.length >= 6 && !seenStr.has(clean) && INTERESTING.test(clean)) {
              seenStr.add(clean);
              strings.push(clean);
              if (strings.length >= maxStrings) {
                limits.add("strings_capped");
                break;
              }
            }
          }
        }
      }
    }

    const limitations = [];
    const note = (when, code, severity, message) => {
      if (when) limitations.push({ code, severity, message });
    };
    note(
      packedLikely,
      "packed_high_entropy",
      "warning",
      "Yüksek entropili PE bölümü tespit edildi: dosya paketli veya şifreli olabilir.",
    );
    note(
      (packedLikely && (functionCount < 20 || imports.length < 15)) ||
        (machine === 0x8664 && rawCount > 0 && coverageRatio < 0.2),
      "packed_low_coverage",
      "warning",
      "Statik kapsam yetersiz: dosya paketli/korumalı olabilir veya .pdata kapsamı düşük.",
    );
    note(
      machine === 0x8664 && rawCount > 0,
      "no_pdata_leaf_gap",
      "info",
      "x64 leaf fonksiyonları .pdata tablosunda yer almayabilir.",
    );
    for (const kind of ["imports", "exports", "strings"]) {
      note(
        limits.has(`${kind}_capped`),
        `${kind}_capped`,
        "info",
        `${kind} listesi üst sınır nedeniyle kesildi.`,
      );
    }

    const explorerProcedures = [];
    const seenAddr = new Set();
    const addProc = (p) => {
      if (explorerProcedures.length >= maxExplorerProcedures || seenAddr.has(p.address)) return;
      seenAddr.add(p.address);
      explorerProcedures.push(p);
    };
    for (const e of exports) {
      if (!e.forwarder) addProc({ name: e.name || `#${e.ordinal}`, address: e.rva, external: false });
    }
    for (const f of functions) {
      addProc({ name: f.name, address: f.rvaHex, size: f.size, external: false });
    }
    for (const { dll, name } of [...imports, ...delayImports]) {
      addProc({ name: `${dll}::${name}`, address: `EXTERNAL:${dll}!${name}`, external: true });
    }

    const quickFingerprint = await fingerprintHandle(fh, size, mtimeMs);
    const arch = MACHINES[machine] || `0x${machine.toString(16)}`;

    return {
      ok: true,
      arch,
      machine,
      is64,
      imageBase: Number(imageBase),
      imageBaseHex: hex64(imageBase),
      timeDateStamp,
      entryPointRva: hex(entryPointRva),
      entryPointRvaNum: entryPointRva,
      fileSize: size,
      size,
      mtimeMs,
      quickFingerprint,
      fingerprint: quickFingerprint,
      isClr,
      sections,
      packedLikely,
      importedDlls,
      imports,
      delayImports,
      exports,
      functions,
      pdataStats,
      strings,
      explorerProcedures,
      limitations,
    };
  } catch (err) {
    return { ok: false, reason: err?.message || String(err) };
  } finally {
    await fh.close();
  }
}

/**
 * Diskteki herhangi bir PE/native binary içinde RAM'e tamamını yüklemeden
 * 2 MiB chunk'larla streaming ASCII + UTF-16LE metin araması yapar.
 */
export async function searchBinaryStrings(
  filePath,
  pattern = "",
  { limit = 60, maxBytes = 64 * MB, peInfo = null } = {},
) {
  let handle;
  try {
    handle = await open(filePath, "r");
  } catch (err) {
    return { ok: false, matches: [], error: err?.message || String(err), limitations: [] };
  }

  try {
    const { size } = await handle.stat();
    const scanLen = Math.min(size, maxBytes);
    const rawNeedle = String(pattern || "").trim().toLowerCase();
    const tokens = rawNeedle
      .split(/\s+/)
      .map((t) => t.replace(/[^a-z0-9_.-]/gi, ""))
      .filter((t) => t.length >= 3)
      .slice(0, 6);
    const useTokenFallback = rawNeedle.includes(" ") && tokens.length > 1;

    const exact = [];
    const fallback = [];
    const seenExact = new Set();
    const seenFallback = new Set();

    const offsetToVa = (off) => {
      if (!peInfo?.ok || !Array.isArray(peInfo.sections)) return null;
      for (const s of peInfo.sections) {
        const rawStart = s.rawOffset ?? s.rawPointer ?? 0;
        if (off >= rawStart && off < rawStart + s.rawSize) {
          return (peInfo.imageBase || 0) + s.virtualAddress + (off - rawStart);
        }
      }
      return null;
    };

    const record = (str, offset, encoding) => {
      const clean = str.trim();
      if (clean.length < 4) return;
      const lower = clean.toLowerCase();
      const matchExact = !rawNeedle || lower.includes(rawNeedle);
      if (matchExact && exact.length < limit && !seenExact.has(lower)) {
        seenExact.add(lower);
        const va = offsetToVa(offset);
        exact.push({
          value: clean.slice(0, 220),
          offset: `0x${offset.toString(16)}`,
          ...(va ? { va: `0x${va.toString(16)}` } : {}),
          encoding,
        });
      } else if (
        useTokenFallback &&
        exact.length === 0 &&
        fallback.length < limit &&
        !seenFallback.has(lower) &&
        tokens.some((t) => lower.includes(t))
      ) {
        seenFallback.add(lower);
        const va = offsetToVa(offset);
        fallback.push({
          value: clean.slice(0, 220),
          offset: `0x${offset.toString(16)}`,
          ...(va ? { va: `0x${va.toString(16)}` } : {}),
          encoding,
        });
      }
    };

    const chunkSize = 2 * MB;
    const overlap = 512;
    const scanRanges = [];
    if (peInfo?.ok && Array.isArray(peInfo.sections) && peInfo.sections.length > 0) {
      const sortedSecs = [...peInfo.sections]
        .filter((s) => (s.rawSize ?? 0) > 0)
        .sort((a, b) => Number(Boolean(a.executable)) - Number(Boolean(b.executable)));
      let remaining = scanLen;
      for (const s of sortedSecs) {
        if (remaining <= 0) break;
        const startOff = s.rawOffset ?? s.rawPointer ?? 0;
        const len = Math.min(s.rawSize, Math.max(0, size - startOff), remaining);
        if (len > 0) {
          scanRanges.push([startOff, startOff + len]);
          remaining -= len;
        }
      }
    }
    if (scanRanges.length === 0) {
      scanRanges.push([0, scanLen]);
    }

    let scannedBytes = 0;
    for (const [rangeStart, rangeEnd] of scanRanges) {
      for (let pos = rangeStart; pos < rangeEnd && exact.length < limit; pos += chunkSize) {
        const readLen = Math.min(chunkSize + overlap, rangeEnd - pos);
        const buf = await readAt(handle, pos, readLen);
        if (!buf.length) break;
        scannedBytes += Math.min(buf.length, chunkSize);

        // ASCII scan
        let start = -1;
        for (let i = 0; i <= buf.length && exact.length < limit; i++) {
          const b = i < buf.length ? buf[i] : 0;
          if (b >= 0x20 && b <= 0x7e) {
            if (start < 0) start = i;
          } else if (start >= 0) {
            const len = i - start;
            if (len >= 4 && len <= 300) {
              record(buf.toString("latin1", start, i), pos + start, "ascii");
            }
            start = -1;
          }
        }

        // UTF-16LE scan
        let uStart = -1;
        for (let i = 0; i + 1 < buf.length && exact.length < limit; i += 2) {
          const lo = buf[i];
          const hi = buf[i + 1];
          if (hi === 0 && lo >= 0x20 && lo <= 0x7e) {
            if (uStart < 0) uStart = i;
          } else if (uStart >= 0) {
            const byteLen = i - uStart;
            if (byteLen >= 8 && byteLen <= 600) {
              record(buf.toString("utf16le", uStart, i), pos + uStart, "utf16le");
            }
            uStart = -1;
          }
        }
      }
      if (exact.length >= limit) break;
    }

    const matches = exact.length > 0 ? exact : fallback;
    const limitations = [];
    if (scanLen < size) {
      limitations.push({
        code: "strings_scan_capped",
        severity: "info",
        message: `Metin taraması ilk ${Math.round(scanLen / MB)} MB ile sınırlandırıldı (toplam ${Math.round(size / MB)} MB).`,
      });
    }
    return {
      ok: true,
      matches,
      total: matches.length,
      scannedBytes,
      fileSize: size,
      limitations,
    };
  } catch (err) {
    return { ok: false, matches: [], error: err?.message || String(err), limitations: [] };
  } finally {
    await handle.close();
  }
}
