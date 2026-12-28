// backend/dynamicRunner.js: defensive, observational planner. Builds plans only and never spawns or attaches silently.
import fs from "node:fs";
import path from "node:path";

export const MAX_D1_FUNCTIONS = 50;
export const D2_MIN_SECONDS = 10;
export const D2_MAX_SECONDS = 30;

const PROTECTED_EXACT = new Set(["vgc", "vgk", "csrss", "lsass", "smss", "wininit", "msmpeng", "system", "ntoskrnl"]);
const PROTECTED_PREFIX = ["easyanticheat", "beservice", "battleye", "gameguard", "xigncode", "riotclient"];
const PROTECTED_MSG = "Korumalı veya sistem sürecine bağlanma desteklenmez.";

const lim = (code, message, severity = "info") => ({ code, severity, message });
const baseName = (value) => path.win32.basename(String(value ?? "").trim().replace(/[. ]+$/, ""));

export function isProtectedProcess(nameOrPath = "") {
  const name = baseName(nameOrPath).toLowerCase().replace(/\.(exe|sys)$/, "");
  return PROTECTED_EXACT.has(name) || PROTECTED_PREFIX.some((p) => name.startsWith(p));
}

export function clampD2Duration(seconds = 15) {
  const n = Number(seconds);
  return Number.isFinite(n) ? Math.min(D2_MAX_SECONDS, Math.max(D2_MIN_SECONDS, Math.round(n))) : 15;
}

function defaultProbe(binName) {
  const win = process.platform === "win32";
  let dirs;
  let names = [binName];
  if (/^(logman|pktmon)\.exe$/i.test(binName)) {
    if (!win) return null;
    dirs = [path.join(process.env.SystemRoot || "C:\\Windows", "System32")];
  } else {
    dirs = String(process.env.PATH || "").split(path.delimiter).filter((d) => path.isAbsolute(d));
    if (win && !path.extname(binName)) names = [`${binName}.exe`];
  }
  for (const dir of dirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        if (fs.statSync(full).isFile()) return full;
      } catch { /* not present */ }
    }
  }
  return null;
}

export function detectDynamicCapabilities({ probe = null } = {}) {
  const find = (bin) => (probe || defaultProbe)(bin) || null;
  const logman = find("logman.exe");
  const pktmon = find("PktMon.exe");
  const frida = find("frida");
  const fridaTrace = find("frida-trace");
  const ttd = find("ttd.exe");
  const limitations = [lim("admin_required", "D0 ETW/PktMon için yönetici yetkisi gerekir.")];
  if (!logman && !pktmon) limitations.push(lim("d0_missing", "D0 araçları bulunamadı."));
  if (!frida && !fridaTrace) limitations.push(lim("frida_missing", "Frida kurulu değil; D1 gözlem atlandı."));
  if (!ttd) limitations.push(lim("ttd_missing", "TTD kurulu değil; D2 kayıt atlandı."));
  return {
    d0: { available: Boolean(logman || pktmon), logman, pktmon, requiresAdmin: true },
    d1: { available: Boolean(frida || fridaTrace), frida, fridaTrace },
    d2: { available: Boolean(ttd), ttd },
    limitations,
  };
}

