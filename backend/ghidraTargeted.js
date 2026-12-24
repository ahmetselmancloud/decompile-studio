import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WORKSPACE_DIR } from "../config/defaults.js";
import { getGhidraServer } from "./ghidraServer.js";
import { computeDynamicHeapGb } from "./workerGuard.js";

export const DECOMP_CACHE_VERSION = 3;
export const OVERSIZED_FN_BYTES = 65536;
export const DECOMPILE_TIMEOUT_SECS = 20;

export const FAST_ANALYSIS_SCRIPT_SOURCE = `import ghidra.app.script.GhidraScript;
import java.util.Map;

public class ReaFastAnalysis extends GhidraScript {
    private static final String[] SLOW = {
        "Decompiler Switch Analysis",
        "Decompiler Parameter ID",
        "Aggressive Instruction Finder",
        "Embedded Media"
    };

    @Override
    public void run() throws Exception {
        Map<String, String> options = getCurrentAnalysisOptionsAndValues(currentProgram);
        for (String name : SLOW) {
            if (options.containsKey(name)) {
                setAnalysisOption(currentProgram, name, "false");
            }
        }
    }
}
`;

/**
 * Windows'ta .bat dosyasını çalıştırmak için cmd.exe'nin tam yolunu bulur.
 */
export function resolveWindowsCommandShell(env = process.env) {
  const root = env.SystemRoot || env.windir || "C:\\Windows";
  const candidates = [env.ComSpec, path.join(root, "System32", "cmd.exe")].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // try next candidate
    }
  }
  return "cmd.exe";
}

const SERVER_SCRIPT = "ReaPersistentServer.java";
const SERVER_SCRIPT_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), "ghidraScripts", SERVER_SCRIPT);

const projectQueues = new Map();

function enqueueForProject(key, taskFn) {
  const prev = projectQueues.get(key) || Promise.resolve();
  const next = prev.then(taskFn, taskFn);
  projectQueues.set(
    key,
    next.catch(() => {}),
  );
  return next;
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (d) => hash.update(d));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

/** Bu dosyanın Ghidra projesi hazır mı? Hazır değilse ilk fonksiyon tüm dosyanın içe aktarılmasını bekler. */
export async function hasGhidraProject(filePath) {
  return fs.existsSync(path.join(WORKSPACE_DIR, "ghidra-cache", await quickFileFingerprint(filePath), `.imported.v${DECOMP_CACHE_VERSION}.ok`));
}

export async function quickFileFingerprint(filePath) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    const len = Math.min(size, 65536);
    const hash = crypto.createHash("sha256").update(`${size}:${Math.trunc(mtimeMs)}:`);
    for (const pos of [0, Math.max(0, size - len)]) {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await handle.read(buf, 0, len, pos);
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex").slice(0, 16);
  } finally {
    await handle.close();
  }
}

