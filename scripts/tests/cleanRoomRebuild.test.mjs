// scripts/tests/cleanRoomRebuild.test.mjs — Wave 2 Spec IR, Conformance Runner ve Taint-Bariyerli Clean Room Rebuild testleri
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { buildRebuildCliArgs } from "../../backend/rebuildEngine.js";
import {
  SPEC_IR_SCHEMA_VERSION,
  LEGAL_SEPARATION_NOTICE,
  buildSpecIr,
  mapObligationsToSpecs,
  validateSpecIr,
  renderSpecMarkdown,
  writeSpecBundle,
} from "../../backend/specIr.js";
import {
  normalizeOracleOutput,
  stableHash,
  executeAdapter,
  recordGoldenVector,
  saveGoldenSuite,
  loadGoldenSuite,
  generateConformanceTests,
  evaluateExpectation,
  classifyMismatch,
  runConformanceSuite,
} from "../../backend/conformanceRunner.js";
import {
  isInsideRoot,
  buildSanitizedEnv,
  auditCleanRoomInputs,
  extractSpecGaps,
  verifyTaintBarrier,
  runCleanRoomRebuild,
} from "../../backend/cleanRoomBuilder.js";

const temp = async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), "ds-w2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const sampleEvidence = [
  { id: "E-1", kind: "observation", title: "Addition observed" },
  { id: "E-2", kind: "code", title: "Decompiled snippet" },
];
const sampleObligations = [
  { id: "OB-1", title: "Adds integers", behavior: "Returns a + b", evidenceIds: ["E-1"] },
  { id: "OB-2", title: "Rounds totals", behavior: "Rounds half up", evidenceIds: ["E-2"] },
];
const makeIr = () =>
  buildSpecIr({
    projectName: "PilotCalc",
    analysisMode: "clean-room",
    targetStack: "nodejs",
    obligations: sampleObligations,
    evidenceList: sampleEvidence,
    generatedAt: "2026-12-28T00:00:00.000Z",
  });

test("Spec IR filters code evidence in clean-room mode and validates", () => {
  const ir = makeIr();
  assert.equal(ir.schemaVersion, SPEC_IR_SCHEMA_VERSION);
  assert.equal(ir.specs.length, 2);
  assert.equal(mapObligationsToSpecs(sampleObligations).length, 2);
  assert.deepEqual(ir.specs[0].evidenceIds, ["E-1"]);
  assert.deepEqual(ir.specs[1].evidenceIds, []);
  assert.equal(ir.specs[1].openQuestion, true);
  assert.equal(ir.openQuestions.length, 1);

  const result = validateSpecIr(ir);
  assert.equal(result.ok, true);
  assert.equal(result.stats.unlinked, 0);
  assert.equal(result.stats.evidenceBacked, 1);
  assert.equal(result.stats.openQuestions, 1);
});

test("Spec IR rejects unlinked specs and clean-room taint markers", () => {
  const unlinked = structuredClone(makeIr());
  Object.assign(unlinked.specs[0], { evidenceIds: [], openQuestion: false });
  assert.equal(validateSpecIr(unlinked).ok, false);

  for (const taint of ["FUN_00401000", String.raw`C:\secret\app.exe`, "__cdecl"]) {
    const ir = structuredClone(makeIr());
    ir.specs[0].title = `Behavior of ${taint}`;
    assert.equal(validateSpecIr(ir).ok, false, taint);
  }
});

test("Spec bundle writes deterministic spec-ir.json + SPEC.md with legal notice", async (t) => {
  const dir = await temp(t);
  const ir = makeIr();
  const read = () => Promise.all(["spec-ir.json", "SPEC.md"].map((f) => readFile(path.join(dir, f), "utf8")));
  writeSpecBundle(dir, ir);
  const first = await read();
  writeSpecBundle(dir, ir);
  assert.deepEqual(await read(), first);
  assert.ok(first[1].includes(LEGAL_SEPARATION_NOTICE));
  assert.ok(renderSpecMarkdown(ir).includes(LEGAL_SEPARATION_NOTICE));
});

test("normalizeOracleOutput yields stable hashes across nondeterministic values", () => {
  const norm = (time, uuid, address, requestId) =>
    normalizeOracleOutput(
      { time, uuid, address, requestId, value: 7 },
      { normalizeFields: ["requestId"], enableRules: ["hex-pointer"] },
    );
  const a = norm("2024-01-01T00:00:00Z", "11111111-1111-4111-8111-111111111111", "0x00007ff6a1b20000", "r1");
  const b = norm("2025-06-02T12:30:00Z", "22222222-2222-4222-9222-222222222222", "0x00007ff7c3d40000", "r2");
  assert.equal(stableHash(a), stableHash(b));
});

