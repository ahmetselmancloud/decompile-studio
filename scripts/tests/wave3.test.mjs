// scripts/tests/wave3.test.mjs — Wave 3 (Dynamic Store/Runner, Hermes, Flutter, CrashReport) testleri
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  EDGE_STATES,
  normalizeRuntimeAddr,
  classifyEdgeState,
  saveTraceArchive,
  loadTraceArchive,
  DynamicObservationStore,
  openDynamicStoreSafe,
} from "../../backend/dynamicStore.js";
import {
  MAX_D1_FUNCTIONS,
  D2_MIN_SECONDS,
  D2_MAX_SECONDS,
  isProtectedProcess,
  clampD2Duration,
  detectDynamicCapabilities,
  verifyReadOnlyScript,
  buildReadOnlyFridaScript,
  normalizeFridaEdges,
  buildObservationPlan,
} from "../../backend/dynamicRunner.js";
import {
  HERMES_MAGIC,
  PSEUDO_CODE_WARNING,
  parseHermesBytecode,
  detectHermesDec,
  decompileHermesOptional,
} from "../../backend/hermesProducer.js";
import {
  DART_SNAPSHOT_SYMBOLS,
  inspectFlutterSnapshot,
  detectBlutter,
  parseBlutterOutputDir,
  planBlutterRun,
} from "../../backend/flutterProducer.js";
import {
  sanitizeCrashText,
  sanitizeStackTrace,
  buildSafeCrashReport,
  writeSafeCrashReport,
} from "../../backend/crashReport.js";
import { checkCoverageGate } from "../../backend/evidenceGates.js";

const noTools = { probe: () => null };
const json = (v) => JSON.stringify(v, (_, x) => (typeof x === "bigint" ? x.toString() : x));
const tempDir = async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wave3-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
};

test("3A normalizeRuntimeAddr handles 64-bit ASLR and bounds", () => {
  const base = "0x7ff6a0000000";
  assert.equal(normalizeRuntimeAddr("0x7ff6a0001234", base, 0x100000), 0x1234);
  assert.equal(normalizeRuntimeAddr("0x7ff6a0100001", base, 0x100000), null);
  assert.equal(normalizeRuntimeAddr("0x7ff69fffffff", base, 0x100000), null);
});

test("3A store: rejects mismatched fingerprint, classifies 4 edge states and blocks negation gate", (t) => {
  assert.deepEqual([...EDGE_STATES], ["static_only", "dynamic_confirmed", "dynamic_only", "not_exercised"]);
  assert.equal(classifyEdgeState({ staticExists: true, observedCount: 1, hasDynamicRuns: true }), "dynamic_confirmed");
  const store = new DynamicObservationStore(":memory:");
  t.after(() => store.close());

  assert.throws(
    () => store.recordRun({ runId: "bad-1", moduleFingerprint: "fp-wrong", expectedFingerprint: "fp-a" }),
    /Parmak izi uyuşmuyor/,
  );

  store.recordRun({ runId: "run-1", moduleFingerprint: "fp-a", expectedFingerprint: "fp-a", scenario: "login", tool: "frida", level: "D1" });

  assert.throws(
    () => store.recordObservations({ runId: "run-1", moduleFingerprint: "fp-wrong", expectedFingerprint: "fp-a", events: [] }),
    /Parmak izi uyuşmuyor/,
  );

  const events = Array.from({ length: 20 }, (_, i) => ({
    srcAddr: "0x7ff6a0001000",
    dstAddr: i % 2 === 0 ? "0x7ff6a0002000" : "0x7ff6a0003000",
    kind: "virtual_call",
  }));
  const rec = store.recordObservations({
    runId: "run-1", moduleFingerprint: "fp-a", expectedFingerprint: "fp-a",
    moduleBase: "0x7ff6a0000000", moduleSize: 0x100000, events,
  });
  assert.equal(rec.inserted, 2);
  assert.equal(rec.dropped, 0);

  const staticEdges = [{ srcRva: 0x1000, dstRva: 0x2000 }, { srcRva: 0x1000, dstRva: 0x4000 }];
  const summary = store.edgeSummary("fp-a", staticEdges);
  const other = store.edgeSummary("fp-b", staticEdges);
  const states = new Set([...summary.edges, ...other.edges].map((e) => e.state));
  for (const s of EDGE_STATES) assert.ok(states.has(s), `missing state ${s}`);
  assert.ok(summary.limitations.some((l) => l.code === "dynamic_not_exercised"));

  const gate = checkCoverageGate({ text: "bu fonksiyon hiçbir yerde çağrılmıyor", limitations: summary.limitations });
  assert.equal(gate.blocked, true);
  assert.equal(gate.passed, false);
});

