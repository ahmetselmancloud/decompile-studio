import { getLanguage, resolveLanguage, setLanguage, tr } from "../ui/lib/i18n.js";
import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, shell } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import hljs from "highlight.js";
import {
  DATA_ROOT,
  discoverLocalModels,
  ensureWorkspaceDirs,
  IS_PACKAGED,
  loadSettings,
  saveSettings,
  WORKSPACE_DIR,
} from "../config/defaults.js";
import { ASSET_SCHEME, serveAsset } from "../backend/assetProtocol.js";
import { LlamaManager } from "../backend/llamaManager.js";
import { listCliModels } from "../backend/cliBridge.js";
import { revealInvisible, wrapUntrustedData } from "../backend/contextGuard.js";
import { buildRebuildSpecPrompt, isEvidenceAllowedInCleanRoom, runRebuildWithCli, writeSpecFile } from "../backend/rebuildEngine.js";
import { buildSpecIr, LEGAL_SEPARATION_NOTICE, writeSpecBundle } from "../backend/specIr.js";
import { loadGoldenSuite } from "../backend/conformanceRunner.js";
import { runCleanRoomRebuild } from "../backend/cleanRoomBuilder.js";
import { buildSafeCrashReport, writeSafeCrashReport } from "../backend/crashReport.js";
import { PlanStore, buildDefaultPlan, buildPlanPrompt, parsePlanJson } from "../backend/investigationPlan.js";
import { ReaClientManager } from "../backend/reaClient.js";
import { listRunningPcApps, TargetSession, unwrapReaData } from "../backend/targetResolver.js";
import { BinaryIndexStore, DEFAULT_INDEX_DIR } from "../backend/binaryIndexStore.js";
import { openDynamicStoreSafe } from "../backend/dynamicStore.js";
import { locateReaCore } from "../backend/workerGuard.js";
import { closeGhidraServers } from "../backend/ghidraServer.js";
import { callees, normalizeXrefs, referencedStrings } from "../backend/xrefAnalysis.js";
import { extractConstants } from "../backend/constExtractor.js";
import { configNumbersToEvidence, extractConfigNumbers } from "../backend/configExtractor.js";
import { buildEndpointMap } from "../backend/endpointMap.js";
import { compareVersions, renderVersionDiffMarkdown } from "../backend/versionCompare.js";
import { buildUiFlow } from "../backend/uiFlow.js";
import { adaptAnnotation, adaptOcrResult, adaptWebSource } from "../backend/evidenceSources.js";
import { detectAntiTamperSignals } from "../backend/antiTamper.js";
import { CodeEvidenceStore } from "../backend/codeExtractor.js";
import { AgentOrchestrator } from "../backend/agentOrchestrator.js";
import { CloudAudit, guardCloudCall } from "../backend/agent/router.js";
import { Workbench, WORKBENCH_METHODS } from "../backend/workbench.js";
import { StudioSession } from "../backend/sessionPersistence.js";
import { createResearchToolExecutor, getResearchToolDefs } from "../backend/researchMode.js";
import { runHealthCheck } from "../backend/healthCheck.js";
import { checkToolUpdates, detectExternalTools } from "../backend/toolManager.js";
import { JobQueue } from "../backend/jobQueue.js";
import { isSmallModel, isStrataSettings, modelDisplayName, modelShortName } from "../backend/modelIdentity.js";
import { discoverStrataServer } from "../backend/strataServer.js";
import crypto from "node:crypto";
import { captureAdbScreenshot } from "../backend/screenCapture.js";
import { findTesseract, ocrImage } from "../backend/ocr.js";
import {
  domainOf,
  isLoopbackDomain,
  wrapUntrustedSource,
  WebSourceReader,
} from "../backend/webSource.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");

protocol.registerSchemesAsPrivileged([
  { scheme: ASSET_SCHEME, privileges: { standard: true, secure: true, corsEnabled: true } },
]);

let mainWindow = null;
let currentSettings = loadSettings();
ensureWorkspaceDirs(currentSettings);

function modelIdentityPayload() {
  // Strata ve benzeri sunucular teknik model kimliğinden farklı bir görünen ad
  // bildirebilir; başlık ve arayüz etiketleri bu adı kullanır.
  const discoveredName = llamaManager.activeExternalLabel || llamaManager.activeExternalModel;
  return {
    appVersion: app.getVersion(),
    modelLabel: modelDisplayName(currentSettings, discoveredName),
    modelShortLabel: modelShortName(currentSettings, 46, discoveredName),
    smallModel: isSmallModel(currentSettings, discoveredName),
  };
}

function applyLanguage() {
  setLanguage(resolveLanguage(currentSettings.language, app.getLocale()));
}

function loadPage() {
  mainWindow.loadFile(path.join(PROJECT_ROOT, "ui", "index.html"), { query: { lang: getLanguage() } });
}

function emitToUi(channel, data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, data);
  }
}

const llamaManager = new LlamaManager(
  (line) => emitToUi("log:line", line),
  (status) => emitToUi("llm:status", status),
);

const reaClient = new ReaClientManager(
  (line) => emitToUi("log:line", line),
  (status) => emitToUi("rea:status", status),
);

const binaryIndexStore = new BinaryIndexStore({
  cacheMaxBytes: currentSettings.decompileCacheMaxMb * 1024 ** 2,
});

const targetSession = new TargetSession(
  reaClient,
  (msg) => {
    emitToUi("target:progress", msg);
    emitToUi("log:line", `[HEDEF] ${msg}`);
  },
  {
    binaryIndexStore,
    onCoverage: (target) => {
      const { path: targetPath, coverage, limitations } = target;
      emitToUi("target:coverage", { path: targetPath, coverage, limitations });
      const { moved, conflicts } = workbench.relocate();
      if (moved) emitToUi("log:line", `[NOTLAR] Önceki sürümden ${moved} ad ve not taşındı.`);
      if (conflicts) emitToUi("log:line", `[NOTLAR] ${conflicts} ad veya not, yeni sürümde tek bir karşılığı bulunamadığı için taşınmadı.`);
      emitToUi("log:line", `[İNDEKS] ${target.displayName}: ${coverage.summaryText}`);
    },
  },
);

const codeStore = new CodeEvidenceStore();
const studioSession = new StudioSession({ codeStore });
const dynamicStore = openDynamicStoreSafe(path.join(WORKSPACE_DIR, "observations.db"));
const workbench = new Workbench({
  targetSession,
  annotations: studioSession.store.annotations,
  dynamicStore,
  appState: studioSession.store,
  codeStore,
  getSettings: () => currentSettings,
  onProgress: (msg) => emitToUi("target:progress", msg),
  onChange: () => emitToUi("annotations:changed", null),
});

// Proje "yalnızca yerel" ise model isteği buluta çıkmaz; çıkan her istek kayda geçer (içerik değil, boyut ve adres).
const cloudAudit = new CloudAudit(path.join(WORKSPACE_DIR, "cloud-audit.jsonl"));
const localOnlyKey = () => `local_only:${studioSession.ensureProject().id}`;
const cloudPolicy = () => ({
  localOnly: studioSession.store.getAppState(localOnlyKey()) === "1",
  projectId: studioSession.ensureProject().id,
  audit: cloudAudit,
});

// Bellekteki her kod/sepet değişikliği SQLite'a yazılır ve arayüze yansıtılır.
codeStore.setOnChange((state) => {
  try {
    studioSession.syncCodeState(state);
  } catch (err) {
    emitToUi("log:line", `[KALICILIK] Kod kaydedilemedi: ${err?.message || err}`);
  }
  emitToUi("code:updated", state);
});

// Web kaynağı: bilinmeyen alan adları kullanıcı onayı olmadan okunmaz. Okunan
// sayfa kanıt defterine snapshot olarak yazılır; site sonradan değişse de kanıt bozulmaz.
const webReader = new WebSourceReader();

// Hedef açıldığında obfuscation / anti-tamper izleri var mı bakılır; varsa
// aktivite zaman çizelgesine ve günlüğe uyarı düşer.
function runAntiTamperCheck(target) {
  if (!target) return;
  const items = codeStore.getState().items || [];
  const codeSample = items.slice(0, 10).map((item) => item.code).join("\n");
  try {
    const { signals, reliable } = detectAntiTamperSignals({
      il2cppIndex: target.il2cppIndex,
      codeSample,
    });
    if (reliable) return;
    const message = signals.map((signal) => signal.message).join(" · ");
    emitToUi("log:line", `[ANTİ-TAMPER] ${message}`);
    studioSession.recordAgentEvent("anti_tamper", { message });
  } catch (err) {
    emitToUi("log:line", `[ANTİ-TAMPER] Denetim çalışmadı: ${err?.message || err}`);
  }
}

