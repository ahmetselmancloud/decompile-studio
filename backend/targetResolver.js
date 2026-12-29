import { locale } from "../ui/lib/i18n.js";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { PULLS_DIR, WORKSPACE_DIR } from "../config/defaults.js";
import { jadxWarning } from "./toolCompatibility.js";
import { listAsarEntries, listDirectorySourceFiles } from "./codeExtractor.js";
import { Il2CppIndex } from "./il2cppParser.js";
import { BinaryIndexStore } from "./binaryIndexStore.js";
import { computeQuickFingerprint, hasClrHeader, inspectPeBinary } from "./peInspector.js";
import { isNativeAot } from "./dotnetInspector.js";
import { runIndexJob } from "./indexWorker.js";
import { discoverSuiteBinaries, indexNativeSuite } from "./suiteIndexer.js";
import { linkAsarNativeXEdges, linkIl2CppXEdges, linkSuiteXEdges } from "./crossBoundary.js";
import { inspectFlutterSnapshot } from "./flutterProducer.js";
import { canIndexWithCore, checkDatabase, indexModuleL2, inspectPe, isReaCoreAvailable } from "./reaCoreBridge.js";
import { discoverAsarNativeAddons } from "./jsBundleIndexer.js";
import { extractGoPclntab, extractRustMetadata } from "./nativeSymbols.js";
import { inspectFlutterAot, inspectHermesBytecode, mergeMultiDex, parseDexHeaderAndClasses } from "./dexFastPass.js";
import { analyzeWithRizin, resolveRizinBinary } from "./rizinFast.js";
import { extractZipEntryToFile, listZipEntries, readZipEntryBuffer } from "./zipLite.js";

const execFileAsync = promisify(execFile);

const DEX_SDK_PREFIXES = [
  "android.",
  "androidx.",
  "kotlin.",
  "kotlinx.",
  "java.",
  "javax.",
  "dalvik.",
  "com.google.",
  "com.facebook.",
  "com.unity3d.",
  "com.unity.",
  "com.applovin.",
  "com.ironsource.",
  "com.vungle.",
  "com.chartboost.",
  "com.adjust.",
  "com.appsflyer.",
  "com.bytedance.",
  "com.mbridge.",
  "com.inmobi.",
  "com.smaato.",
  "com.fyber.",
  "com.digitalturbine.",
  "com.tapjoy.",
  "com.adcolony.",
  "io.bidmachine.",
  "okhttp3.",
  "okio.",
  "retrofit2.",
  "com.squareup.",
  "org.chromium.",
  "org.apache.",
  "org.json.",
];

const ABI_PREFERENCE = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"];

export function unwrapReaData(res) {
  if (!res) return null;
  const d = res.data;
  if (!d) return res.text || null;
  if (d.normalized_result !== undefined) return d.normalized_result;
  if (d.result !== undefined) return d.result;
  return d;
}

export function extractViewRows(data) {
  if (Array.isArray(data?.page?.rows)) return data.page.rows;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.rows)) return data.rows;
  return [];
}

export async function listRunningPcApps() {
  const psScript = `
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8;
    Get-Process |
    Where-Object {
      $_.Path -and
      $_.Path -notlike "C:\\Windows\\*" -and
      $_.ProcessName -notin @("conhost", "node", "powershell", "cmd")
    } |
    Select-Object ProcessName, Id, MainWindowTitle, Path |
    ConvertTo-Json -Compress
  `;
  const { stdout } = await execFileAsync(
    "powershell.exe",
    ["-NoProfile", "-Command", psScript],
    { windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
  );
  const trimmed = (stdout || "").trim();
  if (!trimmed) return [];
  const sanitized = trimmed.replace(/[\u0000-\u001f]/g, " ");
  let parsed;
  try {
    parsed = JSON.parse(sanitized);
  } catch (err) {
    throw new Error(`Çalışan uygulama listesi okunamadı: ${err?.message || err}`);
  }
  const arr = Array.isArray(parsed) ? parsed : [parsed];
  arr.sort((a, b) => (b.MainWindowTitle ? 1 : 0) - (a.MainWindowTitle ? 1 : 0));
  const seen = new Set();
  const apps = [];
  for (const item of arr) {
    if (!item?.Path || seen.has(item.Path.toLowerCase())) continue;
    seen.add(item.Path.toLowerCase());
    apps.push({
      pid: item.Id,
      name: item.ProcessName,
      title: item.MainWindowTitle || item.ProcessName,
      hasWindow: Boolean(item.MainWindowTitle),
      path: item.Path,
    });
  }
  return apps;
}

function findUnityIl2CppMetadataInDir(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const d of entries) {
      if (d.isDirectory() && d.name.endsWith("_Data")) {
        const meta = path.join(dir, d.name, "il2cpp_data", "Metadata", "global-metadata.dat");
        if (fs.existsSync(meta)) return meta;
      }
    }
  } catch {
    return null;
  }
  return null;
}

function detectCompanionTarget(inputPath) {
  const stat = fs.statSync(inputPath);
  const ext = path.extname(inputPath).toLowerCase();

  if (stat.isDirectory()) {
    const asarDirect = path.join(inputPath, "resources", "app.asar");
    if (fs.existsSync(asarDirect)) {
      return { kind: "electron", path: asarDirect, containerDir: inputPath, format: "asar" };
    }
    const appDir = path.join(inputPath, "resources", "app");
    if (fs.existsSync(path.join(appDir, "package.json"))) {
      return { kind: "electron", path: appDir, containerDir: inputPath, format: "directory" };
    }
    if (fs.existsSync(path.join(inputPath, "package.json"))) {
      return { kind: "electron", path: inputPath, containerDir: inputPath, format: "directory" };
    }
    const subDirs = fs.readdirSync(inputPath, { withFileTypes: true }).filter((d) => d.isDirectory());
    for (const d of subDirs) {
      if (d.name.endsWith("_Data")) {
        const unityDll = path.join(inputPath, d.name, "Managed", "Assembly-CSharp.dll");
        if (fs.existsSync(unityDll)) {
          return { kind: "managed", path: unityDll, containerDir: inputPath, runtimeHint: "Unity .NET" };
        }
      }
    }
    const gameAssembly = path.join(inputPath, "GameAssembly.dll");
    const il2cppMeta = findUnityIl2CppMetadataInDir(inputPath);
    if (fs.existsSync(gameAssembly)) {
      return {
        kind: "native",
        path: gameAssembly,
        containerDir: inputPath,
        il2cppMetadataPath: il2cppMeta,
        runtimeHint: "Unity IL2CPP (Native)",
      };
    }
    const entries = listDirectorySourceFiles(inputPath, 50);
    if (entries.some((f) => /\.(js|mjs|cjs|ts)$/i.test(f))) {
      return { kind: "electron", path: inputPath, containerDir: inputPath, format: "directory" };
    }
    const suiteProbe = discoverSuiteBinaries(inputPath, { maxModules: 5, maxDepth: 2 });
    if (suiteProbe.totalFound > 0) {
      return { kind: "native-suite", path: inputPath, containerDir: inputPath };
    }
    throw new Error("Klasörde tanınabilir Electron/JS, Unity veya native (EXE/DLL) uygulaması bulunamadı.");
  }

  if (ext === ".apk") {
    return { kind: "android", path: inputPath };
  }
  if (ext === ".asar") {
    return { kind: "electron", path: inputPath, format: "asar" };
  }
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return { kind: "electron", path: path.dirname(inputPath), format: "directory" };
  }

  if (ext === ".exe") {
    const dir = path.dirname(inputPath);
    const base = path.basename(inputPath, ".exe");
    const asarPath = path.join(dir, "resources", "app.asar");
    if (fs.existsSync(asarPath)) {
      return { kind: "electron", path: asarPath, exePath: inputPath, format: "asar" };
    }
    const appDir = path.join(dir, "resources", "app");
    if (fs.existsSync(path.join(appDir, "package.json"))) {
      return { kind: "electron", path: appDir, exePath: inputPath, format: "directory" };
    }
    const unityDll = path.join(dir, `${base}_Data`, "Managed", "Assembly-CSharp.dll");
    if (fs.existsSync(unityDll)) {
      return { kind: "managed", path: unityDll, exePath: inputPath, runtimeHint: "Unity .NET" };
    }
    const gameAssembly = path.join(dir, "GameAssembly.dll");
    if (fs.existsSync(gameAssembly)) {
      return {
        kind: "native",
        path: gameAssembly,
        exePath: inputPath,
        il2cppMetadataPath: findUnityIl2CppMetadataInDir(dir),
        runtimeHint: "Unity IL2CPP (Native)",
      };
    }
    return { kind: "native", path: inputPath };
  }

  if (ext === ".dll") {
    const dir = path.dirname(inputPath);
    const il2cppMeta =
      path.basename(inputPath).toLowerCase() === "gameassembly.dll"
        ? findUnityIl2CppMetadataInDir(dir)
        : null;
    if (il2cppMeta) {
      return {
        kind: "native",
        path: inputPath,
        il2cppMetadataPath: il2cppMeta,
        runtimeHint: "Unity IL2CPP (Native)",
      };
    }
    return { kind: "managed-or-native", path: inputPath };
  }

  return { kind: "native", path: inputPath };
}

/**
 * Aynı klasörde base.apk + split_*.apk şeklinde bölünmüş APK parçalarını bulur.
 */