function normalizeRvaHex(rvaInput) {
  const s = String(rvaInput || "").trim().toLowerCase();
  const num = s.startsWith("0x") ? Number.parseInt(s.slice(2), 16) : Number(rvaInput);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Geçersiz RVA adresi: ${rvaInput}`);
  }
  return `0x${num.toString(16)}`;
}

function sanitizeCIdentifier(label) {
  return (
    String(label || "")
      .replaceAll("::", "__")
      .replace(/[^A-Za-z0-9_]/g, "_")
      .replace(/^_+/, "")
      .slice(0, 72) || "fn_resolved"
  );
}

const CALL_TOKEN = /\b(?:func_0x|FUN_)([0-9a-fA-F]{5,16})\b/g;
const toRva = (hex, imageBase) => {
  const abs = Number.parseInt(hex, 16);
  return abs >= imageBase ? abs - imageBase : abs;
};

/** Ham C kodunun adıyla andığı fonksiyonlar: ad değişince yalnızca bu listede geçen kodlar yenilenir. */
export function referencedSymbols(rawC, imageBaseHex) {
  const base = Number.parseInt(imageBaseHex || "0", 16) || 0;
  return [...new Set([...String(rawC || "").matchAll(CALL_TOKEN)].map((m) => toRva(m[1], base)))];
}

/** `lineMap`: ham C satırı → [en küçük, en büyük RVA]; dönen harita temizlenmiş koddaki satırlara göredir. */
export function enrichGhidraC(rawC, imageBaseHex, il2cppIndex, lineMap = []) {
  if (!rawC) return { code: "", resolvedCalls: [], sourceHints: [], lineMap: [] };
  const imageBase = imageBaseHex ? Number.parseInt(imageBaseHex, 16) : 0;
  const resolvedCalls = [];
  const seenCalls = new Set();
  const sourceHints = new Set();

  // Satırlar silinip kaydığı için eşlenen satırın sonuna işaret konur ve en sonda geri okunur.
  const marks = new Map((lineMap || []).map((row, i) => [row[0], i]));
  const marked = marks.size
    ? rawC.split("\n").map((line, i) => (marks.has(i) ? `${line.trimEnd()}\u0001${marks.get(i)}\u0002` : line)).join("\n")
    : rawC;
  const strippedRaw = marked
    .replace(
      /\/\*\s*WARNING:\s*(?:Removing unreachable block|Possible PIC construction|Globals starting with|Restarting|Type propagation|Subroutine does not return|Treating indirect jump)[\s\S]*?\*\/[ \t]*\r?\n?/g,
      "",
    )
    .replace(/^[ \t]+\r?$/gm, "")
    .replace(/\n{3,}/g, "\n\n");

  const named = strippedRaw.replace(CALL_TOKEN, (full, hex) => {
    const rva = toRva(hex, imageBase);
    const label = il2cppIndex?.resolveAddressLabel?.(rva);
    if (!label) return `${full}_rva_0x${rva.toString(16)}`;

    const usym = il2cppIndex?.lookupSourceAtRva?.(rva);
    if (usym?.file) sourceHints.add(`${usym.file}:${usym.line}`);
    if (!seenCalls.has(label)) {
      seenCalls.add(label);
      resolvedCalls.push({ rva: `0x${rva.toString(16)}`, label });
    }
    if (label === `sub_${rva.toString(16)}`) return label;
    return `${sanitizeCIdentifier(label)} /* 0x${rva.toString(16)} */`;
  });
  const outMap = [];
  // Silinen uyarı satırının işareti boş satırda kalabilir; baştaki boş satırlar işaretleriyle birlikte atılır.
  const code = named
    .replace(/^(?:\s|\u0001\d+\u0002)+/, "")
    .trimEnd()
    .split("\n")
    .map((line, i) =>
      line.replace(/\u0001(\d+)\u0002/g, (_, k) => {
        if (!line.startsWith("\u0001")) outMap.push([i, lineMap[k][1], lineMap[k][2]]);
        return "";
      }),
    )
    .join("\n");

  return {
    code,
    lineMap: outMap,
    resolvedCalls,
    sourceHints: [...sourceHints].slice(0, 20),
  };
}

function createJsonCacheAdapter(decompCachePath) {
  const load = () => {
    try {
      return fs.existsSync(decompCachePath)
        ? JSON.parse(fs.readFileSync(decompCachePath, "utf8")) || {}
        : {};
    } catch {
      return {};
    }
  };
  const save = (obj) => {
    const tmp = `${decompCachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, decompCachePath);
  };
  return {
    getDecompileCache(key) {
      const entry = load()[key];
      if (!entry) return { hit: false, quarantined: false, failCount: 0, code: "", meta: {} };
      return {
        hit: Boolean(entry.rawC && entry.v === DECOMP_CACHE_VERSION),
        quarantined: Boolean(entry.quarantined),
        failCount: Number(entry.failCount || 0),
        errorCode: entry.errorCode || null,
        code: entry.rawC || "",
        meta: { imageBaseHex: entry.imageBaseHex || "0", body: entry.body || "" },
      };
    },
    putDecompileSuccess({ cacheKey, code, meta = {} }) {
      const obj = load();
      obj[cacheKey] = {
        rawC: code,
        imageBaseHex: meta.imageBaseHex || "0",
        body: meta.body || "",
        v: DECOMP_CACHE_VERSION,
        failCount: 0,
        quarantined: false,
      };
      save(obj);
    },
    recordDecompileFailure({ cacheKey, errorCode = "error", quarantineThreshold = 2 }) {
      const obj = load();
      const prev = obj[cacheKey] || {};
      const failCount = Number(prev.failCount || 0) + 1;
      const quarantined = failCount >= quarantineThreshold;
      obj[cacheKey] = { ...prev, v: DECOMP_CACHE_VERSION, failCount, quarantined, errorCode };
      save(obj);
      return { failCount, quarantined, errorCode };
    },
  };
}