async function webRead({ url, approve = false }) {
  let domain = "";
  try {
    domain = domainOf(url);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
  const allowed = Array.isArray(currentSettings.webAllowedDomains)
    ? currentSettings.webAllowedDomains.map((item) => String(item).toLowerCase())
    : [];

  let result;
  try {
    result = await webReader.read(url, { allowedDomains: allowed, approve });
  } catch (err) {
    return { ok: false, error: err?.message || String(err), domain };
  }
  if (!result.ok) return result;

  if (approve && !isLoopbackDomain(domain) && !allowed.includes(domain)) {
    try {
      currentSettings = saveSettings({ webAllowedDomains: [...allowed, domain] });
      emitToUi("log:line", `[WEB] '${domain}' izinli alan adlarına eklendi.`);
    } catch (err) {
      emitToUi("log:line", `[WEB] İzin kaydedilemedi: ${err?.message || err}`);
    }
  }

  const source = result.source;
  const snapshotsDir = path.join(WORKSPACE_DIR, "snapshots");
  let snapshotPath = "";
  try {
    fs.mkdirSync(snapshotsDir, { recursive: true });
    snapshotPath = path.join(snapshotsDir, `${source.hash}.html`);
    fs.writeFileSync(snapshotPath, source.rawHtml || source.text, "utf8");
  } catch (err) {
    snapshotPath = "";
    emitToUi("log:line", `[WEB] Snapshot yazılamadı: ${err?.message || err}`);
  }

  let evidence = null;
  try {
    evidence = studioSession.addEvidence(
      adaptWebSource({ ...source, snapshotPath }),
    );
  } catch (err) {
    return { ok: false, error: `Kanıt yazılamadı: ${err?.message || err}`, domain };
  }

  return {
    ok: true,
    evidenceId: evidence.id,
    title: source.title,
    url: source.finalUrl,
    canonicalUrl: source.canonicalUrl,
    date: source.date,
    hash: source.hash,
    content: source.text,
    modelContent: wrapUntrustedSource(source.text, { title: source.title, url: source.finalUrl }),
    evidenceState: studioSession.evidenceSnapshot(),
  };
}

const orchestrator = new AgentOrchestrator({
  cloudPolicy,
  llamaManager,
  reaClient,
  targetSession,
  codeStore,
  approveTool: async ({ toolName, args, canRemember }) => {
    if (!mainWindow || mainWindow.isDestroyed()) return { approved: false };
    const { response, checkboxChecked } = await dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: tr("Araç onayı"),
      message: tr(`Model '${toolName}' aracını çalıştırmak istiyor.`),
      detail:
        `${tr("Bu turda hedef verisi okundu; istek o verideki bir metinden kaynaklanıyor olabilir.")}\n\n` +
        revealInvisible(JSON.stringify(args, null, 2)).slice(0, 1500),
      buttons: [tr("Reddet"), tr("İzin ver")],
      defaultId: 0,
      cancelId: 0,
      ...(canRemember ? { checkboxLabel: tr("Bu aracı bu tur boyunca yeniden sorma") } : {}),
    });
    return { approved: response === 1, remember: checkboxChecked };
  },
});

// Uzun işler (Ghidra, OCR, web) arayüzü kilitlemeden burada çalışır; her olay
// hem arayüze hem kalıcı aktivite zaman çizelgesine yazılır.
const pendingOcrJobs = new Map();

// OCR işi bittiğinde sonucu gözlem kanıtı olarak kaydeder (onaysız kalır).
function handleOcrJobDone(job) {
  const evidenceId = pendingOcrJobs.get(job.id);
  pendingOcrJobs.delete(job.id);
  const target = evidenceId ? studioSession.store.getEvidence(evidenceId) : null;
  const result = jobQueue.getResult(job.id);
  if (!target) return;
  if (!result?.ok) {
    emitToUi("log:line", `[OCR] ${job.label} başarısız: ${result?.message || "bilinmeyen hata"}`);
    return;
  }
  try {
    studioSession.addEvidence(
      adaptOcrResult({
        text: result.text || "",
        language: result.language || "tur+eng",
        avgConfidence: result.avgConfidence,
        numbers: result.numbers,
        sourceImage: target.meta?.filePath || "",
        sourceTitle: target.title,
        sourceEvidenceId: evidenceId,
        capturedAt: new Date().toISOString(),
      }),
    );
    emitToUi("evidence:updated", {
      ...studioSession.evidenceSnapshot(),
      observationState: studioSession.observationSnapshot(),
    });
  } catch (err) {
    emitToUi("log:line", `[OCR] Kanıt yazılamadı: ${err?.message || err}`);
  }
}

const jobQueue = new JobQueue({
  concurrency: 2,
  onEvent: (event) => {
    emitToUi("job:event", event);
    if (event.type === "job_done" && event.job?.type === "ocr") {
      handleOcrJobDone(event.job);
    }
    if (event.type === "job_progress") return;
    try {
      studioSession.recordAgentEvent(event.type, event.job);
    } catch (err) {
      emitToUi("log:line", `[KALICILIK] İş olayı kaydedilemedi: ${err?.message || err}`);
    }
  },
});

let activeAbortController = null;
let isShuttingDown = false;

function summarizeTargetForUi(target) {
  if (!target) return null;
  if (target.kind === "android") {
    const items = target.explorerItems || target.classes || [];
    return {
      kind: "android",
      displayName: target.displayName,
      path: target.path,
      packageName: target.packageName,
      versionName: target.versionName,
      classCount: target.classCount,
      resourceCount: target.resourceCount,
      runtimeHints: target.runtimeHints || [],
      warnings: target.warnings || [],
      primaryLayer: target.primaryLayer || null,
      apkParts: target.apkBundlePaths?.map((p) => path.basename(p)) || null,
      sourceOrigin: target.sourceOrigin,
      items,
      totalItems: items.length,
    };
  }
  if (target.kind === "electron") {
    return {
      kind: "electron",
      displayName: target.displayName,
      path: target.path,
      format: target.format,
      warnings: target.warnings || [],
      items: (target.files || []).slice(0, 2000),
      totalItems: (target.files || []).length,
    };
  }
  if (target.kind === "managed") {
    const names = (target.types || []).map((t) =>
      typeof t === "string" ? t : t.full_name || t.name || String(t),
    );
    return {
      kind: "managed",
      displayName: target.displayName,
      path: target.path,
      runtimeHint: target.runtimeHint,
      warnings: target.warnings || [],
      items: names,
      totalItems: names.length,
    };
  }
  if (target.indexModuleId && !target.explorerItems) {
    const firstPage = targetSession.queryExplorerItems({ offset: 0, limit: 150 });
    return {
      kind: "native",
      displayName: target.displayName,
      path: target.path,
      runtimeHint: target.runtimeHint,
      ghidraStatus: target.ghidraStatus || null,
      warnings: target.warnings || [],
      limitations: target.limitations || firstPage.limitations || [],
      coverage: firstPage.coverage || target.coverage || null,
      paginated: true,
      indexModuleId: target.indexModuleId,
      procedureCount: firstPage.total,
      items: firstPage.labels || firstPage.items.map((it) => it.displayLabel),
      rawProcedures: (target.procedures || []).slice(0, 200),
      totalItems: firstPage.total,
    };
  }
  const formattedProcs = (target.procedures || []).map((p) => {
    if (typeof p === "string") return p;
    const name = p.value || p.name || p.procedure?.name || "(anonim)";
    const isExternal = Boolean(
      p.procedure?.external ||
      String(p.address || "").startsWith("EXTERNAL:") ||
      String(name).includes("::")
    );
    const prefix = isExternal ? "[Harici DLL] " : "";
    return p.address ? `${prefix}${name} (${p.address})` : `${prefix}${name}`;
  });
  const items = target.explorerItems || formattedProcs;
  return {
    kind: "native",
    displayName: target.displayName,
    path: target.path,
    runtimeHint: target.runtimeHint,
    ghidraStatus: target.ghidraStatus || null,
    warnings: target.warnings || [],
    limitations: target.limitations || [],
    coverage: target.coverage || null,
    procedureCount: target.overview?.procedure_count ?? null,
    items,
    rawProcedures: (target.procedures || []).slice(0, 500),
    totalItems: items.length,
  };
}

const TITLEBAR_THEMES = {
  dark: { bg: "#0c0c0e", overlay: "#0c0c0e", symbol: "#a1a1aa", native: "dark" },
  light: { bg: "#f4f4f6", overlay: "#f4f4f6", symbol: "#3f3f46", native: "light" },
  warm: { bg: "#efe2c8", overlay: "#efe2c8", symbol: "#574630", native: "light" },
};