export function discoverApkBundle(inputApkPath) {
  const dir = path.dirname(inputApkPath);
  const fileName = path.basename(inputApkPath).toLowerCase();
  const isSplitOrBase = fileName === "base.apk" || fileName.startsWith("split_");
  if (!isSplitOrBase) {
    return { baseApk: inputApkPath, allApks: [inputApkPath] };
  }

  let siblings = [];
  try {
    siblings = fs
      .readdirSync(dir)
      .filter((f) => f.toLowerCase().endsWith(".apk"))
      .map((f) => path.join(dir, f));
  } catch {
    return { baseApk: inputApkPath, allApks: [inputApkPath] };
  }

  const baseApk =
    siblings.find((p) => path.basename(p).toLowerCase() === "base.apk") || inputApkPath;
  const splits = siblings.filter(
    (p) =>
      p.toLowerCase() !== baseApk.toLowerCase() &&
      path.basename(p).toLowerCase().startsWith("split_"),
  );
  // arm64 split'i öne al
  splits.sort((a, b) => {
    const aArm = a.toLowerCase().includes("arm64") ? 0 : 1;
    const bArm = b.toLowerCase().includes("arm64") ? 0 : 1;
    return aArm - bArm || a.localeCompare(b);
  });

  return { baseApk, allApks: [baseApk, ...splits] };
}

function pickPreferredAbiEntry(entries, fileName) {
  const matches = entries.filter((e) => {
    const lower = e.name.toLowerCase();
    return lower.startsWith("lib/") && lower.endsWith(`/${fileName.toLowerCase()}`);
  });
  if (matches.length === 0) return null;
  for (const abi of ABI_PREFERENCE) {
    const hit = matches.find((e) => e.name.toLowerCase().includes(`/${abi}/`));
    if (hit) return hit;
  }
  return matches[0];
}

function classifyDexClasses(allClasses, packageName) {
  const total = allClasses.length;
  if (total === 0) return { sdkCount: 0, appCount: 0, obfuscatedCount: 0, warnings: [] };

  const pkgPrefix = packageName
    ? packageName.split(".").slice(0, 2).join(".") + "."
    : "";
  let sdkCount = 0;
  let appCount = 0;
  let obfuscatedCount = 0;

  for (const cls of allClasses) {
    const lower = cls.toLowerCase();
    if (pkgPrefix && lower.startsWith(pkgPrefix.toLowerCase())) {
      appCount++;
    } else if (DEX_SDK_PREFIXES.some((p) => lower.startsWith(p))) {
      sdkCount++;
    }
    const simple = cls.split(/[.$]/).pop() || "";
    if (/^(?:[a-zA-Z]{1,2}|[oO0Il1]{4,}|C[0-9]{3,}[a-z]?)$/.test(simple)) {
      obfuscatedCount++;
    }
  }

  const warnings = [];
  if (total >= 800 && sdkCount / total >= 0.85 && appCount < 80) {
    warnings.push({
      severity: "warning",
      code: "dex_mostly_sdk",
      title: "Java/Kotlin (DEX) sınıflarının neredeyse tamamı reklam/SDK kodu",
      detail: `${total} Java sınıfının ~%${Math.round((sdkCount / total) * 100)}'i üçüncü parti SDK/reklam kütüphanesidir. Oyun/uygulama asıl mantığı native kütüphanede veya Unity/Flutter katmanında olabilir.`,
    });
  }
  if (total >= 200 && obfuscatedCount / total >= 0.25) {
    warnings.push({
      severity: "warning",
      code: "dex_obfuscated",
      title: "ProGuard / R8 kod karartma (obfuscation) algılandı",
      detail: `Java sınıf isimlerinin %${Math.round((obfuscatedCount / total) * 100)}'i kısa/karartılmış (${obfuscatedCount} sınıf). İsimler anlamsız görünüyorsa metin sabitlerinden (strings) veya referanslardan ilerleyin.`,
    });
  }

  return { sdkCount, appCount, obfuscatedCount, warnings };
}

function extractReadableStringsFromBuffer(buf, minLen = 5, maxStrings = 6000) {
  const out = [];
  let start = -1;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b >= 0x20 && b <= 0x7e) {
      if (start < 0) start = i;
    } else {
      if (start >= 0 && i - start >= minLen && i - start <= 280) {
        out.push(buf.subarray(start, i).toString("ascii"));
        if (out.length >= maxStrings) break;
      }
      start = -1;
    }
  }
  return out;
}

function isElfFile(filePath) {
  const fd = fs.openSync(filePath, "r");
  try {
    const magic = Buffer.alloc(4);
    fs.readSync(fd, magic, 0, 4, 0);
    return magic.toString("latin1") === "\x7fELF";
  } finally {
    fs.closeSync(fd);
  }
}

export class TargetSession {
  constructor(reaClient, onProgress = () => {}, { binaryIndexStore = null, onCoverage = () => {} } = {}) {
    this.rea = reaClient;
    this.onProgress = onProgress;
    this.binaryIndexStore = binaryIndexStore;
    this.activeTarget = null;
    this.onCoverage = onCoverage;
    this.l2AbortController = null;
    this.l2Done = null;
  }

  /** ELF/.NET/JNI indeksini ayrı iş parçacığında kurar; `apply` yalnızca hedef hâlâ açıksa çalışır. */
  async _runIndexJob(fingerprintOf, job, apply, prefix = "") {
    if (!this.binaryIndexStore) return null;
    this.l2AbortController ??= new AbortController();
    const { signal } = this.l2AbortController;
    try {
      const store = await this._openIndexStore(`${prefix}${await computeQuickFingerprint(fingerprintOf)}`);
      if (store.dbPath === ":memory:") return null; // iş parçacığı bellekteki dosyayı göremez
      const result = await runIndexJob({ ...job, dbPath: store.dbPath }, { signal, onProgress: this.onProgress });
      if (!signal.aborted) apply(result, store);
      return result;
    } catch (err) {
      if (!signal.aborted) apply({ ok: false, reason: err?.message || String(err) }, null);
      return { ok: false, reason: err?.message || String(err) };
    }
  }

  async openElf(detected) {
    this.onProgress(`ELF kütüphanesi taranıyor: ${path.basename(detected.path)}...`);
    let opened = null;
    await this._runIndexJob(detected.path, { kind: "elf", filePath: detected.path }, (result, store) => (opened = { result, store }));
    if (!opened?.result.ok) throw new Error(`ELF dosyası açılamadı: ${opened?.result.reason || "işlem iptal edildi"}`);
    const { result, store } = opened;
    const coverage = store.getModuleCoverage(result.moduleId);
    this.activeTarget = {
      kind: "native", displayName: path.basename(detected.path), path: detected.path, exePath: null,
      runtimeHint: `Native ELF (${result.arch})`, openInfo: null, overview: { elf: result.info }, peInfo: null,
      indexModuleId: result.moduleId, coverage, l2Stats: coverage.l2Stats, limitations: coverage.limitations,
      ghidraStatus: "idle", reaBinaryOpen: false, procedures: [], explorerItems: null, il2cppIndex: null, warnings: [],
    };
    this.onCoverage(this.activeTarget);
    return this.activeTarget;
  }

  _indexManagedInBackground(target) {
    this.l2Done = this._runIndexJob(target.path, { kind: "dotnet", filePath: target.path }, (result) => {
      if (this.activeTarget !== target) return;
      if (!result.ok) {
        target.warnings.push({ severity: "warning", code: "dotnet_index_failed", title: ".NET çağrı indeksi kurulamadı", detail: result.reason });
        return;
      }
      Object.assign(target, { indexModuleId: result.moduleId, reaBinaryOpen: false, runtimeHint: result.flavor === "readytorun" ? `${target.runtimeHint} · ReadyToRun` : target.runtimeHint });
      this.onProgress(".NET çağrı, metin ve P/Invoke indeksi hazır.");
      this._refreshCoverage(target);
    }, "net-");
  }

  _linkJniInBackground(target) {
    if (!target.zipEntries?.some((e) => e.name.startsWith("lib/") && e.name.endsWith(".so"))) return;
    const job = { kind: "jni", apkPaths: target.apkBundlePaths, cacheDir: target.cacheDir };
    this.l2Done = this._runIndexJob(target.path, job, (result) => {
      if (this.activeTarget !== target) return;
      if (!result.ok) {
        target.warnings.push({ severity: "warning", code: "jni_index_failed", title: "JNI bağları çıkarılamadı", detail: result.reason });
        return;
      }
      target.jni = result;
      this.onProgress(`JNI bağları hazır: ${result.nativeMethods} native metodun ${result.nativeMethods - result.dynamicCount} tanesi .so fonksiyonuna bağlandı.`);
    }, "apk-");
  }

  /** L1+L2'yi ayrı süreçte başlatır. `l1` L1 yazıldığında, `done` iş bittiğinde çözülür; ikisi de reddetmez. */
  _startIndexer({ moduleId, filePath }) {
    this.l2AbortController ??= new AbortController();
    let settleL1;
    const l1 = new Promise((resolve) => (settleL1 = resolve));
    const done = indexModuleL2({
      filePath,
      dbPath: this.binaryIndexStore.dbPath,
      moduleId,
      signal: this.l2AbortController.signal,
      onEvent: (event) => {
        if (event.event === "stage" && event.stage === "L1" && event.status === "done") settleL1(true);
      },
    })
      .catch((err) => ({ ok: false, reason: err?.message || String(err) }))
      .then((res) => {
        settleL1(false);
        return res;
      });
    this.l2Done = done;
    return { l1, done };
  }

  _refreshCoverage(target) {
    const coverage = this.binaryIndexStore.getModuleCoverage(target.indexModuleId);
    if (!coverage) return;
    target.coverage = coverage;
    target.l2Stats = coverage.l2Stats;
    const kept = (target.limitations || []).filter((l) => !String(l.code).startsWith("l2_"));
    const known = new Set(kept.map((l) => l.code));
    target.limitations = [...kept, ...coverage.limitations.filter((l) => !known.has(l.code))];
    this.onCoverage(target);
  }