/** analyzeHeadless komut satırı: içe aktarma modunda proje, betik bitince kaydedilir. */
function ghidraLaunch({ settings, headlessBat, cacheBase, projName, binaryPath, scriptsDir, heapGb, importing }) {
  const args = [
    cacheBase,
    projName,
    ...(importing
      ? ["-import", binaryPath, "-preScript", "ReaFastAnalysis.java", "-noanalysis"]
      : ["-process", path.basename(binaryPath), "-noanalysis", "-readOnly"]),
    "-scriptPath",
    scriptsDir,
    "-postScript",
    SERVER_SCRIPT,
    OVERSIZED_FN_BYTES,
    DECOMPILE_TIMEOUT_SECS,
  ];
  const env = { ...process.env };
  if (!env.MAXMEM) env.MAXMEM = `${heapGb}G`;
  if (settings?.javaHome && fs.existsSync(settings.javaHome)) {
    env.JAVA_HOME = settings.javaHome;
    const javaBin = path.join(settings.javaHome, "bin");
    if (fs.existsSync(javaBin)) {
      env.PATH = `${javaBin}${path.delimiter}${env.PATH || ""}`;
    }
  }
  delete env.ELECTRON_RUN_AS_NODE;

  const quoteCmdArg = (s) => {
    const str = String(s);
    if (/[\r\n"&|<>^%]/.test(str)) {
      throw new Error(`Ghidra komut argümanı güvensiz karakter içeriyor: ${str}`);
    }
    return `"${str}"`;
  };

  const useWinShell = process.platform === "win32";
  const spawnCmd = useWinShell ? resolveWindowsCommandShell(env) : headlessBat;
  const spawnArgs = useWinShell
    ? ["/d", "/s", "/c", `"${[headlessBat, ...args].map(quoteCmdArg).join(" ")}"`]
    : args;

  if (useWinShell) {
    env.ComSpec = spawnCmd;
    if (path.isAbsolute(spawnCmd)) {
      const shellDir = path.dirname(spawnCmd);
      const pathParts = String(env.PATH || "").split(path.delimiter);
      if (!pathParts.some((part) => part.toLowerCase() === shellDir.toLowerCase())) {
        env.PATH = `${shellDir}${path.delimiter}${env.PATH || ""}`;
      }
    }
  }
  return {
    command: spawnCmd,
    args: spawnArgs,
    options: { env, memoryLimitMb: (heapGb + 2) * 1024, windowsVerbatimArguments: useWinShell },
  };
}

/**
 * Yerel Ghidra headless aracını kullanarak hedeflenen RVA fonksiyonlarını
 * hızlı pre-script + dinamik heap + Windows Job Object + karantina korumasıyla C koduna çevirir.
 */
export async function decompileTargetedWithGhidra({
  settings,
  binaryPath,
  rvas,
  il2cppIndex = null,
  indexStore = null,
  forceOversized = false,
  needLineMap = false,
  signal = null,
  onProgress = () => {},
  timeoutMs = 150_000,
}) {
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    throw new Error(`Native ikili dosya bulunamadı: ${binaryPath}`);
  }
  const ghidraDir = settings?.ghidraInstallDir;
  const headlessBat = ghidraDir
    ? path.join(ghidraDir, "support", process.platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless")
    : "";
  if (!headlessBat || !fs.existsSync(headlessBat)) {
    throw new Error(
      `Ghidra kurulumu bulunamadı (${ghidraDir || "boş"}). Ayarlar -> GHIDRA_INSTALL_DIR yolunu kontrol edin.`,
    );
  }

  const normalizedRvas = [...new Set((rvas || []).map(normalizeRvaHex))].slice(0, 6);
  if (normalizedRvas.length === 0) {
    throw new Error("Decompile edilecek en az bir RVA adresi gerekli.");
  }

  const fingerprint = await quickFileFingerprint(binaryPath);
  const cacheBase = path.join(WORKSPACE_DIR, "ghidra-cache", fingerprint);
  const scriptsDir = path.join(WORKSPACE_DIR, "ghidra-cache", "_scripts");
  const decompCachePath = path.join(cacheBase, "decomp-cache.json");
  const importedMarker = path.join(cacheBase, `.imported.v${DECOMP_CACHE_VERSION}.ok`);

  fs.mkdirSync(cacheBase, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  // Betik klasörü paketin dışında olmalı: Ghidra gerçek ve yazılabilir bir yol ister.
  for (const [name, source] of [
    [SERVER_SCRIPT, fs.readFileSync(SERVER_SCRIPT_PATH, "utf8")],
    ["ReaFastAnalysis.java", FAST_ANALYSIS_SCRIPT_SOURCE],
  ]) {
    const target = path.join(scriptsDir, name);
    if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== source) fs.writeFileSync(target, source, "utf8");
  }

  const store = indexStore || createJsonCacheAdapter(decompCachePath);
  const keyOf = (rva) => `ghidra:v${DECOMP_CACHE_VERSION}:${fingerprint}:${rva}`;
  // `rva` yerine "module" içe aktarma hatasını modül düzeyinde kaydeder.
  const recordFailure = (rva, errorCode, meta = {}) =>
    store.recordDecompileFailure({
      cacheKey: keyOf(rva),
      moduleFingerprint: fingerprint,
      rva,
      analyzer: "ghidra",
      errorCode,
      meta,
    });
  const saveSuccess = (item) =>
    store.putDecompileSuccess({
      cacheKey: keyOf(item.rva),
      moduleFingerprint: fingerprint,
      rva: item.rva,
      analyzer: "ghidra",
      analyzerVersion: `v${DECOMP_CACHE_VERSION}`,
      code: item.rawC,
      meta: {
        imageBaseHex: item.imageBaseHex,
        body: item.body,
        lineMap: item.lineMap ?? [],
        referenced_symbols: referencedSymbols(item.rawC, item.imageBaseHex),
      },
    });
  // Satır haritası olmayan eski kayıt, yalnızca haritayı isteyen görünüm için yeniden üretilir.
  const usable = (hit) => hit?.hit && hit.code && (!needLineMap || hit.meta?.lineMap);
  const fromCache = (rva, hit) => ({
    rva,
    cached: true,
    body: hit.meta?.body || "",
    referenced: hit.meta?.referenced_symbols ?? [],
    ...enrichGhidraC(hit.code, hit.meta?.imageBaseHex || "0", il2cppIndex, hit.meta?.lineMap),
  });
  const outMap = new Map();
  const pending = [];

  for (const rva of normalizedRvas) {
    const hit = store.getDecompileCache(keyOf(rva));
    if (hit?.quarantined) {
      outMap.set(rva, {
        rva,
        cached: true,
        quarantined: true,
        body: "",
        code: `/* ${rva} tekrarlayan zaman aşımı/hata nedeniyle karantinaya alındı */`,
        resolvedCalls: [],
        sourceHints: [],
        limitations: [
          {
            code: "quarantined",
            severity: "warning",
            message: `${rva} fonksiyonu tekrarlayan hatalar nedeniyle karantinada.`,
          },
        ],
      });
    } else if (usable(hit)) {
        outMap.set(rva, fromCache(rva, hit));
    } else {
      pending.push(rva);
    }
  }

  if (pending.length === 0) {
    return normalizedRvas.map((r) => outMap.get(r));
  }

  await enqueueForProject(cacheBase, async () => {
    const stillMissing = [];
    for (const rva of pending) {
      const hit = store.getDecompileCache(keyOf(rva));
      if (hit?.quarantined) {
        outMap.set(rva, {
          rva,
          cached: true,
          quarantined: true,
          body: "",
          code: `/* ${rva} karantinaya alındı */`,
          resolvedCalls: [],
          sourceHints: [],
          limitations: [{ code: "quarantined", severity: "warning", message: `${rva} karantinada.` }],
        });
      } else if (usable(hit)) {
        outMap.set(rva, fromCache(rva, hit));
      } else {
        stillMissing.push(rva);
      }
    }
    if (stillMissing.length === 0) return;

    const projName = "target_proj";
    const binName = path.basename(binaryPath);
    const hasExisting =
      fs.existsSync(importedMarker) && fs.existsSync(path.join(cacheBase, `${projName}.gpr`));

    onProgress(
      hasExisting
        ? `Ghidra sıcak oturumla ${stillMissing.length} fonksiyon C koduna çevriliyor...`
        : `Ghidra ilk kez ${binName} indeksliyor ve fonksiyonları çeviriyor...`,
    );

    const heapGb = computeDynamicHeapGb(fs.statSync(binaryPath).size);
    const launch = (importing) => () =>
      ghidraLaunch({ settings, headlessBat, cacheBase, projName, binaryPath, scriptsDir, heapGb, importing });
    if (!hasExisting) {
      for (const f of [`${projName}.gpr`, `${projName}.rep`, ".imported.ok", "analysed.ok"]) {
        fs.rmSync(path.join(cacheBase, f), { recursive: true, force: true });
      }
    }
    const server = getGhidraServer(cacheBase, launch(!hasExisting));
    const res = await server.request({ rvas: stillMissing, force: forceOversized, timeoutMs, signal });
    const parsed = res.items;

    if (res.aborted) throw new Error("İşlem kullanıcı tarafından durduruldu.");
    if (res.timedOut) {
      const secs = Math.round(timeoutMs / 1000);
      for (const item of parsed.values()) if (item.status === "ok" && item.rawC) saveSuccess(item);
      // Fonksiyonlar sırayla işlenir: takılan, sonucu olmayan ilk fonksiyondur. İçe aktarma
      // bitmeden süre dolduysa suç modülündür; sağlam fonksiyonlar karantinaya girmemeli.
      const stuck = hasExisting || parsed.size > 0 ? stillMissing.find((rva) => !parsed.has(rva)) : null;
      if (stuck) recordFailure(stuck, "timeout");
      else recordFailure("module", "import_timeout");
      throw new Error(
        stuck
          ? `Ghidra hedef decompile zaman aşımına uğradı (${stuck}, ${secs} sn).`
          : `Ghidra modülü içe aktarırken zaman aşımına uğradı (${secs} sn).`,
      );
    }
    if (res.exit) {
      if (res.exit.oomSuspected || server.log.includes("OutOfMemoryError")) {
        if (!hasExisting) recordFailure("module", "import_oom");
        throw new Error(`Ghidra bellek tavanını aştı (${heapGb + 2} GB Job Object limiti).`);
      }
      if (parsed.size === 0) {
        throw new Error(
          `Ghidra headless hatası (kod=${res.exit.code}): ${(res.exit.stderr.trim() || server.log).slice(-600)}`,
        );
      }
    }

    if (!hasExisting) {
      // Sonuç hemen döner. Proje, kuyruktaki bir sonraki istekten önce kaydedilir ve kalıcı süreç hazırlanır.
      enqueueForProject(cacheBase, async () => {
        const exit = await server.finish();
        if (exit.code !== 0 || !fs.existsSync(path.join(cacheBase, `${projName}.gpr`))) return;
        fs.writeFileSync(importedMarker, new Date().toISOString(), "utf8");
        getGhidraServer(cacheBase, launch(false));
      }).catch((err) => onProgress(`Ghidra projesi kaydedilemedi: ${err?.message || err}`));
    }

    for (const rva of stillMissing) {
      const item = parsed.get(rva);
      if (item?.status === "ok" && item.rawC) {
        saveSuccess(item);
        outMap.set(rva, {
          rva,
          cached: false,
          body: item.body || "",
          referenced: referencedSymbols(item.rawC, item.imageBaseHex),
          ...enrichGhidraC(item.rawC, item.imageBaseHex, il2cppIndex, item.lineMap),
        });
      } else if (item?.status === "deferred") {
        outMap.set(rva, {
          rva,
          cached: false,
          deferred: true,
          body: "",
          code: `/* ${rva} fonksiyonu > 64 KiB (${item.byteSize} bayt) olduğu için ertelendi */`,
          resolvedCalls: [],
          sourceHints: [],
          limitations: [
            {
              code: "oversized_deferred",
              severity: "info",
              message: `Fonksiyon ${item.byteSize} bayt (> 64 KiB) olduğu için otomatik decompile ertelendi.`,
            },
          ],
        });
      } else {
        const errorCode = item?.errorCode || "no_output";
        const errorMessage = item?.errorMessage || "Ghidra çıktısı üretilemedi";
        const fail = recordFailure(rva, errorCode, { errorMessage });
        outMap.set(rva, {
          rva,
          cached: false,
          quarantined: Boolean(fail?.quarantined),
          body: "",
          code: `/* ${rva} için Ghidra hatası (${errorCode}): ${errorMessage} */`,
          resolvedCalls: [],
          sourceHints: [],
          limitations: [
            {
              code: fail?.quarantined ? "quarantined" : errorCode,
              severity: "warning",
              message: fail?.quarantined
                ? `${rva} tekrarlayan hata nedeniyle karantinaya alındı.`
                : errorMessage,
            },
          ],
        });
      }
    }
  });

  return normalizedRvas.map((r) => outMap.get(r));
}