function resolveAppIconPath() {
  const candidates = [
    path.join(PROJECT_ROOT, "ui", "assets", "app-icon.ico"),
    path.join(PROJECT_ROOT, "ui", "assets", "app-icon.png"),
    path.join(PROJECT_ROOT, "build", "icon.ico"),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

const uiScale = () => Math.min(1.5, Math.max(0.8, Number(currentSettings.uiScale) || 1));
const titlebarHeight = () => Math.round(38 * uiScale());

function applyWindowTheme(themeName = "dark") {
  const t = TITLEBAR_THEMES[themeName] || TITLEBAR_THEMES.dark;
  nativeTheme.themeSource = t.native;
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.setBackgroundColor(t.bg);
      if (typeof mainWindow.setTitleBarOverlay === "function") {
        mainWindow.setTitleBarOverlay({ color: t.overlay, symbolColor: t.symbol, height: titlebarHeight() });
      }
    } catch {
      // ignore on platforms without titleBarOverlay
    }
  }
}

function createWindow() {
  const initialTheme = TITLEBAR_THEMES[currentSettings.uiTheme] || TITLEBAR_THEMES.dark;
  nativeTheme.themeSource = initialTheme.native;
  mainWindow = new BrowserWindow({
    width: 1540,
    height: 940,
    minWidth: 1120,
    minHeight: 720,
    backgroundColor: initialTheme.bg,
    icon: resolveAppIconPath(),
    titleBarStyle: "hidden",
    titleBarOverlay: {
      color: initialTheme.overlay,
      symbolColor: initialTheme.symbol,
      height: titlebarHeight(),
    },
    title: `Decompile Studio - ${modelIdentityPayload().modelShortLabel}`,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.setMenuBarVisibility(false);

  // Keep the studio window on its own UI; external links open in the system browser.
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (url === mainWindow.webContents.getURL()) return;
    event.preventDefault();
    if (/^https?:\/\//i.test(url)) shell.openExternal(url);
  });

  mainWindow.webContents.on("did-finish-load", () => mainWindow.webContents.setZoomFactor(uiScale()));
  loadPage();
}

// Windows görev çubuğu ve kısayol ikon eşleştirmesi için sabit AppUserModelId.
if (process.platform === "win32") {
  app.setAppUserModelId("com.reastudio.app");
}

// Tema gibi arayüz tercihleri de veri klasöründe kalır; eski sürümle aynı klasör tek örnek kilidini de paylaştırır.
if (IS_PACKAGED) app.setPath("userData", DATA_ROOT);

// Masaüstü/başlangıç kısayolundan ikinci kez açılırsa yeni süreç başlatma;
// mevcut pencereyi öne getir (özellikle GPU modeli iki kez yüklenmesin).
const hasSingleInstanceLock = app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

app.whenReady().then(() => {
  if (!hasSingleInstanceLock) return;
  try {
    studioSession.restoreLastProject();
  } catch (err) {
    console.error("[KALICILIK] Son proje yüklenemedi:", err);
  }
  applyLanguage();
  const assetRoots = { workspaceDir: WORKSPACE_DIR, uiAssetsDir: path.join(PROJECT_ROOT, "ui", "assets") };
  protocol.handle(ASSET_SCHEME, (request) => serveAsset(request.url, assetRoots));
  createWindow();
  const core = locateReaCore();
  if (core.error) {
    dialog.showMessageBox(mainWindow, { type: "error", title: tr("Analiz çekirdeği kullanılamıyor"), message: tr(core.error) });
  }
  const { recovery } = studioSession.store;
  if (recovery) {
    dialog.showMessageBox(mainWindow, {
      type: "warning",
      title: tr("Proje dosyası hasarlıydı"),
      message: tr(
        recovery.restoredFrom
          ? "Proje verisi son sağlam günlük yedekten geri yüklendi. Yedekten sonraki değişiklikler eksik olabilir."
          : "Sağlam yedek bulunamadı; boş bir proje dosyası açıldı.",
      ),
      detail: tr(`Hasarlı dosya saklandı: ${recovery.damagedPath}`),
    });
  }

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("before-quit", async (event) => {
  if (isShuttingDown) return;
  event.preventDefault();
  isShuttingDown = true;
  if (activeAbortController) {
    activeAbortController.abort();
  }
  try {
    await targetSession.closeCurrent(currentSettings);
  } catch {
    // ignore
  }
  try {
    await closeGhidraServers();
  } catch {
    // ignore
  }
  try {
    await reaClient.close();
  } catch {
    // ignore
  }
  try {
    await llamaManager.stop();
  } catch {
    // ignore
  }
  try {
    studioSession.close();
    binaryIndexStore.close();
    dynamicStore.close();
  } catch {
    // ignore
  }
  app.exit(0);
});

// IPC Handlers
ipcMain.handle("app:get-init-state", async () => {
  currentSettings = loadSettings();
  return {
    settings: currentSettings,
    ...modelIdentityPayload(),
    models: discoverLocalModels(),
    llmStatus: { status: llamaManager.status, error: llamaManager.lastError },
    reaStatus: { status: reaClient.status, toolCount: reaClient.availableTools.size },
    activeTarget: summarizeTargetForUi(targetSession.activeTarget),
    codeState: codeStore.getState(),
    project: studioSession.activeProject,
    chatState: studioSession.chatSnapshot(),
    evidenceState: studioSession.evidenceSnapshot(),
    observationState: studioSession.observationSnapshot(),
    questionState: studioSession.questionSnapshot(),
  };
});

ipcMain.handle("app:set-titlebar-theme", async (_ev, themeName = "dark") => {
  const normalized = ["dark", "light", "warm"].includes(themeName) ? themeName : "dark";
  applyWindowTheme(normalized);
  return { ok: true, theme: normalized };
});

ipcMain.handle("app:save-settings", async (_ev, partial) => {
  currentSettings = saveSettings(partial);
  syncCrashReportHandlers(Boolean(currentSettings?.enableCrashReports));
  ensureWorkspaceDirs(currentSettings);
  binaryIndexStore.setCacheMaxBytes(currentSettings.decompileCacheMaxMb * 1024 ** 2);
  mainWindow?.webContents.setZoomFactor(uiScale());
  const previousLanguage = getLanguage();
  applyLanguage();
  if (getLanguage() !== previousLanguage && mainWindow && !mainWindow.isDestroyed()) loadPage();
  if (partial && typeof partial.uiTheme === "string") {
    applyWindowTheme(currentSettings.uiTheme);
  }
  const identity = modelIdentityPayload();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle(`Decompile Studio - ${identity.modelShortLabel}`);
  }
  return { settings: currentSettings, ...identity };
});

ipcMain.handle("models:list-remote", async (_ev, draftSettings = {}) => {
  const merged = { ...currentSettings, ...draftSettings };
  if (merged.engineMode === "cli") {
    return await listCliModels(merged);
  }
  const health = await llamaManager.checkHealth({ ...merged, engineMode: "external" });
  if (!health.ok) {
    return {
      ok: false,
      models: [],
      error: health.error || "Model listesi alınamadı.",
      strata: health.strata || null,
    };
  }
  const models = Array.isArray(health.models) ? [...new Set(health.models)].sort() : [];
  return { ok: true, models, source: "live", strata: health.strata || null };
});

// "Strata'yı Bul": yalnızca okuma yapar, Strata'yı kapatmaz veya model
// yüklemez. UI bulunan adresi ve yüklü modeli Ayarlar alanlarına taşır.
ipcMain.handle("strata:detect", async (_ev, draftSettings = {}) => {
  const merged = { ...currentSettings, ...draftSettings };
  return await discoverStrataServer({ settings: merged });
});

ipcMain.handle("app:health-check", async () => {
  return runHealthCheck({ settings: currentSettings, llamaManager });
});

ipcMain.handle("cache:stats", async () => binaryIndexStore.cache.stats());

ipcMain.handle("cache:clear", async () => {
  binaryIndexStore.cache.clear();
  return binaryIndexStore.cache.stats();
});

ipcMain.handle("job:list", async () => {
  return { jobs: jobQueue.list(), stats: jobQueue.stats() };
});

ipcMain.handle("web:read", async (_ev, { url = "", approve = false } = {}) => {
  return webRead({ url, approve: Boolean(approve) });
});

ipcMain.handle("job:cancel", async (_ev, { id } = {}) => {
  return { ok: jobQueue.cancel(id), job: jobQueue.getJob(id) };
});

ipcMain.handle("app:start-engines", async () => {
  currentSettings = loadSettings();
  const [reaResult, llmResult] = await Promise.allSettled([
    reaClient.ensureConnected(currentSettings),
    llamaManager.ensureStarted(currentSettings),
  ]);
  // Strata her açılışta farklı bir port seçebilir; keşfedilen gerçek adresi
  // kaydet ki Ayarlar ekranı ve sonraki sağlık kontrolleri doğru yeri göstersin.
  if (
    isStrataSettings(currentSettings) &&
    llamaManager.strataBaseUrl &&
    llamaManager.strataBaseUrl !== currentSettings.externalBaseUrl
  ) {
    currentSettings = saveSettings({ externalBaseUrl: llamaManager.strataBaseUrl });
  }
  // Harici modda model kimliği sunucunun /v1/models yanıtından gelmiş olabilir;
  // başlık ve arayüz etiketleri bu gerçek kimlikle yenilenir.
  const identity = modelIdentityPayload();
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle(`Decompile Studio - ${identity.modelShortLabel}`);
  }
  emitToUi("model:identity", identity);
  return {
    reaOk: reaResult.status === "fulfilled",
    reaError: reaResult.status === "rejected" ? reaResult.reason?.message : null,
    llmOk: llmResult.status === "fulfilled",
    llmError: llmResult.status === "rejected" ? llmResult.reason?.message : null,
    ...identity,
  };
});

ipcMain.handle("app:stop-llm", async () => {
  await llamaManager.stop();
  return { ok: true };
});

ipcMain.handle("tools:detect", async () => {
  return await detectExternalTools(currentSettings);
});

ipcMain.handle("tools:check-updates", async () => {
  return await checkToolUpdates(currentSettings);
});

ipcMain.handle("shell:open-external", async (_ev, url) => {
  const clean = String(url || "").trim();
  if (!/^https:\/\//i.test(clean)) return { ok: false, error: "Yalnızca HTTPS bağlantıları açılabilir." };
  await shell.openExternal(clean);
  return { ok: true };
});

ipcMain.handle("dialog:pick-engine-file", async (_ev, kind) => {
  const model = kind === "model";
  const res = await dialog.showOpenDialog(mainWindow, {
    title: model ? tr("GGUF Model Dosyası Seç") : tr("llama-server.exe Seç"),
    properties: ["openFile"],
    filters: [model ? { name: "GGUF", extensions: ["gguf"] } : { name: "llama-server.exe", extensions: ["exe"] }],
  });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle("dialog:pick-file", async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: tr("İncelenecek PC Uygulaması / Oyun / APK Seç"),
    properties: ["openFile"],
    filters: [
      { name: tr("Uygulama & Paketler"), extensions: ["exe", "dll", "apk", "asar", "jar", "wasm", "js"] },
      { name: tr("Tüm Dosyalar"), extensions: ["*"] },
    ],
  });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle("dialog:pick-folder", async () => {
  const res = await dialog.showOpenDialog(mainWindow, {
    title: tr("Uygulama Klasörü Seç (Electron / JS / Unity)"),
    properties: ["openDirectory"],
  });
  return res.canceled ? null : res.filePaths[0];
});

ipcMain.handle("target:list-running-apps", async () => {
  return await listRunningPcApps();
});

ipcMain.handle("target:open-local", async (_ev, targetPath) => {
  orchestrator.resetCaches();
  const target = await targetSession.openLocalTarget(currentSettings, targetPath);
  try {
    studioSession.activateTarget(target);
    runAntiTamperCheck(target);
  } catch (err) {
    emitToUi("log:line", `[KALICILIK] Proje açılamadı: ${err?.message || err}`);
  }
  emitToUi("code:updated", codeStore.getState());
  emitToUi("session:updated", studioSession.snapshot());
  return summarizeTargetForUi(target);
});

ipcMain.handle("target:run-ghidra", async () => {
  const target = await targetSession.runDeepGhidraAnalysis(currentSettings);
  return summarizeTargetForUi(target);
});

orchestrator.onAnnotation = () => emitToUi("annotations:changed", null);

ipcMain.handle("workbench:call", async (_ev, { method, args } = {}) => {
  if (!WORKBENCH_METHODS.has(method)) throw new Error(`Bilinmeyen işlem: ${method}`);
  return await workbench[method](args ?? {});
});

ipcMain.handle("workbench:export-notes", async (_ev, { format } = {}) => workbench.exportNotes({ format, dir: currentSettings.exportsDir }));

ipcMain.handle("workbench:import-notes", async () => {
  const res = await dialog.showOpenDialog(mainWindow, { title: tr("Not dosyası seç"), properties: ["openFile"], filters: [{ name: "JSON", extensions: ["json"] }] });
  return res.canceled ? null : workbench.importNotes({ file: res.filePaths[0] });
});

ipcMain.handle("privacy:get", async () => ({ localOnly: cloudPolicy().localOnly, requests: cloudAudit.list(50) }));

ipcMain.handle("privacy:set-local-only", async (_ev, value) => {
  studioSession.store.setAppState(localOnlyKey(), value ? "1" : "0");
  return { localOnly: cloudPolicy().localOnly };
});

ipcMain.handle("target:query-items", async (_ev, payload = {}) => {
  return targetSession.queryExplorerItems(payload || {});
});

ipcMain.handle("app:set-analysis-mode", async (_ev, mode) => {
  const cleanMode = mode === "clean-room" ? "clean-room" : "deep";
  currentSettings = saveSettings({ analysisMode: cleanMode });
  emitToUi("log:line", `[MOD] İnceleme modu değiştirildi: ${cleanMode === "clean-room" ? "Clean Room (Temiz Oda)" : "Deep (Derin İnceleme)"}`);
  return { ok: true, analysisMode: cleanMode, settings: currentSettings };
});

let activeRebuildAbort = null;
const planStore = new PlanStore();

ipcMain.handle("plan:get", async () => {
  const project = studioSession.activeProject || studioSession.ensureProject();
  return { plan: planStore.getPlan(project.id) };
});

ipcMain.handle("plan:generate", async (_ev, { userGoal = "" } = {}) => {
  const project = studioSession.activeProject || studioSession.ensureProject();
  const target = targetSession.activeTarget;
  const targetKind = target?.kind || "native";
  const summaryParts = [];
  if (target) {
    summaryParts.push(`${target.displayName} (${target.kind}${target.runtimeHint ? ` / ${target.runtimeHint}` : ""})`);
    if (target.peInfo?.importedDlls?.length) {
      summaryParts.push(`DLL'ler: ${target.peInfo.importedDlls.slice(0, 10).join(", ")}`);
    }
    if (target.peInfo?.strings?.length) {
      summaryParts.push(`Örnek metinler: ${target.peInfo.strings.slice(0, 15).join(" | ")}`);
    }
    if (target.files?.length) {
      summaryParts.push(`Örnek dosyalar: ${target.files.slice(0, 15).join(", ")}`);
    }
    if (target.classes?.length) {
      summaryParts.push(`Örnek sınıflar: ${target.classes.slice(0, 15).join(", ")}`);
    }
  }
  const targetSummary = summaryParts.join("\n") || "Hedef seçilmedi";

  let items;
  let source = "llm";
  try {
    await llamaManager.ensureStarted(currentSettings);
    const baseUrl = llamaManager.getBaseUrl(currentSettings);
    const modelId = llamaManager.getModelId(currentSettings);
    const { systemPrompt, userPrompt } = buildPlanPrompt({
      targetSummary: wrapUntrustedData(targetSummary, "hedef özeti"),
      userGoal,
      targetKind,
    });
    const res = await orchestrator._callModelStream({
      baseUrl,
      modelId,
      settings: currentSettings,
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userPrompt },
      ],
      tools: [],
      signal: null,
      emit: () => {},
      maxTokens: 1600,
      temperature: 0.2,
    });
    const rawContent = res?.content || "";
    items = parsePlanJson(rawContent, targetKind, userGoal);
    if (!rawContent.trim()) source = "default";
  } catch (err) {
    source = "default";
    emitToUi("log:line", `[PLAN] Model planı üretilemedi, varsayılan şablon kullanıldı: ${err?.message || err}`);
    items = buildDefaultPlan(targetKind, userGoal);
  }

  const saved = planStore.savePlan(project.id, {
    goal: String(userGoal || "").trim(),
    targetName: target?.displayName || "",
    source,
    items,
  });
  return { ok: true, plan: saved };
});

ipcMain.handle("plan:update-item", async (_ev, { itemId, patch = {} } = {}) => {
  const project = studioSession.activeProject || studioSession.ensureProject();
  const plan = planStore.updateItem(project.id, itemId, patch);
  return { ok: Boolean(plan), plan };
});

ipcMain.handle("plan:clear", async () => {
  const project = studioSession.activeProject || studioSession.ensureProject();
  planStore.clearPlan(project.id);
  return { ok: true, plan: null };
});

ipcMain.handle("rebuild:generate-spec", async (_ev, { outputDir, userGoal = "", targetStack = "electron" } = {}) => {
  if (!outputDir || !String(outputDir).trim()) {
    throw new Error("Önce çıktı klasörü seçin.");
  }
  const project = studioSession.ensureProject();
  const evidenceState = studioSession.evidenceSnapshot();
  const obsState = studioSession.observationSnapshot();
  const codeItems = codeStore.getState()?.items || [];
  const target = targetSession.activeTarget;
  const targetSummary = target
    ? `${target.displayName} (${target.kind}${target.runtimeHint ? ` / ${target.runtimeHint}` : ""})`
    : "Hedef seçilmedi";
  const analysisMode = currentSettings.analysisMode || "deep";

  const { systemPrompt, userPrompt } = buildRebuildSpecPrompt({
    projectName: project?.name || target?.displayName || "REA Rebuild",
    analysisMode,
    targetSummary,
    userGoal,
    targetStack,
    evidenceList: evidenceState?.evidence || [],
    observations: obsState?.rows || [],
    codeArtifacts: codeItems,
  });

  await llamaManager.ensureStarted(currentSettings);
  const baseUrl = llamaManager.getBaseUrl(currentSettings);
  const modelId = llamaManager.getModelId(currentSettings);
  emitToUi("rebuild:log", `[SPEC] ${analysisMode} modunda SPEC.md üretiliyor (${modelId})...`);

  const completion = await orchestrator._callModelStream({
    baseUrl,
    modelId,
    settings: currentSettings,
    messages: [
      { role: "system", content: systemPrompt },
      { role: "user", content: userPrompt },
    ],
    tools: [],
    signal: null,
    emit: () => {},
    maxTokens: 4096,
    temperature: 0.3,
  });

  const specText = String(completion?.content || "").trim();
  if (!specText) throw new Error("Model boş SPEC.md döndürdü.");
  const specIr = buildSpecIr({
    projectName: project?.name || target?.displayName || "Decompile Studio Rebuild",
    analysisMode,
    targetStack,
    userGoal,
    evidenceList: evidenceState?.evidence || [],
    observations: obsState?.rows || [],
    claims: evidenceState?.claims || [],
  });
  let irPath;
  try {
    ({ irPath } = writeSpecBundle(outputDir, specIr));
  } catch (err) {
    const draftPath = path.join(outputDir, "SPEC.draft.md");
    fs.mkdirSync(outputDir, { recursive: true });
    fs.writeFileSync(draftPath, `${specText}\n`, "utf8");
    throw new Error(`${err.message} (Ham taslak korundu: ${draftPath})`);
  }
  const { specPath } = writeSpecFile(outputDir, specText);
  emitToUi("rebuild:log", `[SPEC] Yazıldı: ${specPath} + ${irPath} (${specIr.specs.length} SPEC maddesi)`);
  return { ok: true, specPath, irPath, specIr, specContent: specText, analysisMode, legalNotice: LEGAL_SEPARATION_NOTICE };
});

ipcMain.handle("rebuild:start", async (_ev, { outputDir, specPath, userGoal = "", targetStack = "electron" } = {}) => {
  if (!outputDir) throw new Error("Çıktı klasörü gerekli.");
  if (activeRebuildAbort) {
    try {
      activeRebuildAbort.abort();
    } catch {
      // ignore
    }
  }
  guardCloudCall({ ...cloudPolicy(), isCloud: true, task: "rebuild", provider: currentSettings.cliProvider, model: currentSettings.cliModel, endpoint: "", chars: 0 });
  activeRebuildAbort = new AbortController();
  const analysisMode = currentSettings.analysisMode || "deep";
  emitToUi("rebuild:log", `[BUILD] Yeniden inşa başlatıldı (${targetStack}, ${analysisMode})...`);
  try {
    if (analysisMode === "clean-room") {
      const irFile = path.join(outputDir, "spec-ir.json");
      const project = studioSession.ensureProject();
      const evidenceState = studioSession.evidenceSnapshot();
      const obsState = studioSession.observationSnapshot();
      const specIr = fs.existsSync(irFile)
        ? JSON.parse(fs.readFileSync(irFile, "utf8"))
        : buildSpecIr({
            projectName: project?.name || targetSession.activeTarget?.displayName || "Clean Room Rebuild",
            analysisMode: "clean-room",
            targetStack,
            userGoal,
            evidenceList: evidenceState?.evidence || [],
            observations: obsState?.rows || [],
            claims: evidenceState?.claims || [],
          });
      const cleanBuildDir = path.join(outputDir, "build");
      const targetPath = targetSession.activeTarget?.path;
      const forbiddenRoots = [targetPath, WORKSPACE_DIR, DEFAULT_INDEX_DIR].filter(Boolean);
      if (targetPath) {
        const targetDir = path.dirname(path.resolve(targetPath));
        const isRoot = targetDir === path.parse(targetDir).root || targetDir.toLowerCase() === os.homedir().toLowerCase();
        const relOut = path.relative(targetDir, path.resolve(cleanBuildDir));
        const containsBuild = relOut === "" || (!relOut.startsWith("..") && !path.isAbsolute(relOut));
        if (!isRoot && !containsBuild) forbiddenRoots.push(targetDir);
      }
      const goldenVectors = loadGoldenSuite(path.join(outputDir, ".cleanroom")).length
        ? loadGoldenSuite(path.join(outputDir, ".cleanroom"))
        : loadGoldenSuite(outputDir);
      const result = await runCleanRoomRebuild({
        buildDir: cleanBuildDir,
        specIr,
        goldenVectors,
        forbiddenRoots,
        targetStack,
        userGoal,
        settings: currentSettings,
        signal: activeRebuildAbort.signal,
        onLog: (line) => emitToUi("rebuild:log", line),
      });
      const auditSummary = result.audit.accessMeasurement === "unmeasured_cli"
        ? `[BUILD] Clean Room tamamlandı (CLI hedef erişimi ölçülmedi; ön-denetim temiz) -> ${result.buildDir}`
        : `[BUILD] Clean Room tamamlandı (hedef erişimi: ${result.audit.targetAccessCount}) -> ${result.buildDir}`;
      emitToUi("rebuild:log", auditSummary);
      return result;
    }
    const result = await runRebuildWithCli({
      settings: currentSettings,
      outputDir,
      specPath: specPath || path.join(outputDir, "SPEC.md"),
      userGoal,
      targetStack,
      analysisMode,
      signal: activeRebuildAbort.signal,
      onLog: (line) => emitToUi("rebuild:log", line),
    });
    emitToUi("rebuild:log", `[BUILD] Tamamlandı (${result.provider}) -> ${result.outputDir}`);
    return result;
  } finally {
    activeRebuildAbort = null;
  }
});

ipcMain.handle("rebuild:abort", async () => {
  if (activeRebuildAbort) {
    activeRebuildAbort.abort();
    activeRebuildAbort = null;
    emitToUi("rebuild:log", "[BUILD] Kullanıcı tarafından durduruldu.");
  }
  return { ok: true };
});

ipcMain.handle("adb:list-devices", async () => {
  return await targetSession.listPhoneDevices(currentSettings);
});

ipcMain.handle("adb:list-packages", async (_ev, { serial, scope }) => {
  return await targetSession.listPhonePackages(currentSettings, serial, scope || "third_party");
});

ipcMain.handle("adb:foreground-app", async (_ev, { serial }) => {
  return await targetSession.getForegroundPhoneApp(currentSettings, serial);
});

ipcMain.handle("adb:pull-and-open", async (_ev, { serial, packageName, forceFresh }) => {
  orchestrator.resetCaches();
  const target = await targetSession.pullAndOpenPhonePackage(
    currentSettings,
    serial,
    packageName,
    Boolean(forceFresh),
  );
  try {
    studioSession.activateTarget(target);
    runAntiTamperCheck(target);
  } catch (err) {
    emitToUi("log:line", `[KALICILIK] Proje açılamadı: ${err?.message || err}`);
  }
  emitToUi("code:updated", codeStore.getState());
  emitToUi("session:updated", studioSession.snapshot());
  return summarizeTargetForUi(target);
});

ipcMain.handle("target:inspect-direct", async (_ev, { item }) => {
  const target = targetSession.activeTarget;
  if (!target) throw new Error("Aktif hedef yok.");
  const emitArtifact = (type) => {
    if (type === "code_artifact") emitToUi("code:updated", codeStore.getState());
  };

  if (target.kind === "android") {
    if (target.monoTarget && String(item).startsWith("[Mono] ")) {
      const cleanName = String(item).slice("[Mono] ".length).trim();
      const res = await orchestrator.executeTool(
        currentSettings,
        "inspect_mono_types",
        { type_names: [cleanName] },
        emitArtifact,
      );
      emitToUi("code:updated", codeStore.getState());
      return res;
    }

    if (
      target.il2cppIndex?.ok &&
      (/^\[[^\]]+\]\s+/.test(String(item)) || target.primaryLayer === "unity-il2cpp")
    ) {
      const res = await orchestrator.executeTool(
        currentSettings,
        "inspect_il2cpp_type",
        { type_name: item },
        emitArtifact,
      );
      emitToUi("code:updated", codeStore.getState());
      return { il2cpp: res };
    }

    const classInfo = await orchestrator.executeTool(
      currentSettings,
      "inspect_class",
      { class_name: item },
      emitArtifact,
    );
    const methods = classInfo?.methods || [];
    const fields = classInfo?.fields || [];
    const previewLines = [
      `// Sınıf: ${item}`,
      `class ${item} {`,
      ...fields.map((f) => `  ${f.reported_type} ${f.name};`),
      "",
      ...methods.map(
        (m) => `  // overload=${m.overload_index}\n  ${m.reported_signature};`,
      ),
      `}`,
    ].join("\n");
    const artifact = codeStore.addArtifact({
      title: `${item} (Sınıf Özeti)`,
      source: item,
      language: "java",
      code: previewLines,
    });
    emitToUi("code:updated", codeStore.getState());
    return { classInfo, artifact };
  }

  if (target.kind === "electron") {
    const res = await orchestrator.executeTool(
      currentSettings,
      "read_source_file",
      { file_path: item, start_line: 1, line_count: 350 },
      emitArtifact,
    );
    emitToUi("code:updated", codeStore.getState());
    return res;
  }

  if (target.kind === "managed") {
    const res = await orchestrator.executeTool(
      currentSettings,
      "inspect_types",
      { type_names: [item] },
      emitArtifact,
    );
    emitToUi("code:updated", codeStore.getState());
    return res;
  }

  if (target.kind === "native") {
    if (target.il2cppIndex?.ok && /^\[[^\]]+\]\s+/.test(String(item))) {
      const res = await orchestrator.executeTool(
        currentSettings,
        "inspect_il2cpp_type",
        { type_name: item },
        emitArtifact,
      );
      emitToUi("code:updated", codeStore.getState());
      return { il2cpp: res };
    }

    const itemStr = String(item).trim();

    // 1. Harici DLL / EXTERNAL sembol kontrolü
    const isExternal =
      itemStr.startsWith("[Harici DLL]") ||
      /\(EXTERNAL:[^)]+\)/i.test(itemStr) ||
      itemStr.includes("::");

    if (isExternal) {
      const cleanName = itemStr.replace(/^\[Harici DLL\]\s*/i, "").trim();
      const extMatch = cleanName.match(/^(.*?)\s*\((EXTERNAL:[^)]+)\)$/i);
      const symName = extMatch ? extMatch[1].trim() : cleanName;
      const extAddr = extMatch ? extMatch[2].trim() : "EXTERNAL";

      // İkili içinde bu harici fonksiyona giden çağrı referanslarını (xrefs) sorgula
      let xrefLines = [];
      try {
        const xrefRes = await orchestrator.executeTool(
          currentSettings,
          "get_xrefs",
          { address: extAddr !== "EXTERNAL" ? extAddr : symName },
          emitArtifact,
        );
        const refs = xrefRes?.references || xrefRes?.xrefs || (Array.isArray(xrefRes) ? xrefRes : []);
        if (refs.length > 0) {
          xrefLines = refs.slice(0, 30).map((r) => {
            const fromAddr = r.from_address || r.address || r.from || String(r);
            const fnName = r.function_name || r.procedure || "";
            return `  // -> Çağrıldığı yer: ${fromAddr} ${fnName ? `[${fnName}]` : ""}`;
          });
        }
      } catch {
        // xref bulunamazsa sessiz devam et
      }

      const infoLines = [
        `// ============================================================================`,
        `// HARİCİ KÜTÜPHANE FONKSİYONU (IMPORTED DLL SYMBOL)`,
        `// Sembol: ${symName}`,
        `// Konum:  ${extAddr}`,
        `// ============================================================================`,
        `//`,
        `// ℹ️ BİLGİ:`,
        `// Bu fonksiyon '${target.displayName}' içerisinde yazılmış yerel bir fonksiyon değildir.`,
        `// Çalışma zamanında harici bir dinamik kütüphaneden (DLL) dinamik olarak içe aktarılır (IAT).`,
        `// Bu sebeple dosya içerisinde bu fonksiyonun doğrudan C/C++ kaynak kodu bulunmaz.`,
        `//`,
        ...(xrefLines.length > 0
          ? [
              `// 📌 '${target.displayName}' İçinde Bu Fonksiyonu Çağıran Yerler (XREFS / Callers):`,
              ...xrefLines,
            ]
          : [
              `// 📌 Bu fonksiyonun ikili dosya içindeki çağrı noktaları Ghidra tarafından dinamik çözümlenmektedir.`,
            ]),
        `// ============================================================================`,
        ``,
        `// Harici sembol prototip tanımı:`,
        `extern void* ${symName.replace(/^[A-Za-z0-9_.-]+::/, "")}();`,
      ].map(tr).join("\n");

      const artifact = codeStore.addArtifact({
        title: `${symName} (Harici DLL)`,
        source: target.displayName,
        language: "c",
        code: infoLines,
      });
      emitToUi("code:updated", codeStore.getState());
      return { external: true, symbol: symName, artifact };
    }

    // 2. Normal Yerel Fonksiyon (Internal Procedure)
    // Örn: "main (0x00401230)" veya "FUN_140001000 (0x140001000)" veya "(anonim) (0x140001080)"
    const match = itemStr.match(/^(.*?)\s*\((0x[0-9a-fA-F]+|[0-9a-fA-F]+)\)$/i);
    let targetProcedure = itemStr;
    let targetAddr = null;
    if (match) {
      const namePart = match[1].trim();
      const addrPart = match[2].trim();
      targetAddr = addrPart.startsWith("0x") ? addrPart : `0x${addrPart}`;
      if (!namePart || namePart === "(anonim)") {
        targetProcedure = targetAddr;
      } else {
        targetProcedure = namePart;
      }
    }

    try {
      const res = await orchestrator.executeTool(
        currentSettings,
        "decompile_function",
        { procedure: targetProcedure },
        emitArtifact,
      );
      emitToUi("code:updated", codeStore.getState());
      return res;
    } catch (primaryErr) {
      // İsimle çağrı hata verirse ve adres varsa adresi doğrudan dene
      if (targetAddr && targetProcedure !== targetAddr) {
        const res = await orchestrator.executeTool(
          currentSettings,
          "decompile_function",
          { procedure: targetAddr },
          emitArtifact,
        );
        emitToUi("code:updated", codeStore.getState());
        return res;
      }
      throw primaryErr;
    }
  }

  return null;
});