  /** Eksik L2 indekslerini arka planda sırayla tamamlar; suite'te tüm modüller işlenir. */
  startBackgroundL2Scan(target, runningJob = null) {
    if (!target?.indexModuleId || !this.binaryIndexStore) return null;
    if (!canIndexWithCore(this.binaryIndexStore)) {
      target.limitations = [
        ...(target.limitations || []),
        { code: "l2_not_indexed", severity: "warning", message: "Çağrı/referans indeksi yok: rea-core.exe bulunamadı." },
      ];
      return null;
    }
    this.l2AbortController ??= new AbortController();
    const { signal } = this.l2AbortController;
    const modules = target.suiteModules ?? [{ moduleId: target.indexModuleId, path: target.path }];
    const run = async () => {
      let result = null;
      for (const mod of modules) {
        if (signal.aborted) return { ok: false, cancelled: true };
        if (!runningJob && this.binaryIndexStore.getModuleById(mod.moduleId)?.stageL2 === 1) continue;
        const job = runningJob ?? this._startIndexer({ moduleId: mod.moduleId, filePath: mod.path });
        runningJob = null;
        result = await job.done;
        if (signal.aborted) return { ok: false, cancelled: true };
        if (!result.ok) {
          this.binaryIndexStore.noteError(result.reason);
          target.limitations = [
            ...(target.limitations || []).filter((l) => l.code !== "l2_failed"),
            { code: "l2_failed", severity: "warning", message: `${path.basename(mod.path)} L2 indeksi kurulamadı: ${result.reason}` },
          ];
          this.binaryIndexStore.setStageProgress(mod.moduleId, "L2", "failed", 0, result.reason || "");
        }
        if (this.activeTarget === target && mod.moduleId === target.indexModuleId) this._refreshCoverage(target);
      }
      if (
        !signal.aborted &&
        target.isSuite &&
        target.suiteResolvedLinks?.length &&
        typeof this.binaryIndexStore?.replaceXEdgesBatch === "function"
      ) {
        try {
          linkSuiteXEdges(this.binaryIndexStore, target.suiteModules || [], target.suiteResolvedLinks);
        } catch {
          // suite L2 sonrası xedges yenilemesi opsiyonel
        }
      }
      return result;
    };
    this.l2Done = run().catch((err) => ({ ok: false, reason: err?.message || String(err) }));
    return this.l2Done;
  }

  async _stopIndexing() {
    this.l2AbortController?.abort();
    await this.l2Done;
    this.l2AbortController = null;
    this.l2Done = null;
  }

  _ensureIndexStore() {
    if (!this.binaryIndexStore) {
      this.binaryIndexStore = new BinaryIndexStore();
    }
    return this.binaryIndexStore;
  }

  /** Her hedefin indeksi ayrı dosyadadır; suite klasörü yolundan, tek dosya içeriğinden tanınır. */
  async _openIndexStore(key) {
    const store = this._ensureIndexStore();
    await store.openTarget(key, isReaCoreAvailable() ? { check: checkDatabase } : {});
    return store;
  }

  queryExplorerItems({ query = "", offset = 0, limit = 150, filter = "all" } = {}) {
    const target = this.activeTarget;
    if (!target) {
      return { items: [], total: 0, offset: 0, limit, hasMore: false, coverage: null, limitations: [] };
    }
    // .NET hedefinde gezgin tipleri gösterir; indeks yalnızca arama ve çağrı grafiği içindir.
    if (target.kind === "native" && target.indexModuleId && this.binaryIndexStore) {
      let res;
      try {
        res = this.binaryIndexStore.queryExplorerItems({
          moduleId: target.indexModuleId,
          query,
          offset,
          limit,
          filter,
        });
      } catch (err) {
        this.binaryIndexStore.noteError(err);
        throw err;
      }
      return {
        ...res,
        labels: res.items.map((it) => it.displayLabel),
      };
    }
    const rawItems =
      target.explorerItems ||
      target.files ||
      target.classes ||
      (target.types || []).map((t) => (typeof t === "string" ? t : t.full_name || t.name || String(t))) ||
      [];
    const q = String(query || "").trim().toLowerCase();
    const filtered = q ? rawItems.filter((it) => String(it).toLowerCase().includes(q)) : rawItems;
    const safeOffset = Math.max(0, Number(offset) || 0);
    const safeLimit = Math.min(1000, Math.max(1, Number(limit) || 150));
    const slice = filtered.slice(safeOffset, safeOffset + safeLimit);
    return {
      items: slice.map((label) => ({ displayLabel: String(label) })),
      labels: slice.map((label) => String(label)),
      total: filtered.length,
      offset: safeOffset,
      limit: safeLimit,
      hasMore: safeOffset + slice.length < filtered.length,
      coverage: target.coverage || null,
      limitations: target.limitations || [],
    };
  }

  async closeCurrent(settings) {
    await this._stopIndexing();
    if (this.activeTarget?.kind === "native") {
      try {
        await this.rea.callTool(settings, "close_binary", {}, 15_000);
      } catch {
        // ignore
      }
    }
    this.activeTarget = null;
  }

  async openLocalTarget(settings, rawPath, options = {}) {
    if (!rawPath || !fs.existsSync(rawPath)) {
      throw new Error(`Hedef bulunamadı: ${rawPath}`);
    }
    await this.closeCurrent(settings);

    const detected = detectCompanionTarget(rawPath);
    this.onProgress(`Hedef türü algılandı: ${detected.kind} (${path.basename(detected.path)})`);

    if (detected.kind === "android") {
      return await this.openAndroidApk(settings, detected.path, options);
    }
    if (detected.kind === "electron") {
      return await this.openElectronOrJs(settings, detected);
    }
    if (detected.kind === "native-suite") {
      return await this.openNativeSuite(settings, detected);
    }
    // openManaged REA hatalarını uyarıya çevirir, bu yüzden yerel DLL'ler burada ayrılmalı.
    if (detected.kind === "managed-or-native" && !hasClrHeader(detected.path)) {
      return await this.openNative(settings, { ...detected, kind: "native" });
    }
    if (detected.kind === "managed" || detected.kind === "managed-or-native") {
      try {
        return await this.openManaged(settings, detected);
      } catch (err) {
        if (detected.kind === "managed-or-native") {
          this.onProgress(`.NET metadata bulunamadı, native (Ghidra) olarak açılıyor...`);
          return await this.openNative(settings, { ...detected, kind: "native" });
        }
        throw err;
      }
    }
    return await this.openNative(settings, detected);
  }