test("3A trace archive round-trips as gzip", async (t) => {
  const dir = await tempDir(t);
  const payload = { moduleFingerprint: "fp-a", events: [{ srcRva: 4096, dstRva: 8192 }] };
  const saved = saveTraceArchive(dir, "run/01", payload);
  const head = (await fs.readFile(saved.path)).subarray(0, 2);
  assert.deepEqual([...head], [0x1f, 0x8b]);
  assert.deepEqual(loadTraceArchive(saved.path), payload);
});

test("3B protected processes and 3-layer observation plans", () => {
  for (const p of ["vgc.exe", "EasyAntiCheat.exe", "lsass.exe"]) {
    assert.equal(isProtectedProcess(p), true, p);
    const plan = buildObservationPlan({ targetProcess: p, level: "D0", capabilities: detectDynamicCapabilities(noTools) });
    assert.equal(plan.blocked, true, p);
  }
  assert.equal(isProtectedProcess("myapp.exe"), false);

  const withD0 = detectDynamicCapabilities({ probe: (b) => (/^(logman|pktmon)\.exe$/i.test(b) ? `C:\\Windows\\System32\\${b}` : null) });
  const d0 = buildObservationPlan({ targetProcess: "myapp.exe", level: "D0", capabilities: withD0 });
  assert.equal(d0.ok, true);
  assert.equal(d0.commands.length, 2);

  const none = detectDynamicCapabilities(noTools);
  assert.equal(none.d1.available, false);
  assert.equal(none.d2.available, false);
  const d1 = buildObservationPlan({ targetProcess: "myapp.exe", level: "D1", rvas: [0x1000], capabilities: none });
  assert.equal(d1.available, false);
  assert.match(json(d1.limitations), /frida/i);

  const d2 = buildObservationPlan({ targetProcess: "myapp.exe", level: "D2", durationSec: 999, capabilities: none });
  assert.equal(d2.available, false);
  assert.match(json(d2.limitations), /ttd/i);
  assert.deepEqual([D2_MIN_SECONDS, D2_MAX_SECONDS], [10, 30]);
  assert.deepEqual([1, 20, 999].map(clampD2Duration), [10, 20, 30]);
});

test("3B Frida script caps at 50 functions and forbids memory writes", () => {
  assert.equal(MAX_D1_FUNCTIONS, 50);
  const rvas = Array.from({ length: 60 }, (_, i) => 0xa000 + i);
  const built = buildReadOnlyFridaScript({ moduleName: "myapp.exe", rvas });
  assert.equal(built.attachedCount, 50);
  assert.equal(built.capped, true);
  assert.equal(built.verification.ok, true);
  assert.equal(verifyReadOnlyScript(built.script).ok, true);
  for (const bad of ["Memory.writeU32(ptr(1), 2);", "Interceptor.replace(ptr(1), cb);", "p.writeUtf8String('x');"]) {
    assert.equal(verifyReadOnlyScript(bad).ok, false, bad);
  }
});

function makeHbc() {
  const storage = Buffer.from("mainhello_hermes");
  const b = Buffer.alloc(128 + 32 + 4 + 8 + storage.length + 20);
  b.writeBigUInt64LE(HERMES_MAGIC, 0);
  const u32 = (off, v) => b.writeUInt32LE(v >>> 0, off);
  u32(8, 95); u32(32, b.length); u32(40, 2); u32(44, 1); u32(52, 2); u32(60, storage.length);
  [0, 1].forEach((i) => u32(128 + i * 16 + 4, i << 15));
  u32(160, 2);
  u32(164, 4 << 24);
  u32(168, (4 << 1) | (12 << 24));
  storage.copy(b, 172);
  return b;
}

