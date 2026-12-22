// backend/nativeSymbols.js
// Dev Native Go .gopclntab, Rust panic/crate metadata, MSVC x64 C++ RTTI demangler ve maskeli byte-hash.
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";

const MiB = 1024 * 1024;
const CHUNK = 2 * MiB;
const OVERLAP = 4096;
const MAX_WINDOW = 32 * MiB;
const GO_LAYOUTS = new Map([
  [0xfffffff1, "1.20+"],
  [0xfffffff0, "1.18-1.19"],
  [0xfffffffa, "1.16-1.17"],
]);

async function withFile(filePath, fn) {
  const fh = await open(filePath, "r");
  try {
    return await fn(fh, (await fh.stat()).size);
  } finally {
    await fh.close();
  }
}

async function readAt(fh, position, length) {
  const buf = Buffer.allocUnsafe(length);
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, position + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return buf.subarray(0, done);
}

function normalizeSection(s, fileSize) {
  const offset = Number(s.rawPointer ?? s.pointerToRawData ?? s.rawOffset ?? s.offset ?? NaN);
  const size = Number(s.rawSize ?? s.sizeOfRawData ?? s.size ?? NaN);
  const rva = s.virtualAddress ?? s.rva;
  if (!(offset >= 0 && size > 0 && offset < fileSize)) return null;
  return { name: s.name, offset, size: Math.min(size, fileSize - offset), rva: rva == null ? null : Number(rva) };
}

function pickSections(peInfo, names, fileSize) {
  if (!peInfo?.sections?.length) return [{ name: "", offset: 0, size: fileSize, rva: null }];
  const found = names.flatMap((name) =>
    peInfo.sections
      .filter((s) => String(s.name).replace(/\0+$/, "") === name)
      .map((s) => normalizeSection(s, fileSize))
      .filter(Boolean),
  );
  return found.length ? found : [{ name: "", offset: 0, size: Math.min(fileSize, MAX_WINDOW), rva: null }];
}

async function* chunks(fh, sections, budget, perSection = false) {
  let left = budget;
  for (const section of sections) {
    const len = Math.min(section.size, perSection ? budget : left);
    const end = section.offset + len;
    for (let p = section.offset; p < end; p += CHUNK) {
      const start = Math.max(section.offset, p - OVERLAP);
      const buf = await readAt(fh, start, Math.min(end, p + CHUNK + OVERLAP) - start);
      yield { buf, start, lo: p - start, hi: p - start + CHUNK, section };
    }
    left -= len;
    if (!perSection && left <= 0) return;
  }
}

function* matches({ lo, hi }, text, regex) {
  for (const m of text.matchAll(regex)) {
    if (m.index >= hi) return;
    if (m.index >= lo) yield m;
  }
}

/* ---------- Go .gopclntab ---------- */
export function parseGoPclntabBuffer(buf, { maxFunctions = 100_000, imageBase = null, textRva = null } = {}) {
  const fail = (error) => ({ ok: false, error });
  if (!Buffer.isBuffer(buf) || buf.length < 16) return fail("buffer too small");
  const magic = buf.readUInt32LE(0);
  const goLayout = GO_LAYOUTS.get(magic);
  const ptrSize = buf[7];
  if (!goLayout) return fail("bad magic");
  if (buf[4] || buf[5] || ![1, 2, 4].includes(buf[6]) || ![4, 8].includes(ptrSize)) return fail("bad header");

  const modern = magic !== 0xfffffffa;
  const words = modern ? 8 : 7;
  if (buf.length < 8 + words * ptrSize) return fail("truncated header");
  const ptr = (off) => (ptrSize === 8 ? Number(buf.readBigUInt64LE(off)) : buf.readUInt32LE(off));
  const header = Array.from({ length: words }, (_, i) => ptr(8 + i * ptrSize));
  const nfunc = header[0];
  const funcnameOffset = header[modern ? 3 : 2];
  const pclnOffset = header[words - 1];
  if (!(nfunc > 0 && nfunc < 10_000_000 && funcnameOffset < buf.length && pclnOffset < buf.length)) {
    return fail("header out of range");
  }

  const field = modern ? 4 : ptrSize;
  const nameField = modern ? 4 : ptrSize;
  let textStart = modern ? header[2] : 0;
  let truncated = nfunc > maxFunctions;
  const functions = [];

  for (let i = 0; i < Math.min(nfunc, maxFunctions); i++) {
    const rec = pclnOffset + i * field * 2;
    if (rec + field * 2 > buf.length) {
      truncated = true;
      break;
    }
    const entry = modern ? buf.readUInt32LE(rec) : ptr(rec);
    const funcPos = pclnOffset + (modern ? buf.readUInt32LE(rec + 4) : ptr(rec + field));
    if (!modern && i === 0) textStart = entry;
    if (funcPos + nameField + 4 > buf.length) {
      truncated = true;
      continue;
    }
    const nameOff = buf.readInt32LE(funcPos + nameField);
    const nameStart = funcnameOffset + nameOff;
    if (nameOff < 0 || nameStart >= buf.length) {
      truncated = true;
      continue;
    }
    const nameEnd = buf.indexOf(0, nameStart);
    if (nameEnd <= nameStart || nameEnd - nameStart > 4096) continue;

    const va = modern ? textStart + entry : entry;
    let rva = modern ? entry : entry - textStart;
    if (imageBase != null && va >= Number(imageBase) && (!modern || textStart)) rva = va - Number(imageBase);
    else if (textRva != null) rva += textRva;
    functions.push({ name: buf.toString("utf8", nameStart, nameEnd), rva, nameSource: "gopclntab" });
  }
  return { ok: true, goLayout, ptrSize, textStart, nfunc, functions, truncated };
}

