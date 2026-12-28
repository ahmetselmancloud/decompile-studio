// index-l2 ilişkilerini GNU/LLVM objdump'ın bağımsız çözümlemesiyle karşılaştırır.
// Tek başına: node scripts/objdump-check.mjs [pe...]

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { BinaryIndexStore } from "../backend/binaryIndexStore.js";
import { indexModuleL2, inspectPe } from "../backend/reaCoreBridge.js";

const SLICE_BYTES = 512 * 1024;
export const KINDS = ["call_direct", "call_iat", "tail_call", "leaf_candidate", "indirect_unknown"];

export function findObjdump() {
  const names = ["llvm-objdump.exe", "objdump.exe"];
  const dirs = [
    ...(process.env.PATH || "").split(path.delimiter),
    "C:\\Program Files\\LLVM\\bin",
    "C:\\msys64\\mingw64\\bin",
  ];
  for (const name of names) {
    const dir = dirs.find((d) => d && fs.existsSync(path.join(d, name)));
    if (dir) return path.join(dir, name);
  }
  return null;
}

/** İçe aktarma tablosunu objdump'tan bağımsız okur: her thunk adresi bir IAT yuvasıdır. */
function iatSlots(objdump, file) {
  const text = execFileSync(objdump, ["-p", file], { encoding: "utf8", maxBuffer: 256 << 20 });
  // Satır: <yuva RVA>  <ordinal>  <hint>  <ad>
  const slots = new Set([...text.matchAll(/^\t([0-9a-f]{8})\s+\S+\s+\S+\s+\S/gm)].map((m) => Number.parseInt(m[1], 16)));
  return slots;
}

export function disassemble(objdump, file, begin, end) {
  return execFileSync(
    objdump,
    ["-d", "--no-show-raw-insn", `--start-address=${begin}`, `--stop-address=${end}`, file],
    { encoding: "utf8", maxBuffer: 512 << 20 },
  );
}

/** Fonksiyon sınırları .pdata'dan gelir; `owner` adresi kapsayan aralığı döndürür. */
export function codeRanges(db) {
  const functions = db.prepare("SELECT rva, end_rva AS end FROM functions WHERE is_external = 0 ORDER BY rva").all();
  const ranges = [
    ...functions.map((f) => ({ begin: f.rva, end: f.end, parent: f.rva })),
    ...db.prepare("SELECT begin_rva AS begin, end_rva AS end, parent_rva AS parent FROM fragments").all(),
  ].sort((a, b) => a.begin - b.begin);
  const owner = (rva) => {
    let [lo, hi] = [0, ranges.length];
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ranges[mid].begin <= rva) lo = mid + 1;
      else hi = mid;
    }
    const range = ranges[lo - 1];
    return range && rva < range.end ? range : null;
  };
  return { ranges, starts: new Set(functions.map((f) => f.rva)), owner };
}

