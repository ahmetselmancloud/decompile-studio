// backend/flutterProducer.js: Flutter Dart AOT snapshot inspector + optional Blutter producer.
import fs from "node:fs";
import path from "node:path";

export const DART_SNAPSHOT_SYMBOLS = Object.freeze([
  "_kDartVmSnapshotData",
  "_kDartVmSnapshotInstructions",
  "_kDartIsolateSnapshotData",
  "_kDartIsolateSnapshotInstructions",
  "_kDartSnapshotData",
  "_kDartSnapshotText",
]);

const SCAN_CAP = 16 * 1024 * 1024;
const TEXT_CAP = 32 * 1024 * 1024;
const VER = String.raw`([23]\.\d+\.\d+(?:-[\w.]+)?)`;

function readCapped(file, cap) {
  const fd = fs.openSync(file, "r");
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error("not a regular file");
    const buf = Buffer.alloc(Math.min(stat.size, cap));
    let off = 0;
    while (off < buf.length) {
      const n = fs.readSync(fd, buf, off, buf.length - off, off);
      if (!n) break;
      off += n;
    }
    return { buf: buf.subarray(0, off), truncated: stat.size > cap };
  } finally {
    fs.closeSync(fd);
  }
}

function detectArch(b) {
  if (b.length >= 20 && b.readUInt32BE(0) === 0x7f454c46) {
    const machine = b[5] === 2 ? b.readUInt16BE(18) : b.readUInt16LE(18);
    return { 0xb7: "arm64", 0x3e: "x64", 0x28: "arm32" }[machine] ?? null;
  }
  if (b.length >= 8 && b.readUInt32LE(0) === 0xfeedfacf) {
    return { 0x0100000c: "arm64", 0x01000007: "x64" }[b.readUInt32LE(4)] ?? null;
  }
  return null;
}

function findHash(buf, text) {
  const magic = Buffer.from([0xf5, 0xf5, 0xdc, 0xdc]);
  for (let i = buf.indexOf(magic); i >= 0; i = buf.indexOf(magic, i + 4)) {
    const hash = text.slice(i + 20, i + 52);
    if (/^[0-9a-f]{32}$/.test(hash)) return hash;
  }
  return text.match(/([0-9a-f]{32})\0?(?=(?:product|release|profile)\b[^\0]{0,200}(?:no-dwarf|null-safety))/)?.[1] ?? null;
}

export function inspectFlutterSnapshot(input) {
  const result = { ok: false, isFlutterAot: false, symbolsFound: [], dartVersion: null, snapshotHash: null, arch: null, blutterEligible: false, limitations: [] };
  try {
    let buf = input;
    if (typeof input === "string") {
      const read = readCapped(input, SCAN_CAP);
      buf = read.buf;
      if (read.truncated) result.limitations.push("Only the first 16 MiB was scanned; later markers may be missed.");
    } else if (!Buffer.isBuffer(input)) {
      throw new TypeError("input must be a Buffer or file path");
    } else if (buf.length > SCAN_CAP) {
      buf = buf.subarray(0, SCAN_CAP);
      result.limitations.push("Only the first 16 MiB was scanned.");
    }
    const text = buf.toString("latin1");
    result.symbolsFound = DART_SNAPSHOT_SYMBOLS.filter((s) => text.includes(s));
    const hasClassic = result.symbolsFound.includes("_kDartIsolateSnapshotData") && result.symbolsFound.includes("_kDartIsolateSnapshotInstructions");
    const hasModern = result.symbolsFound.includes("_kDartSnapshotData") && result.symbolsFound.includes("_kDartSnapshotText");
    result.isFlutterAot = hasClassic || hasModern;
    result.dartVersion = (text.match(new RegExp(`(?<![\\d.])${VER}\\s*\\(`)) ?? text.match(new RegExp(`dart_version["':=\\s]+${VER}`)))?.[1] ?? null;
    result.snapshotHash = findHash(buf, text);
    result.arch = detectArch(buf);
    result.blutterEligible = result.isFlutterAot && result.arch === "arm64";
    result.ok = true;
    if (!result.isFlutterAot) result.limitations.push("Dart isolate snapshot symbols not found.");
    if (!result.dartVersion) result.limitations.push("Dart SDK version not embedded in scanned data (usually found in libflutter.so).");
    if (!result.arch) result.limitations.push("Architecture could not be determined.");
  } catch (err) {
    result.limitations.push(`Inspection failed: ${err.message}`);
  }
  return result;
}