  async openAndroidApk(settings, rawApkPath, options = {}) {
    const { baseApk, allApks } = discoverApkBundle(rawApkPath);
    const isSplitBundle = allApks.length > 1;
    if (isSplitBundle) {
      this.onProgress(
        `Bölünmüş APK paketi algılandı (${allApks.length} parça: ${allApks.map((p) => path.basename(p)).join(", ")})...`,
      );
    }

    const warnings = [];
    this.onProgress("APK JADX ile inceleniyor (ilk yükleme birkaç saniye sürebilir)...");
    let pkgInfo = {};
    let parentEvidenceId = null;
    let jadxUnusable = false;
    try {
      const pkgRes = await this.rea.callTool(
        settings,
        "inspect_android_package",
        { path: baseApk, detail: "summary" },
        90_000,
      );
      const pkgView = unwrapReaData(pkgRes) || {};
      pkgInfo = pkgView.summary
        ? { ...pkgView.summary, parent_evidence_id: pkgView.parent_evidence_id }
        : pkgView;
      parentEvidenceId = pkgView.parent_evidence_id || pkgRes.data?.evidence_id || null;
    } catch (pkgErr) {
      const warning = jadxWarning(pkgErr, settings?.jadxMcpJar);
      jadxUnusable = Boolean(warning.downloadUrl);
      warnings.push(warning);
    }

    this.onProgress("Java/DEX sınıf listesi taranıyor...");
    let allClasses = [];
    let jadxClassTotal = 0;
    // Yanlış JADX sürümünde ikinci çağrı da reddedilir; sınıf adları aşağıda DEX'ten okunur.
    if (!jadxUnusable) try {
      const clsRes = await this.rea.callTool(
        settings,
        "search_android_classes",
        { path: baseApk, query: "" },
        90_000,
      );
      const clsInfo = unwrapReaData(clsRes) || {};
      allClasses = Array.isArray(clsInfo.matches) ? clsInfo.matches : [];
      jadxClassTotal = clsInfo.total_classes || 0;
    } catch (clsErr) {
      const warning = jadxWarning(clsErr, settings?.jadxMcpJar);
      if (warning.code === "apk_jadx_pkg_timeout") {
        warning.code = "apk_jadx_cls_timeout";
        warning.title = "JADX sınıf listesi zaman aşımına uğradı (IL2CPP / ZIP katmanı yüklendi)";
      }
      if (!warnings.some((w) => w.code === warning.code)) warnings.push(warning);
    }
    const packageName = pkgInfo.package_name || options.packageName || null;

    // Tüm APK parçalarının (base + split_config.*)ZIP dizinlerini hızla tara
    const allZipEntries = [];
    for (const partPath of allApks) {
      try {
        const entries = listZipEntries(partPath);
        for (const e of entries) {
          allZipEntries.push({
            ...e,
            apkPath: partPath,
            apkName: path.basename(partPath),
          });
        }
      } catch {
        // Geçersiz/test amaçlı sahte APK dosyası olabilir; aşağıda REA yedeğine düşülür.
      }
    }

    const runtimeHints = [];
    const engines = {
      il2cpp: false,
      mono: false,
      flutter: false,
      reactNative: false,
      hermes: false,
      webview: false,
      unreal: false,
      godot: false,
      cocos: false,
      nativeLibs: [],
    };

    let il2cppIndex = null;
    let il2cppSoPath = null;
    let il2cppSoEntry = null;
    let monoTarget = null;
    let flutterInfo = null;
    let rnBundle = null;

    const cacheTag = (packageName || path.basename(baseApk, ".apk")).replace(/[^a-zA-Z0-9._-]+/g, "_");
    const appCacheDir = path.join(WORKSPACE_DIR, "cache", cacheTag);

    if (allZipEntries.length > 0) {
      // Native .so envanteri
      const soNames = [...new Set(
        allZipEntries
          .filter((e) => e.name.startsWith("lib/") && e.name.endsWith(".so"))
          .map((e) => path.posix.basename(e.name)),
      )];
      engines.nativeLibs = soNames;

      // 1) Unity IL2CPP kontrolü
      const il2cppMetaEntry = allZipEntries.find(
        (e) => e.name.toLowerCase() === "assets/bin/data/managed/metadata/global-metadata.dat",
      );
      const il2cppLibEntry = pickPreferredAbiEntry(allZipEntries, "libil2cpp.so");
      const il2cppUsymEntry = pickPreferredAbiEntry(allZipEntries, "libil2cpp.usym.so");

      if (il2cppMetaEntry || il2cppLibEntry) {
        engines.il2cpp = true;
        runtimeHints.push("Unity IL2CPP");
        il2cppSoEntry = il2cppLibEntry;

        if (!il2cppMetaEntry) {
          warnings.push({
            severity: "warning",
            code: "il2cpp_no_metadata",
            title: "Unity IL2CPP `global-metadata.dat` bulunamadı",
            detail: "Metadata gizlenmiş veya ayrık pakette olabilir; sınıf/metot adları çözülemedi.",
          });
        } else {
          try {
            this.onProgress("Unity IL2CPP C# metadata çözülüyor...");
            const metaBuf = readZipEntryBuffer(il2cppMetaEntry.apkPath, il2cppMetaEntry);
            il2cppIndex = new Il2CppIndex(metaBuf);

            if (!il2cppIndex.ok) {
              warnings.push({
                severity: "warning",
                code: il2cppIndex.encrypted ? "il2cpp_encrypted_metadata" : "il2cpp_unsupported_metadata",
                title: il2cppIndex.encrypted
                  ? "Unity IL2CPP metadata şifreli / korumalı!"
                  : "Unity IL2CPP metadata ayrıştırılamadı",
                detail: il2cppIndex.reason || "Otomatik C# sembol çözme yapılamadı.",
              });
            } else {
              if (il2cppUsymEntry) {
                try {
                  const usymBuf = readZipEntryBuffer(il2cppUsymEntry.apkPath, il2cppUsymEntry);
                  il2cppIndex.attachUsym(usymBuf);
                } catch {
                  // usym opsiyonel
                }
              }

              if (il2cppLibEntry) {
                try {
                  this.onProgress(`Unity IL2CPP native kütüphanesi (${path.basename(il2cppLibEntry.apkPath)}) hazırlanıyor...`);
                  const abiDir = path.dirname(il2cppLibEntry.name).split("/").pop() || "arm64-v8a";
                  const extractedSo = path.join(appCacheDir, abiDir, "libil2cpp.so");
                  if (
                    !fs.existsSync(extractedSo) ||
                    fs.statSync(extractedSo).size !== il2cppLibEntry.uncompressedSize
                  ) {
                    await extractZipEntryToFile(il2cppLibEntry.apkPath, il2cppLibEntry, extractedSo);
                  }
                  il2cppSoPath = extractedSo;
                  il2cppIndex.attachElfFile(extractedSo);
                } catch (soErr) {
                  warnings.push({
                    severity: "warning",
                    code: "il2cpp_elf_attach_failed",
                    title: "libil2cpp.so adres tablosu kısmen çözülemedi",
                    detail: soErr?.message || String(soErr),
                  });
                }
              } else {
                warnings.push({
                  severity: "warning",
                  code: "il2cpp_no_so",
                  title: "libil2cpp.so eksik (yalnızca base APK olabilir)",
                  detail: "Bölünmüş APK (split_config.arm64_v8a.apk) yanında yoksa C# sınıfları görünür ama C kodu decompile edilemez.",
                });
              }

              const gameAsmCount = il2cppIndex.images.filter((i) => !i.isSdk).length;
              const mappedCount = il2cppIndex.rvaToMethods.size;
              warnings.push({
                severity: "info",
                code: "il2cpp_ready",
                title: `Unity IL2CPP C# Katmanı Çözüldü (v${il2cppIndex.version})`,
                detail: `${gameAsmCount} oyun derlemesi, ${il2cppIndex.types.length} C# sınıfı ve ${mappedCount} native metot adresi çözüldü${il2cppIndex.hasUsym ? " (.cs satır bilgisi dahil)" : ""}. Java tarafı yerine IL2CPP C# araçlarını kullanın.`,
              });
            }
          } catch (err) {
            warnings.push({
              severity: "warning",
              code: "il2cpp_parse_error",
              title: "Unity IL2CPP analizi hata verdi",
              detail: err?.message || String(err),
            });
          }
        }
      }

      // 2) Unity Mono (.NET DLL içinde APK)
      const monoMainEntry = allZipEntries.find(
        (e) =>
          e.name.toLowerCase() === "assets/bin/data/managed/assembly-csharp.dll" ||
          e.name.toLowerCase() === "assets/bin/data/managed/scripts.dll",
      );
      if (monoMainEntry && !engines.il2cpp) {
        engines.mono = true;
        runtimeHints.push("Unity .NET (Mono)");
        try {
          this.onProgress("Unity Mono .NET derlemeleri çıkarılıyor...");
          const monoDir = path.join(appCacheDir, "Managed");
          const dllEntries = allZipEntries.filter(
            (e) =>
              e.name.toLowerCase().startsWith("assets/bin/data/managed/") &&
              e.name.toLowerCase().endsWith(".dll"),
          );
          for (const d of dllEntries) {
            const outDll = path.join(monoDir, path.posix.basename(d.name));
            if (!fs.existsSync(outDll) || fs.statSync(outDll).size !== d.uncompressedSize) {
              await extractZipEntryToFile(d.apkPath, d, outDll);
            }
          }
          const mainDllPath = path.join(monoDir, path.posix.basename(monoMainEntry.name));
          const memRes = await this.rea.callTool(
            settings,
            "inspect_managed_members",
            { path: mainDllPath, detail: "summary" },
            120_000,
          );
          const memInfo = unwrapReaData(memRes) || {};
          const membersEvidenceId = memInfo.parent_evidence_id || memRes.data?.evidence_id || null;
          let monoTypes = [];
          if (membersEvidenceId) {
            const pageRes = await this.rea.callTool(
              settings,
              "inspect_analysis_view",
              {
                source: { kind: "retained-evidence", evidence_id: membersEvidenceId },
                view: { kind: "managed-members", collection: "types", offset: 0, limit: 250 },
              },
              60_000,
            );
            monoTypes = extractViewRows(unwrapReaData(pageRes) || {});
          }
          monoTarget = {
            mainDllPath,
            managedDir: monoDir,
            membersEvidenceId,
            membersSummary: memInfo,
            types: monoTypes,
          };
          warnings.push({
            severity: "info",
            code: "unity_mono_ready",
            title: "Unity .NET (Mono) DLL'leri Çözüldü",
            detail: `${dllEntries.length} yönetilen .NET derlemesi çıkarıldı ve REA .NET motoruyla incelemeye hazır.`,
          });
        } catch (err) {
          warnings.push({
            severity: "warning",
            code: "unity_mono_error",
            title: "Unity Mono .NET DLL'leri açılamadı",
            detail: err?.message || String(err),
          });
        }
      }

      // 3) Flutter (Dart AOT) kontrolü
      const flutterLib = pickPreferredAbiEntry(allZipEntries, "libflutter.so");
      const appLib = pickPreferredAbiEntry(allZipEntries, "libapp.so");
      if (flutterLib || appLib) {
        engines.flutter = true;
        runtimeHints.push("Flutter");
        const targetApkForDart = appLib?.apkPath || flutterLib?.apkPath || baseApk;
        try {
          this.onProgress("Flutter / Dart AOT anlık görüntüsü (libapp.so) analiz ediliyor...");
          let buildFacts = null;
          try {
            const bRes = await this.rea.callTool(
              settings,
              "identify_flutter_build",
              { path: targetApkForDart },
              60_000,
            );
            buildFacts = unwrapReaData(bRes);
          } catch {
            buildFacts = null;
          }
          const aotRes = await this.rea.callTool(
            settings,
            "inspect_dart_aot",
            { path: targetApkForDart, detail: "summary" },
            60_000,
          );
          const aotData = unwrapReaData(aotRes) || {};
          let snapshotInfo = null;
          if (appLib) {
            try {
              const snapBuf = readZipEntryBuffer(appLib.apkPath, appLib, 32 * 1024 * 1024);
              snapshotInfo = inspectFlutterSnapshot(snapBuf);
            } catch {
              snapshotInfo = null;
            }
          }
          flutterInfo = {
            apkPath: targetApkForDart,
            buildFacts,
            summary: aotData.summary || aotData,
            ...(snapshotInfo ? { snapshot: snapshotInfo } : {}),
            parentEvidenceId: aotData.parent_evidence_id || aotRes.data?.evidence_id || null,
          };
          warnings.push({
            severity: "warning",
            code: "flutter_aot",
            title: "Flutter (Dart AOT) Uygulaması Algılandı",
            detail: "Dart kodu libapp.so içinde AOT makine koduna derlenmiştir. Paket URI'leri ve sınıf/metin havuzu token'ları REA ile taranabilir; ancak tam Dart kaynak kodu doğrudan decompile edilemez.",
          });
        } catch (err) {
          warnings.push({
            severity: "warning",
            code: "flutter_aot_error",
            title: "Flutter algılandı ama Dart AOT incelemesi tamamlanamadı",
            detail: err?.message || String(err),
          });
        }
      }

      // 4) React Native / Hermes kontrolü
      const rnBundleEntry = allZipEntries.find(
        (e) => e.name.toLowerCase() === "assets/index.android.bundle",
      );
      const rnLib = pickPreferredAbiEntry(allZipEntries, "libreactnativejni.so");
      if (rnBundleEntry || rnLib) {
        engines.reactNative = true;
        if (rnBundleEntry) {
          try {
            const rawBundle = readZipEntryBuffer(rnBundleEntry.apkPath, rnBundleEntry, 96 * 1024 * 1024);
            // Hermes bytecode magic: c6 1f bc 03 c1 03 19 1f
            const isHermes =
              rawBundle.length >= 8 &&
              rawBundle[0] === 0xc6 &&
              rawBundle[1] === 0x1f &&
              rawBundle[2] === 0xbc &&
              rawBundle[3] === 0x03;
            engines.hermes = isHermes;
            runtimeHints.push(isHermes ? "React Native (Hermes Bytecode)" : "React Native (JS Bundle)");

            if (isHermes) {
              const strings = extractReadableStringsFromBuffer(rawBundle, 5, 12_000);
              rnBundle = { mode: "hermes", strings, text: null, entryName: rnBundleEntry.name };
              warnings.push({
                severity: "warning",
                code: "react_native_hermes",
                title: "React Native + Hermes Bytecode (.hbc) Algılandı",
                detail: `assets/index.android.bundle ikili Hermes bytecode formatında (${strings.length}+ metin çıkarıldı). String/API/bileşen adları aranabilir; tam JS decompile için harici hermes-dec aracı gerekir.`,
              });
            } else {
              const jsText = rawBundle.toString("utf8");
              rnBundle = { mode: "js", strings: [], text: jsText, entryName: rnBundleEntry.name };
              warnings.push({
                severity: "info",
                code: "react_native_plain_js",
                title: "React Native (Düz JavaScript Bundle) Çözüldü",
                detail: `${rnBundleEntry.name} okunabilir JS/Metro bundle içeriyor ve doğrudan aranabilir.`,
              });
            }
          } catch (err) {
            runtimeHints.push("React Native");
            warnings.push({
              severity: "warning",
              code: "react_native_error",
              title: "React Native bundle okunamadı",
              detail: err?.message || String(err),
            });
          }
        } else {
          runtimeHints.push("React Native");
          warnings.push({
            severity: "warning",
            code: "react_native_no_bundle",
            title: "React Native algılandı ama index.android.bundle bulunamadı",
            detail: "Bundle uzaktan indiriliyor (CodePush) veya farklı asset konumunda olabilir.",
          });
        }
      }

      // 5) Cordova / Capacitor / WebView
      const webIndex = allZipEntries.find((e) =>
        /^(?:assets\/(?:www|public)\/index\.html)$/i.test(e.name),
      );
      if (webIndex) {
        engines.webview = true;
        runtimeHints.push("Cordova / Capacitor (WebView)");
        warnings.push({
          severity: "info",
          code: "webview_assets",
          title: "WebView / Hibrit HTML+JS Varlıkları Bulundu",
          detail: `${webIndex.name} ve web dosyaları list_apk_assets / read_apk_asset ile doğrudan okunabilir.`,
        });
      }

      // 6) Unreal / Godot / Cocos2d
      if (soNames.some((s) => /^lib(?:ue4|unreal)\.so$/i.test(s))) {
        engines.unreal = true;
        runtimeHints.push("Unreal Engine");
        warnings.push({
          severity: "warning",
          code: "engine_unreal",
          title: "Unreal Engine (Native C++) Algılandı",
          detail: "Oyun mantığı dev native .so içindedir; varlıklar şifreli .pak olabilir. Hedefli yerel Ghidra ile sembol/RVA decompile yapılabilir.",
        });
      }
      if (soNames.some((s) => /godot/i.test(s))) {
        engines.godot = true;
        runtimeHints.push("Godot Engine");
        warnings.push({
          severity: "warning",
          code: "engine_godot",
          title: "Godot Engine Algılandı",
          detail: "GDScript/varlıklar .pck içinde tutulur; motor C++ kısmı native .so içindedir.",
        });
      }
      if (soNames.some((s) => /cocos2d/i.test(s))) {
        engines.cocos = true;
        runtimeHints.push("Cocos2d");
        warnings.push({
          severity: "warning",
          code: "engine_cocos",
          title: "Cocos2d / .jsc Algılandı",
          detail: "Oyun mantığı native C++ .so veya şifreli .jsc scriptlerinde olabilir.",
        });
      }
    } else {
      // ZIP değil (ör. birim testindeki sahte .apk) → eski REA open_binary özet yedeği
      try {
        await this.rea.callTool(settings, "open_binary", { path: baseApk }, 60_000);
        const artRes = await this.rea.callTool(settings, "inspect_artifact", { detail: "summary" }, 60_000);
        const artText = JSON.stringify(artRes.data || {});
        if (artText.includes("libflutter.so")) {
          engines.flutter = true;
          runtimeHints.push("Flutter");
        }
        if (artText.includes("libil2cpp.so")) {
          engines.il2cpp = true;
          runtimeHints.push("Unity IL2CPP");
        }
        if (artText.includes("libreactnativejni.so") || artText.includes("index.android.bundle")) {
          engines.reactNative = true;
          runtimeHints.push("React Native");
        }
        await this.rea.callTool(settings, "close_binary", {}, 15_000);
      } catch {
        // optional hint
      }
    }

    // JADX araması yalnızca ilk sayfayı (256 sınıf) döndürür; kalan sınıflar doğrudan DEX dosyalarından okunur.
    const dexEntries = allZipEntries.filter((e) => /(?:^|\/)classes\d*\.dex$/i.test(e.name));
    if (dexEntries.length > 0) {
      try {
        const merged = mergeMultiDex(
          dexEntries.map((e) => ({ ...parseDexHeaderAndClasses(readZipEntryBuffer(e.apkPath, e)), name: e.name })),
        );
        allClasses = [...new Set([...allClasses, ...merged.classes])].sort();
      } catch {
        // Eksik kalan liste aşağıda uyarı olarak gösterilir.
      }
    }
    if (allClasses.length < jadxClassTotal) {
      warnings.push({
        severity: "warning",
        code: "dex_classes_partial",
        title: "Java sınıf listesi eksik",
        detail: `DEX dosyaları okunamadı; ${jadxClassTotal} sınıfın yalnızca ${allClasses.length} tanesi listeleniyor. Listede olmayan bir sınıfı sohbette tam adıyla isteyin.`,
      });
    }
    if (rnBundle?.buffer) {
      const hbc = inspectHermesBytecode(rnBundle.buffer);
      if (hbc.ok) {
        rnBundle.hermes = hbc;
        runtimeHints.push(`Hermes HBC v${hbc.version}${hbc.isHermesV1 ? " (V1)" : ""}`);
      }
    }
    if (engines.flutter && allZipEntries.length > 0) {
      const fl = inspectFlutterAot({ zipEntries: allZipEntries });
      if (fl.dartVersionHint) runtimeHints.push(`Dart ${fl.dartVersionHint}`);
    }

    // DEX gürültü ve karartma (ProGuard/R8) uyarıları
    const dexStats = classifyDexClasses(allClasses, packageName);
    for (const w of dexStats.warnings) {
      warnings.push(w);
    }

    // Gezginde gösterilecek birincil liste
    let explorerItems = allClasses;
    let primaryLayer = "android-dex";
    if (il2cppIndex?.ok) {
      explorerItems = il2cppIndex.getExplorerItems(6000);
      primaryLayer = "unity-il2cpp";
    } else if (monoTarget?.types?.length) {
      explorerItems = monoTarget.types.map((t) =>
        `[Mono] ${typeof t === "string" ? t : t.full_name || t.name || String(t)}`,
      );
      primaryLayer = "unity-mono";
    }

    this.activeTarget = {
      kind: "android",
      displayName: packageName || path.basename(baseApk),
      path: baseApk,
      apkBundlePaths: allApks,
      zipEntries: allZipEntries,
      cacheDir: appCacheDir,
      packageName,
      versionName: pkgInfo.version_name || null,
      classCount: pkgInfo.class_count ?? allClasses.length,
      resourceCount: pkgInfo.resource_count ?? 0,
      permissions: pkgInfo.permissions || [],
      parentEvidenceId,
      runtimeHints,
      engines,
      warnings,
      primaryLayer,
      il2cppIndex,
      il2cppSoPath,
      il2cppSoEntry,
      monoTarget,
      flutterInfo,
      rnBundle,
      classes: allClasses,
      explorerItems,
      sourceOrigin: options.sourceOrigin || "pc-apk",
      adbSerial: options.adbSerial || null,
    };
    this._linkJniInBackground(this.activeTarget);
    return this.activeTarget;
  }

