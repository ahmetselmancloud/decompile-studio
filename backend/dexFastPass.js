// backend/dexFastPass.js — Multi-DEX / Hermes / Flutter AOT hızlı tarayıcı (bağımlılıksız, Node 22+)
import { parseHermesBytecode } from "./hermesProducer.js";

const HERMES_MAGIC = Buffer.from([0xc6, 0x1f, 0xbc, 0x03, 0xc1, 0x03, 0x19, 0x1f]);
const DEX_HEADER_SIZE = 0x70;
const ENDIAN_CONSTANT = 0x12345678;
const MAX_COLLISION_SAMPLES = 50;
const SCAN_CHUNK = 4 * 1024 * 1024;
const DART_SYMBOLS = ["_kDartVmSnapshotData", "_kDartIsolateSnapshotData", "_kDartVmSnapshotInstructions"];
const PRIMITIVES = {
  V: "void", Z: "boolean", B: "byte", S: "short", C: "char", I: "int", J: "long", F: "float", D: "double",
};

const limitation = (code, message, severity = "info") => ({ code, severity, message });
const fail = (code, message) => ({ ok: false, error: message, limitations: [limitation(code, message, "warning")] });

function toBuffer(input) {
  if (Buffer.isBuffer(input)) return input;
  if (input instanceof Uint8Array) return Buffer.from(input.buffer, input.byteOffset, input.byteLength);
  return null;
}

export function decodeUleb128(buf, offset) {
  if (!Number.isInteger(offset) || offset < 0) throw new RangeError("ULEB128: invalid offset");
  let value = 0;
  for (let i = 0; i < 5; i++) {
    if (offset + i >= buf.length) throw new RangeError("ULEB128: out of bounds");
    const byte = buf[offset + i];
    if (i === 4 && byte > 0x0f) break;
    value += (byte & 0x7f) * 2 ** (7 * i);
    if ((byte & 0x80) === 0) return { value, nextOffset: offset + i + 1 };
  }
  throw new RangeError("ULEB128: value exceeds 32 bits");
}

export function descriptorToClassName(desc) {
  if (typeof desc !== "string") return "";
  let dims = 0;
  while (desc[dims] === "[") dims++;
  const base = desc.slice(dims);
  const name =
    base.startsWith("L") && base.endsWith(";")
      ? base.slice(1, -1).replaceAll("/", ".")
      : PRIMITIVES[base] ?? base;
  return name + "[]".repeat(dims);
}

export function parseDexHeaderAndClasses(dexBuf, { maxClasses = 50_000, maxSampleMethods = 500 } = {}) {
  const buf = toBuffer(dexBuf);
  if (!buf || buf.length < DEX_HEADER_SIZE) return fail("dex_truncated", "DEX header is missing or truncated");
  const magic = /^dex\n(\d{3})\0$/.exec(buf.toString("latin1", 0, 8));
  if (!magic) return fail("dex_bad_magic", "Not a DEX file");
  if (buf.readUInt32LE(40) !== ENDIAN_CONSTANT) return fail("dex_bad_endian", "Unsupported DEX endian tag");

  const u32 = (off) => buf.readUInt32LE(off);
  const version = magic[1];
  const fileSize = u32(32);
  const stringCount = u32(56);
  const stringIdsOff = u32(60);
  const typeCount = u32(64);
  const typeIdsOff = u32(68);
  const methodCount = u32(88);
  const methodIdsOff = u32(92);
  const classCount = u32(96);
  const classDefsOff = u32(100);
  const limitations = [];

  if (fileSize > buf.length) limitations.push(limitation("dex_truncated", "Declared fileSize exceeds buffer", "warning"));
  if (version === "041" && fileSize < buf.length) {
    limitations.push(limitation("dex_container_partial", "DEX 041 container: only the first DEX was parsed", "warning"));
  }

  const fit = (count, off, size) => {
    const available = off >= DEX_HEADER_SIZE && off < buf.length ? Math.floor((buf.length - off) / size) : 0;
    if (count > available && !limitations.some((l) => l.code === "dex_section_out_of_bounds")) {
      limitations.push(limitation("dex_section_out_of_bounds", "A DEX section exceeds the buffer", "warning"));
    }
    return Math.min(count, available);
  };

  const strings = fit(stringCount, stringIdsOff, 4);
  const types = fit(typeCount, typeIdsOff, 4);
  const cache = new Map();

  const readString = (idx) => {
    if (idx >= strings) return null;
    if (cache.has(idx)) return cache.get(idx);
    let result = null;
    const dataOff = u32(stringIdsOff + idx * 4);
    if (dataOff < buf.length) {
      try {
        const { nextOffset } = decodeUleb128(buf, dataOff);
        const end = buf.indexOf(0, nextOffset);
        if (end !== -1) result = buf.toString("utf8", nextOffset, end);
      } catch (err) {
        if (!(err instanceof RangeError)) throw err;
      }
    }
    cache.set(idx, result);
    return result;
  };
  const readType = (idx) => (idx < types ? readString(u32(typeIdsOff + idx * 4)) : null);

  const classes = [];
  let invalid = 0;
  const defs = fit(classCount, classDefsOff, 32);
  for (let i = 0; i < Math.min(defs, maxClasses); i++) {
    const desc = readType(u32(classDefsOff + i * 32));
    if (desc) classes.push(descriptorToClassName(desc));
    else invalid++;
  }
  if (defs > maxClasses) limitations.push(limitation("dex_classes_capped", `Class list capped at ${maxClasses}`));

  const sampleMethods = [];
  const samples = Math.min(fit(methodCount, methodIdsOff, 8), maxSampleMethods);
  for (let i = 0; i < samples; i++) {
    const off = methodIdsOff + i * 8;
    const desc = readType(buf.readUInt16LE(off));
    const methodName = readString(u32(off + 4));
    if (desc && methodName !== null) sampleMethods.push({ className: descriptorToClassName(desc), methodName });
    else invalid++;
  }
  if (invalid) limitations.push(limitation("dex_invalid_entries", `${invalid} unreadable entries skipped`, "warning"));

  return {
    ok: true,
    version,
    fileSize,
    stringCount,
    typeCount,
    methodCount,
    classCount,
    classes,
    sampleMethods,
    limitations,
  };
}