export function detectBlutter({ customPath = "", probe = null } = {}) {
  const exists = probe ?? ((p) => fs.existsSync(p) && fs.statSync(p).isFile());
  const candidates = customPath
    ? [path.resolve(customPath)]
    : (process.env.PATH ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d))
        .flatMap((d) => ["blutter.exe", "blutter", "blutter.py"].map((n) => path.join(d, n)));
  for (const candidate of candidates) {
    try {
      if (exists(candidate)) return { available: true, path: candidate, limitations: [] };
    } catch { /* unreadable candidate */ }
  }
  return { available: false, path: null, limitations: [customPath ? "Blutter not found at the custom path." : "Blutter not found on PATH."] };
}

export function parseBlutterOutputDir(outDir, { maxObjects = 2000, maxAsmFiles = 200 } = {}) {
  const result = { ok: false, poolCount: 0, objectPool: [], objectCount: 0, objects: [], asmFiles: [], limitations: [] };
  const lines = (name) => {
    try {
      const { buf, truncated } = readCapped(path.join(outDir, name), TEXT_CAP);
      if (truncated) result.limitations.push(`${name} truncated at 32 MiB; counts are partial.`);
      result.ok = true;
      return buf.toString("utf8").split(/\r?\n/);
    } catch (err) {
      result.limitations.push(`${name} unavailable: ${err.code ?? err.message}`);
      return [];
    }
  };
  for (const line of lines("pp.txt")) {
    const entry = line.match(/^\s*\[pp\+(0x[0-9a-f]+)\]\s*(.*)$/i);
    if (!entry) continue;
    result.poolCount++;
    if (result.objectPool.length >= maxObjects) continue;
    const [, type = "Unknown", rest = entry[2]] = entry[2].match(/^([A-Za-z_]\w*)\s*:?\s*(.*)$/) ?? [];
    const value = type === "String" ? rest.replace(/^"(.*)"$/, "$1") : rest;
    result.objectPool.push({ offset: entry[1], type, value });
  }
  for (const line of lines("objs.txt")) {
    if (!line.trim()) continue;
    result.objectCount++;
    if (result.objects.length < maxObjects) result.objects.push(line.trimEnd());
  }
  try {
    const root = path.join(outDir, "asm");
    const queue = [root];
    for (let i = 0; i < queue.length && i < 5000 && result.asmFiles.length < maxAsmFiles; i++) {
      const entries = fs.readdirSync(queue[i], { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      result.ok = true;
      for (const e of entries) {
        const full = path.join(queue[i], e.name);
        if (e.isDirectory()) queue.push(full);
        else if (e.isFile() && e.name.endsWith(".dart") && result.asmFiles.length < maxAsmFiles) {
          result.asmFiles.push(path.relative(root, full).split(path.sep).join("/"));
        }
      }
    }
    if (result.asmFiles.length >= maxAsmFiles) result.limitations.push("asm file list reached its cap.");
  } catch (err) {
    result.limitations.push(`asm/ unavailable: ${err.code ?? err.message}`);
  }
  return result;
}

export function planBlutterRun({ libappPath, outDir, customBlutterPath = "", probe = null } = {}) {
  const snapshot = inspectFlutterSnapshot(libappPath);
  const tool = detectBlutter({ customPath: customBlutterPath, probe });
  const eligible = snapshot.blutterEligible;
  const limitations = [...snapshot.limitations, ...tool.limitations];
  const valid = typeof libappPath === "string" && typeof outDir === "string" && outDir.length > 0;
  if (!tool.available || !eligible || !valid) {
    if (!eligible) limitations.push("Target is not an arm64 Flutter AOT snapshot.");
    if (!valid) limitations.push("libappPath and outDir must be non-empty path strings.");
    return { ok: false, available: tool.available, eligible, snapshot, limitations };
  }
  const lib = path.resolve(libappPath);
  const out = path.resolve(outDir);
  const paired = path.basename(lib) === "libapp.so" && fs.existsSync(path.join(path.dirname(lib), "libflutter.so"));
  let args = [path.dirname(lib), out];
  if (!paired && snapshot.dartVersion) args = ["--dart-version", `${snapshot.dartVersion}_android_arm64`, lib, out];
  else if (!paired) limitations.push("Blutter expects libapp.so and libflutter.so together in the input directory.");
  let command = tool.path;
  if (command.endsWith(".py")) {
    args = [command, ...args];
    command = process.platform === "win32" ? "python" : "python3";
  }
  limitations.push("Blutter targets Android arm64 only (not iOS); first run may download and build a matching Dart VM.");
  return { ok: true, available: true, eligible: true, command, args, snapshot, limitations };
}
