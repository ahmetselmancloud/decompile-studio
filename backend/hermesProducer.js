// backend/hermesProducer.js: zero-dependency Hermes bytecode (HBC) reader + optional hermes-dec bridge.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";

export const HERMES_MAGIC = 0x1f1903c103bc1fc6n;
export const PSEUDO_CODE_WARNING = "Bu çıktı geçerli JavaScript değil, Hermes bytecode pseudo-kodudur.";

const MAX_CHARS = 16 * 1024 * 1024;
const limit = (code, message, severity = "warning") => ({ code, severity, message });
const cap = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);

export function parseHermesBytecode(buffer, options = {}) {
  const result = {
    ok: false, version: null, isHermesV1: false, sourceHash: null, fileLength: 0,
    globalCodeIndex: 0, functionCount: 0, stringCount: 0, strings: [], functions: [], limitations: [],
  };
  const note = (code, message, severity) => {
    if (!result.limitations.some((l) => l.code === code)) result.limitations.push(limit(code, message, severity));
  };
  try {
    if (!(buffer instanceof Uint8Array)) {
      note("invalid_input", "Girdi Buffer veya Uint8Array olmalı.", "error");
      return result;
    }
    const buf = Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    if (buf.length < 8 || buf.readBigUInt64LE(0) !== HERMES_MAGIC) {
      note("bad_magic", "Hermes bytecode imzası bulunamadı.", "error");
      return result;
    }
    if (buf.length >= 12) {
      result.version = buf.readUInt32LE(8);
      result.isHermesV1 = result.version >= 96;
      if (result.version < 74 || result.version > 96) {
        note("untested_version", `HBC v${result.version} test edilen aralığın (74-96) dışında; sonuçlar hatalı olabilir.`);
      }
    }
    if (buf.length < 68) {
      note("truncated", "Dosya HBC başlığından kısa.", "error");
      return result;
    }
    result.sourceHash = buf.toString("hex", 12, 32);
    const [fileLength, globalCodeIndex, fc, kinds, identifiers, sc, overflow, storageSize] =
      Array.from({ length: 8 }, (_, i) => buf.readUInt32LE(32 + i * 4));
    Object.assign(result, { ok: true, fileLength, globalCodeIndex, functionCount: fc, stringCount: sc });
    if (fileLength > buf.length) note("truncated", "Dosya, başlıkta bildirilen uzunluktan kısa.");

    const tableBytes = fc * 16 + (kinds + identifiers + sc) * 4 + overflow * 8 + storageSize;
    const end = fileLength >= 68 && fileLength <= buf.length ? fileLength : buf.length;
    const forced = options?.headerSize;
    let header;
    if (Number.isInteger(forced) && forced >= 68) header = Math.ceil(forced / 4) * 4;
    else {
      header = [128, 68].find((size) => size + tableBytes <= end)
        ?? (buf.length >= 128 && !(fileLength < 128) ? 128 : 68);
    }
    if (header + tableBytes > buf.length) note("truncated", "HBC tabloları dosya sınırını aşıyor; sonuç kısmi.");

    const funcStart = header;
    const stringStart = funcStart + fc * 16 + (kinds + identifiers) * 4;
    const overflowStart = stringStart + sc * 4;
    const storageStart = overflowStart + overflow * 8;
    const fits = (pos, len) => pos >= 0 && len >= 0 && pos + len <= buf.length;
    const cache = new Map();
    let chars = 0;

    const readString = (index) => {
      if (index >= sc) return null;
      if (cache.has(index)) return cache.get(index);
      const pos = stringStart + index * 4;
      if (!fits(pos, 4)) return null;
      const entry = buf.readUInt32LE(pos);
      const utf16 = (entry & 1) === 1;
      let offset = (entry >>> 1) & 0x7fffff;
      let length = entry >>> 24;
      if (length === 0xff) {
        const slot = overflowStart + offset * 8;
        if (offset >= overflow || !fits(slot, 8)) {
          note("invalid_string", "Geçersiz veya kesik string tablo girdisi.");
          return null;
        }
        offset = buf.readUInt32LE(slot);
        length = buf.readUInt32LE(slot + 4);
      }
      const bytes = utf16 ? length * 2 : length;
      if (offset + bytes > storageSize || !fits(storageStart + offset, bytes)) {
        note("invalid_string", "Geçersiz veya kesik string tablo girdisi.");
        return null;
      }
      if (chars + length > MAX_CHARS) {
        note("string_budget", "Toplam string boyutu sınırı aşıldı.");
        return null;
      }
      chars += length;
      const value = buf.toString(utf16 ? "utf16le" : "utf8", storageStart + offset, storageStart + offset + bytes);
      cache.set(index, value);
      return value;
    };

    const maxStrings = cap(options?.maxStrings, 2000);
    const maxFunctions = cap(options?.maxFunctions, 5000);
    if (sc > maxStrings) note("strings_capped", `Yalnızca ilk ${maxStrings} string okundu.`, "info");
    if (fc > maxFunctions) note("functions_capped", `Yalnızca ilk ${maxFunctions} fonksiyon okundu.`, "info");

    for (let i = 0; i < Math.min(sc, maxStrings) && fits(stringStart + i * 4, 4); i++) {
      result.strings.push(readString(i));
    }
    for (let index = 0; index < Math.min(fc, maxFunctions); index++) {
      const pos = funcStart + index * 16;
      if (!fits(pos, 16)) break;
      if (buf[pos + 15] & 0x20) {
        note("overflowed_function_header", "Büyük (overflow) fonksiyon başlıkları çözümlenmiyor.");
        result.functions.push({ index, offset: null, bytecodeSize: null, nameIndex: null, name: null });
        continue;
      }
      const word0 = buf.readUInt32LE(pos);
      const word1 = buf.readUInt32LE(pos + 4);
      const offset = word0 & 0x1ffffff;
      const bytecodeSize = word1 & 0x7fff;
      const nameIndex = word1 >>> 15;
      if (!fits(offset, bytecodeSize)) note("invalid_function_range", "Bazı fonksiyon gövdeleri dosya sınırı dışında.");
      result.functions.push({ index, offset, bytecodeSize, nameIndex, name: readString(nameIndex) });
    }
  } catch (error) {
    result.ok = false;
    note("parse_error", `HBC okunamadı: ${error?.message ?? error}`, "error");
  }
  return result;
}

