// backend/dynamicStore.js: observational evidence only; absence of an observation is not proof.
import { DatabaseSync } from "node:sqlite";
import { isCorruptError } from "./sqliteFiles.js";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { createHash, randomUUID } from "node:crypto";

export const EDGE_STATES = Object.freeze(["static_only", "dynamic_confirmed", "dynamic_only", "not_exercised"]);
const MAX_TRACE_BYTES = 512 * 1024 * 1024;

export function normalizeRuntimeAddr(runtimeAddr, moduleBase, moduleSize = 0) {
  const parse = (v) => {
    if (typeof v === "bigint") return v;
    if (typeof v === "number") return Number.isSafeInteger(v) ? BigInt(v) : null;
    if (typeof v !== "string" || !v.trim()) return null;
    try { return BigInt(v.trim()); } catch { return null; }
  };
  const addr = parse(runtimeAddr);
  const base = parse(moduleBase);
  if (addr === null || base === null) return null;
  const diff = addr - base;
  if (diff < 0n || (moduleSize > 0 && diff >= BigInt(moduleSize)) || !Number.isSafeInteger(Number(diff))) return null;
  return Number(diff);
}

export function classifyEdgeState({ staticExists = false, observedCount = 0, hasDynamicRuns = false } = {}) {
  if (observedCount > 0) return staticExists ? "dynamic_confirmed" : "dynamic_only";
  return staticExists && !hasDynamicRuns ? "static_only" : "not_exercised";
}

