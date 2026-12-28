// Decompile Studio — rea-core.exe (Rust) köprüsü.
// Her çağrı spawnGuardedProcess ile bellek/süre tavanı altında ayrı süreçte çalışır.

import path from "node:path";
import { locateReaCore, resolveReaCore, spawnGuardedProcess } from "./workerGuard.js";

const LINE_LIMIT = 1024 * 1024;

export const isReaCoreAvailable = () => process.platform === "win32" && resolveReaCore() !== null;

function failure(run) {
  if (run.aborted) return "İşlem kullanıcı tarafından durduruldu.";
  if (run.timedOut) return "rea-core zaman aşımına uğradı.";
  return `rea-core hatası (kod=${run.code}): ${(run.stderr || run.stdout).trim().slice(-400) || "çıktı yok"}`;
}

async function runCore(args, opts) {
  const { path: core, error } = locateReaCore();
  if (!core) throw new Error(error);
  return await spawnGuardedProcess(core, args, { memoryLimitMb: 4096, ...opts });
}

async function runJson(args, opts) {
  const run = await runCore(args, { timeoutMs: 60_000, maxStdoutBytes: 256 * 1024 * 1024, ...opts });
  if (run.aborted || run.timedOut) return { ok: false, reason: failure(run) };
  try {
    return JSON.parse(run.stdout);
  } catch {
    return { ok: false, reason: failure(run) };
  }
}

/** peInspector.inspectPeBinary ile aynı alanlar + fragments, rttiTypes, go. */
export async function inspectPe(filePath, { maxFunctions = 4000, signal = null } = {}) {
  return await runJson(["inspect-pe", filePath, "--max-functions", String(maxFunctions)], { signal });
}

export async function disassembleFunction(filePath, rva, { size = null, signal = null } = {}) {
  const hex = typeof rva === "number" ? `0x${rva.toString(16)}` : String(rva);
  return await runJson(["disasm", filePath, "--rva", hex, ...(size ? ["--size", String(size)] : [])], { signal });
}

/** Denetlenemeyen dosya (zaman aşımı vb.) hasarlı sayılmaz: silmek indeksi boşuna yeniden kurdurur. */
export async function checkDatabase(dbPath) {
  return (await runJson(["check-db", dbPath], { timeoutMs: 120_000 })).intact !== false;
}

/** İki analiz veritabanı arasında fonksiyon düzeyinde fark (exact/moved/changed/added/removed). */
export async function diffIndexes({ oldDb, newDb, oldModule = null, newModule = null, limit = 500, signal = null } = {}) {
  const args = ["diff", oldDb, "--new-db", newDb, "--limit", String(limit)];
  if (oldModule != null) args.push("--old-module", String(oldModule));
  if (newModule != null) args.push("--new-module", String(newModule));
  return await runJson(args, { timeoutMs: 120_000, signal });
}

/** L1 (gerekirse) + L2 indeksini doğrudan SQLite'a yazar; onEvent NDJSON olaylarını alır. `stage: "l1"` L1'de durur. */
export async function indexModuleL2({
  filePath,
  dbPath,
  moduleId,
  maxCodeMb = 0,
  maxStrings = null,
  stage = "l2",
  timeoutMs = 20 * 60_000,
  signal = null,
  onEvent = () => {},
}) {
  const args = [
    ...["index-l2", filePath, "--db", dbPath, "--module-id", String(moduleId)],
    ...["--lib-db", path.join(path.dirname(dbPath), "libhash.db")],
    ...["--max-code-mb", String(maxCodeMb), "--stage", stage],
  ];
  if (maxStrings) args.push("--max-strings", String(maxStrings));
  let pending = "";
  let last = null;
  const decoder = new TextDecoder();
  const run = await runCore(args, {
    timeoutMs,
    signal,
    onStdout: (chunk) => {
      const lines = (pending + decoder.decode(chunk, { stream: true })).split("\n");
      pending = lines.pop().slice(-LINE_LIMIT);
      for (const line of lines) {
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (event.event === "done" || event.event === "error") last = event;
        onEvent(event);
      }
    },
  });
  if (run.aborted) return { ok: false, cancelled: true };
  return last ? { ...last, peakMemoryBytes: run.peakMemoryBytes } : { ok: false, reason: failure(run) };
}

/** Yan süreç yalnızca diskteki veritabanına yazabilir. */
export const canIndexWithCore = (store) => isReaCoreAvailable() && Boolean(store) && store.dbPath !== ":memory:";
