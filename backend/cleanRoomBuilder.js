// backend/cleanRoomBuilder.js
// Decompile Studio v2.0, Wave 2C: taint-barriered clean-room build runner, access audit and conformance matrix.
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { LEGAL_SEPARATION_NOTICE, validateSpecIr, writeSpecBundle } from "./specIr.js";
import { runConformanceSuite, saveGoldenSuite } from "./conformanceRunner.js";
import { runRebuildWithCli } from "./rebuildEngine.js";

export const SENSITIVE_ENV_RE = /(?:API_KEY|TOKEN|SECRET|PASSWORD|COOKIE|AUTH|GHIDRA|REA_STUDIO|TARGET_PATH|OPENAI|ANTHROPIC|DEEPSEEK|OPENROUTER)/i;

const SAFE_ENV = new Set([
  "PATH", "SYSTEMROOT", "COMSPEC", "PATHEXT", "TEMP", "TMP", "HOME", "USERPROFILE", "APPDATA",
  "LOCALAPPDATA", "NODE_ENV", "LANG", "LC_ALL", "PROGRAMFILES", "PROGRAMFILES(X86)", "WINDIR",
]);

const TAINT_MARKERS = [
  [/FUN_[0-9a-f]{4,}/i, "raw decompiler symbol"],
  [/\/\*\s*Ghidra/i, "Ghidra decompiler comment"],
  [/workspace\/index\//i, "decompile index path"],
  [/cache\.db/i, "decompile cache database"],
  [/project\.db/i, "project database"],
];

export function normalizePathKey(p) {
  const resolved = path.resolve(String(p));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isInsideRoot(candidatePath, rootPath) {
  if (!candidatePath || !rootPath) return false;
  const rel = path.relative(normalizePathKey(rootPath), normalizePathKey(candidatePath));
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function realPathOf(p) {
  let current = path.resolve(String(p));
  const tail = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...tail);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.resolve(String(p));
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function touchesRoot(candidate, roots) {
  const real = realPathOf(candidate);
  return roots.some((root) => isInsideRoot(candidate, root) || isInsideRoot(real, realPathOf(root)));
}

const PROVIDER_AUTH_ENV = Object.freeze({
  claude: ["ANTHROPIC_API_KEY"],
  codex: ["OPENAI_API_KEY"],
  gemini: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
  opencode: ["OPENCODE_API_KEY", "OPENAI_API_KEY", "ANTHROPIC_API_KEY"],
});

export function buildSanitizedEnv(baseEnv = process.env, buildDir = "", { allowKeys = [] } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv || {})) {
    if (SAFE_ENV.has(key.toUpperCase()) && !SENSITIVE_ENV_RE.test(key) && value !== undefined) env[key] = value;
  }
  for (const key of allowKeys) {
    if (baseEnv && baseEnv[key] !== undefined) env[key] = baseEnv[key];
  }
  env.CLEAN_ROOM_MODE = "1";
  env.CLEAN_ROOM_BUILD_DIR = path.resolve(buildDir);
  return env;
}

function collectStrings(value, location, out = [], seen = new Set()) {
  if (typeof value === "string") out.push([location, value]);
  else if (value && typeof value === "object" && !seen.has(value)) {
    seen.add(value);
    for (const [key, child] of Object.entries(value)) {
      out.push([`${location} (key)`, key]);
      collectStrings(child, `${location}.${key}`, out, seen);
    }
    seen.delete(value);
  }
  return out;
}

const slashed = (text) => String(text).replace(/[\\/]+/g, "/");
const foldPath = (text) => (process.platform === "win32" ? slashed(text).toLowerCase() : slashed(text));
const escapeRe = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function auditCleanRoomInputs({ specIr, goldenVectors = [], forbiddenRoots = [], forbiddenTerms = [], userGoal = "" } = {}) {
  const rootPatterns = forbiddenRoots.filter(Boolean).flatMap((root) => {
    const forms = [path.resolve(String(root))];
    if (/[\\/]/.test(String(root))) forms.push(String(root));
    return [...new Set(forms.map((form) => foldPath(form).replace(/\/$/, "")))]
      .filter(Boolean)
      .map((form) => new RegExp(`${escapeRe(form)}(?![A-Za-z0-9_-])`));
  });
  const terms = forbiddenTerms.filter(Boolean).map((term) => slashed(term).toLowerCase());
  const strings = [
    ...collectStrings(specIr, "specIr"),
    ...collectStrings(goldenVectors, "goldenVectors"),
    ...collectStrings(userGoal, "userGoal"),
  ];
  const violations = [];
  for (const [source, text] of strings) {
    const normalized = slashed(text);
    const report = (reason, index) =>
      violations.push({ source, reason, snippet: normalized.slice(Math.max(0, index - 30), index + 90) });
    for (const pattern of rootPatterns) {
      const match = pattern.exec(foldPath(text));
      if (match) { report("forbidden root path", match.index); break; }
    }
    for (const term of terms) {
      const index = normalized.toLowerCase().indexOf(term);
      if (index >= 0) report("forbidden term", index);
    }
    for (const [pattern, reason] of TAINT_MARKERS) {
      const match = pattern.exec(normalized);
      if (match) report(reason, match.index);
    }
  }
  return { clean: violations.length === 0, violations };
}

export function sanitizeGoldenForBuilder(goldenVectors = []) {
  const keys = ["id", "specId", "name", "adapter", "input", "normalizedExpected", "normalize"];
  return goldenVectors.map((vector) =>
    Object.fromEntries(keys.filter((key) => vector?.[key] !== undefined).map((key) => [key, structuredClone(vector[key])])));
}

export function extractSpecGaps(logLines = []) {
  const gaps = new Map();
  for (const line of [logLines].flat().flatMap((entry) => String(entry).split(/\r?\n/))) {
    const match = /SPEC_GAP:\s*(?:\[([^\]]*)\])?\s*(.*)$/.exec(line);
    if (!match || (!match[1] && !match[2].trim())) continue;
    const raw = match[0].trim();
    gaps.set(raw, { specId: match[1]?.trim() || null, description: match[2].trim(), raw });
  }
  return [...gaps.values()];
}