const pilots = [
  ["SPEC-001", "add", [2, 3], 5],
  ["SPEC-002", "sub", [9, 4], 5],
  ["SPEC-003", "mul", [3, 4], 12],
  ["SPEC-004", "div", [8, 2], 4],
  ["SPEC-005", "mod", [9, 4], 1],
  ["SPEC-006", "hex", [255], "ff"],
  ["SPEC-007", "b64", ["hi"], "aGk="],
  ["SPEC-008", "rev", ["abc"], "cba"],
  ["SPEC-009", "upper", ["ab"], "AB"],
  ["SPEC-010", "len", ["four"], 4],
];
const ops = {
  add: (a, b) => a + b, sub: (a, b) => a - b, mul: (a, b) => a * b, div: (a, b) => a / b, mod: (a, b) => a % b,
  hex: (n) => n.toString(16), b64: (s) => Buffer.from(s).toString("base64"),
  rev: (s) => [...s].reverse().join(""), upper: (s) => s.toUpperCase(), len: (s) => s.length,
};
const oracle = async ({ input }) => ({ json: { value: ops[input.op](...input.args) } });
const pilotIr = {
  schemaVersion: SPEC_IR_SCHEMA_VERSION,
  projectName: "PilotCodec",
  analysisMode: "clean-room",
  targetStack: "nodejs",
  specs: pilots.map(([id, op]) => ({
    id,
    title: `${op} behavior`,
    observableBehavior: `Computes ${op}`,
    evidenceIds: [`E-${id}`],
    openQuestion: false,
  })),
};
const recordAll = () =>
  Promise.all(pilots.map(([specId, op, args]) => recordGoldenVector({ specId, name: op, input: { op, args }, executor: oracle })));