ipcMain.handle("agent:send-chat", async (_ev, { history, userMessage, mode, recentActivity }) => {
  if (activeAbortController) {
    activeAbortController.abort();
  }
  const controller = new AbortController();
  activeAbortController = controller;
  const signal = controller.signal;

  try {
    studioSession.recordChatMessage("user", userMessage);
  } catch (err) {
    emitToUi("log:line", `[KALICILIK] Mesaj kaydedilemedi: ${err?.message || err}`);
  }

  // Yerel RAG: FTS5/BM25 ile seçilen kanıt kırıkları istem sınırında kalır.
  let ragContext = "";
  try {
    const rag = studioSession.ragContext(userMessage, { budgetChars: 3500 });
    const cleanRoom = currentSettings.analysisMode === "clean-room";
    ragContext = (rag?.snippets || [])
      .filter((snippet) => !cleanRoom || isEvidenceAllowedInCleanRoom(snippet))
      .map(
        (snippet) =>
          `- [${snippet.title}${snippet.source ? ` · ${snippet.source}` : ""}] ${String(snippet.text).replace(/\n+/g, " ").slice(0, 700)}`,
      )
      .join("\n");
  } catch (err) {
    emitToUi("log:line", `[RAG] ${err?.message || err}`);
  }

  try {
    const emit = (type, data) => {
      emitToUi("agent:event", { type, data });
      try {
        studioSession.recordAgentEvent(type, data);
      } catch (err) {
        emitToUi("log:line", `[KALICILIK] Aktivite kaydedilemedi: ${err?.message || err}`);
      }
      if (type === "code_artifact") {
        emitToUi("code:updated", codeStore.getState());
      }
    };

    if (mode === "research" || (mode === "task" && !targetSession.activeTarget)) {
      if (targetSession.activeTarget) {
        throw new Error("Araştırma modu için önce hedefi kapat veya hedefsiz çalıştır.");
      }
      const text = await orchestrator.runResearchTurn({
        settings: currentSettings,
        history: history || [],
        userMessage,
        signal,
        emit,
        recentActivity: recentActivity || "",
        tools: getResearchToolDefs(),
        executeResearchTool: createResearchToolExecutor(studioSession, {
          webSource: ({ url }) => webRead({ url, approve: false }),
        }),
        evidenceCorpus: studioSession.auditCorpus(),
        ragContext,
      });
      try {
        studioSession.recordChatMessage("assistant", text);
      } catch (err) {
        emitToUi("log:line", `[KALICILIK] Yanıt kaydedilemedi: ${err?.message || err}`);
      }
      emitToUi("agent:event", { type: "done", data: { text, mode: "research" } });
      return { ok: true, text, mode: "research" };
    }

    if (mode === "task") {
      const result = await orchestrator.runFeatureTask({
        settings: currentSettings,
        history: history || [],
        userMessage,
        signal,
        emit,
        recentActivity: recentActivity || "",
        evidenceCorpus: studioSession.auditCorpus(),
        ragContext,
      });
      try {
        studioSession.recordChatMessage("assistant", result.text);
      } catch (err) {
        emitToUi("log:line", `[KALICILIK] Yanıt kaydedilemedi: ${err?.message || err}`);
      }
      emitToUi("agent:event", {
        type: "done",
        data: { text: result.text, evidence: result.evidence, mode: result.mode },
      });
      return { ok: true, text: result.text, evidence: result.evidence, mode: result.mode };
    }

    const text = await orchestrator.runChatTurn({
      settings: currentSettings,
      history: history || [],
      userMessage,
      signal,
      emit,
      recentActivity: recentActivity || "",
      evidenceCorpus: studioSession.auditCorpus(),
      ragContext,
    });
    try {
      studioSession.recordChatMessage("assistant", text);
    } catch (err) {
      emitToUi("log:line", `[KALICILIK] Yanıt kaydedilemedi: ${err?.message || err}`);
    }
    emitToUi("agent:event", { type: "done", data: { text, mode: "chat" } });
    return { ok: true, text, mode: "chat" };
  } catch (err) {
    const msg = err?.message || String(err);
    emitToUi("agent:event", { type: "error", data: { message: msg } });
    return { ok: false, error: msg };
  } finally {
    // Yeni bir sohbet başladıysa onun iptal denetleyicisini ezme.
    if (activeAbortController === controller) activeAbortController = null;
  }
});