test("3C Hermes HBC native parser and optional hermes-dec", async () => {
  const hbc = makeHbc();
  const parsed = parseHermesBytecode(hbc);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.version, 95);
  assert.deepEqual(parsed.strings, ["main", "hello_hermes"]);
  assert.deepEqual(parsed.functions.map((f) => f.name), ["main", "hello_hermes"]);

  for (const bad of [Buffer.alloc(0), hbc.subarray(0, 16), hbc.subarray(0, 150), Buffer.alloc(256, 0xff)]) {
    const r = parseHermesBytecode(bad);
    assert.ok(r.limitations.length > 0);
  }
  assert.equal(detectHermesDec(noTools).available, false);
  const out = await decompileHermesOptional("dummy.hbc", noTools);
  assert.equal(out.available, false);
  assert.equal(out.pseudoCodeOnly, true);
  assert.equal(out.warning, PSEUDO_CODE_WARNING);
});

function makeElf() {
  const head = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(head);
  head.writeUInt16LE(3, 16);
  head.writeUInt16LE(0xb7, 18); // arm64
  return Buffer.concat([head, Buffer.from(`${DART_SNAPSHOT_SYMBOLS.join("\x00")}\x003.5.4 (stable)\x00`)]);
}

test("3C Flutter snapshot, Blutter plan and output parsing", async (t) => {
  const info = inspectFlutterSnapshot(makeElf());
  assert.equal(info.ok, true);
  assert.equal(info.isFlutterAot, true);
  assert.equal(info.arch, "arm64");
  assert.equal(info.dartVersion, "3.5.4");
  assert.equal(info.blutterEligible, true);

  assert.equal(detectBlutter(noTools).available, false);
  const dir = await tempDir(t);
  const libapp = path.join(dir, "libapp.so");
  await fs.writeFile(libapp, makeElf());
  const plan = planBlutterRun({ libappPath: libapp, outDir: path.join(dir, "out"), ...noTools });
  assert.equal(plan.available, false);
  assert.ok(plan.limitations.length > 0);

  await fs.mkdir(path.join(dir, "asm"));
  await fs.writeFile(path.join(dir, "pp.txt"), '[pp+0x10] String: "pool_marker"\n');
  await fs.writeFile(path.join(dir, "objs.txt"), "Obj!ObjMarker@1000 : {}\n");
  await fs.writeFile(path.join(dir, "asm", "main.dart"), "class AsmMarker {}\n");
  const parsed = parseBlutterOutputDir(dir);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.objectPool[0].value, "pool_marker");
  assert.equal(parsed.objects[0], "Obj!ObjMarker@1000 : {}");
  assert.deepEqual(parsed.asmFiles, ["main.dart"]);
});

test("3D opt-in crash report has zero target data leaks", async (t) => {
  const secrets = ["alice", "SecretTarget", "secret.exe", "sk-secret1234567890", "TARGET_STRING_XYZ", "PRIVATE_CTX"];
  const file = "C:\\Users\\alice\\SecretTarget\\secret.exe";
  const error = new Error(`failed ${file} key=sk-secret1234567890 TARGET_STRING_XYZ`);
  const report = buildSafeCrashReport({
    error,
    appVersion: "2.0.0",
    redactTerms: ["TARGET_STRING_XYZ"],
    context: { stage: "L2", functionCount: 120, notAllowed: "PRIVATE_CTX", apiKey: "sk-secret1234567890" },
  });
  const text = json(report);
  for (const s of secrets) assert.ok(!text.includes(s), `leaked ${s}`);
  assert.equal(report.context.stage, "L2");
  assert.equal(report.context.functionCount, 120);
  assert.equal(sanitizeCrashText(error.message, { redactTerms: ["TARGET_STRING_XYZ"] }).includes("alice"), false);
  assert.equal(typeof sanitizeStackTrace(error.stack), "string");

  const dir = await tempDir(t);
  const skipped = writeSafeCrashReport(dir, report, { optIn: false });
  assert.equal(skipped.written, false);
  assert.deepEqual(await fs.readdir(dir), []);

  const written = writeSafeCrashReport(dir, report, { optIn: true });
  assert.equal(written.written, true);
  const disk = await fs.readFile(written.path, "utf8");
  for (const s of secrets) assert.ok(!disk.includes(s), `leaked on disk: ${s}`);
});

