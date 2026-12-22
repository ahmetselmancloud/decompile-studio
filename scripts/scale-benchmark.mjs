#!/usr/bin/env node
// scripts/scale-benchmark.mjs — Faz 1 büyük ölçek benchmark'ı (ör. 365 MB msedge.dll).
import { existsSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { inspectPeBinary, searchBinaryStrings } from "../backend/peInspector.js";
import { BinaryIndexStore } from "../backend/binaryIndexStore.js";
import { spawnGuardedProcess, computeDynamicHeapGb } from "../backend/workerGuard.js";

const MB = 1024 * 1024;
const round = (n) => Math.round(n * 100) / 100;
let peakRss = 0;
const sampleRss = () => {
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
};

function findTarget() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  const root = "C:\\Program Files (x86)\\Microsoft\\EdgeWebView\\Application";
  if (process.platform === "win32" && existsSync(root)) {
    const versions = readdirSync(root).sort((a, b) =>
      b.localeCompare(a, undefined, { numeric: true }),
    );
    const hit = versions.map((v) => path.join(root, v, "msedge.dll")).find((p) => existsSync(p));
    if (hit) return hit;
  }
  return process.execPath;
}

async function timed(fn) {
  const start = performance.now();
  const value = await fn();
  sampleRss();
  return { value, ms: round(performance.now() - start) };
}

async function percentiles(fn, count = 20) {
  const times = [];
  for (let i = 0; i < count; i++) times.push((await timed(() => fn(i))).ms);
  times.sort((a, b) => a - b);
  const at = (p) => times[Math.min(count - 1, Math.max(0, Math.ceil(p * count) - 1))];
  return { p50: at(0.5), p95: at(0.95) };
}

const targetPath = findTarget();
const dbPath = path.join(os.tmpdir(), `rea-bench-${process.pid}.db`);
const dbFiles = ["", "-wal", "-shm"].map((suffix) => dbPath + suffix);
const sampler = setInterval(sampleRss, 50);
let store;

try {
  const info = statSync(targetPath);
  const { value: pe, ms: peMs } = await timed(() => inspectPeBinary(targetPath));
  if (!pe.ok) throw new Error(`PE parse failed: ${pe.reason}`);

  const functions = pe.functions ?? [];
  const exports = pe.exports ?? [];
  const links = [
    ...(pe.imports ?? []).map((im) => ({
      direction: "import",
      targetModule: im.dll,
      symbolName: im.name,
      ordinal: im.ordinal,
      kind: "import",
    })),
    ...(pe.delayImports ?? []).map((im) => ({
      direction: "import",
      targetModule: im.dll,
      symbolName: im.name,
      ordinal: im.ordinal,
      kind: "delay_import",
    })),
    ...exports.map((ex) => ({
      direction: "export",
      targetModule: null,
      symbolName: ex.name,
      ordinal: ex.ordinal,
      rva: ex.rvaNum || 0,
      kind: ex.forwarder ? "forwarder" : "export",
    })),
  ];

  store = new BinaryIndexStore({ dbPath });
  const moduleInput = {
    path: targetPath,
    displayName: path.basename(targetPath),
    arch: pe.arch,
    is64: pe.is64,
    imageBase: pe.imageBaseHex,
    fileSize: pe.fileSize,
    mtimeMs: pe.mtimeMs,
    quickFingerprint: pe.quickFingerprint,
    packedLikely: pe.packedLikely,
    pdataCoverage: pe.pdataStats?.coverageRatio ?? 0,
    limitations: pe.limitations ?? [],
  };

  let moduleId;
  const cold = await timed(() => {
    const mod = store.upsertModule(moduleInput);
    moduleId = mod.id;
    store.replaceFunctionsBatch(moduleId, functions);
    store.replaceLinksBatch(moduleId, links);
    store.replaceStringsBatch(moduleId, pe.strings ?? []);
  });

  const dbMb = round(
    dbFiles.slice(0, 2).reduce((sum, f) => sum + (existsSync(f) ? statSync(f).size : 0), 0) / MB,
  );
  const warm = await timed(() => store.upsertModule(moduleInput));

  const searchTerm = exports.find((e) => e.name && e.name.length >= 4)?.name || "main";
  const page = await percentiles(() => store.queryExplorerItems({ moduleId, offset: 0, limit: 50 }));
  const search = await percentiles(() =>
    store.queryExplorerItems({ moduleId, query: searchTerm, limit: 20 }),
  );
  const rva = await percentiles((i) => {
    const fn = functions[Math.floor((i * functions.length) / 20)];
    const q = fn ? fn.rvaHex : "0x1000";
    return store.queryExplorerItems({ moduleId, query: q, limit: 1 });
  });
  const strings = await timed(() =>
    searchBinaryStrings(targetPath, "http", { limit: 20, maxBytes: 16 * MB }),
  );

  const normal = await spawnGuardedProcess(process.execPath, ["-e", "process.exit(0)"], {
    memoryLimitMb: 512,
    timeoutMs: 10_000,
    useJobObject: true,
  });

  const controller = new AbortController();
  let abortedAt;
  const timer = setTimeout(() => {
    abortedAt = performance.now();
    controller.abort();
  }, 350);
  const abortRes = await spawnGuardedProcess(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {
    memoryLimitMb: 512,
    timeoutMs: 15_000,
    signal: controller.signal,
    useJobObject: true,
  });
  clearTimeout(timer);
  const abortKillMs = abortedAt === undefined ? null : round(performance.now() - abortedAt);
  sampleRss();

  const results = {
    targetPath,
    fileSizeMb: round((pe.fileSize ?? info.size) / MB),
    peMs,
    pdataStats: pe.pdataStats,
    imports: pe.imports?.length ?? 0,
    delayImports: pe.delayImports?.length ?? 0,
    exports: exports.length,
    limitations: (pe.limitations ?? []).map((l) => l.code),
    coldIndexMs: cold.ms,
    dbMb,
    warmMs: warm.ms,
    warmReused: Boolean(warm.value?.reused),
    pageP50Ms: page.p50,
    pageP95Ms: page.p95,
    searchTerm,
    searchP50Ms: search.p50,
    searchP95Ms: search.p95,
    rvaP50Ms: rva.p50,
    streamStringMs: strings.ms,
    guardMode: normal.guardMode,
    abortKillMs,
    aborted: abortRes.aborted,
    dynamicHeapGb: computeDynamicHeapGb(pe.fileSize ?? info.size),
    peakRssMb: round(peakRss / MB),
  };

  const gates = {
    "peMs <= 3000": peMs <= 3000,
    "pageP95Ms <= 10": page.p95 <= 10,
    "searchP95Ms <= 10": search.p95 <= 10,
    "abortKillMs <= 2000": abortKillMs !== null && abortKillMs <= 2000 && abortRes.aborted,
    "warmReused === true": results.warmReused === true,
  };

  console.log(JSON.stringify({ results, gates }, null, 2));
  if (!Object.values(gates).every(Boolean)) process.exitCode = 1;
} finally {
  clearInterval(sampler);
  try {
    store?.close?.();
  } finally {
    for (const file of dbFiles) rmSync(file, { force: true });
  }
}