export function saveTraceArchive(tracesDir, runId, payload) {
  const id = String(runId ?? "");
  if (!id) throw new Error("runId is required");
  let safe = id.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 100);
  if (safe !== id) safe += `-${createHash("sha256").update(id).digest("hex").slice(0, 12)}`;
  const raw = Buffer.from(JSON.stringify(payload, (_, v) => (typeof v === "bigint" ? `0x${v.toString(16)}` : v)));
  if (raw.length > MAX_TRACE_BYTES) throw new Error("Trace payload is too large");
  const zipped = zlib.gzipSync(raw);
  fs.mkdirSync(tracesDir, { recursive: true });
  const target = path.join(tracesDir, `${safe}.trace.json.gz`);
  const tmp = `${target}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, zipped);
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return { path: target, rawBytes: raw.length, compressedBytes: zipped.length };
}

export function loadTraceArchive(filePath) {
  const raw = zlib.gunzipSync(fs.readFileSync(filePath), { maxOutputLength: MAX_TRACE_BYTES });
  return JSON.parse(raw.toString("utf8"));
}

function assertFingerprint(actual, expected) {
  if (!actual || (expected && actual !== expected)) throw new Error("Parmak izi uyuşmuyor: kayıt reddedildi");
}

export class DynamicObservationStore {
  constructor(dbPath = ":memory:") {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
      if (fs.existsSync(dbPath) && fs.statSync(dbPath).size > 0) {
        // Yabancı veya bozuk DB'ye yazma/WAL uygulamadan önce salt-okunur kontrol et.
        const probe = new DatabaseSync(dbPath, { readOnly: true });
        try {
          const qc = probe.prepare("PRAGMA quick_check(1)").get();
          const val = qc ? Object.values(qc)[0] : "ok";
          if (String(val).toLowerCase() !== "ok") throw new Error(`SQLite quick_check failed: ${val}`);
          const tables = new Set(
            probe.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().map((r) => r.name),
          );
          if (tables.size > 0) {
            const cols = (t) => new Set(probe.prepare(`PRAGMA table_info(${t})`).all().map((r) => r.name));
            const runCols = tables.has("dynamic_runs") ? cols("dynamic_runs") : new Set();
            const obsCols = tables.has("observations") ? cols("observations") : new Set();
            const reqRuns = ["run_id", "module_fingerprint", "scenario", "tool", "tool_version", "level", "trace_path", "captured_at"];
            const reqObs = ["id", "run_id", "module_fingerprint", "src_rva", "dst_rva", "kind", "count", "captured_at"];
            if (!reqRuns.every((c) => runCols.has(c)) || !reqObs.every((c) => obsCols.has(c))) {
              throw new Error("Foreign SQLite database: not an observations store");
            }
          }
        } finally {
          try { probe.close(); } catch { /* ignore */ }
        }
      }
    }
    this.db = new DatabaseSync(dbPath);
    try {
      if (dbPath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec(`
        PRAGMA foreign_keys = ON;
        PRAGMA busy_timeout = 5000;
        CREATE TABLE IF NOT EXISTS dynamic_runs(run_id TEXT PRIMARY KEY, module_fingerprint TEXT NOT NULL,
          scenario TEXT, tool TEXT, tool_version TEXT, level TEXT, trace_path TEXT, captured_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS observations(id INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id TEXT NOT NULL REFERENCES dynamic_runs(run_id) ON DELETE CASCADE, module_fingerprint TEXT NOT NULL,
          src_rva INTEGER NOT NULL, dst_rva INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT 'call',
          count INTEGER NOT NULL DEFAULT 1, captured_at TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS idx_obs_edge ON observations(module_fingerprint, src_rva, dst_rva);
        CREATE INDEX IF NOT EXISTS idx_obs_run ON observations(run_id);
      `);
    } catch (err) {
      try { this.db.close(); } catch { /* ignore */ }
      throw err;
    }
  }

  recordRun({ runId, moduleFingerprint, expectedFingerprint, scenario = "", tool = "etw", toolVersion = "",
    level = "D0", tracePath = "", capturedAt = new Date().toISOString() }) {
    assertFingerprint(moduleFingerprint, expectedFingerprint);
    if (!runId) throw new Error("runId is required");
    this.db.prepare("INSERT INTO dynamic_runs VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(runId, moduleFingerprint, scenario, tool, toolVersion, level, tracePath, capturedAt);
    return { runId, moduleFingerprint };
  }

  recordObservations({ runId, moduleFingerprint, expectedFingerprint, moduleBase = null, moduleSize = 0, events = [], resolveSrcRva = null }) {
    assertFingerprint(moduleFingerprint, expectedFingerprint);
    const run = this.db.prepare("SELECT module_fingerprint AS fp, captured_at AS at FROM dynamic_runs WHERE run_id = ?").get(runId);
    if (!run) throw new Error(`Unknown runId: ${runId}`);
    assertFingerprint(moduleFingerprint, run.fp);
    const resolve = (addr, rva) => (moduleBase != null && addr != null
      ? normalizeRuntimeAddr(addr, moduleBase, moduleSize)
      : normalizeRuntimeAddr(rva, 0n, moduleSize));
    const batch = new Map();
    let dropped = 0;
    for (const e of events) {
      let src = resolve(e?.srcAddr, e?.srcRva);
      if (src !== null && typeof resolveSrcRva === "function") {
        const fnRva = resolveSrcRva(src);
        if (fnRva != null) src = normalizeRuntimeAddr(fnRva, 0n, moduleSize);
      }
      const dst = resolve(e?.dstAddr, e?.dstRva);
      const count = e?.count ?? 1;
      const kind = String(e?.kind ?? "call");
      if (src === null || dst === null || !Number.isSafeInteger(count) || count < 1) { dropped++; continue; }
      const key = JSON.stringify([src, dst, kind]);
      const row = batch.get(key) ?? { src, dst, kind, count: 0 };
      row.count = Math.min(row.count + count, Number.MAX_SAFE_INTEGER);
      batch.set(key, row);
    }
    const insert = this.db.prepare(`INSERT INTO observations
      (run_id, module_fingerprint, src_rva, dst_rva, kind, count, captured_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of batch.values()) insert.run(runId, moduleFingerprint, r.src, r.dst, r.kind, r.count, run.at);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return { inserted: batch.size, dropped };
  }

  listRuns(moduleFingerprint) {
    return this.db.prepare(`SELECT run_id AS runId, module_fingerprint AS moduleFingerprint, scenario, tool,
      tool_version AS toolVersion, level, trace_path AS tracePath, captured_at AS capturedAt
      FROM dynamic_runs WHERE module_fingerprint = ? ORDER BY captured_at, run_id`).all(moduleFingerprint);
  }

  listObservations(moduleFingerprint, { rva = null, direction = "both", limit = 500 } = {}) {
    const params = [moduleFingerprint];
    let filter = "";
    if (rva != null) {
      const value = normalizeRuntimeAddr(rva, 0n);
      if (value === null) return [];
      if (direction === "out") filter = "AND o.src_rva = ?";
      else if (direction === "in") filter = "AND o.dst_rva = ?";
      else if (direction === "both") filter = "AND (o.src_rva = ? OR o.dst_rva = ?)";
      else throw new Error(`Invalid direction: ${direction}`);
      params.push(...(direction === "both" ? [value, value] : [value]));
    }
    params.push(limit === -1 ? -1 : Math.max(1, Math.min(Math.trunc(limit) || 500, 10000)));
    return this.db.prepare(`SELECT o.src_rva AS srcRva, o.dst_rva AS dstRva, o.kind, SUM(o.count) AS count,
      COUNT(DISTINCT o.run_id) AS runCount, json_group_array(DISTINCT r.tool) AS tools
      FROM observations o JOIN dynamic_runs r ON r.run_id = o.run_id
      WHERE o.module_fingerprint = ? ${filter}
      GROUP BY o.src_rva, o.dst_rva, o.kind ORDER BY count DESC, srcRva, dstRva LIMIT ?`)
      .all(...params).map((row) => ({ ...row, tools: JSON.parse(row.tools) }));
  }

  edgeSummary(moduleFingerprint, staticEdges = []) {
    const hasDynamicRuns = this.listRuns(moduleFingerprint).length > 0;
    const keyOf = (src, dst) => `${normalizeRuntimeAddr(src, 0n)}:${normalizeRuntimeAddr(dst, 0n)}`;
    const observed = new Map();
    if (hasDynamicRuns) {
      const rows = this.db.prepare(`SELECT src_rva AS srcRva, dst_rva AS dstRva, kind, SUM(count) AS count
        FROM observations WHERE module_fingerprint = ?
        GROUP BY src_rva, dst_rva, kind ORDER BY count DESC, src_rva, dst_rva LIMIT 10000`).all(moduleFingerprint);
      for (const o of rows) {
        const key = keyOf(o.srcRva, o.dstRva);
        const hit = observed.get(key) ?? { srcRva: o.srcRva, dstRva: o.dstRva, kind: o.kind, observedCount: 0 };
        hit.observedCount += o.count;
        observed.set(key, hit);
      }
    }
    const annotate = (edge, staticExists, observedCount) =>
      ({ ...edge, observedCount, state: classifyEdgeState({ staticExists, observedCount, hasDynamicRuns }) });
    const seen = new Set();
    const edges = staticEdges.map((edge) => {
      const key = keyOf(edge.srcRva, edge.dstRva);
      seen.add(key);
      return annotate(edge, true, observed.get(key)?.observedCount ?? 0);
    });
    for (const [key, o] of observed) if (!seen.has(key)) edges.push(annotate(o, false, o.observedCount));
    const limitations = edges.some((e) => e.state === "not_exercised") ? [{
      code: "dynamic_not_exercised", severity: "info",
      message: "Dinamik gözlem yalnızca çalıştırılan senaryoyu kapsar; gözlenmeyen kenarlar yokluk kanıtı değildir.",
    }] : [];
    return { edges, hasDynamicRuns, limitations };
  }

  close() {
    this.db.close();
  }
}