function findSymlinkViolations(dir, roots, violations = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code !== "ENOENT") violations.push({ path: dir, target: null, reason: `unscannable: ${error.code}` });
    return violations;
  }
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git") continue;
    const full = path.join(dir, entry.name);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) {
      const linked = path.resolve(path.dirname(full), fs.readlinkSync(full));
      if (touchesRoot(linked, roots) || touchesRoot(full, roots)) {
        violations.push({ path: full, target: linked, reason: "symlink into forbidden root" });
      }
    } else if (stat.isDirectory()) findSymlinkViolations(full, roots, violations);
  }
  return violations;
}

export function verifyTaintBarrier({ buildDir, forbiddenRoots = [], auditEntries = [] } = {}) {
  if (!buildDir) throw new Error("verifyTaintBarrier: buildDir is required");
  const roots = forbiddenRoots.filter(Boolean);
  const realBuild = realPathOf(buildDir);
  const dirOverlap = roots.some((root) =>
    touchesRoot(buildDir, [root]) || isInsideRoot(root, buildDir) || isInsideRoot(realPathOf(root), realBuild));
  const symlinkViolations = findSymlinkViolations(path.resolve(buildDir), roots);
  const targetAccessCount = auditEntries.filter((entry) =>
    entry.allowed !== false && entry.targetPath && touchesRoot(entry.targetPath, roots)).length;
  const blockedAttempts = auditEntries.filter((entry) => entry.allowed === false).length;
  return {
    clean: targetAccessCount === 0 && symlinkViolations.length === 0 && !dirOverlap,
    targetAccessCount, blockedAttempts, dirOverlap, symlinkViolations, entries: auditEntries,
  };
}