/** { skipped } veya her tür için { truth, matched, extra, recall, precision }. */
export async function compareWithObjdump(file, { objdump = findObjdump() } = {}) {
  if (!objdump) return { skipped: "objdump / llvm-objdump bulunamadı" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rea-objdump-"));
  const dbPath = path.join(dir, "index.db");
  const store = new BinaryIndexStore({ dbPath });
  let db;
  try {
    const pe = await inspectPe(file);
    const mod = store.upsertModule({ path: file, arch: pe.arch, is64: pe.is64, quickFingerprint: pe.quickFingerprint });
    const run = await indexModuleL2({ filePath: file, dbPath, moduleId: mod.id, timeoutMs: 60_000 });
    if (!run.ok) throw new Error(run.reason);
    db = new DatabaseSync(dbPath, { readOnly: true });
    const { ranges, starts, owner } = codeRanges(db);
    // objdump gecikmeli içe aktarmaları listelemez; onların yuvaları PE okuyucumuzdan gelir.
    const delayed = db.prepare("SELECT iat_rva AS slot FROM links WHERE kind = 'delay_import'").all();
    const iat = new Set([...iatSlots(objdump, file), ...delayed.map((d) => d.slot)]);
    const base = Number(pe.imageBaseHex);
    const code = pe.sections.find((s) => s.name === ".text");
    const from = code.virtualAddress;
    const to = from + Math.min(SLICE_BYTES, code.virtualSize);
    const truth = Object.fromEntries(KINDS.map((k) => [k, new Set()]));
    // Doğrusal çözümleme fonksiyon arası veride kayabilir; bu yüzden her aralık kendi başından okunur.
    const slice = ranges.filter((r) => r.begin >= from && r.end <= to);
    const text = disassemble(objdump, file, base + from, base + to);
    const inCode = (rva) => pe.sections.some((s) => s.executable && rva >= s.virtualAddress && rva < s.virtualAddress + s.virtualSize);
    const rawPe = fs.readFileSync(file);
    const rvaToOff = (rva) => {
      const sec = pe.sections.find((s) => rva >= s.virtualAddress && rva < s.virtualAddress + (s.rawSize ?? s.virtualSize));
      return sec && sec.rawOffset != null ? sec.rawOffset + (rva - sec.virtualAddress) : -1;
    };
    const thunkSlot = (rva) => {
      if (!inCode(rva)) return null;
      const off = rvaToOff(rva);
      if (off < 0 || off + 6 > rawPe.length) return null;
      if (rawPe[off] === 0xff && rawPe[off + 1] === 0x25) {
        const slot = rva + 6 + rawPe.readInt32LE(off + 2);
        if (iat.has(slot)) return slot;
      }
      return null;
    };
    for (const [, at, op, rest] of text.matchAll(/^\s*([0-9a-f]+):\s+(?:rex\.\w+ |bnd |notrack )*(call|jmp)q?\s+(.*)$/gm)) {
      const site = Number.parseInt(at, 16) - base;
      const range = owner(site);
      if (!range || range.end > to) continue;
      const memory = /\(%rip\)\s+#\s+(?:0x)?([0-9a-f]+)/.exec(rest);
      const direct = /^(?:0x)?([0-9a-f]+)\b/.exec(rest);
      const add = (kind, dst) => truth[kind].add(`${range.parent}:${dst}`);
      if (memory && (op === "call" || op === "jmp")) {
        const slot = Number.parseInt(memory[1], 16) - base;
        add(iat.has(slot) ? "call_iat" : "indirect_unknown", slot);
      } else if (direct && !rest.includes("(")) {
        const target = Number.parseInt(direct[1], 16) - base;
        const slot = thunkSlot(target);
        if (slot !== null && (op === "call" || target !== range.parent)) add("call_iat", slot);
        else if (op === "call" && starts.has(target)) add("call_direct", target);
        else if (op === "call" && !owner(target) && inCode(target)) add("leaf_candidate", target);
        else if (op === "jmp" && starts.has(target) && target !== range.parent) add("tail_call", target);
      }
    }
    const parents = new Set(slice.map((r) => r.parent));
    const rows = db.prepare("SELECT src_rva AS src, dst_rva AS dst, kind, site_rva AS site FROM edges").all();
    const kinds = {};
    for (const kind of KINDS) {
      const got = new Set(
        rows.filter((e) => e.kind === kind && e.site >= from && e.site < to && parents.has(e.src)).map((e) => `${e.src}:${e.dst}`),
      );
      const matched = [...truth[kind]].filter((e) => got.has(e)).length;
      kinds[kind] = {
        truth: truth[kind].size,
        matched,
        extra: got.size - [...got].filter((e) => truth[kind].has(e)).length,
        recall: truth[kind].size ? matched / truth[kind].size : null,
        precision: got.size ? [...got].filter((e) => truth[kind].has(e)).length / got.size : null,
      };
    }
    return { file: path.basename(file), objdump: path.basename(objdump), codeBytes: to - from, kinds };
  } finally {
    db?.close();
    store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { resolveReaCore } = await import("../backend/workerGuard.js");
  const files = process.argv.slice(2);
  if (!files.length) files.push(resolveReaCore(), path.join(process.env.SystemRoot, "System32", "version.dll"));
  for (const file of files) {
    const res = await compareWithObjdump(file);
    console.log(res.skipped ? `ATLANDI: ${res.skipped}` : `${res.file} · ${res.codeBytes} bayt kod`);
    if (res.kinds) console.table(res.kinds);
  }
}