export const FORBIDDEN_WRITE_PATTERNS = Object.freeze([
  /Memory\s*\.\s*write/,
  /\.\s*write(?:U8|U16|U32|U64|S8|S16|S32|S64|Int|UInt|Float|Double|Pointer|ByteArray|Utf8String|Utf16String|AnsiString|CString)/,
  /Interceptor\s*\.\s*replace/,
  /Memory\s*\.\s*(?:patchCode|protect|copy)/,
  /\b(?:NativeFunction|SystemFunction|NativeCallback|CModule)\b/,
  /\b(?:WriteProcessMemory|VirtualProtect(?:Ex)?|NtWriteVirtualMemory)\b/,
  /\[\s*["'`](?:write|replace|patchCode|protect)/,
  /\b(?:eval|Function)\s*\(/,
]);

export function verifyReadOnlyScript(scriptSource = "") {
  const source = String(scriptSource);
  const violations = FORBIDDEN_WRITE_PATTERNS.filter((re) => re.test(source)).map((re) => re.source);
  return { ok: violations.length === 0, violations };
}

function parseRva(value) {
  if (typeof value === "string" && !/^\s*(0x[0-9a-f]+|\d+)\s*$/i.test(value)) return null;
  if (typeof value !== "string" && typeof value !== "number") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 && n <= 0xffffffff ? n : null;
}

export function normalizeFridaEdges(edges = [], findContainingFunctionRva = null) {
  const merged = new Map();
  for (const edge of Array.isArray(edges) ? edges : []) {
    let srcRva = edge?.srcRva ?? null;
    if (typeof findContainingFunctionRva === "function" && srcRva != null) {
      const fnRva = findContainingFunctionRva(srcRva);
      if (fnRva != null) srcRva = fnRva;
    }
    const key = `${srcRva}:${edge?.dstRva}`;
    const count = Number(edge?.count ?? 1);
    const prev = merged.get(key);
    if (prev) prev.count += count;
    else merged.set(key, { ...edge, srcRva, count });
  }
  return [...merged.values()];
}

export function buildReadOnlyFridaScript({ moduleName, rvas = [], maxEvents = 5000 } = {}) {
  const valid = [...new Set((Array.isArray(rvas) ? rvas : []).map(parseRva).filter((n) => n !== null))];
  const targets = valid.slice(0, MAX_D1_FUNCTIONS);
  const limit = Math.min(100000, Math.max(1, Math.floor(Number(maxEvents)) || 5000));
  const script = `"use strict";
const mod = Process.findModuleByName(${JSON.stringify(baseName(moduleName))});
const counts = new Map();
let total = 0;
function flush() {
  if (counts.size === 0) return;
  send({ type: "edges", edges: Array.from(counts.values()) });
  counts.clear();
}
if (mod === null) {
  send({ type: "error", reason: "module_not_found" });
} else {
  ${JSON.stringify(targets)}.filter((rva) => rva < mod.size).forEach((dstRva) => {
    try {
      Interceptor.attach(mod.base.add(dstRva), {
        onEnter() {
          if (total >= ${limit}) return;
          total += 1;
          const offset = this.returnAddress.sub(mod.base);
          const inside = offset.compare(0) >= 0 && offset.compare(mod.size) < 0;
          const srcRva = inside ? offset.toUInt32() : null;
          const key = srcRva + ":" + dstRva;
          const edge = counts.get(key) || { srcRva, dstRva, count: 0 };
          edge.count += 1;
          counts.set(key, edge);
          if (total === ${limit}) {
            flush();
            send({ type: "limit", total });
            Interceptor.detachAll();
          }
        }
      });
    } catch (error) {
      send({ type: "attach_error", dstRva, reason: String(error) });
    }
  });
  setInterval(flush, 1000);
}
`;
  return { script, attachedCount: targets.length, capped: valid.length > targets.length, verification: verifyReadOnlyScript(script) };
}

export function buildObservationPlan({ level = "D0", targetProcess = "", moduleName = "", rvas = [], durationSec = 15, capabilities = null } = {}) {
  const fail = (code, message, extra = {}) => ({ ok: false, ...extra, limitations: [lim(code, message)] });
  if (isProtectedProcess(targetProcess) || isProtectedProcess(moduleName)) {
    return { ok: false, blocked: true, reason: PROTECTED_MSG, limitations: [lim("protected_process_blocked", PROTECTED_MSG, "warning")] };
  }
  if (!["D0", "D1", "D2"].includes(level)) return fail("invalid_level", "Geçersiz gözlem seviyesi.");
  const caps = capabilities || detectDynamicCapabilities();
  const target = baseName(targetProcess);
  const base = { ok: true, level, targetProcess: target };

  if (level === "D0") {
    if (!caps.d0.available) return fail("d0_missing", "D0 araçları bulunamadı.", { available: false });
    const commands = [];
    if (caps.d0.logman) commands.push({
      bin: caps.d0.logman,
      start: ["start", "DecompileStudioD0", "-p", "Microsoft-Windows-Kernel-Process", "0x50", "-o", "d0-process.etl", "-f", "bincirc", "-max", "128", "-ets"],
      stop: ["stop", "DecompileStudioD0", "-ets"],
    });
    if (caps.d0.pktmon) commands.push({
      bin: caps.d0.pktmon,
      start: ["start", "--capture", "--pkt-size", "128", "--file-name", "d0-network.etl", "--file-size", "128"],
      stop: ["stop"],
    });
    return { ...base, commands, durationSec: clampD2Duration(durationSec), requiresAdmin: true, requiresApproval: true, limitations: [
      lim("admin_required", "D0 ETW/PktMon için yönetici yetkisi gerekir."),
      lim("system_wide_capture", "D0 sistem genelinde kayıt alır; çıktılar hassas veri içerebilir.", "warning"),
    ] };
  }

  const level1 = level === "D1";
  if (level1 && !caps.d1.available) return fail("frida_missing", "Frida kurulu değil; D1 gözlem atlandı.", { available: false });
  if (!level1 && !caps.d2.available) return fail("ttd_missing", "TTD kurulu değil; D2 kayıt atlandı.", { available: false });
  if (!target || /^(\d+|0x[0-9a-f]+)$/i.test(target)) return fail("target_name_required", "Hedef süreç adı gereklidir.");

  if (level1) {
    const frida = buildReadOnlyFridaScript({ moduleName: moduleName || target, rvas });
    if (!frida.attachedCount) return fail("no_valid_rvas", "Geçerli RVA bulunamadı.");
    if (!frida.verification.ok) return fail("script_rejected", "Script salt-okunur doğrulamasından geçemedi.");
    const command = caps.d1.frida
      ? { bin: caps.d1.frida, args: ["-n", target, "-l", "<script.js>"] }
      : { bin: caps.d1.fridaTrace, args: ["-n", target, "-S", "<script.js>"] };
    return { ...base, ...frida, command, durationSec: clampD2Duration(durationSec), requiresApproval: true, limitations: [
      lim("instrumentation_footprint", "Frida sürece ajan enjekte eder ve Interceptor bellekteki kodu geçici olarak değiştirir.", "warning"),
    ] };
  }

  const seconds = clampD2Duration(durationSec);
  return { ...base, durationSec: seconds, requiresAdmin: true, requiresApproval: true, command: {
    bin: caps.d2.ttd,
    start: ["-out", "d2-trace", "-ring", "-maxFile", "1024", "-attach", "<PID>"],
    stop: ["-stop", "<PID>"],
    stopAfterSec: seconds,
  }, limitations: [
    lim("ttd_footprint", "TTD sürece kaydedici enjekte eder; iz dosyası hassas bellek verisi içerebilir.", "warning"),
    lim("pid_verification", "<PID> çalıştırılmadan önce hedef süreç adıyla eşleştiği doğrulanmalıdır."),
  ] };
}