test("golden suite passes 10/10 and catches 10/10 broken behaviors", async (t) => {
  const dir = await temp(t);
  const recorded = await recordAll();
  saveGoldenSuite(dir, recorded);
  const loaded = loadGoldenSuite(dir);
  assert.equal(loaded.length, 10);
  assert.deepEqual(loaded.map((v) => v.expected.json.value), pilots.map((p) => p[3]));

  const generated = generateConformanceTests(pilotIr, loaded);
  assert.equal(generated.coverage.coverageRatio, 1);

  const good = await runConformanceSuite({ specIr: pilotIr, goldenVectors: loaded, candidateExecutor: oracle });
  assert.equal(good.ok, true);
  assert.equal(good.summary.passed, 10);
  assert.equal(good.summary.passRate, 1);

  const bad = await runConformanceSuite({
    specIr: pilotIr,
    goldenVectors: loaded,
    candidateExecutor: async (req) => ({ json: { value: `broken:${(await oracle(req)).json.value}` } }),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.summary.failed, 10);
  assert.equal(bad.mismatches.impl_bug, 10);
});

test("tolerance, oracle variance and coverage gaps are classified accurately", async () => {
  assert.equal(evaluateExpectation({ value: 1 }, { value: 1.005 }, { numericAbs: 0.01 }).status, "within_tolerance");
  assert.equal(classifyMismatch({ status: "failed", oracleVariance: true }), "oracle_noise");

  const partial = (await recordAll()).slice(1);
  const matrix = await runConformanceSuite({ specIr: pilotIr, goldenVectors: partial, candidateExecutor: oracle });
  const gap = matrix.results.find((r) => r.specId === "SPEC-001");
  assert.equal(gap.status, "unobserved");
  assert.equal(gap.mismatchKind, "spec_gap");
  assert.equal(matrix.ok, false);
});

test("executeAdapter HTTP blocks non-loopback hosts", async () => {
  await assert.rejects(
    () => executeAdapter({ adapter: "http", url: "https://example.com/api" }),
    /loopback/i,
  );
});

test("clean-room taint barrier rejects overlap and tainted inputs before launch", async (t) => {
  const root = await temp(t);
  const forbidden = path.join(root, "target");
  assert.equal(isInsideRoot(path.join(forbidden, "a"), forbidden), true);
  assert.equal(isInsideRoot(`${forbidden}-sibling`, forbidden), false);

  let launches = 0;
  const builderRunner = async () => { launches += 1; return { log: [] }; };
  const base = { specIr: makeIr(), forbiddenRoots: [forbidden], builderRunner };

  await assert.rejects(() => runCleanRoomRebuild({ ...base, buildDir: path.join(forbidden, "build") }));
  for (const taint of [path.join(forbidden, "app.exe"), "cache.db"]) {
    const specIr = structuredClone(base.specIr);
    specIr.specs[0].title = `Read ${taint}`;
    await assert.rejects(() => runCleanRoomRebuild({ ...base, specIr, buildDir: path.join(root, "build") }));
  }
  assert.equal(launches, 0);
});

test("runCleanRoomRebuild enforces zero target access, extracts SPEC_GAP and builds conformance matrix", async (t) => {
  const root = await temp(t);
  const forbidden = path.join(root, "target");
  const buildDir = path.join(root, "clean");
  await mkdir(forbidden, { recursive: true });
  const secret = path.join(forbidden, "secret.txt");
  await writeFile(secret, "TOP SECRET");

  const sanitized = buildSanitizedEnv({ PATH: process.env.PATH, ANTHROPIC_API_KEY: "sk-test", GHIDRA_DIR: forbidden }, buildDir);
  assert.equal(sanitized.ANTHROPIC_API_KEY, undefined);
  assert.equal(sanitized.GHIDRA_DIR, undefined);
  assert.equal(sanitized.CLEAN_ROOM_MODE, "1");
  assert.deepEqual(extractSpecGaps(["ok", "no gaps"]), []);
  assert.equal(auditCleanRoomInputs({ specIr: pilotIr, forbiddenRoots: [forbidden] }).clean, true);
  assert.equal(verifyTaintBarrier({ buildDir, forbiddenRoots: [forbidden] }).clean, true);

  const result = await runCleanRoomRebuild({
    specIr: pilotIr,
    goldenVectors: await recordAll(),
    buildDir,
    forbiddenRoots: [forbidden],
    candidateExecutor: oracle,
    builderRunner: async ({ env, readAllowedPath }) => {
      assert.equal(env.ANTHROPIC_API_KEY, undefined);
      assert.throws(() => readAllowedPath(secret), /Taint bariyeri/);
      return { log: ["building", "SPEC_GAP: [SPEC-004] division by zero unspecified", "done"] };
    },
  });

  assert.equal(result.ok, true);
  assert.equal(result.audit.blockedAttempts, 1);
  assert.equal(result.audit.targetAccessCount, 0);
  assert.equal(result.audit.clean, true);
  assert.equal(result.specGaps.length, 1);
  assert.equal(result.specGaps[0].specId, "SPEC-004");
  assert.equal(result.matrix.ok, true);
  assert.equal(result.matrix.summary.passed, 10);

  const saved = JSON.parse(await readFile(result.auditPath, "utf8"));
  assert.equal(saved.targetAccessCount, 0);
  assert.equal(saved.accessMeasurement, "instrumented_runner");
  assert.equal(saved.blockedAttempts, 1);
});

test("P0-1 & P0-2: real CLI path sanitizes process.env, reports unmeasured_cli and allows retry after aborted build", async (t) => {
  const root = await temp(t);
  const outputDir = path.join(root, "out");
  const buildDir = path.join(outputDir, "build");
  const scriptPath = path.join(root, "fake-cli.mjs");
  const markerPath = path.join(root, "first-run.flag");
  await mkdir(outputDir, { recursive: true });
  // Spec adımı outputDir'e dosyaları önceden yazar; buildDir ayrı alt klasördedir.
  await writeFile(path.join(outputDir, "SPEC.md"), "# spec\n");
  await writeFile(path.join(outputDir, "spec-ir.json"), JSON.stringify(makeIr()));

  await writeFile(
    scriptPath,
    [
      'import fs from "node:fs";',
      `const marker = ${JSON.stringify(markerPath)};`,
      'if (!fs.existsSync(marker)) { fs.writeFileSync(marker, "aborted"); process.exit(1); }',
      'console.log("LEAK=" + (process.env.ANTHROPIC_API_KEY || "NONE"));',
      'console.log("CR=" + (process.env.CLEAN_ROOM_MODE || "NO"));',
    ].join("\n"),
  );

  const prevKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = "sk-ant-secret-must-not-leak";
  try {
    // 1. deneme yarıda kesilir (.cleanroom oluşur ama cleanroom-audit.json henüz yoktur)
    await assert.rejects(() =>
      runCleanRoomRebuild({
        buildDir,
        specIr: makeIr(),
        settings: { _testRebuildScript: scriptPath },
      }),
    );
    // 2. deneme aynı buildDir içinde kilitlenmeden tamamlanmalıdır
    const result = await runCleanRoomRebuild({
      buildDir,
      specIr: makeIr(),
      settings: { _testRebuildScript: scriptPath },
    });
    assert.equal(result.ok, true);
    assert.equal(result.audit.accessMeasurement, "unmeasured_cli");
    assert.equal(result.audit.targetAccessCount, null);
    assert.ok(result.logs.some((l) => l.includes("LEAK=NONE")), "sensitive env must not leak to CLI");
    assert.ok(result.logs.some((l) => l.includes("CR=1")), "CLEAN_ROOM_MODE must be passed to CLI");
    const saved = JSON.parse(await readFile(result.auditPath, "utf8"));
    assert.equal(saved.accessMeasurement, "unmeasured_cli");
    assert.equal(saved.targetAccessCount, null);
  } finally {
    if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = prevKey;
  }
});

test("Faz B3: hex-pointer is opt-in (wrong CRC fails), crashing candidate is impl_bug, and filtered code claim body is redacted from Spec IR", async () => {
  // P1-8: hex-pointer varsayılan kapalı → yanlış CRC artık yakalanır
  const crcVec = await recordGoldenVector({
    specId: "SPEC-001", name: "crc32", input: "abc",
    executor: async () => "crc=0xDEADBEEF",
  });
  const badSuite = await runConformanceSuite({
    specIr: makeIr(),
    goldenVectors: [crcVec],
    candidateExecutor: async () => "crc=0x12345678",
  });
  assert.equal(badSuite.ok, false);
  assert.equal(badSuite.results[0].status, "failed");
  assert.equal(badSuite.results[0].mismatchKind, "impl_bug");

  // Opt-in enableRules: ["hex-pointer"] ile açıkça izin verilirse normalize eder
  const ptrVec = await recordGoldenVector({
    specId: "SPEC-001", name: "ptr", input: "p",
    normalize: { enableRules: ["hex-pointer"] },
    executor: async () => "ptr=0x7FF612340000",
  });
  const ptrSuite = await runConformanceSuite({
    specIr: { ...makeIr(), specs: [makeIr().specs[0]] },
    goldenVectors: [ptrVec],
    candidateExecutor: async () => "ptr=0x7FF699990000",
  });
  assert.equal(ptrSuite.ok, true);
  assert.equal(ptrSuite.results[0].status, "passed");

  // P1-9: Çöken aday (!ran) oracle_noise değil impl_bug
  assert.equal(classifyMismatch({ status: "failed", ran: false, oracleVariance: false }), "impl_bug");

  // P1-10 + P1-C: Hem yalnız kod kanıtlı hem de karışık (kod + web) kanıtlı iddianın gövdesi temizlenir
  const secretBody = "for (i = 0; i < 16; i++) key[i] ^= table[(i * 7 + 3) & 0xff];";
  const ir = buildSpecIr({
    projectName: "RedactTest",
    analysisMode: "clean-room",
    evidenceList: [
      { id: "ev-code", kind: "code", source_tool: "ghidra" },
      { id: "ev-web", kind: "web", source_tool: "browser" },
    ],
    claims: [
      { id: "c1", title: secretBody, observableBehavior: secretBody, evidenceIds: ["ev-code"], verified: true },
      { id: "c2", title: `Mixed ${secretBody}`, observableBehavior: secretBody, evidenceIds: ["ev-code", "ev-web"], verified: true },
    ],
  });
  const md = renderSpecMarkdown(ir);
  assert.equal(md.includes("table["), false, "decompiled code body must be redacted even on mixed evidence");
  assert.equal(ir.specs[0].openQuestion, true);
  assert.equal(ir.specs[1].openQuestion, true);
  assert.equal(validateSpecIr(ir).ok, true);

  // P1-E: rebuildEngine CLI model ve Windows shell boş argüman koruması
  assert.deepEqual(
    buildRebuildCliArgs("opencode", "opencode/deepseek-v4.1-flash-free", false),
    ["run", "--model", "opencode/deepseek-v4.1-flash-free"],
  );
  assert.deepEqual(buildRebuildCliArgs("gemini", "", true), ["-p", '""']);
  assert.deepEqual(buildRebuildCliArgs("gemini", "gemini-2.5-pro", true), ["-p", '""', "--model", "gemini-2.5-pro"]);

  // Faz A P2: buildSanitizedEnv varsayılan olarak gizli anahtarları engeller, yalnız allowKeys ile izin verir
  const strict = buildSanitizedEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "sk-1" }, "/tmp/cr");
  assert.equal(strict.ANTHROPIC_API_KEY, undefined);
  const opted = buildSanitizedEnv({ PATH: "/bin", ANTHROPIC_API_KEY: "sk-1" }, "/tmp/cr", { allowKeys: ["ANTHROPIC_API_KEY"] });
  assert.equal(opted.ANTHROPIC_API_KEY, "sk-1");
});