/**
 * `observations.db` dosyasını güvenli açar; yalnızca gerçek SQLite bozulmasında
 * (veya `PRAGMA quick_check` hatasında) dosyayı `.corrupt.<ts>` adıyla kenara taşıyıp
 * temiz veritabanı oluşturur. Kilitli/yabancı dosyaya dokunmadan bellek yedeğine düşer.
 */
export function openDynamicStoreSafe(dbPath, { warn = (msg) => console.warn(msg), fallbackToMemory = true } = {}) {
  const fallback = (err) => {
    if (!fallbackToMemory) throw err;
    warn(`[observations] veritabanı açılamadı, geçici bellek deposu kullanılıyor: ${err?.message || err}`);
    return new DynamicObservationStore(":memory:");
  };
  try {
    return new DynamicObservationStore(dbPath);
  } catch (err) {
    const corrupt = isCorruptError(err) || /quick_check failed/i.test(String(err?.message || ""));
    if (!dbPath || dbPath === ":memory:" || !corrupt) return fallback(err);
    try {
      const stamp = Date.now();
      for (const suffix of ["", "-wal", "-shm"]) {
        const f = `${dbPath}${suffix}`;
        if (fs.existsSync(f)) fs.renameSync(f, `${dbPath}.corrupt.${stamp}${suffix}`);
      }
      warn(`[observations] bozuk veritabanı kenara taşındı ve yeniden oluşturuldu: ${err?.message || err}`);
      return new DynamicObservationStore(dbPath);
    } catch (recErr) {
      return fallback(recErr);
    }
  }
}