export async function extractGoPclntab(filePath, peInfo = null, { maxScanBytes = MAX_WINDOW } = {}) {
  const limit = Math.min(maxScanBytes, MAX_WINDOW);
  return withFile(filePath, async (fh, fileSize) => {
    const sections = pickSections(peInfo, [".gopclntab", ".gopclnt", ".rdata", ".rodata"], fileSize);
    const text = peInfo?.sections?.find((s) => String(s.name).startsWith(".text"));
    const textRva = text ? Number(text.virtualAddress ?? text.rva ?? 0) : null;
    const imageBase = peInfo?.imageBase ?? null;
    let result = null;
    let goVersion = null;

    for await (const chunk of chunks(fh, sections, limit, true)) {
      const str = chunk.buf.toString("latin1");
      goVersion ??= matches(chunk, str, /go1\.\d{1,2}(?:\.\d{1,2})?/g).next().value?.[0] ?? null;
      if (!result) {
        for (const m of matches(chunk, str, /[\xf0\xf1\xfa]\xff\xff\xff\0\0[\x01\x02\x04][\x04\x08]/g)) {
          const at = chunk.start + m.index;
          const win = await readAt(fh, at, Math.min(limit, fileSize - at));
          const parsed = parseGoPclntabBuffer(win, { imageBase, textRva });
          if (parsed.ok && parsed.functions.length) {
            result = parsed;
            break;
          }
        }
      }
      if (result && goVersion) break;
    }
    return result ? { ...result, goVersion } : { ok: false, error: "gopclntab not found", goVersion };
  });
}

/* ---------- MSVC C++ RTTI ---------- */
const PRIMITIVES = {
  C: "signed char", D: "char", E: "unsigned char", F: "short", G: "unsigned short", H: "int",
  I: "unsigned int", J: "long", K: "unsigned long", M: "float", N: "double", O: "long double", X: "void",
  _N: "bool", _J: "__int64", _K: "unsigned __int64", _W: "wchar_t", _S: "char16_t", _U: "char32_t",
};

export function demangleMsvcRtti(mangled) {
  const head = /^\.\?A([VU])([A-Za-z0-9_@?$]+@@)$/.exec(String(mangled || ""));
  if (!head) return null;
  const kind = head[1] === "V" ? "class" : "struct";
  const s = head[2];
  let i = 0;
  let depth = 0;
  const bad = () => {
    throw new Error("unsupported");
  };
  const remember = (refs, name) => {
    if (refs.length < 10 && !refs.includes(name)) refs.push(name);
  };
  const until = () => {
    const j = s.indexOf("@", i);
    if (j <= i) bad();
    const part = s.slice(i, j);
    i = j + 1;
    return part;
  };
  const identifier = () => {
    const part = until();
    return /^[A-Za-z_$][\w$]*$/.test(part) ? part : bad();
  };

  function qualified(refs) {
    if (++depth > 32) bad();
    const parts = [];
    while (s[i] !== "@") {
      let part;
      if (i >= s.length) bad();
      if (/\d/.test(s[i])) part = refs[Number(s[i++])] ?? bad();
      else if (s.startsWith("?$", i)) {
        i += 2;
        const name = identifier();
        const inner = [name];
        const args = [];
        while (s[i] !== "@") args.push(type(inner));
        i++;
        remember(refs, (part = `${name}<${args.join(",")}>`));
      } else if (s.startsWith("?A", i)) {
        until();
        part = "`anonymous namespace'";
      } else {
        remember(refs, (part = identifier()));
      }
      parts.unshift(part);
    }
    i++;
    depth--;
    return parts.length ? parts.join("::") : bad();
  }

  function type(refs) {
    if (++depth > 32) bad();
    let out;
    const code = s[i] === "_" ? s.slice(i, i + 2) : s[i];
    if (Object.hasOwn(PRIMITIVES, code)) {
      i += code.length;
      out = PRIMITIVES[code];
    } else if ("VUT".includes(code)) {
      i++;
      out = qualified(refs);
    } else if (s.startsWith("W4", i)) {
      i += 2;
      out = qualified(refs);
    } else if (code === "P") {
      const q = /^PE?([AB])/.exec(s.slice(i, i + 3)) ?? bad();
      i += q[0].length;
      out = `${q[1] === "B" ? "const " : ""}${type(refs)}*`;
    } else if (s.startsWith("$0", i)) {
      i += 2;
      const sign = s[i] === "?" ? (i++, "-") : "";
      if (/\d/.test(s[i])) out = sign + (Number(s[i++]) + 1);
      else {
        out =
          sign +
          [...until()].reduce((n, c) => (/[A-P]/.test(c) ? n * 16n + BigInt(c.charCodeAt(0) - 65) : bad()), 0n);
      }
    } else {
      bad();
    }
    depth--;
    return out;
  }

  try {
    const demangled = qualified([]);
    return i === s.length ? { kind, demangled } : null;
  } catch {
    return s.startsWith("?$") ? { kind, demangled: s.slice(0, -2) } : null;
  }
}