test("P1-15: finalizePackagedIntegrity hashes rea-core.exe AFTER code signing", async (t) => {
  const { finalizePackagedIntegrity, sha256Of } = await import("../package-app.mjs");
  const dir = await tempDir(t);
  const appDir = path.join(dir, "app");
  await fs.mkdir(path.join(appDir, "resources", "app", "electron"), { recursive: true });
  const exePath = path.join(appDir, "Decompile Studio.exe");
  const coreSrc = path.join(dir, "rea-core-src.exe");
  await fs.writeFile(exePath, Buffer.from("MZ-APP-EXE"));
  await fs.writeFile(coreSrc, Buffer.from("MZ-CORE-EXE"));
  await fs.writeFile(path.join(appDir, "resources", "app", "package.json"), '{"version":"2.0.0"}');
  await fs.writeFile(path.join(appDir, "resources", "app", "electron", "main.js"), "// main");

  const { manifest, packagedCore, coreHash } = finalizePackagedIntegrity({
    appDir,
    exePath,
    coreSrcPath: coreSrc,
    appVersion: "2.0.0",
    signed: true,
    signFn: (bin) => {
      // Gerçek signtool gibi dosya sonuna imza baytları ekler
      const cur = fsSync.readFileSync(bin);
      fsSync.writeFileSync(bin, Buffer.concat([cur, Buffer.from("-AUTHENTICODE-SIG")]));
    },
  });

  const postSignHash = sha256Of(packagedCore);
  assert.equal(coreHash, postSignHash);
  assert.notEqual(coreHash, sha256Of(coreSrc));
  const shaFile = await fs.readFile(path.join(appDir, "resources", "bin", "rea-core.sha256"), "utf8");
  assert.equal(shaFile.trim(), `${postSignHash}  rea-core.exe`);
  const coreEntry = manifest.files.find((f) => f.name === "resources/bin/rea-core.exe");
  assert.equal(coreEntry.sha256, postSignHash);
  assert.equal(coreEntry.size, (await fs.stat(packagedCore)).size);
  assert.ok(manifest.files.some((f) => f.name === "resources/app/electron/main.js"));
});

test("P1-14: openDynamicStoreSafe closes handle, renames corrupt observations.db and recreates cleanly on Windows", async (t) => {
  const dir = await tempDir(t);
  const dbPath = path.join(dir, "observations.db");
  await fs.writeFile(dbPath, Buffer.from("THIS IS CORRUPT NOT SQLITE DATA\n"));
  const warnings = [];
  const store = openDynamicStoreSafe(dbPath, { warn: (m) => warnings.push(m) });
  try {
    store.recordRun({ runId: "r-ok", moduleFingerprint: "fp-1", level: "D0" });
    assert.equal(store.listRuns("fp-1").length, 1);
  } finally {
    store.close();
  }
  const files = await fs.readdir(dir);
  assert.ok(files.some((f) => f.startsWith("observations.db.corrupt.")), `expected .corrupt backup, got ${files}`);
  assert.equal(warnings.length, 1);
});