export function mergeMultiDex(dexEntries, opts = {}) {
  const owners = new Map();
  const collisions = [];
  const perDex = [];
  const limitations = [];
  let totalMethods = 0;
  let collisionCount = 0;

  (dexEntries ?? []).forEach((entry, index) => {
    const name = entry?.name || `classes${index === 0 ? "" : index + 1}.dex`;
    const dex = entry?.buffer ? parseDexHeaderAndClasses(entry.buffer, opts) : entry;
    if (!dex) return;
    limitations.push(...(dex.limitations || []).map((l) => ({ ...l, message: `${name}: ${l.message}` })));
    if (!dex.ok) {
      perDex.push({ name, ok: false, error: dex.error });
      return;
    }
    totalMethods += dex.methodCount || 0;
    perDex.push({ name, ok: true, version: dex.version, classCount: dex.classCount, methodCount: dex.methodCount });
    for (const className of dex.classes || []) {
      const winner = owners.get(className);
      if (!winner) {
        owners.set(className, { name, index });
      } else if (winner.index !== index) {
        collisionCount++;
        if (collisions.length < MAX_COLLISION_SAMPLES) {
          collisions.push({ className, winner: winner.name, shadowedBy: name });
        }
      }
    }
  });

  if (collisionCount > 0) {
    limitations.push(
      limitation("dex_class_collision", `${collisionCount} duplicate class definitions; first DEX wins`),
    );
  }
  return {
    ok: true,
    dexCount: perDex.length,
    totalClasses: owners.size,
    totalMethods,
    classes: [...owners.keys()],
    collisions,
    collisionCount,
    perDex,
    limitations,
  };
}

export function inspectHermesBytecode(input) {
  const buf = toBuffer(input);
  if (!buf || buf.length < 8 || !buf.subarray(0, 8).equals(HERMES_MAGIC)) {
    return fail("hermes_bad_magic", "Not Hermes bytecode");
  }
  if (buf.length < 56) return fail("hermes_truncated", "Hermes header is truncated");
  const version = buf.readUInt32LE(8);
  const fileLength = buf.readUInt32LE(32);
  const limitations = [];
  if (version > 96) {
    limitations.push(
      limitation("hermes_version_newer", `HBC v${version}: eski hbctool/hermes-dec sürümleri desteklemeyebilir.`),
    );
  }
  if (fileLength > buf.length) {
    limitations.push(limitation("hermes_truncated", "Declared fileLength exceeds buffer", "warning"));
  }
  const parsed = buf.length >= 68 ? parseHermesBytecode(buf, { maxStrings: 500, maxFunctions: 1000 }) : null;
  return {
    ok: true,
    format: "hermes-hbc",
    version,
    fileLength,
    functionCount: buf.readUInt32LE(40),
    stringCount: buf.readUInt32LE(52),
    strings: parsed?.ok ? parsed.strings : [],
    functions: parsed?.ok ? parsed.functions : [],
    isNewArchitectureLikely: version >= 96,
    isHermesV1: version >= 97,
    limitations,
  };
}

function findDartVersion(buf) {
  let fallback = null;
  for (let start = 0; start < buf.length; start += SCAN_CHUNK) {
    const text = buf.toString("latin1", start, start + SCAN_CHUNK + 64);
    const stable = /(?<![\d.])([23]\.\d+\.\d+)(?:-[\w.-]+)? \((?:stable|beta|dev)\)/.exec(text);
    if (stable) return stable[1];
    fallback ??= /(?<![\d.])[23]\.\d+\.\d+(?![\d.])/.exec(text)?.[0] ?? null;
  }
  return fallback;
}

export function inspectFlutterAot(input) {
  const direct = toBuffer(input);
  const { zipEntries = [], libappBuf = null } = direct ? { libappBuf: direct } : input ?? {};
  const names = zipEntries.map((e) => (typeof e === "string" ? e : e?.name ?? e?.fileName ?? ""));
  const libapp = toBuffer(libappBuf);
  const symbolsFound = libapp ? DART_SYMBOLS.filter((symbol) => libapp.includes(symbol)) : [];
  const hasLibApp = names.some((n) => /(^|\/)libapp\.so$/.test(n)) || (!direct && Boolean(libapp)) || symbolsFound.length > 0;
  const hasLibFlutter = names.some((n) => /(^|\/)libflutter\.so$/.test(n));
  const isFlutter = hasLibFlutter || symbolsFound.length > 0;
  const dartVersionHint = libapp && isFlutter ? findDartVersion(libapp) : null;
  const limitations = [];
  if (hasLibFlutter && !hasLibApp) {
    limitations.push(limitation("flutter_no_aot", "libapp.so bulunamadı (debug build veya eksik ABI split)."));
  }
  if (libapp && !symbolsFound.length) {
    limitations.push(limitation("flutter_symbols_missing", "Dart snapshot sembolleri bulunamadı."));
  }
  if (dartVersionHint) {
    limitations.push(limitation("flutter_version_heuristic", "Dart sürümü string taraması tahminidir."));
  }
  return { isFlutter, hasLibApp, hasLibFlutter, symbolsFound, dartVersionHint, limitations };
}