export async function extractMsvcRttiTypes(filePath, peInfo = null, { maxTypes = 5000, maxBytes = 16 * MiB } = {}) {
  return withFile(filePath, async (fh, fileSize) => {
    const sections = pickSections(peInfo, [".data", ".rdata"], fileSize);
    const seen = new Set();
    const types = [];
    for await (const chunk of chunks(fh, sections, maxBytes, false)) {
      const str = chunk.buf.toString("latin1");
      for (const m of matches(chunk, str, /\.\?A[VU][A-Za-z0-9_@?$]+@@/g)) {
        const mangled = m[0];
        if (seen.has(mangled)) continue;
        seen.add(mangled);
        if (types.length >= maxTypes) continue;
        const parsed = demangleMsvcRtti(mangled);
        const rva =
          chunk.section.rva != null ? chunk.section.rva + (chunk.start - chunk.section.offset + m.index) : null;
        types.push({
          mangled,
          demangled: parsed?.demangled || mangled,
          kind: parsed?.kind || (mangled[3] === "V" ? "class" : "struct"),
          rva,
        });
      }
    }
    return { ok: true, types, total: seen.size, capped: seen.size > types.length };
  });
}

/* ---------- Rust Panic / Crate Metadata ---------- */
export async function extractRustMetadata(filePath, peInfo = null, { maxBytes = 16 * MiB } = {}) {
  return withFile(filePath, async (fh, fileSize) => {
    const sections = pickSections(peInfo, [".rdata", ".data"], fileSize);
    let rustcVersion = null;
    const crates = new Set();
    const paths = new Set();
    for await (const chunk of chunks(fh, sections, maxBytes, false)) {
      const str = chunk.buf.toString("latin1");
      if (!rustcVersion) {
        const vm = matches(chunk, str, /rustc \d+\.\d+\.\d+/g).next().value;
        if (vm) rustcVersion = vm[0].slice("rustc ".length);
      }
      if (crates.size < 200) {
        for (const m of matches(chunk, str, /\.cargo[/\\]registry[/\\]src[/\\][^/\\\0]+[/\\]([a-z0-9_-]+-\d+\.\d+\.\d+)/g)) {
          crates.add(m[1]);
          if (crates.size >= 200) break;
        }
      }
      if (paths.size < 200) {
        for (const m of matches(chunk, str, /src[/\\][\w/\\.-]+\.rs/g)) {
          paths.add(m[0]);
          if (paths.size >= 200) break;
        }
      }
    }
    const isRust = Boolean(rustcVersion || crates.size || paths.size);
    return { isRust, rustcVersion, crates: [...crates], sourcePaths: [...paths] };
  });
}

/* ---------- Masked Function Byte Hash ---------- */
export function normalizeFunctionBytesHash(buf, { is64 = true, maxBytes = 256 } = {}) {
  const copy = Buffer.from(buf.subarray(0, maxBytes));
  for (let i = 0; i < copy.length; i++) {
    const b0 = copy[i];
    const b1 = copy[i + 1];
    const b2 = copy[i + 2];
    let at = 0;
    if (b0 === 0xe8 || b0 === 0xe9) at = 1;
    else if (b0 === 0x0f && b1 >= 0x80 && b1 <= 0x8f) at = 2;
    else if (is64 && (b0 === 0x48 || b0 === 0x4c) && (b1 === 0x8d || b1 === 0x8b) && (b2 & 0xc7) === 0x05) at = 3;
    if (at && i + at + 4 <= copy.length) {
      copy.fill(0, i + at, i + at + 4);
      i += at + 3;
    }
  }
  return createHash("sha256").update(copy).digest("hex").slice(0, 16);
}