  async openElectronOrJs(settings, detected) {
    this.onProgress("JavaScript / Electron dosyaları taranıyor...");
    let files = [];
    if (detected.format === "asar" || detected.path.toLowerCase().endsWith(".asar")) {
      files = listAsarEntries(detected.path);
    } else {
      files = listDirectorySourceFiles(detected.path, 1500);
    }

    const sourcePaths = files
      .filter((f) => /\.(js|mjs|cjs|ts|tsx|jsx|json)$/i.test(f))
      .slice(0, 120);

    const warnings = [];
    const totalJs = files.filter((f) => /\.(js|mjs|cjs)$/i.test(f)).length;
    if (totalJs > 0 && files.some((f) => /\.min\.js$|\.bundle\.js$|chunk-/i.test(f))) {
      warnings.push({
        severity: "info",
        code: "js_minified_bundle",
        title: "Küçültülmüş / Bundle JS dosyaları mevcut",
        detail: "Bazı dosyalar webpack/vite ile paketlenmiş olabilir; trace_feature ve arama ile ilgili modülü bulup okuyabilirsiniz.",
      });
    }

    this.onProgress(`JavaScript / Electron grafiği çıkarılıyor (${sourcePaths.length} uygulama dosyası)...`);
    const params = {
      input_path: detected.path,
      format: detected.format || "auto",
      detail: "summary",
      integrity_policy: "record-and-continue",
    };
    if (sourcePaths.length > 0) {
      params.source_paths = sourcePaths;
    }

    let info = {};
    let evidenceId = null;
    try {
      const res = await this.rea.callTool(
        settings,
        "analyze_javascript_application",
        params,
        35_000,
      );
      info = unwrapReaData(res) || {};
      evidenceId = info.parent_evidence_id || res.data?.evidence_id || null;
    } catch (jsErr) {
      warnings.push({
        severity: "warning",
        code: "electron_graph_timeout",
        title: "Hızlı dosya modunda açıldı (büyük Electron / JS uygulaması)",
        detail: `${jsErr?.message || String(jsErr)} — ${files.length} uygulama dosyası doğrudan yüklendi; tüm kaynak dosyalarını anında arayıp okuyabilirsin.`,
      });
    }

    const nativeAddons = discoverAsarNativeAddons(detected.path);
    if (nativeAddons.length > 0) {
      warnings.push({
        severity: "info",
        code: "electron_native_addons",
        title: `${nativeAddons.length} native .node eklentisi tespit edildi`,
        detail: `app.asar.unpacked altında native modüller bulundu: ${nativeAddons.slice(0, 6).map((a) => a.name).join(", ")}.`,
      });
    }

    this.activeTarget = {
      kind: "electron",
      displayName: path.basename(detected.exePath || detected.containerDir || detected.path),
      path: detected.path,
      exePath: detected.exePath || null,
      format: detected.format || "auto",
      evidenceId,
      summary: info,
      files,
      nativeAddons,
      warnings,
    };
    if (nativeAddons.length > 0) this._linkAsarAddonsInBackground(this.activeTarget);
    return this.activeTarget;
  }

