// backend/crashReport.js: privacy-preserving opt-in local crash reports (zero target data).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

const MAX_FRAMES = 25;
const CONTEXT_KEYS = ["stage", "view", "targetKind", "format", "arch", "functionCount", "moduleCount"];
const SECRETS = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /Bearer\s+\S+/gi,
  /(?:api[_-]?key|token|secret|password|passwd)["']?\s*[:=]\s*(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi,
  /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|AKIA[A-Z0-9]{16}|AIza[\w-]{30,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)/g,
];
const PATHS = [
  /file:\/\/[^"|\n]*/gi,
  /(?<![A-Za-z])[A-Za-z]:[\\/][^"|\n]*/g,
  /\\\\[^"|\n]+/g,
  /\/(?:Users|home|tmp|var)\/[^"|\n]*/g,
  /(?<![\w.>/-])\/(?=[^\s/])[^"|\n]*/g,
  /[^\s"'()]*\\[^\s"'()]+/g,
];
const BINARIES = /[^\s"'\\/<>()=:,]+\.(?:exe|dll|sys|so(?:\.\d+)*|dylib|bin|elf|o|obj|lib|a|apk|ipa|dex|jar|class|wasm|efi|ko|drv|ocx|scr|msi|img|rom|fw|hex|pdb|i64|idb)\b/gi;

const SYMBOLS = [
  /\b(?:sub|FUN|loc|nullsub|thunk)_[0-9a-f]{3,}\b/gi,
  /\b[A-Za-z_]\w*(?:::[A-Za-z_~]\w+)+\b/g,
  /\b_{1,2}Z[A-Za-z0-9_]{3,}\b/g,
  /\b_R[A-Za-z0-9_]{3,}\b/g,
  /\?[A-Za-z0-9_@]+@@[A-Za-z0-9_@$?]+/g,
];

function currentUsername() {
  try {
    const name = os.userInfo().username;
    return typeof name === "string" && name.trim().length >= 3 ? name.trim() : "";
  } catch {
    return "";
  }
}

export function sanitizeCrashText(text = "", { redactTerms = [] } = {}) {
  let out = String(text ?? "").slice(0, 8000);
  for (const re of SECRETS) out = out.replace(re, "<SECRET>");
  for (const re of PATHS) out = out.replace(re, (m) => "<PATH>" + m.match(/[').,;]*$/)[0]);
  const terms = [...redactTerms, os.homedir(), currentUsername()]
    .filter((t) => typeof t === "string" && t.trim().length > 1)
    .sort((a, b) => b.length - a.length);
  for (const term of terms) {
    out = out.replace(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<REDACTED>");
  }
  out = out
    .replace(BINARIES, "<REDACTED>")
    .replace(/0x[0-9a-f]+/gi, "<ADDR>")
    .replace(/\b(?=[a-f]*\d)[0-9a-f]{8,}\b/gi, "<ADDR>");
  for (const re of SYMBOLS) out = out.replace(re, "<SYMBOL>");
  return out.replace(/"[^"\n]{2,}"|'[^'\n]{2,}'|`[^`\n]{2,}`/g, '"<STRING>"');
}

function toSlashPath(value) {
  let p = String(value).replace(/^file:\/\//i, "");
  try { p = decodeURIComponent(p); } catch { /* keep encoded */ }
  return p.replace(/\\/g, "/").replace(/^\/(?=[A-Za-z]:)/, "");
}

function safeLocation(location, appRoot) {
  const [, file, line, column] = location.match(/^(.*?):(\d+):(\d+)$/) ?? [];
  if (!file) return location === "native" ? "native" : "<PATH>";
  let p = toSlashPath(file);
  const root = appRoot ? toSlashPath(appRoot).replace(/\/+$/, "") : "";
  if (root && p.toLowerCase().startsWith(`${root.toLowerCase()}/`)) p = p.slice(root.length + 1);
  const isApp = /^(?:backend|ui|electron|config)\/[\w.@/-]+$/.test(p) && !p.includes("..");
  return isApp || /^node:[\w./-]+$/.test(p) ? `${p}:${line}:${column}` : "<PATH>";
}

export function sanitizeStackTrace(stack = "", { appRoot = "", redactTerms = [] } = {}) {
  const frames = [];
  for (const raw of String(stack ?? "").split(/\r?\n/)) {
    const match = raw.match(/^\s*at (?:(.*?) \((?=.*\)$))?(.*?)\)?$/);
    if (!match) continue;
    const [, fn = "", location] = match;
    const safeFn = /^(?:async |new )?[\w$<>.#]{1,80}(?: \[as [\w$]+\])?$/.test(fn) ? fn : "";
    const loc = safeLocation(location.replace(/^async /, ""), appRoot);
    const frame = safeFn ? `at ${safeFn} (${loc})` : `at ${loc}`;
    frames.push(sanitizeCrashText(frame, { redactTerms }));
    if (frames.length === MAX_FRAMES) break;
  }
  return frames.join("\n");
}

function sanitizeContext(context, redactTerms) {
  const safe = {};
  for (const key of CONTEXT_KEYS) {
    const value = context?.[key];
    if (key.endsWith("Count")) {
      if (Number.isSafeInteger(value) && value >= 0) safe[key] = value;
    } else if (typeof value === "string" && /^[\w+.-]{1,32}$/.test(value)) {
      if (sanitizeCrashText(value, { redactTerms }) === value) safe[key] = value;
    }
  }
  return safe;
}

export function buildSafeCrashReport({ error, appVersion = "2.0.0", appRoot = "", context = {}, redactTerms = [] } = {}) {
  const clean = (value) => sanitizeCrashText(value, { redactTerms });
  const mb = (bytes) => Math.round(bytes / 1048576);
  const name = String(error?.name ?? "Error");
  const code = String(error?.code ?? "");
  const message = String(error?.message ?? error ?? "Unknown error").replace(/[\r\n]+/g, " ");
  return {
    schemaVersion: 1,
    optIn: true,
    generatedAt: new Date().toISOString(),
    appVersion: clean(appVersion),
    runtime: {
      platform: os.platform(), release: os.release(), arch: os.arch(), nodeVersion: process.version,
      totalMemMb: mb(os.totalmem()), freeMemMb: mb(os.freemem()), rssMb: mb(process.memoryUsage().rss),
    },
    error: {
      name: /^[A-Za-z]\w{0,63}$/.test(name) ? clean(name) : "Error",
      code: /^\w{1,64}$/.test(code) ? clean(code) : null,
      message: clean(message).slice(0, 1000),
      stack: sanitizeStackTrace(error?.stack, { appRoot, redactTerms }),
    },
    context: sanitizeContext(context, redactTerms),
  };
}

export function writeSafeCrashReport(dir, report, { optIn = false } = {}) {
  if (optIn !== true) return { written: false, reason: "opt_in_disabled" };
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const file = path.join(dir, `crash-${stamp}-${crypto.randomBytes(4).toString("hex")}.json`);
  fs.writeFileSync(file, JSON.stringify(report, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
  return { written: true, path: file, report };
}