export async function runCleanRoomRebuild({
  buildDir, specIr, goldenVectors = [], forbiddenRoots = [], forbiddenTerms = [], targetStack = "nodejs",
  userGoal = "", settings = {}, signal = null, onLog = () => {}, builderRunner = null,
  candidateExecutor = null, candidateAdapter = null,
} = {}) {
  signal?.throwIfAborted();
  if (!buildDir) throw new Error("Clean room: buildDir is required");
  const dir = path.resolve(buildDir);
  if (dir === path.parse(dir).root || normalizePathKey(dir) === normalizePathKey(os.homedir())) {
    throw new Error(`Clean room: unsafe buildDir ${dir}`);
  }
  const roots = forbiddenRoots.filter(Boolean);
  const preflight = verifyTaintBarrier({ buildDir: dir, forbiddenRoots: roots });
  if (preflight.dirOverlap) throw new Error("Clean room: buildDir overlaps a forbidden root");
  if (preflight.symlinkViolations.length) throw new Error("Clean room: buildDir contains links into forbidden roots");

  const validation = validateSpecIr(specIr);
  if (!validation?.ok) {
    throw new Error(`Clean room: invalid specIr ${JSON.stringify(validation?.errors ?? [])}`);
  }
  const inputAudit = auditCleanRoomInputs({ specIr, goldenVectors, forbiddenRoots: roots, forbiddenTerms, userGoal });
  if (!inputAudit.clean) {
    const summary = inputAudit.violations.slice(0, 5).map((v) => `${v.source}: ${v.reason}`).join("; ");
    throw Object.assign(new Error(`Clean room: taint leak blocked before launch (${summary})`), { inputAudit });
  }

  const metaDir = path.join(dir, ".cleanroom");
  const auditPath = path.join(metaDir, "cleanroom-audit.json");
  if (fs.existsSync(dir) && fs.readdirSync(dir).length && !fs.existsSync(metaDir)) {
    throw new Error("Clean room: buildDir must be empty or a previous clean-room directory");
  }
  fs.mkdirSync(metaDir, { recursive: true });

  const auditEntries = [];
  const record = (action, targetPath, allowed = true) => {
    auditEntries.push({ action, targetPath: path.resolve(String(targetPath)), allowed, timestamp: new Date().toISOString() });
  };

  const { specPath, irPath } = writeSpecBundle(metaDir, specIr);
  record("write_spec", specPath, true);
  record("write_spec_ir", irPath, true);
  const sanitizedGolden = sanitizeGoldenForBuilder(goldenVectors);
  const { path: goldenPath } = saveGoldenSuite(metaDir, sanitizedGolden);
  record("write_golden", goldenPath, true);

  const sanitizedEnv = buildSanitizedEnv(process.env, dir);
  const cliAllowKeys = settings?.allowCleanRoomProviderAuth === true
    ? (PROVIDER_AUTH_ENV[String(settings?.cliProvider || "").toLowerCase()] || [])
    : [];
  const cliEnv = cliAllowKeys.length ? buildSanitizedEnv(process.env, dir, { allowKeys: cliAllowKeys }) : sanitizedEnv;
  const logs = [];
  const emitLog = (line) => {
    const text = String(line ?? "");
    if (text) logs.push(text);
    try { onLog(text); } catch { /* ignore */ }
  };

  const readAllowedPath = (candidate) => {
    const resolved = path.resolve(dir, String(candidate ?? ""));
    const blocked = touchesRoot(resolved, roots) || !isInsideRoot(resolved, dir);
    record("read", resolved, !blocked);
    if (blocked) {
      throw new Error(`Taint bariyeri erişimi engelledi: ${resolved}`);
    }
    return fs.readFileSync(resolved, "utf8");
  };

  const isCustomRunner = typeof builderRunner === "function";
  if (isCustomRunner) {
    const run = await builderRunner({
      buildDir: dir, specPath, irPath, goldenPath, env: sanitizedEnv, readAllowedPath, onLog: emitLog, signal,
    });
    for (const line of run?.log ?? []) emitLog(line);
  } else {
    await runRebuildWithCli({
      settings, outputDir: dir, specPath, userGoal, targetStack, analysisMode: "clean-room",
      signal, env: cliEnv, onLog: emitLog,
    });
  }

  const specGaps = extractSpecGaps(logs);
  const barrier = verifyTaintBarrier({ buildDir: dir, forbiddenRoots: roots, auditEntries });
  const accessMeasurement = isCustomRunner ? "instrumented_runner" : "unmeasured_cli";
  const measuredTargetAccessCount = isCustomRunner ? barrier.targetAccessCount : null;
  const matrix = (candidateExecutor || candidateAdapter)
    ? await runConformanceSuite({ specIr, goldenVectors, candidateExecutor, candidateAdapter, signal })
    : null;

  const auditPayload = {
    recordedAt: new Date().toISOString(),
    buildDir: dir,
    clean: barrier.clean,
    accessMeasurement,
    targetAccessCount: measuredTargetAccessCount,
    blockedAttempts: barrier.blockedAttempts,
    sanitizedInputCount: sanitizedGolden.length,
    specGaps,
    entries: barrier.entries,
    legalNotice: LEGAL_SEPARATION_NOTICE,
  };
  fs.writeFileSync(auditPath, `${JSON.stringify(auditPayload, null, 2)}\n`, "utf8");

  return {
    ok: barrier.clean && (matrix ? matrix.ok : true),
    buildDir: dir,
    specPath,
    irPath,
    goldenPath,
    auditPath,
    audit: {
      ...barrier,
      accessMeasurement,
      targetAccessCount: measuredTargetAccessCount,
      sanitizedInputCount: sanitizedGolden.length,
    },
    inputAudit,
    specGaps,
    matrix,
    logs,
    legalNotice: LEGAL_SEPARATION_NOTICE,
  };
}