function findOnPath(name) {
  const extensions = process.platform === "win32" ? [".exe", ".com"] : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute)) {
    for (const ext of extensions) {
      const candidate = path.join(dir, name + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* next */ }
    }
  }
  return null;
}

export function detectHermesDec({ probe = null } = {}) {
  for (const name of ["hermes-dec", "hbc-decompiler"]) {
    try {
      const found = (probe ?? findOnPath)(name);
      if (found) return { available: true, command: typeof found === "string" ? found : name, name };
    } catch { /* unavailable */ }
  }
  return { available: false, command: null, name: null };
}

export async function decompileHermesOptional(filePath, { probe = null, timeoutMs = 30_000 } = {}) {
  const base = { pseudoCodeOnly: true, warning: PSEUDO_CODE_WARNING };
  const tool = detectHermesDec({ probe });
  if (!tool.available) {
    const message = "hermes-dec kurulu değil; yalnızca yerleşik string ve fonksiyon tablosu okunabilir.";
    return { ok: false, available: false, ...base, limitations: [limit("hermes_dec_missing", message, "info")] };
  }
  const fail = (code, message, output = "") =>
    ({ ok: false, available: true, ...base, output, limitations: [limit(code, message, "error")] });
  try {
    const input = path.resolve(filePath);
    if (!fs.statSync(input).isFile()) return fail("invalid_input", "Girdi bir dosya değil.");
    const options = { shell: false, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true };
    return await new Promise((resolve) => {
      execFile(tool.command, [input], options, (error, stdout, stderr) => {
        if (!error) return resolve({ ok: true, available: true, ...base, output: stdout, limitations: [] });
        resolve(fail("hermes_dec_failed", String(stderr || error.message).slice(0, 2000), stdout));
      });
    });
  } catch (error) {
    return fail("hermes_dec_failed", String(error?.message ?? error));
  }
}