ipcMain.handle("agent:abort-chat", async () => {
  if (activeAbortController) {
    activeAbortController.abort();
    activeAbortController = null;
  }
  return { ok: true };
});

ipcMain.handle("chat:clear", async () => {
  try {
    studioSession.clearChat();
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
  emitToUi("code:updated", codeStore.getState());
  return { ok: true, chatState: studioSession.chatSnapshot() };
});

// Sohbet sekmeleri
function threadPayload() {
  const state = studioSession.threadState();
  return { ...state, chatState: studioSession.chatSnapshot() };
}

ipcMain.handle("thread:list", async () => {
  return threadPayload();
});

ipcMain.handle("thread:create", async (_ev, { title = "" } = {}) => {
  try {
    studioSession.createChatThread(title);
    return { ok: true, ...threadPayload() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("thread:set-active", async (_ev, { threadId = "" } = {}) => {
  try {
    studioSession.setActiveThread(threadId);
    return { ok: true, ...threadPayload() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("thread:rename", async (_ev, { threadId = "", title = "" } = {}) => {
  try {
    studioSession.renameChatThread(threadId, title);
    return { ok: true, ...threadPayload() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("thread:close", async (_ev, { threadId = "" } = {}) => {
  try {
    studioSession.closeChatThread(threadId);
    return { ok: true, ...threadPayload() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// Kanıt defteri ve iddia modeli
ipcMain.handle("evidence:list", async (_ev, { query = "" } = {}) => {
  return studioSession.evidenceSnapshot({ query });
});

ipcMain.handle("evidence:add", async (_ev, payload) => {
  studioSession.addEvidence(payload || {});
  return studioSession.evidenceSnapshot();
});

ipcMain.handle("claim:add", async (_ev, payload) => {
  studioSession.addClaim(payload || {});
  return studioSession.evidenceSnapshot();
});

ipcMain.handle("claim:link", async (_ev, { claimId, evidenceIds } = {}) => {
  studioSession.linkClaimEvidence({ claimId, evidenceIds });
  return studioSession.evidenceSnapshot();
});

ipcMain.handle("claim:status", async (_ev, { claimId, status } = {}) => {
  studioSession.setClaimStatus(claimId, status);
  return studioSession.evidenceSnapshot();
});

ipcMain.handle("claim:export", async (_ev, { format = "markdown", onlyVerified = true } = {}) => {
  return studioSession.exportClaims({ format, onlyVerified: Boolean(onlyVerified), exportsDir: currentSettings.exportsDir });
});

ipcMain.handle("claim:mark-conflicts", async (_ev, { claimIds = [] } = {}) => {
  try {
    studioSession.markClaimConflicts(claimIds);
    return { ok: true, evidenceState: studioSession.evidenceSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// ADB ekran görüntüsü + OCR (Faz 2)
ipcMain.handle("adb:screenshot", async (_ev, { serial } = {}) => {
  const project = studioSession.ensureProject();
  const slug = project?.slug || "proje";
  try {
    const outDir = path.join(WORKSPACE_DIR, "projects", slug, "screenshots");
    const result = await captureAdbScreenshot({ adbPath: currentSettings.adbPath, serial, outDir });
    const buffer = fs.readFileSync(result.path);
    const hash = crypto.createHash("sha256").update(buffer).digest("hex");
    studioSession.addEvidence({
      kind: "screenshot",
      title: `Ekran görüntüsü · ${result.serial}`,
      source: `ADB ${result.serial}`,
      content: "",
      capturedAt: new Date().toISOString(),
      meta: {
        origin: "adb",
        serial: result.serial,
        filePath: result.path,
        bytes: result.bytes,
        hash,
      },
    });
    return { ok: true, path: result.path, bytes: result.bytes, evidenceState: studioSession.evidenceSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("evidence:ocr", async (_ev, { id } = {}) => {
  const evidence = studioSession.store.getEvidence(id);
  if (!evidence) return { ok: false, error: "Kanıt bulunamadı." };
  const filePath = evidence.meta?.filePath;
  if (!filePath || !fs.existsSync(filePath)) {
    return { ok: false, error: "Bu kanıtın görsel dosyası yok; yalnızca ekran görüntüsü OCR'a gönderilebilir." };
  }
  const bin = findTesseract({ tesseractPath: currentSettings.tesseractPath });
  if (!bin) {
    return { ok: false, code: "TESSERACT_MISSING", error: "Tesseract bulunamadı. Ayarlar → Tesseract Yolu alanına tesseract.exe seç." };
  }
  const jobId = jobQueue.add({
    type: "ocr",
    label: `OCR: ${evidence.title}`,
    meta: { evidenceId: id },
    run: async () => ocrImage({ imagePath: filePath, language: "tur+eng", tesseractPath: bin }),
  });
  pendingOcrJobs.set(jobId, id);
  return { ok: true, jobId };
});

ipcMain.handle("evidence:ocr-approve", async (_ev, { id = "", approved = true, correctedText = null } = {}) => {
  try {
    studioSession.approveOcrEvidence(id, { approved: Boolean(approved), correctedText });
    return { ok: true, evidenceState: studioSession.evidenceSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// İşaretli ekran görüntüsü kanıtı (Faz 2.4)
ipcMain.handle("evidence:annotate", async (_ev, { sourceEvidenceId = "", dataUrl = "", note = "" } = {}) => {
  const source = studioSession.store.getEvidence(sourceEvidenceId);
  if (!source) return { ok: false, error: "Kaynak kanıt bulunamadı." };
  const match = String(dataUrl).match(/^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/);
  if (!match) return { ok: false, error: "Geçersiz görsel verisi." };
  const buffer = Buffer.from(match[2], "base64");
  if (buffer.length < 64) return { ok: false, error: "Görsel bozuk görünüyor." };
  if (buffer.length > 8 * 1024 * 1024) return { ok: false, error: "Görsel 8 MB sınırını aşıyor." };

  const project = studioSession.ensureProject();
  const hash = crypto.createHash("sha256").update(buffer).digest("hex");
  const dir = path.join(WORKSPACE_DIR, "projects", project?.slug || "proje", "annotated");
  fs.mkdirSync(dir, { recursive: true });
  const extension = match[1] === "jpeg" ? "jpg" : match[1];
  const outPath = path.join(dir, `${hash.slice(0, 16)}.${extension}`);
  fs.writeFileSync(outPath, buffer);
  studioSession.addEvidence(
    adaptAnnotation({
      sourceTitle: source.title,
      sourceEvidenceId,
      note,
      filePath: outPath,
      bytes: buffer.length,
      hash,
      capturedAt: new Date().toISOString(),
    }),
  );
  return { ok: true, evidenceState: studioSession.evidenceSnapshot() };
});

// Derin analiz (Faz 3) — hiçbir ağ isteği ve kod değişikliği yapılmaz.
ipcMain.handle("rea:analyze-function", async (_ev, { procedure } = {}) => {
  const name = String(procedure || "").trim();
  if (!name) return { ok: false, error: "Prosedür adı gerekli." };
  try {
    const res = await reaClient.callTool(currentSettings, "analyze_function", { procedure: name }, 60_000);
    const dossier = unwrapReaData(res) || {};
    return {
      ok: true,
      procedure: name,
      callees: callees(dossier),
      strings: referencedStrings(dossier),
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("rea:xrefs", async (_ev, { address } = {}) => {
  const clean = String(address || "").trim().toLowerCase();
  if (!/^0x[0-9a-f]+$/.test(clean)) return { ok: false, error: "Geçerli bir 0x adresi gerekli." };
  try {
    const res = await reaClient.callTool(currentSettings, "xrefs", { address: clean }, 30_000);
    return { ok: true, address: clean, callers: normalizeXrefs(unwrapReaData(res)) };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("analysis:consts", async (_ev, { code = "" } = {}) => {
  return { ok: true, constants: extractConstants(code) };
});

ipcMain.handle("analysis:config", async (_ev, { name = "config", content = "" } = {}) => {
  const numbers = extractConfigNumbers({ content });
  const ready = configNumbersToEvidence({ name, numbers }).slice(0, 50);
  for (const item of ready) {
    studioSession.addEvidence(item);
  }
  return {
    ok: true,
    count: numbers.length,
    registered: ready.length,
    evidenceState: studioSession.evidenceSnapshot(),
  };
});

ipcMain.handle("analysis:endpoints", async () => {
  const items = codeStore.getState().items || [];
  return { ok: true, hosts: buildEndpointMap(items) };
});

ipcMain.handle("analysis:compare-versions", async (_ev, { oldDir = "", newDir = "" } = {}) => {
  try {
    const report = compareVersions({ oldDir, newDir });
    const markdown = renderVersionDiffMarkdown(report);
    const artifact = codeStore.addArtifact({
      title: "Sürüm karşılaştırma raporu",
      source: `${path.basename(oldDir)} → ${path.basename(newDir)}`,
      language: "markdown",
      code: markdown,
      meta: { origin: "agent", kind: "version_diff" },
    });
    emitToUi("code:updated", codeStore.getState());
    return { ok: true, artifactId: artifact?.id || null, verdict: report.verdict, diffCount: report.changed.length };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("analysis:flow", async (_ev, { title = "", procedure = "" } = {}) => {
  const name = String(procedure || title).trim();
  if (!name) return { ok: false, error: "Prosedür adı gerekli." };
  try {
    const res = await reaClient.callTool(currentSettings, "analyze_function", { procedure: name }, 60_000);
    const dossier = unwrapReaData(res) || {};
    const analysis = {
      procedure: name,
      callees: callees(dossier),
      strings: referencedStrings(dossier),
    };
    const flow = buildUiFlow({
      artifact: { title: String(title || name) },
      dossier: analysis,
    });
    return { ok: true, procedure: name, flow };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// Gözlem defteri (oyun-bağımsız tablo)
ipcMain.handle("observation:get", async () => {
  return studioSession.observationSnapshot();
});

ipcMain.handle("observation:schema:set", async (_ev, { columns = [] } = {}) => {
  try {
    studioSession.setObservationSchema(columns);
    return { ok: true, observationState: studioSession.observationSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("observation:add", async (_ev, { values = {}, evidenceId = null } = {}) => {
  try {
    studioSession.addObservation({ values, evidenceId });
    return { ok: true, observationState: studioSession.observationSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("observation:delete", async (_ev, { id = "" } = {}) => {
  try {
    studioSession.deleteObservation(id);
    return { ok: true, observationState: studioSession.observationSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("observation:export", async (_ev, { format = "csv" } = {}) => {
  try {
    return studioSession.exportObservations({ format, exportsDir: currentSettings.exportsDir });
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

// Soru listesi (10 soruluk oyun-bağımsız araştırma şablonu)
ipcMain.handle("question:list", async () => {
  return studioSession.questionSnapshot();
});

ipcMain.handle("question:seed", async () => {
  try {
    studioSession.seedQuestionTemplate();
    return { ok: true, questionState: studioSession.questionSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("question:add", async (_ev, { text = "" } = {}) => {
  try {
    studioSession.addQuestion(text);
    return { ok: true, questionState: studioSession.questionSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("question:status", async (_ev, { id = "", status = "open", claimId = undefined } = {}) => {
  try {
    studioSession.setQuestionStatus(id, status, { claimId });
    return { ok: true, questionState: studioSession.questionSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("question:delete", async (_ev, { id = "" } = {}) => {
  try {
    studioSession.deleteQuestion(id);
    return { ok: true, questionState: studioSession.questionSnapshot() };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
});

ipcMain.handle("code:delete-artifact", async (_ev, { id = "" } = {}) => {
  try {
    studioSession.deleteCodeArtifact(id);
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
  emitToUi("code:updated", codeStore.getState());
  return { ok: true, codeState: codeStore.getState() };
});

ipcMain.handle("code:toggle-basket", async (_ev, itemId) => {
  codeStore.toggleBasket(itemId);
  const state = codeStore.getState();
  emitToUi("code:updated", state);
  return state;
});

ipcMain.handle("code:add-snippet", async (_ev, snippet) => {
  codeStore.addRawSnippetToBasket(snippet);
  const state = codeStore.getState();
  emitToUi("code:updated", state);
  return state;
});

ipcMain.handle("code:export-bundle", async (_ev, featureTitle) => {
  const targetName = targetSession.activeTarget?.displayName || "hedef";
  return codeStore.exportBundle({
    targetName,
    featureTitle: featureTitle || "ozellik-kodlari",
    exportsDir: currentSettings.exportsDir,
  });
});

ipcMain.handle("shell:open-path", async (_ev, targetPath) => {
  if (typeof targetPath !== "string" || !targetPath.trim()) {
    return { ok: false, error: "Geçersiz dosya yolu." };
  }
  const resolved = path.resolve(targetPath);
  if (!fs.existsSync(resolved)) {
    return { ok: false, error: "Dosya veya klasör bulunamadı." };
  }
  shell.showItemInFolder(resolved);
  return { ok: true };
});

ipcMain.handle("code:highlight", async (_ev, { code, language }) => {
  const source = typeof code === "string" ? code : "";
  try {
    if (language && hljs.getLanguage(language)) {
      return hljs.highlight(source, { language, ignoreIllegals: true }).value;
    }
    return hljs.highlightAuto(source).value;
  } catch {
    return source
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;");
  }
});

// Opt-in sıfır-hedef-verili yerel çökme raporu (yalnızca enableCrashReports === true iken dinleyici eklenir;
// kapalıyken Electron'un kendi hata penceresi ve standart çıkışı etkilenmez).
function handleOptInCrash(stage, err) {
  const error = err instanceof Error ? err : new Error(String(err));
  console.error(`[crash:${stage}]`, error);
  try {
    const report = buildSafeCrashReport({
      error,
      appVersion: app.getVersion?.() || "2.0.0",
      appRoot: path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."),
      context: { stage, targetKind: targetSession?.activeTarget?.kind || "" },
    });
    writeSafeCrashReport(path.join(WORKSPACE_DIR, "crash-reports"), report, { optIn: true });
  } catch {
    // çökme raporlayıcı ikincil hata üretmez
  }
  if (stage === "uncaughtException" && app.isReady?.()) {
    try { dialog.showErrorBox("Beklenmeyen Hata", error.message || String(error)); } catch { /* ignore */ }
  }
}
const onCrashException = (err) => handleOptInCrash("uncaughtException", err);
const onCrashRejection = (err) => handleOptInCrash("unhandledRejection", err);
let crashHandlersAttached = false;
function syncCrashReportHandlers(enabled) {
  const want = enabled === true;
  if (want === crashHandlersAttached) return;
  if (want) {
    process.on("uncaughtException", onCrashException);
    process.on("unhandledRejection", onCrashRejection);
  } else {
    process.off("uncaughtException", onCrashException);
    process.off("unhandledRejection", onCrashRejection);
  }
  crashHandlersAttached = want;
}
syncCrashReportHandlers(Boolean(currentSettings?.enableCrashReports));
