// Decompile Studio — Windows Job Object bellek tavanlı + kill-on-close worker çalıştırıcısı.
// Yalnızca bu modülün başlattığı alt analiz süreçlerini (Ghidra, Rizin vb.) sınırlar ve sonlandırır.

import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;
const MAX_TIMER_MS = 2_147_483_647;
const OOM_EXIT_CODES = new Set([0xc0000017, 0xc000012d]);
const OOM_TEXT = "OutOfMemoryError";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CORE_EXE = "rea-core.exe";

const CORE_MANIFEST = "rea-core.sha256";

export const REA_CORE_MISSING =
  "rea-core.exe bulunamadı; analiz süreci korumasız başlatılmadı. Geliştirmede `npm run build:core` çalıştırın.";
export const REA_CORE_TAMPERED =
  "rea-core.exe, paketle gelen SHA-256 özetiyle eşleşmiyor; çalıştırılmadı. Uygulamayı yeniden kurun.";

/** Paketleme betiğinin yazdığı `<sha256>  rea-core.exe` satırını dosyanın kendisiyle karşılaştırır. */
export function matchesManifest(exePath) {
  try {
    const expected = readFileSync(path.join(path.dirname(exePath), CORE_MANIFEST), "utf8").trim().split(/\s+/)[0];
    return createHash("sha256").update(readFileSync(exePath)).digest("hex") === expected.toLowerCase();
  } catch {
    return false;
  }
}

let packagedCore = null;

/**
 * Kullanılacak rea-core.exe ve yoksa nedeni. Paketli uygulamada yalnızca özeti doğrulanmış
 * resources/bin kopyası kabul edilir; REA_CORE_PATH geliştirme ve test içindir.
 */
export function locateReaCore({ resourcesPath = process.resourcesPath, packaged = Boolean(resourcesPath) && !process.defaultApp } = {}) {
  if (packaged) {
    const exe = path.join(resourcesPath, "bin", CORE_EXE);
    if (!existsSync(exe)) return { path: null, error: REA_CORE_MISSING };
    if (packagedCore?.exe !== exe) packagedCore = { exe, ok: matchesManifest(exe) };
    return packagedCore.ok ? { path: exe, error: null } : { path: null, error: REA_CORE_TAMPERED };
  }
  const exe = process.env.REA_CORE_PATH || path.join(ROOT, "native", "rea-core", "target", "release", CORE_EXE);
  return existsSync(exe) ? { path: exe, error: null } : { path: null, error: REA_CORE_MISSING };
}

export const resolveReaCore = () => locateReaCore().path;

export function computeDynamicHeapGb(binarySizeBytes, totalRamBytes = os.totalmem()) {
  let tier = 24;
  if (binarySizeBytes <= 50 * MIB) tier = 4;
  else if (binarySizeBytes <= 200 * MIB) tier = 8;
  else if (binarySizeBytes <= 1024 * MIB) tier = 16;

  const maxSafe = Math.max(2, Math.floor((totalRamBytes / GIB) * 0.55));
  return Math.max(2, Math.min(tier, maxSafe));
}

