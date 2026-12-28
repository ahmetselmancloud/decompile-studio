// backend/conformanceRunner.js
// Decompile Studio v2.0 Wave 2B: sandbox oracle, normalization, golden vectors, conformance runner.
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const SUITE_FILE = "golden-vectors.json";
const MAX_OUTPUT_BYTES = 10 * 1024 * 1024;
const MAX_DIFFS = 100;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost"]);

export const DEFAULT_NORMALIZE_RULES = [
  { name: "windows-temp-path", pattern: /\b[A-Za-z]:(?:\\+|\/)(?:[^\\/:*?"<>|\r\n]+(?:\\+|\/))*?(?:Temp|tmp)(?![\w.-])(?:(?:\\+|\/)[^\\/:*?"<>|\s,;()']+)*/gi, replacement: "<TMP_PATH>" },
  { name: "posix-temp-path", pattern: /(?<![\w.~/-])(?:(?:\/private)?\/var\/folders\/[^\s"'<>]+?\/T|(?:\/private)?(?:\/var)?\/tmp)\/[^\s"'<>|:,;()]*/g, replacement: "<TMP_PATH>" },
  { name: "iso8601", pattern: /\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?/g, replacement: "<TIMESTAMP>" },
  { name: "uuid", pattern: /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, replacement: "<UUID>" },
];

export const OPTIONAL_NORMALIZE_RULES = Object.freeze({
  "hex-pointer": { name: "hex-pointer", pattern: /\b0x[0-9a-f]{8,16}\b/gi, replacement: "<ADDR>" },
});

function resolveOptionalRules(enableRules = []) {
  return (Array.isArray(enableRules) ? enableRules : [])
    .filter((name) => Object.hasOwn(OPTIONAL_NORMALIZE_RULES, name))
    .map((name) => OPTIONAL_NORMALIZE_RULES[name]);
}

function compileRule({ pattern, flags, replacement = "<NORMALIZED>" }) {
  const source = pattern instanceof RegExp ? pattern.source : String(pattern);
  const base = flags ?? (pattern instanceof RegExp ? pattern.flags : "");
  return { pattern: new RegExp(source, base.includes("g") ? base : `${base}g`), replacement };
}

function serializeNormalize({ normalizeFields = [], customRules = [], enableRules = [] } = {}) {
  const rules = customRules.map((rule) => {
    if (typeof rule.replacement === "function") throw new TypeError("Golden vector rules require string replacements");
    const { pattern, replacement } = compileRule(rule);
    return { name: rule.name ?? "custom", pattern: pattern.source, flags: pattern.flags, replacement };
  });
  return { normalizeFields: [...normalizeFields], customRules: rules, enableRules: [...enableRules] };
}

export function normalizeOracleOutput(value, { normalizeFields = [], customRules = [], enableRules = [] } = {}) {
  const fields = new Set(normalizeFields.map((f) => String(f).toLowerCase()));
  const rules = [...DEFAULT_NORMALIZE_RULES, ...resolveOptionalRules(enableRules), ...customRules.map(compileRule)];
  const seen = new Set();
  const walk = (node) => {
    if (typeof node === "string") return rules.reduce((s, r) => s.replace(r.pattern, r.replacement), node);
    if (typeof node === "bigint") return node.toString();
    if (node === null || typeof node !== "object") return node;
    if (Buffer.isBuffer(node)) return walk(node.toString("utf8"));
    if (typeof node.toJSON === "function") return walk(node.toJSON());
    if (seen.has(node)) throw new TypeError("Cannot normalize a circular structure");
    seen.add(node);
    const result = Array.isArray(node)
      ? node.map(walk)
      : Object.fromEntries(Object.entries(node).map(([k, v]) => [k, fields.has(k.toLowerCase()) ? "<NORMALIZED>" : walk(v)]));
    seen.delete(node);
    return result;
  };
  return walk(value);
}

function canonicalize(value) {
  if (typeof value === "bigint") return JSON.stringify(value.toString());
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (typeof value.toJSON === "function") return canonicalize(value.toJSON());
  if (Array.isArray(value)) return `[${value.map(canonicalize).join(",")}]`;
  const keys = Object.keys(value).filter((k) => !["undefined", "function", "symbol"].includes(typeof value[k])).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(",")}}`;
}

export function stableHash(value) {
  return createHash("sha256").update(canonicalize(value)).digest("hex");
}

const serializeInput = (input) => (typeof input === "string" ? input : JSON.stringify(input) ?? "");

function parseJson(text) {
  try { return JSON.parse(text); } catch { return undefined; }
}

function killTree(child) {
  if (!child?.pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" })
      .on("error", () => child.kill("SIGKILL"));
  } else {
    try { process.kill(-child.pid, "SIGKILL"); } catch { child.kill("SIGKILL"); }
  }
}

const result = (o, started) => {
  const r = { ran: true, exitCode: 0, stdout: "", stderr: "", json: null, error: null, ...o };
  r.json ??= parseJson(r.stdout) ?? null;
  r.ok = r.ran && !r.error && r.exitCode === 0;
  r.durationMs = Date.now() - started;
  return r;
};

function runStdio({ command, args, cwd, env, input, timeoutMs, signal }) {
  const started = Date.now();
  return new Promise((resolve) => {
    if (!command || signal?.aborted) {
      return resolve(result({ ran: false, exitCode: null, error: command ? "aborted" : "command is required" }, started));
    }
    const out = { stdout: [], stderr: [] };
    let size = 0;
    let error = null;
    let child;
    let timer;
    const stop = (reason) => { error ??= reason; killTree(child); };
    const onAbort = () => stop("aborted");
    const finish = (code) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(result({ ran: !error, exitCode: code, error, stdout: Buffer.concat(out.stdout).toString(), stderr: Buffer.concat(out.stderr).toString() }, started));
    };
    try {
      child = spawn(command, args, { cwd, env: { ...process.env, ...env }, shell: false, detached: process.platform !== "win32", windowsHide: true });
    } catch (e) {
      error = e.message;
      return finish(null);
    }
    for (const key of ["stdout", "stderr"]) {
      child[key].on("data", (chunk) => {
        size += chunk.length;
        if (size > MAX_OUTPUT_BYTES) stop("output limit exceeded");
        else out[key].push(chunk);
      });
    }
    timer = setTimeout(() => stop("timeout"), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (e) => { error ??= e.message; });
    child.on("close", finish);
    child.stdin.on("error", () => {});
    child.stdin.end(serializeInput(input));
  });
}

export async function executeAdapter({ adapter = "stdio", input = "", command = "", args = [], cwd, env, url = "", method = "POST", timeoutMs = 10_000, signal = null, executor = null } = {}) {
  if (!executor && adapter === "http") {
    const u = new URL(url);
    if (!["http:", "https:"].includes(u.protocol) || !LOCAL_HOSTS.has(u.hostname)) {
      throw new Error("only loopback HTTP is allowed");
    }
  }
  const started = Date.now();
  const limit = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  const opts = { input, command, args, cwd, env, url, method, timeoutMs, signal: limit };
  try {
    if (executor) {
      limit.throwIfAborted();
      const value = await new Promise((resolve, reject) => {
        limit.addEventListener("abort", () => reject(limit.reason), { once: true });
        Promise.resolve(executor(opts)).then(resolve, reject);
      });
      if (typeof value === "string") return result({ stdout: value }, started);
      const shaped = value && ["stdout", "json", "exitCode", "error"].some((k) => k in value);
      return result(shaped ? value : { json: value, stdout: JSON.stringify(value) ?? "" }, started);
    }
    if (adapter === "stdio") return await runStdio({ ...opts, signal });
    if (adapter === "http") {
      const u = new URL(url);
      const body = /^(GET|HEAD)$/i.test(method) ? undefined : serializeInput(input);
      const res = await fetch(u, { method, body, signal: limit, redirect: "error", headers: { "content-type": "application/json" } });
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body ?? []) {
        if ((size += chunk.length) > MAX_OUTPUT_BYTES) throw new Error("output limit exceeded");
        chunks.push(chunk);
      }
      return result({ exitCode: res.ok ? 0 : res.status, stdout: Buffer.concat(chunks).toString() }, started);
    }
    if (adapter === "file") {
      const dir = await mkdtemp(path.join(tmpdir(), "conformance-"));
      try {
        const inFile = path.join(dir, "input");
        const outFile = path.join(dir, "output");
        await writeFile(inFile, serializeInput(input));
        const mapped = args.map((a) => String(a).replaceAll("{INPUT_FILE}", inFile).replaceAll("{OUTPUT_FILE}", outFile));
        const run = await runStdio({ ...opts, args: mapped, signal });
        if (!run.ran || !args.some((a) => String(a).includes("{OUTPUT_FILE}"))) return run;
        const data = await readFile(outFile);
        if (data.length > MAX_OUTPUT_BYTES) throw new Error("output limit exceeded");
        return result({ exitCode: run.exitCode, stderr: run.stderr, stdout: data.toString() }, started);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }
    throw new Error(`unknown adapter: ${adapter}`);
  } catch (e) {
    return result({ ran: false, exitCode: null, error: e.message }, started);
  }
}

const observe = ({ exitCode, stdout, stderr, json }, normalize) => normalizeOracleOutput({ exitCode, stdout, stderr, json }, normalize);
const comparable = (o) => ({ exitCode: o?.exitCode, ...(o?.json != null ? { json: o.json } : { stdout: o?.stdout }) });

export async function recordGoldenVector({ id, specId, name = "", normalize = {}, repeatCheck = false, ...options } = {}) {
  const { adapter = "stdio", input = "" } = options;
  const capture = async () => {
    const run = await executeAdapter(options);
    if (!run.ran) throw new Error(`oracle did not run: ${run.error}`);
    const expected = { exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, json: run.json };
    return { expected, normalized: observe(expected, normalize) };
  };
  const first = await capture();
  const oracleVariance = repeatCheck && stableHash(comparable(first.normalized)) !== stableHash(comparable((await capture()).normalized));
  const vecId = id || `GV-${specId || "000"}-${stableHash({ specId, name, input }).slice(0, 8)}`;
  return {
    id: vecId, specId, name, adapter, input,
    expected: first.expected, normalizedExpected: first.normalized,
    normalize: serializeNormalize(normalize), hash: stableHash(first.normalized),
    oracleVariance, recordedAt: new Date().toISOString(),
  };
}

export function saveGoldenSuite(dir, vectors) {
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, SUITE_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(vectors, null, 2));
  renameSync(`${file}.tmp`, file);
  return { path: file, count: vectors.length };
}

export function loadGoldenSuite(dir) {
  const file = path.join(dir, SUITE_FILE);
  return existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : [];
}

const specList = (ir) => (Array.isArray(ir) ? ir : ir?.specs ?? ir?.requirements ?? []);

export function generateConformanceTests(specIr, goldenVectors = []) {
  const specs = specList(specIr);
  const tests = goldenVectors
    .filter((v) => specs.some((s) => s.id === v.specId))
    .map((v) => ({ testId: `test-${v.id}`, specId: v.specId, vectorId: v.id, name: v.name, vector: v }));
  const covered = new Set(tests.map((t) => t.specId));
  const uncoveredSpecIds = specs.filter((s) => !covered.has(s.id)).map((s) => s.id);
  const coveredSpecs = specs.length - uncoveredSpecIds.length;
  return {
    tests,
    coverage: {
      totalSpecs: specs.length,
      coveredSpecs,
      uncoveredSpecIds,
      coverageRatio: specs.length ? coveredSpecs / specs.length : 0,
    },
  };
}

export function evaluateExpectation(expected, actual, tolerance = {}) {
  const tol = tolerance && typeof tolerance === "object" ? tolerance : {};
  const diff = [];
  let failed = false;
  let tolerated = false;
  let maxNumericDelta = 0;
  const record = (at, e, a) => {
    failed = true;
    if (diff.length < MAX_DIFFS) diff.push({ path: at, expected: e, actual: a });
  };
  const walk = (e, a, at) => {
    if (Object.is(e, a)) return;
    if (typeof e === "number" && typeof a === "number" && Number.isFinite(e - a)) {
      const delta = Math.abs(e - a);
      maxNumericDelta = Math.max(maxNumericDelta, delta);
      if (delta === 0) return;
      const limit = Math.max(Number(tol.numericAbs) || 0, (Number(tol.numericRel) || 0) * Math.abs(e));
      if (limit > 0 && delta <= limit) { tolerated = true; return; }
      record(at, e, a);
      return;
    }
    if (e && a && typeof e === "object" && typeof a === "object" && Array.isArray(e) === Array.isArray(a)) {
      const keys = Array.isArray(e)
        ? Array.from({ length: Math.max(e.length, a.length) }, (_, i) => String(i))
        : [...new Set([...Object.keys(e), ...Object.keys(a)])].sort();
      for (const k of keys) {
        if (Object.hasOwn(e, k) && Object.hasOwn(a, k)) walk(e[k], a[k], `${at}.${k}`);
        else record(`${at}.${k}`, e[k], a[k]);
      }
      return;
    }
    record(at, e, a);
  };
  walk(expected, actual, "$");
  return { status: failed ? "failed" : tolerated ? "within_tolerance" : "passed", diff: diff.length ? diff : null, maxNumericDelta };
}

export function classifyMismatch({ status, spec = null, oracleVariance = false, ran = true } = {}) {
  if (status === "passed" || status === "within_tolerance") return null;
  if (status === "unobserved") return "spec_gap";
  if (!ran) return "impl_bug";
  if (oracleVariance) return "oracle_noise";
  if (spec?.openQuestion || (spec && Array.isArray(spec.evidenceIds) && spec.evidenceIds.length === 0)) return "spec_gap";
  return "impl_bug";
}

export async function runConformanceSuite({ specIr, goldenVectors = [], candidateAdapter = {}, candidateExecutor = null, timeoutMs = 10_000, signal = null } = {}) {
  const specs = specList(specIr);
  const results = [];
  for (const v of goldenVectors) {
    const spec = specs.find((s) => s.id === v.specId) ?? null;
    const run = await executeAdapter({ timeoutMs, ...candidateAdapter, input: v.input, signal, executor: candidateExecutor });
    const verdict = run.ran
      ? evaluateExpectation(comparable(v.normalizedExpected), comparable(observe(run, v.normalize)), spec?.tolerance)
      : { status: "failed", diff: null, maxNumericDelta: 0 };
    results.push({
      testId: `test-${v.id}`,
      vectorId: v.id,
      specId: v.specId,
      name: v.name || spec?.title || v.specId,
      ...verdict,
      error: run.error,
      durationMs: run.durationMs,
      mismatchKind: classifyMismatch({ status: verdict.status, spec, oracleVariance: v.oracleVariance, ran: run.ran }),
    });
  }
  const specCoverage = generateConformanceTests(specIr, goldenVectors).coverage;
  for (const specId of specCoverage.uncoveredSpecIds) {
    const spec = specs.find((s) => s.id === specId);
    results.push({ testId: `unobserved-${specId}`, specId, name: spec?.title || specId, status: "unobserved", mismatchKind: "spec_gap", diff: null, durationMs: 0 });
  }
  const count = (key, value) => results.filter((r) => r[key] === value).length;
  const summary = {
    total: results.length,
    passed: count("status", "passed"),
    within_tolerance: count("status", "within_tolerance"),
    failed: count("status", "failed"),
    unobserved: count("status", "unobserved"),
  };
  summary.passRate = goldenVectors.length ? (summary.passed + summary.within_tolerance) / goldenVectors.length : 0;
  const mismatches = Object.fromEntries(["spec_gap", "impl_bug", "oracle_noise"].map((k) => [k, count("mismatchKind", k)]));
  return { ok: goldenVectors.length > 0 && summary.failed === 0 && summary.unobserved === 0 && !signal?.aborted, summary, specCoverage, mismatches, results };
}