test("Faz B4: Frida returnAddress normalizes to function start, mid-file corrupt observations.db caught by quick_check, and crashReport redacts short strings/symbols/username", async (t) => {
  // P1-13: Frida returnAddress (0x1015) → içeren fonksiyon başlangıcı (0x1000)
  const finder = (rva) => (rva >= 0x1000 && rva < 0x1080 ? 0x1000 : null);
  const normalized = normalizeFridaEdges(
    [{ srcRva: 0x1015, dstRva: 0x2000, count: 2 }, { srcRva: 0x1040, dstRva: 0x2000, count: 3 }],
    finder,
  );
  assert.deepEqual(normalized, [{ srcRva: 0x1000, dstRva: 0x2000, count: 5 }]);

  const mem = new DynamicObservationStore(":memory:");
  mem.recordRun({ runId: "r-frida", moduleFingerprint: "fp-f", level: "D1", tool: "frida" });
  mem.recordObservations({
    runId: "r-frida", moduleFingerprint: "fp-f", expectedFingerprint: "fp-f",
    events: [{ srcRva: 0x1015, dstRva: 0x2000, count: 1 }],
    resolveSrcRva: finder,
  });
  const summary = mem.edgeSummary("fp-f", [{ srcRva: 0x1000, dstRva: 0x2000 }]);
  assert.equal(summary.edges[0].state, "dynamic_confirmed");
  assert.equal(summary.edges.length, 1);
  mem.close();

  // Faz A P2: ortası bozuk SQLite dosyası PRAGMA quick_check ile yakalanır
  const dir = await tempDir(t);
  const midCorrupt = path.join(dir, "mid.db");
  const init = new DynamicObservationStore(midCorrupt);
  init.recordRun({ runId: "r1", moduleFingerprint: "fp-1", level: "D0" });
  init.recordObservations({ runId: "r1", moduleFingerprint: "fp-1", events: [{ srcRva: 0x10, dstRva: 0x20, count: 1 }] });
  init.close();
  const raw = await fs.readFile(midCorrupt);
  if (raw.length > 4096) {
    raw.fill(0xff, 4096, Math.min(raw.length, 8192));
    await fs.writeFile(midCorrupt, raw);
    const warnings = [];
    const recovered = openDynamicStoreSafe(midCorrupt, { warn: (m) => warnings.push(m) });
    recovered.recordRun({ runId: "r2", moduleFingerprint: "fp-2", level: "D0" });
    assert.equal(recovered.listRuns("fp-2").length, 1);
    recovered.close();
    assert.ok((await fs.readdir(dir)).some((f) => f.startsWith("mid.db.corrupt.")));
  }

  // P2-1: kısa tırnaklı metin, sembol adı, mangled C++/macOS/Rust sembolleri ve kullanıcı adı maskelenir
  const user = os.userInfo().username;
  const cleaned = sanitizeCrashText(
    `fail in Foo::BarBaz _ZN7License5checkEv __ZN7License5checkEv _RNvNtC4core3fmt5write ?check@License@@YA_NXZ sub_140001234 "pin123" user=${user}`,
  );
  assert.equal(cleaned.includes("Foo::BarBaz"), false);
  assert.equal(cleaned.includes("_ZN7License5checkEv"), false);
  assert.equal(cleaned.includes("__ZN7License5checkEv"), false);
  assert.equal(cleaned.includes("_RNvNtC4core3fmt5write"), false);
  assert.equal(cleaned.includes("?check@License@@YA_NXZ"), false);
  assert.equal(cleaned.includes("sub_140001234"), false);
  assert.equal(cleaned.includes("pin123"), false);
  if (user.length >= 3) assert.equal(cleaned.includes(user), false);

  // Bonus P2: yabancı SQLite DB'ye (aynı adlı ama farklı sütunlu dynamic_runs olsa bile) tek bayt dokunulmaz ve bellek yedeğine düşer
  const { DatabaseSync } = await import("node:sqlite");
  for (const [name, ddl] of [
    ["foreign-obs.db", "CREATE TABLE unrelated(id INTEGER PRIMARY KEY); INSERT INTO unrelated VALUES (42);"],
    ["foreign-same-name.db", "CREATE TABLE dynamic_runs(id INTEGER PRIMARY KEY, label TEXT); INSERT INTO dynamic_runs VALUES (1, 'x');"],
  ]) {
    const foreignPath = path.join(dir, name);
    const fdb = new DatabaseSync(foreignPath);
    fdb.exec(ddl);
    fdb.close();
    const beforeBytes = await fs.readFile(foreignPath);
    const fStore = openDynamicStoreSafe(foreignPath, { warn: () => {} });
    fStore.recordRun({ runId: "r-mem", moduleFingerprint: "fp-mem", level: "D0" });
    assert.equal(fStore.listRuns("fp-mem").length, 1);
    fStore.close();
    const afterBytes = await fs.readFile(foreignPath);
    assert.deepEqual(afterBytes, beforeBytes, `${name} must not be modified`);
  }

  // Bonus P2: Dart 3.13.7 Flutter sembolleri (_kDartSnapshotData / _kDartSnapshotText)
  const head313 = Buffer.alloc(64);
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(head313);
  head313.writeUInt16LE(3, 16);
  head313.writeUInt16LE(0xb7, 18);
  const dart313 = Buffer.concat([head313, Buffer.from("_kDartSnapshotData\x00_kDartSnapshotText\x003.13.7 (stable)\x00")]);
  const info313 = inspectFlutterSnapshot(dart313);
  assert.equal(info313.isFlutterAot, true);
  assert.equal(info313.dartVersion, "3.13.7");
});
