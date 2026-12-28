#!/usr/bin/env node
// scripts/scale-benchmark.mjs — rea-core.exe ölçümü: guard ek süresi, açılış, L2 indeksi, bellek, ana iş parçacığı blokajı.
// Süre ve rea-core belleği eşikleri 365 MB'lık msedge.dll ölçümüne göredir (docs/roadmap/v2.0-plan.md, 3D).
// Kullanım: node scripts/scale-benchmark.mjs [pe-yolu]
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { BinaryIndexStore } from "../backend/binaryIndexStore.js";
import { inspectPe } from "../backend/reaCoreBridge.js";
import { TargetSession } from "../backend/targetResolver.js";
import { spawnGuardedProcess } from "../backend/workerGuard.js";

const MB = 1024 * 1024;
const round = (n) => Math.round(n * 10) / 10;

function findTarget() {
  if (process.argv[2]) return path.resolve(process.argv[2]);
  for (const root of ["EdgeCore", "EdgeWebView\\Application"].map((d) => `C:\\Program Files (x86)\\Microsoft\\${d}`)) {
    if (!existsSync(root)) continue;
    const hit = readdirSync(root)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((v) => path.join(root, v, "msedge.dll"))
      .find((p) => existsSync(p));
    if (hit) return hit;
  }
  return process.execPath;
}

async function sampleMs(fn, count) {
  const times = [];
  for (let i = 0; i < count; i++) {
    const start = performance.now();
    await fn();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);
  return { median: round(times[Math.floor(count / 2)]), p95: round(times[Math.ceil(count * 0.95) - 1]) };
}

const CMD = ["cmd.exe", ["/d", "/c", "exit 0"]];
const direct = () => new Promise((resolve) => spawn(...CMD, { windowsHide: true, stdio: "ignore" }).on("close", resolve));
const guarded = () => spawnGuardedProcess(...CMD, { memoryLimitMb: 512, timeoutMs: 10_000, useJobObject: true });

const targetPath = findTarget();
const dir = mkdtempSync(path.join(os.tmpdir(), "rea-bench-"));
const store = new BinaryIndexStore({ dbPath: path.join(dir, "index.db") });
const noRea = { callTool: async () => { throw new Error("benchmark: REA kapalı"); } };
const session = new TargetSession(noRea, () => {}, { binaryIndexStore: store });
const loop = monitorEventLoopDelay({ resolution: 1 });

try {
  await guarded(); // ilk çalıştırmadaki disk/AV maliyeti ölçüme girmesin
  const base = await sampleMs(direct, 20);
  const guard = await sampleMs(guarded, 20);
  const inspect = await sampleMs(() => inspectPe(targetPath), 3);

  loop.enable();
  const start = performance.now();
  const target = await session.openLocalTarget({}, targetPath);
  const openMs = round(performance.now() - start);
  const openBlockMs = round(loop.max / 1e6);
  loop.reset();
  const done = await session.l2Done;
  const totalMs = round(performance.now() - start);
  const l2BlockMs = round(loop.max / 1e6);
  loop.disable();
  if (!done?.ok) throw new Error(`L2 başarısız: ${JSON.stringify(done)}`);

  const moduleId = target.indexModuleId;
  const page = await sampleMs(() => store.queryExplorerItems({ moduleId, offset: 0, limit: 50 }), 20);
  const results = {
    targetPath,
    fileSizeMb: round(statSync(targetPath).size / MB),
    guardOverheadMedianMs: round(guard.median - base.median),
    guard,
    direct: base,
    inspectPeMedianMs: inspect.median,
    openMs,
    openPlusL2Ms: totalMs,
    l2Ms: round(totalMs - openMs),
    optimizeMs: done.optimizeMs,
    mainThreadMaxBlockMs: { open: openBlockMs, l2: l2BlockMs },
    functions: done.functionCount,
    fragments: done.fragmentCount,
    strings: done.stringCount,
    edges: done.edgeCount,
    edgesByKind: done.edgesByKind,
    coverage: target.coverage.summaryText,
    pageP95Ms: page.p95,
    dbMb: round(statSync(path.join(dir, "index.db")).size / MB),
    nodeRssMb: round(process.memoryUsage().rss / MB),
    reaCorePeakRssMb: round(done.peakRssBytes / MB), // belleğe eşlenen girdi dosyası dahil
    reaCorePeakCommitMb: round(done.peakMemoryBytes / MB), // guard sınırının saydığı, eşlenen dosya hariç
  };
  const gates = {
    "guardOverheadMedianMs <= 50": results.guardOverheadMedianMs <= 50,
    "açılış <= 8 sn": openMs <= 8000,
    "açılış blokajı <= 100 ms": openBlockMs <= 100,
    "L2 <= 60 sn": results.l2Ms <= 60_000,
    "edges > 0": results.edges > 0,
    "l2 blokajı <= 100 ms": l2BlockMs <= 100,
    "nodeRssMb <= 2048": results.nodeRssMb <= 2048,
    "reaCorePeakRssMb <= 1280": results.reaCorePeakRssMb <= 1280,
  };
  console.log(JSON.stringify({ results, gates }, null, 2));
  if (!Object.values(gates).every(Boolean)) process.exitCode = 1;
} finally {
  await session.closeCurrent({});
  store.close();
  rmSync(dir, { recursive: true, force: true });
}