  _linkAsarAddonsInBackground(target) {
    Promise.resolve().then(async () => {
      try {
        const key = crypto.createHash("sha256").update(path.resolve(target.path).toLowerCase()).digest("hex").slice(0, 16);
        const store = await this._openIndexStore(`asar-${key}`);
        if (this.activeTarget !== target) return;
        const jsMod = store.upsertModule({
          path: target.path, displayName: target.displayName, format: "asar", arch: "js", addrKind: "js_offset",
        });
        const nativeMods = [];
        for (const addon of target.nativeAddons.slice(0, 40)) {
          const pe = addon.path && fs.existsSync(addon.path) ? await inspectPeBinary(addon.path).catch(() => null) : null;
          const saved = store.upsertModule({
            path: addon.path || `${target.path}!${addon.name}`, displayName: addon.name, format: "pe", arch: pe?.arch || "x64",
          });
          nativeMods.push({
            moduleId: saved.id,
            name: addon.name,
            exports: (pe?.exports || []).map((e) => ({ name: e.name, rva: e.rvaNum || 0 })),
          });
        }
        const jsRefs = nativeMods.map((m) => ({
          srcAddr: 0,
          kind: "module_ref",
          addonName: m.name,
          symbol: null,
          file: target.displayName,
        }));
        linkAsarNativeXEdges(store, jsMod.id, nativeMods, jsRefs);
        target.indexModuleId = jsMod.id;
      } catch {
        // ASAR .node xedges arka plan bağlaması opsiyonel
      }
    });
  }

  async openManaged(settings, detected) {
    this.onProgress(".NET / Unity derlemesi inceleniyor...");
    const warnings = [];
    let artInfo = {};
    let memInfo = {};
    let membersEvidenceId = null;

    try {
      const artRes = await this.rea.callTool(
        settings,
        "inspect_managed_artifact",
        { path: detected.path, detail: "summary" },
        45_000,
      );
      artInfo = unwrapReaData(artRes) || {};
    } catch (err) {
      warnings.push({
        severity: "warning",
        code: "managed_artifact_timeout",
        title: ".NET derleme özeti zaman aşımına uğradı (hızlı PE moduna geçildi)",
        detail: err?.message || String(err),
      });
    }

    try {
      const memRes = await this.rea.callTool(
        settings,
        "inspect_managed_members",
        { path: detected.path, detail: "summary" },
        45_000,
      );
      memInfo = unwrapReaData(memRes) || {};
      membersEvidenceId = memInfo.parent_evidence_id || memRes.data?.evidence_id || null;
    } catch (err) {
      warnings.push({
        severity: "warning",
        code: "managed_members_timeout",
        title: ".NET üye taraması zaman aşımına uğradı",
        detail: err?.message || String(err),
      });
    }

    let types = [];
    if (membersEvidenceId) {
      try {
        const pageRes = await this.rea.callTool(
          settings,
          "inspect_analysis_view",
          {
            source: { kind: "retained-evidence", evidence_id: membersEvidenceId },
            view: { kind: "managed-members", collection: "types", offset: 0, limit: 250 },
          },
          30_000,
        );
        const page = unwrapReaData(pageRes) || {};
        types = extractViewRows(page);
      } catch {
        types = [];
      }
    }

    if (types.length === 0) {
      const peInfo = await inspectPeBinary(detected.path);
      if (peInfo?.ok && peInfo.explorerProcedures.length > 0) {
        types = peInfo.explorerProcedures.map((p) => ({ name: p.name, full_name: p.name }));
      }
    }

    this.activeTarget = {
      kind: "managed",
      displayName: path.basename(detected.exePath || detected.path),
      path: detected.path,
      exePath: detected.exePath || null,
      runtimeHint: detected.runtimeHint || ".NET / CLR",
      artifactSummary: artInfo,
      membersSummary: memInfo,
      warnings,
      membersEvidenceId,
      types,
    };
    this._indexManagedInBackground(this.activeTarget);
    return this.activeTarget;
  }

  async openNativeSuite(_settings, detected) {
    this.onProgress(`Çok modüllü Windows uygulama klasörü taranıyor: ${path.basename(detected.path)}...`);
    const dirKey = crypto.createHash("sha256").update(path.resolve(detected.path).toLowerCase()).digest("hex");
    const store = await this._openIndexStore(`suite-${dirKey.slice(0, 16)}`);
    const suite = await indexNativeSuite({
      dirPath: detected.path,
      indexStore: store,
      concurrency: 4,
      maxModules: 250,
      onProgress: ({ phase, done, total }) => {
        if (phase === "inspect" && (done === total || done % 10 === 0)) {
          this.onProgress(`Suite L0/L1 taraması: ${done}/${total} modül`);
        }
      },
    });
    const primary = suite.modules[0] || null;
    const totalFunctions = suite.modules.reduce((sum, m) => sum + (m.functionCount || 0), 0);
    const coverage = primary ? store.getModuleCoverage(primary.moduleId) : null;
    const warnings = suite.limitations
      .filter((l) => l.severity === "warning")
      .map((l) => ({ severity: "warning", code: l.code, title: "Suite kapsam uyarısı", detail: l.message }));

    this.activeTarget = {
      kind: "native",
      isSuite: true,
      displayName: path.basename(detected.path),
      path: primary?.path || detected.path,
      suiteDir: detected.path,
      runtimeHint: `Native Suite (${suite.modules.length} modül · ${totalFunctions.toLocaleString(locale())} fn · %${Math.round((suite.links?.resolutionRatio || 0) * 100)} link)`,
      peInfo: primary?.peInfo || null,
      indexModuleId: primary?.moduleId || null,
      suiteModules: suite.modules.map(({ peInfo: _p, ...m }) => m),
      suiteLinks: suite.links,
      suiteResolvedLinks: suite.resolvedLinks || [],
      ipcHints: suite.ipcHints || [],
      coverage,
      limitations: suite.limitations || [],
      ghidraStatus: "idle",
      reaBinaryOpen: false,
      procedures: primary?.peInfo?.explorerProcedures || [],
      explorerItems: null,
      warnings,
      overview: {
        suite: {
          dirPath: detected.path,
          moduleCount: suite.modules.length,
          totalFunctions,
          links: suite.links,
          ipcHintCount: (suite.ipcHints || []).length,
        },
      },
    };
    this.startBackgroundL2Scan(this.activeTarget);
    return this.activeTarget;
  }

  /** rea-core yoksa L1'i ana süreçte yazar. */
  _writeL1(store, moduleId, peInfo) {
    const allFns = [
      ...(peInfo.functions || []),
      ...(peInfo.imports || []).map((im) => ({
        rva: 0,
        endRva: 0,
        size: 0,
        name: `${im.dll}::${im.name}`,
        nameSource: "import",
        isExternal: true,
      })),
      ...(peInfo.delayImports || []).map((im) => ({
        rva: 0,
        endRva: 0,
        size: 0,
        name: `${im.dll}::${im.name}`,
        nameSource: "delay_import",
        isExternal: true,
      })),
    ];
    store.replaceFunctionsBatch(moduleId, allFns);
    const links = [
      ...(peInfo.imports || []).map((im) => ({
        direction: "import",
        targetModule: im.dll,
        symbolName: im.name,
        ordinal: im.ordinal,
        iatRva: Number(im.iatRva ?? 0),
        kind: "import",
      })),
      ...(peInfo.delayImports || []).map((im) => ({
        direction: "import",
        targetModule: im.dll,
        symbolName: im.name,
        ordinal: im.ordinal,
        iatRva: Number(im.iatRva ?? 0),
        kind: "delay_import",
      })),
      ...(peInfo.exports || []).map((ex) => ({
        direction: "export",
        targetModule: null,
        symbolName: ex.name,
        ordinal: ex.ordinal,
        rva: ex.rvaNum || 0,
        kind: ex.forwarder ? "forwarder" : "export",
      })),
    ];
    store.replaceLinksBatch(moduleId, links);
    if (peInfo.strings?.length) {
      store.replaceStringsBatch(moduleId, peInfo.strings);
    }
  }