function quoteWindowsArg(value) {
  const arg = String(value);
  if (arg !== "" && !/[\s"]/.test(arg)) return arg;
  return `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, "$1$1")}"`;
}

// Ham komut satırı kullanılır: rea-core `--` sonrasını çocuğa aynen geçirir, tırnaklar iki kez çözülmez.
function createGuardLaunch(core, command, args, { memoryLimitMb, timeoutMs, windowsVerbatimArguments, onStdin }) {
  const nonce = randomUUID();
  const childLine = [quoteWindowsArg(command), ...(windowsVerbatimArguments ? args : args.map(quoteWindowsArg))];
  return {
    file: core,
    argv0: quoteWindowsArg(core),
    args: [
      "guard",
      "--memory-mb",
      String(Math.max(0, Math.trunc(memoryLimitMb))),
      "--timeout-ms",
      String(Math.max(0, Math.trunc(timeoutMs))),
      "--nonce",
      nonce,
      ...(onStdin ? ["--stdin"] : []),
      "--",
      ...childLine,
    ],
    marker: `\n__REA_GUARD_${nonce}__`,
  };
}

/** stderr sonundaki koruyucu raporunu ayırır; nonce sayesinde çocuk süreç bu satırı taklit edemez. */
function splitGuardReport(stderr, marker) {
  const at = stderr.lastIndexOf(marker);
  if (at < 0) return { stderr, report: null };
  try {
    return { stderr: stderr.slice(0, at), report: JSON.parse(stderr.slice(at + marker.length)) };
  } catch {
    return { stderr, report: null };
  }
}

export async function spawnGuardedProcess(command, args = [], opts = {}) {
  const {
    env = process.env,
    cwd,
    timeoutMs = 120_000,
    signal = null,
    memoryLimitMb = 0,
    windowsVerbatimArguments = false,
    maxStdoutBytes = 32 * 1024 * 1024,
    maxStderrBytes = 256 * 1024,
    useJobObject = true,
    onStdout = null,
    onStdin = null,
  } = opts;

  const started = Date.now();
  const result = (fields) => ({
    code: -1,
    stdout: "",
    stderr: "",
    timedOut: false,
    aborted: false,
    oomSuspected: false,
    durationMs: Date.now() - started,
    guardMode: "direct",
    ...fields,
  });
  if (signal?.aborted) return result({ aborted: true });

  let launch = null;
  if (useJobObject && process.platform === "win32") {
    const { path: core, error } = locateReaCore();
    if (core) launch = createGuardLaunch(core, command, args, { memoryLimitMb, timeoutMs, windowsVerbatimArguments, onStdin });
    else if (process.env.REA_ALLOW_UNSAFE_DIRECT_GUARD !== "1") {
      return result({ stderr: error, guardMode: "blocked" });
    }
  }

  return await new Promise((resolve) => {
    const out = [];
    let outBytes = 0;
    let err = Buffer.alloc(0);
    let timedOut = false;
    let aborted = false;
    let settled = false;
    let timer;
    let drain;
    let child;

    // Koruyucu ölünce iş nesnesi kapanır ve Windows tüm alt süreç ağacını sonlandırır.
    const kill = () => child?.kill("SIGKILL");
    const onAbort = () => {
      aborted = true;
      kill();
    };

    const finish = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(drain);
      signal?.removeEventListener("abort", onAbort);
      const raw = err.toString("utf8") + (error ? `\n${error.message}` : "");
      const { stderr, report } = launch ? splitGuardReport(raw, launch.marker) : { stderr: raw, report: null };
      resolve(
        result({
          code: report?.reason === "spawn_error" ? -1 : (code ?? -1),
          stdout: Buffer.concat(out).toString("utf8"),
          stderr: report?.error ? `${stderr}\n${report.error}` : stderr,
          timedOut: timedOut || report?.reason === "timeout",
          aborted,
          oomSuspected: OOM_EXIT_CODES.has(code >>> 0) || stderr.includes(OOM_TEXT),
          peakMemoryBytes: report?.peakJobMemoryBytes ?? null,
          guardMode: launch ? "win32-job-object" : "direct",
        }),
      );
    };

    try {
      child = spawn(launch?.file ?? command, launch?.args ?? args, {
        cwd,
        env,
        shell: false,
        windowsHide: true,
        windowsVerbatimArguments: launch ? true : windowsVerbatimArguments,
        ...(launch ? { argv0: launch.argv0 } : {}),
        stdio: [onStdin ? "pipe" : "ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish(-1, error);
      return;
    }

    if (onStdin) {
      child.stdin.on("error", () => {}); // süreç öldüyse "close" zaten bildirir
      onStdin(child.stdin);
    }
    child.stdout.on("data", (chunk) => {
      if (onStdout) {
        onStdout(chunk);
        return;
      }
      const part = chunk.subarray(0, Math.max(0, maxStdoutBytes - outBytes));
      if (part.length) out.push(part);
      outBytes += part.length;
    });
    child.stderr.on("data", (chunk) => {
      err = Buffer.concat([err, chunk]);
      if (err.length > maxStderrBytes) err = err.subarray(err.length - maxStderrBytes);
    });
    child.once("error", (error) => finish(-1, error));
    child.once("close", (code) => finish(code));
    child.once("exit", () => {
      drain = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 1500);
    });

    if (timeoutMs > 0) {
      // Süreyi koruyucu uygular; buradaki sayaç yalnızca koruyucu yanıt vermezse devreye girer.
      timer = setTimeout(
        () => {
          timedOut = true;
          kill();
        },
        Math.min(timeoutMs + (launch ? 2000 : 0), MAX_TIMER_MS),
      );
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