  async openNative(settings, detected) {
    if (isElfFile(detected.path)) return await this.openElf(detected);
    this.onProgress("Native ikili dosya Ghidra ile analiz ediliyor (ilk analiz 20-90 sn sürebilir)...");

    let il2cppIndex = null;
    const warnings = [];
    if (isNativeAot(detected.path)) {
      detected = { ...detected, runtimeHint: ".NET NativeAOT" };
      warnings.push({
        severity: "info",
        code: "dotnet_nativeaot",
        title: ".NET NativeAOT uygulaması",
        detail: "C# kodu makine koduna derlenmiş; IL ve tip bilgisi yok. Dosya native yoldan inceleniyor.",
      });
    }
    if (detected.il2cppMetadataPath && fs.existsSync(detected.il2cppMetadataPath)) {
      try {
        this.onProgress("PC Unity IL2CPP global-metadata.dat çözümleniyor...");
        const metaBuf = fs.readFileSync(detected.il2cppMetadataPath);
        il2cppIndex = new Il2CppIndex(metaBuf);
        if (il2cppIndex.ok) {
          il2cppIndex.attachPeFile(detected.path);
          warnings.push({
            severity: "info",
            code: "pc_il2cpp_ready",
            title: `PC Unity IL2CPP C# Katmanı Çözüldü (v${il2cppIndex.version})`,
            detail: `${il2cppIndex.types.length} C# sınıfı ve ${il2cppIndex.rvaToMethods.size} GameAssembly metot adresi eşleştirildi.`,
          });
        } else {
          warnings.push({
            severity: "warning",
            code: "pc_il2cpp_encrypted",
            title: "PC Unity global-metadata.dat şifreli/okunamıyor",
            detail: il2cppIndex.reason || "Standart native fonksiyon analizi kullanılacak.",
          });
        }
      } catch (err) {
        warnings.push({
          severity: "warning",
          code: "pc_il2cpp_err",
          title: "PC Unity IL2CPP metadata çözülemedi",
          detail: err?.message || String(err),
        });
      }
    }

    let peInfo = isReaCoreAvailable() ? await inspectPe(detected.path) : null;
    if (!peInfo?.ok) peInfo = await inspectPeBinary(detected.path);
    const isLargeBinary = Boolean(peInfo?.ok && peInfo.fileSize >= 32 * 1024 * 1024);

    let goInfo = null;
    let rustInfo = null;
    if (peInfo?.ok && isLargeBinary) {
      if (peInfo.engine === "rea-core") {
        const { isGo, goVersion, functionCount } = peInfo.go;
        if (isGo) goInfo = { is_go: true, go_version: goVersion, function_count: functionCount };
      } else {
        try {
          const localGo = await extractGoPclntab(detected.path, peInfo, { maxScanBytes: 8 * 1024 * 1024 });
          if (localGo.ok) goInfo = { is_go: true, go_version: localGo.goVersion, function_count: localGo.functions.length };
        } catch {
          goInfo = null;
        }
      }
      try {
        const localRust = await extractRustMetadata(detected.path, peInfo, { maxBytes: 4 * 1024 * 1024 });
        if (localRust.isRust) rustInfo = { has_auditable_metadata: true, ...localRust };
      } catch {
        rustInfo = null;
      }
    } else if (!isLargeBinary) {
      try {
        const g = await this.rea.callTool(settings, "inspect_go_binary", { path: detected.path }, 10_000);
        goInfo = unwrapReaData(g);
      } catch {
        goInfo = null;
      }
      try {
        const r = await this.rea.callTool(settings, "inspect_rust_binary", { path: detected.path }, 10_000);
        rustInfo = unwrapReaData(r);
      } catch {
        rustInfo = null;
      }
    }

    if (peInfo?.ok && peInfo.packedLikely) {
      const highSecs = peInfo.sections
        .filter((s) => s.entropy >= 7.2 && s.rawSize >= 16384)
        .map((s) => `${s.name || "(adsız)"} (${s.entropy})`)
        .join(", ");
      warnings.push({
        severity: "warning",
        code: "pe_packed_high_entropy",
        title: "Paketlenmiş / korumalı ikili dosya tespit edildi",
        detail: `Yüksek entropili PE bölümleri: ${highSecs}. PE Import/Export ve metin envanteri anında çıkarıldı; gerekirse Ghidra Derin Analiz başlatılabilir.`,
      });
    }
    if (peInfo?.ok && Array.isArray(peInfo.limitations)) {
      const lowCov = peInfo.limitations.find((l) => l.code === "packed_low_coverage");
      if (lowCov) {
        warnings.push({
          severity: "warning",
          code: lowCov.code,
          title: "Statik kapsam yetersiz",
          detail: lowCov.message,
        });
      }
    }

    let openRes = null;
    let overview = {};
    let sampleProcedures = [];
    let ghidraStatus = "idle";
    let indexModuleId = null;
    let coverage = null;
    let indexJob = null;

    if (peInfo?.ok) {
      // Anında Açılış (< 3 sn): Streaming PE + .pdata (UNW_FLAG_CHAININFO) + kalıcı SQLite WAL indeks.
      this.onProgress(
        `Hızlı PE + .pdata analizi tamamlandı (${(peInfo.pdataStats?.functionCount ?? 0).toLocaleString(locale())} fonksiyon)...`,
      );
      if (!isLargeBinary) {
        try {
          const peRes = await this.rea.callTool(
            settings,
            "inspect_pe_resources",
            { path: detected.path },
            10_000,
          );
          overview = unwrapReaData(peRes) || {};
        } catch {
          overview = {};
        }
      }

      try {
        const store = await this._openIndexStore(peInfo.quickFingerprint);
        const mod = store.upsertModule({
          path: detected.path,
          displayName: path.basename(detected.exePath || detected.path),
          format: "pe",
          arch: peInfo.arch,
          is64: peInfo.is64,
          imageBase: peInfo.imageBaseHex || String(peInfo.imageBase),
          fileSize: peInfo.fileSize,
          mtimeMs: peInfo.mtimeMs,
          quickFingerprint: peInfo.quickFingerprint,
          packedLikely: peInfo.packedLikely,
          pdataCoverage: peInfo.pdataStats?.coverageRatio ?? 0,
          limitations: peInfo.limitations || [],
        });
        indexModuleId = mod.id;
        const useCore = peInfo.engine === "rea-core" && canIndexWithCore(store);
        if (useCore && !mod.stageL2) indexJob = this._startIndexer({ moduleId: mod.id, filePath: detected.path });
        if (!mod.reused && !(await indexJob?.l1)) {
          if (this.l2AbortController?.signal.aborted) throw new Error("Hedef açma işlemi iptal edildi.");
          indexJob = null;
          this._writeL1(store, mod.id, useCore ? await inspectPeBinary(detected.path) : peInfo);
        }
        coverage = store.getModuleCoverage(mod.id);
      } catch (err) {
        if (this.l2AbortController?.signal.aborted) throw err;
        this.binaryIndexStore?.noteError(err);
        indexModuleId = null;
        coverage = null;
        warnings.push({
          severity: "warning",
          code: "index_failed",
          title: "Kalıcı indeks kurulamadı",
          detail: err?.message || String(err),
        });
      }

      overview = {
        ...overview,
        pe: {
          arch: peInfo.arch,
          entryPointRva: peInfo.entryPointRva,
          packedLikely: peInfo.packedLikely,
          fileSize: peInfo.fileSize,
          pdataStats: peInfo.pdataStats,
          sections: peInfo.sections,
          importedDlls: peInfo.importedDlls,
          importCount: peInfo.imports.length,
          delayImportCount: (peInfo.delayImports || []).length,
          exportCount: peInfo.exports.length,
          sampleStrings: peInfo.strings.slice(0, 60),
          limitations: peInfo.limitations || [],
        },
      };
      sampleProcedures = peInfo.explorerProcedures;
    } else {
      openRes = await this.rea.callTool(
        settings,
        "open_binary",
        { path: detected.path, provider_id: "ghidra" },
        300_000,
      );
      let overviewFailed = false;
      try {
        const overviewRes = await this.rea.callTool(settings, "binary_overview", {}, 120_000);
        overview = unwrapReaData(overviewRes) || {};
        ghidraStatus = "ready";
      } catch (ovErr) {
        overviewFailed = true;
        ghidraStatus = "error";
        warnings.push({
          severity: "warning",
          code: "ghidra_overview_timeout",
          title: "Ghidra tam özeti zaman aşımına uğradı",
          detail: ovErr?.message || String(ovErr),
        });
      }

      if (!overviewFailed) {
        try {
          const listRes = await this.rea.callTool(settings, "list_procedures", {}, 60_000);
          const listData = unwrapReaData(listRes);
          let allProcs = [];
          if (Array.isArray(listData?.procedures)) {
            allProcs = listData.procedures;
          } else if (Array.isArray(listData)) {
            allProcs = listData;
          }

          const internalProcs = [];
          const externalProcs = [];
          for (const p of allProcs) {
            const isExt = Boolean(
              p?.procedure?.external ||
              String(p?.address || "").startsWith("EXTERNAL:") ||
              String(p?.value || p?.name || "").includes("::")
            );
            if (isExt) {
              externalProcs.push(p);
            } else {
              internalProcs.push(p);
            }
          }
          sampleProcedures = [...internalProcs.slice(0, 2500), ...externalProcs.slice(0, 1000)];
        } catch {
          sampleProcedures = [];
        }
      }
    }

    const explorerItems = il2cppIndex?.ok ? il2cppIndex.getExplorerItems(6000) : null;

    this.activeTarget = {
      kind: "native",
      displayName: path.basename(detected.exePath || detected.path),
      path: detected.path,
      exePath: detected.exePath || null,
      runtimeHint:
        detected.runtimeHint ||
        (goInfo?.is_go
          ? "Go Binary"
          : rustInfo?.has_auditable_metadata
            ? "Rust Binary"
            : peInfo?.ok
              ? `Native PE (${peInfo.arch})`
              : "Native (Ghidra)"),
      openInfo: openRes ? unwrapReaData(openRes) : null,
      overview,
      peInfo: peInfo?.ok ? peInfo : null,
      indexModuleId,
      coverage,
      limitations: peInfo?.limitations || [],
      ghidraStatus,
      reaBinaryOpen: Boolean(openRes),
      procedures: sampleProcedures,
      explorerItems,
      il2cppIndex,
      warnings,
      goInfo,
      rustInfo,
    };
    if (il2cppIndex?.ok && indexModuleId && this.binaryIndexStore) {
      try {
        const managedMod = this.binaryIndexStore.upsertModule({
          path: `${detected.path}!il2cpp`, displayName: `${path.basename(detected.path)} (IL2CPP)`, format: "il2cpp", arch: "il2cpp", addrKind: "il_token",
        });
        const methods = [];
        for (const [rva, labels] of il2cppIndex.rvaToMethods) {
          if (methods.length >= 100_000) break;
          for (const label of labels) {
            const dot = label.lastIndexOf(".");
            methods.push({ methodToken: null, className: dot > 0 ? label.slice(0, dot) : "", name: dot > 0 ? label.slice(dot + 1) : label, rva });
          }
        }
        if (methods.length) linkIl2CppXEdges(this.binaryIndexStore, managedMod.id, indexModuleId, methods);
      } catch {
        // IL2CPP xedges bağlaması opsiyonel
      }
    }
    this.startBackgroundL2Scan(this.activeTarget, indexJob);
    return this.activeTarget;
  }

  async runDeepGhidraAnalysis(settings) {
    const target = this.activeTarget;
    if (!target || target.kind !== "native") {
      throw new Error("Derin analiz yalnızca native hedeflerde çalıştırılabilir.");
    }
    target.ghidraStatus = "running";

    // 1) Rizin kuruluysa önce 10-20x daha hızlı C tabanlı Rizin analizini (SHA-256 önbellekli) çalıştır.
    const rizinBin = resolveRizinBinary(settings?.rizinPath || "");
    if (rizinBin) {
      this.onProgress(`Rizin hızlı derin analiz başlatıldı: ${target.displayName}...`);
      try {
        const rizinRes = await analyzeWithRizin({
          binaryPath: target.path,
          rizinPath: rizinBin,
          timeoutMs: 45_000,
          onProgress: (msg) => this.onProgress(msg),
        });
        if (rizinRes?.ok && rizinRes.procedures.length > 0) {
          const peImports = target.peInfo?.explorerProcedures || [];
          target.procedures = [...rizinRes.procedures, ...peImports];
          target.ghidraStatus = "rizin";
          target.reaBinaryOpen = false;
          target.rizinReady = true;
          target.runtimeHint = `${target.runtimeHint || "Native"} · Rizin (${rizinRes.functionCount} fn${rizinRes.cached ? ", önbellek" : ""})`;
          this.onProgress(
            `Rizin derin analizi tamamlandı (${rizinRes.functionCount} fonksiyon${rizinRes.cached ? " — önbellekten anında" : ""}).`,
          );
          return target;
        }
      } catch (rizErr) {
        this.onProgress(`Rizin tamamlanamadı (${rizErr?.message || rizErr}); Ghidra deneniyor...`);
      }
    }

    // 2) Rizin yoksa veya sonuç vermezse Ghidra tam analizine düş.
    this.onProgress(`Ghidra derin analizi başlatıldı: ${target.displayName} (büyük dosyalarda 1-3 dk sürebilir)...`);
    try {
      const openRes = await this.rea.callTool(
        settings,
        "open_binary",
        { path: target.path, provider_id: "ghidra" },
        300_000,
      );
      target.openInfo = unwrapReaData(openRes);
      const overviewRes = await this.rea.callTool(settings, "binary_overview", {}, 180_000);
      const ghidraOverview = unwrapReaData(overviewRes) || {};
      target.overview = { ...ghidraOverview, ...(target.overview?.pe ? { pe: target.overview.pe } : {}) };

      const listRes = await this.rea.callTool(settings, "list_procedures", {}, 90_000);
      const listData = unwrapReaData(listRes);
      const allProcs = Array.isArray(listData?.procedures)
        ? listData.procedures
        : Array.isArray(listData)
          ? listData
          : [];
      const internalProcs = [];
      const externalProcs = [];
      for (const p of allProcs) {
        const isExt = Boolean(
          p?.procedure?.external ||
          String(p?.address || "").startsWith("EXTERNAL:") ||
          String(p?.value || p?.name || "").includes("::")
        );
        if (isExt) externalProcs.push(p);
        else internalProcs.push(p);
      }
      const merged = [...internalProcs.slice(0, 2500), ...externalProcs.slice(0, 1000)];
      if (merged.length > 0) target.procedures = merged;
      if (target.indexModuleId) {
        const named = this.binaryIndexStore.applySymbolNames(target.indexModuleId, internalProcs.map((p) => ({ address: p?.address, name: String(p?.value || p?.name || "") })));
        if (named) this.onProgress(`Ghidra kütüphane tanıma: ${named} fonksiyonun adı bulundu.`);
      }
      target.ghidraStatus = "ready";
      target.reaBinaryOpen = true;
      this.onProgress(`Ghidra derin analizi tamamlandı (${target.procedures.length} prosedür).`);
      return target;
    } catch (err) {
      target.ghidraStatus = "error";
      throw err;
    }
  }

  // Phone (ADB) helpers
  async listPhoneDevices(settings) {
    const res = await this.rea.callTool(settings, "list_adb_devices", {}, 20_000);
    const data = unwrapReaData(res) || {};
    return Array.isArray(data.devices) ? data.devices : [];
  }

  async listPhonePackages(settings, serial, scope = "third_party") {
    const res = await this.rea.callTool(settings, "list_adb_packages", { serial, scope }, 30_000);
    const data = unwrapReaData(res) || {};
    return Array.isArray(data.packages) ? data.packages : [];
  }

  async getForegroundPhoneApp(settings, serial) {
    const res = await this.rea.callTool(settings, "inspect_adb_window", { serial }, 20_000);
    const data = unwrapReaData(res) || {};
    const raw = data.focused_app || data.focused_window || "";
    const match = /([A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)+)\//u.exec(raw);
    return {
      packageName: match ? match[1] : null,
      focusedApp: data.focused_app || null,
      focusedWindow: data.focused_window || null,
    };
  }

  async pullAndOpenPhonePackage(settings, serial, packageName, forceFresh = false) {
    const cleanPkg = String(packageName || "").trim();
    if (!cleanPkg || /[/\\]|\.\./.test(cleanPkg)) {
      throw new Error(`Geçersiz paket adı: ${packageName}`);
    }
    const basePullDir = settings.pullsDir || PULLS_DIR;
    fs.mkdirSync(basePullDir, { recursive: true });
    const pkgDir = path.join(basePullDir, cleanPkg);

    let localApk = null;
    if (!forceFresh && fs.existsSync(pkgDir)) {
      const apks = fs.readdirSync(pkgDir).filter((f) => f.toLowerCase().endsWith(".apk"));
      if (apks.length > 0) {
        const base = apks.find((f) => f.toLowerCase() === "base.apk") || apks[0];
        localApk = path.join(pkgDir, base);
        this.onProgress(`Önbellekteki APK paketi kullanılıyor (${apks.length} dosya): ${localApk}`);
      }
    }

    if (!localApk) {
      let targetOutputDir = basePullDir;
      if (fs.existsSync(pkgDir)) {
        const batchDir = path.join(basePullDir, `_refresh_${Date.now()}`);
        fs.mkdirSync(batchDir, { recursive: true });
        targetOutputDir = batchDir;
      }
      this.onProgress(`Telefondan APK çekiliyor (${packageName})...`);
      const pullRes = await this.rea.callTool(
        settings,
        "pull_adb_package",
        {
          serial,
          package: packageName,
          output_directory: targetOutputDir,
        },
        180_000,
      );
      const pullData = unwrapReaData(pullRes) || {};
      const artifacts = Array.isArray(pullData.artifacts) ? pullData.artifacts : [];
      const baseArtifact = artifacts.find((a) => a.role === "base") || artifacts[0];
      if (!baseArtifact?.local_path || !fs.existsSync(baseArtifact.local_path)) {
        throw new Error(`Telefondan APK çekilemedi (${packageName}).`);
      }
      localApk = baseArtifact.local_path;
    }

    return await this.openLocalTarget(settings, localApk, {
      sourceOrigin: "phone-adb",
      adbSerial: serial,
      packageName: cleanPkg,
    });
  }
}
