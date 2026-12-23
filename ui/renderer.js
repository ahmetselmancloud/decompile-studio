const api = window.reaStudio;

const state = {
  settings: null,
  models: [],
  activeTarget: null,
  adbPackages: [],
  chatHistory: [],
  isGenerating: false,
  codeItems: [],
  basketIds: [],
  activeCodeTab: "extracted",
  selectedCodeId: null,
  evidenceItems: [],
  claims: [],
  observationSchema: [],
  observationRows: [],
  questions: [],
  conflicts: [],
  explorerShown: 250,
  taskMode: true,
  codeListLimit: 100,
  threads: [],
  activeThreadId: null,
  lastActivitySummary: "",
  appVersion: "",
  modelLabel: "Yerel Model",
  modelShortLabel: "Yerel Model",
};

const TASK_MODE_KEY = "rea.taskMode";

const EXPLORER_PAGE = 250;

const EVIDENCE_KIND_LABELS = {
  code: "Kod",
  web: "Web",
  screenshot: "Ekran",
  observation: "Gözlem",
  manual: "Manuel",
};

const CLAIM_STATUS_LABELS = {
  verified: "Doğrulandı",
  unverified: "Doğrulanamadı",
  conflict: "Çelişki",
};

// Elements
const els = {
  llmPill: document.getElementById("llmPill"),
  llmPillText: document.getElementById("llmPillText"),
  reaPill: document.getElementById("reaPill"),
  reaPillText: document.getElementById("reaPillText"),
  brandVersion: document.getElementById("brandVersion"),
  brandSub: document.getElementById("brandSub"),
  thinkingToggle: document.getElementById("thinkingToggle"),
  btnStartEngines: document.getElementById("btnStartEngines"),
  btnLogsToggle: document.getElementById("btnLogsToggle"),
  btnSettings: document.getElementById("btnSettings"),

  btnPickFile: document.getElementById("btnPickFile"),
  btnPickFolder: document.getElementById("btnPickFolder"),
  btnScanRunning: document.getElementById("btnScanRunning"),
  runningAppsContainer: document.getElementById("runningAppsContainer"),
  runningAppsList: document.getElementById("runningAppsList"),

  btnScanDevices: document.getElementById("btnScanDevices"),
  btnAdbScreenshot: document.getElementById("btnAdbScreenshot"),
  adbDeviceSelect: document.getElementById("adbDeviceSelect"),
  btnForegroundApp: document.getElementById("btnForegroundApp"),
  adbScopeSelect: document.getElementById("adbScopeSelect"),
  btnLoadPackages: document.getElementById("btnLoadPackages"),
  adbFilterInput: document.getElementById("adbFilterInput"),
  adbPackagesList: document.getElementById("adbPackagesList"),

  activeTargetName: document.getElementById("activeTargetName"),
  activeTargetMeta: document.getElementById("activeTargetMeta"),
  targetProgress: document.getElementById("targetProgress"),
  targetWarnings: document.getElementById("targetWarnings"),
  explorerSearch: document.getElementById("explorerSearch"),
  explorerList: document.getElementById("explorerList"),

  chatFeed: document.getElementById("chatFeed"),
  threadTabBar: document.getElementById("threadTabBar"),
  threadTabs: document.getElementById("threadTabs"),
  btnThreadAdd: document.getElementById("btnThreadAdd"),
  welcomeTemplate: document.getElementById("welcomeTemplate"),
  chatInput: document.getElementById("chatInput"),
  btnSendChat: document.getElementById("btnSendChat"),
  btnAbortChat: document.getElementById("btnAbortChat"),
  btnClearChat: document.getElementById("btnClearChat"),
  taskModeToggle: document.getElementById("taskModeToggle"),

  extractedCount: document.getElementById("extractedCount"),
  basketCount: document.getElementById("basketCount"),
  evidenceCount: document.getElementById("evidenceCount"),
  observationCount: document.getElementById("observationCount"),
  observationPanel: document.getElementById("observationPanel"),
  observationSchemaInput: document.getElementById("observationSchemaInput"),
  btnSaveObservationSchema: document.getElementById("btnSaveObservationSchema"),
  observationSchemaError: document.getElementById("observationSchemaError"),
  observationValuesForm: document.getElementById("observationValuesForm"),
  observationValueInputs: document.getElementById("observationValueInputs"),
  observationEvidenceSelect: document.getElementById("observationEvidenceSelect"),
  observationRowCount: document.getElementById("observationRowCount"),
  observationRows: document.getElementById("observationRows"),
  btnExportObservationsCsv: document.getElementById("btnExportObservationsCsv"),
  btnExportObservationsMd: document.getElementById("btnExportObservationsMd"),
  questionCount: document.getElementById("questionCount"),
  questionPanel: document.getElementById("questionPanel"),
  questionAddInput: document.getElementById("questionAddInput"),
  btnQuestionAdd: document.getElementById("btnQuestionAdd"),
  btnSeedQuestions: document.getElementById("btnSeedQuestions"),
  questionsList: document.getElementById("questionsList"),
  codeItemsList: document.getElementById("codeItemsList"),
  codeViewer: document.querySelector(".code-viewer"),
  evidencePanel: document.getElementById("evidencePanel"),
  evidenceSearch: document.getElementById("evidenceSearch"),
  btnAddEvidence: document.getElementById("btnAddEvidence"),
  btnAddWeb: document.getElementById("btnAddWeb"),
  btnAddClaim: document.getElementById("btnAddClaim"),
  btnExportClaims: document.getElementById("btnExportClaims"),
  btnExportClaimsCsv: document.getElementById("btnExportClaimsCsv"),
  btnExportClaimsJson: document.getElementById("btnExportClaimsJson"),
  chkExportOnlyVerified: document.getElementById("chkExportOnlyVerified"),
  evidenceForm: document.getElementById("evidenceForm"),
  evidenceKind: document.getElementById("evidenceKind"),
  evidenceSource: document.getElementById("evidenceSource"),
  evidenceTitle: document.getElementById("evidenceTitle"),
  evidenceContent: document.getElementById("evidenceContent"),
  btnCancelEvidence: document.getElementById("btnCancelEvidence"),
  claimForm: document.getElementById("claimForm"),
  claimStatement: document.getElementById("claimStatement"),
  claimValue: document.getElementById("claimValue"),
  claimUnit: document.getElementById("claimUnit"),
  claimStatus: document.getElementById("claimStatus"),
  claimEvidencePicker: document.getElementById("claimEvidencePicker"),
  btnCancelClaim: document.getElementById("btnCancelClaim"),
  evidenceList: document.getElementById("evidenceList"),
  claimsList: document.getElementById("claimsList"),
  evidenceListCount: document.getElementById("evidenceListCount"),
  claimListCount: document.getElementById("claimListCount"),
  conflictsWrap: document.getElementById("conflictsWrap"),
  conflictsList: document.getElementById("conflictsList"),
  conflictCount: document.getElementById("conflictCount"),
  timelineCount: document.getElementById("timelineCount"),
  timelineList: document.getElementById("timelineList"),
  btnExportBasket: document.getElementById("btnExportBasket"),
  viewerTitle: document.getElementById("viewerTitle"),
  viewerSource: document.getElementById("viewerSource"),
  viewerCode: document.getElementById("viewerCode"),
  btnExplainSelected: document.getElementById("btnExplainSelected"),
  btnToggleBasketSelected: document.getElementById("btnToggleBasketSelected"),
  btnCopySelected: document.getElementById("btnCopySelected"),
  btnRunXref: document.getElementById("btnRunXref"),
  btnRunFlow: document.getElementById("btnRunFlow"),
  btnExtractConsts: document.getElementById("btnExtractConsts"),
  btnCompareVersions: document.getElementById("btnCompareVersions"),
  analysisPanel: document.getElementById("analysisPanel"),
  analysisResults: document.getElementById("analysisResults"),
  analysisTitle: document.getElementById("analysisTitle"),
  btnExtractEndpoints: document.getElementById("btnExtractEndpoints"),
  btnExtractConfig: document.getElementById("btnExtractConfig"),
  btnCloseAnalysis: document.getElementById("btnCloseAnalysis"),

  logDrawer: document.getElementById("logDrawer"),
  logOutput: document.getElementById("logOutput"),
  btnClearLogs: document.getElementById("btnClearLogs"),

  settingsModal: document.getElementById("settingsModal"),
  btnHealth: document.getElementById("btnHealth"),
  healthModal: document.getElementById("healthModal"),
  btnCloseHealth: document.getElementById("btnCloseHealth"),
  btnRefreshHealth: document.getElementById("btnRefreshHealth"),
  healthSummary: document.getElementById("healthSummary"),
  healthList: document.getElementById("healthList"),
  btnCloseSettings: document.getElementById("btnCloseSettings"),
  btnSaveSettings: document.getElementById("btnSaveSettings"),
  btnAnalysisModeToggle: document.getElementById("btnAnalysisModeToggle"),
  btnRebuildOpen: document.getElementById("btnRebuildOpen"),
  targetActionsRow: document.getElementById("targetActionsRow"),
  btnRunGhidraDeep: document.getElementById("btnRunGhidraDeep"),
  rebuildModal: document.getElementById("rebuildModal"),
  btnCloseRebuild: document.getElementById("btnCloseRebuild"),
  rebuildModeBadge: document.getElementById("rebuildModeBadge"),
  rebuildStack: document.getElementById("rebuildStack"),
  rebuildOutputDir: document.getElementById("rebuildOutputDir"),
  btnPickRebuildDir: document.getElementById("btnPickRebuildDir"),
  rebuildGoal: document.getElementById("rebuildGoal"),
  btnRebuildSpec: document.getElementById("btnRebuildSpec"),
  btnRebuildStart: document.getElementById("btnRebuildStart"),
  btnRebuildAbort: document.getElementById("btnRebuildAbort"),
  btnRebuildOpenDir: document.getElementById("btnRebuildOpenDir"),
  rebuildLog: document.getElementById("rebuildLog"),
  setEngineMode: document.getElementById("setEngineMode"),
  setModelPath: document.getElementById("setModelPath"),
  setContextSize: document.getElementById("setContextSize"),
  setExternalProviderPreset: document.getElementById("setExternalProviderPreset"),
  setExternalUrl: document.getElementById("setExternalUrl"),
  btnDetectStrata: document.getElementById("btnDetectStrata"),
  strataDetectHint: document.getElementById("strataDetectHint"),
  setExternalApiKey: document.getElementById("setExternalApiKey"),
  btnToggleApiKey: document.getElementById("btnToggleApiKey"),
  setExternalModelSelect: document.getElementById("setExternalModelSelect"),
  btnFetchExternalModels: document.getElementById("btnFetchExternalModels"),
  externalModelFetchHint: document.getElementById("externalModelFetchHint"),
  setExternalModelName: document.getElementById("setExternalModelName"),
  setExternalThinkingMode: document.getElementById("setExternalThinkingMode"),
  setCliProvider: document.getElementById("setCliProvider"),
  setCliModelSelect: document.getElementById("setCliModelSelect"),
  btnFetchCliModels: document.getElementById("btnFetchCliModels"),
  cliModelFetchHint: document.getElementById("cliModelFetchHint"),
  setCliModel: document.getElementById("setCliModel"),
  setCliBinaryPath: document.getElementById("setCliBinaryPath"),
  groupModelSelect: document.getElementById("groupModelSelect"),
  groupCliConfig: document.getElementById("groupCliConfig"),
  groupExternalPreset: document.getElementById("groupExternalPreset"),
  groupExternalModel: document.getElementById("groupExternalModel"),
  groupExternalApiKey: document.getElementById("groupExternalApiKey"),
  groupExternalUrl: document.getElementById("groupExternalUrl"),
  groupExternalThinkingMode: document.getElementById("groupExternalThinkingMode"),
  setAdbPath: document.getElementById("setAdbPath"),
  setGhidraDir: document.getElementById("setGhidraDir"),
  setJavaHome: document.getElementById("setJavaHome"),
  setJadxJar: document.getElementById("setJadxJar"),
  setTesseractPath: document.getElementById("setTesseractPath"),
  setExtractorModel: document.getElementById("setExtractorModel"),
  setExplainerModel: document.getElementById("setExplainerModel"),
  setExtractorTemp: document.getElementById("setExtractorTemp"),
  setExplainerTemp: document.getElementById("setExplainerTemp"),
  setExtractorContext: document.getElementById("setExtractorContext"),
  setExplainerContext: document.getElementById("setExplainerContext"),
  annotationModal: document.getElementById("annotationModal"),
  annotationSourceName: document.getElementById("annotationSourceName"),
  btnCloseAnnotation: document.getElementById("btnCloseAnnotation"),
  annotationCanvas: document.getElementById("annotationCanvas"),
  annotationNote: document.getElementById("annotationNote"),
  btnSaveAnnotation: document.getElementById("btnSaveAnnotation"),
  btnApplyCrop: document.getElementById("btnApplyCrop"),
  btnClearAnnotation: document.getElementById("btnClearAnnotation"),
};

function appendLog(line) {
  const pre = els.logOutput;
  pre.textContent += (pre.textContent ? "\n" : "") + line;
  if (pre.textContent.length > 40_000) {
    pre.textContent = pre.textContent.slice(-30_000);
  }
  pre.scrollTop = pre.scrollHeight;
}

function syncTitlebarEngineSummary() {
  const llmPill = document.getElementById("llmPill");
  const reaPill = document.getElementById("reaPill");
  const dotLlm = document.getElementById("tbDotLlm");
  const dotRea = document.getElementById("tbDotRea");
  const summary = document.getElementById("tbEngineSummary");
  const getSt = (el) => {
    if (!el) return "stopped";
    for (const s of ["ready", "starting", "error", "stopped"]) {
      if (el.classList.contains(`status-${s}`)) return s;
    }
    return "stopped";
  };
  const l = getSt(llmPill);
  const r = getSt(reaPill);
  if (dotLlm) dotLlm.className = `engine-dot status-${l}`;
  if (dotRea) dotRea.className = `engine-dot status-${r}`;
  if (summary) {
    if (l === "ready" && r === "ready") summary.textContent = "Motorlar Hazır";
    else if (l === "error" || r === "error") summary.textContent = "Motor Hatası";
    else if (l === "starting" || r === "starting") summary.textContent = "Başlatılıyor…";
    else if (l === "ready" || r === "ready") summary.textContent = r === "ready" ? "REA Hazır" : "Model Hazır";
    else summary.textContent = "Motorlar Kapalı";
  }
}

function updatePill(pillEl, textEl, prefix, statusObj) {
  if (!pillEl || !textEl) return;
  const s = statusObj?.status || "stopped";
  pillEl.classList.remove("status-ready", "status-running", "status-starting", "status-stopped", "status-error");
  pillEl.classList.add("status-pill", `status-${s}`);
  if (s === "ready") {
    textEl.textContent = `${prefix}: ${statusObj.detail || "Hazır"}`;
  } else if (s === "starting") {
    textEl.textContent = `${prefix}: Başlatılıyor...`;
  } else if (s === "error") {
    textEl.textContent = `${prefix}: Hata`;
  } else {
    textEl.textContent = `${prefix}: Kapalı`;
  }
  if (statusObj?.detail || statusObj?.error) {
    pillEl.title = statusObj.error || statusObj.detail;
  }
  if (pillEl.id === "llmPill") {
    const stopBtn = document.getElementById("btnStopEngines");
    if (stopBtn) stopBtn.classList.toggle("hidden", s !== "ready" && s !== "starting");
  }
  syncTitlebarEngineSummary();
}

function assistantRoleLabel({ researchMode = false, taskMode = false } = {}) {
  const label = state.modelShortLabel || state.modelLabel || "Yerel Model";
  const mode = researchMode ? " · Araştırma Modu" : taskMode ? " · Görev Modu" : "";
  return `${label} + REA${mode}`;
}

function refreshChatRoleLabels() {
  for (const msg of els.chatFeed.querySelectorAll(".msg-assistant")) {
    const roleEl = msg.querySelector(".msg-role");
    if (!roleEl) continue;
    roleEl.textContent = assistantRoleLabel({
      researchMode: msg.dataset.researchMode === "1",
      taskMode: msg.dataset.taskMode === "1",
    });
  }
}

function applyModelIdentity({ modelLabel = "", modelShortLabel = "", appVersion = "" } = {}) {
  const full = String(modelLabel || "Yerel Model").trim();
  const short = String(modelShortLabel || full).trim();
  state.modelLabel = full;
  state.modelShortLabel = short;
  if (appVersion) {
    state.appVersion = String(appVersion);
    if (els.brandVersion) els.brandVersion.textContent = `v${state.appVersion}`;
  }
  if (els.brandSub) {
    els.brandSub.innerHTML = `${escapeHtml(short)} <span class="brand-dot">·</span> Reverse Engineer Anything`;
    els.brandSub.title = full;
  }
  const welcomeText = `${full} ve REA birlikte çalışır: decompile edilmiş gerçek kodu bulur, akışı adım adım anlatır ve kanıtı sağ panelde toplar.`;
  // Karşılama kartı <template> içinde durur; şablon içeriği canlı DOM'a
  // girmediği için hem şablonu hem de ekrandaki kopyaları güncelle.
  const templateLede = els.welcomeTemplate?.content?.querySelector(".welcome-lede");
  if (templateLede) templateLede.textContent = welcomeText;
  for (const el of document.querySelectorAll(".welcome-lede")) {
    el.textContent = welcomeText;
  }
  if (els.llmPill) els.llmPill.title = full;
  document.title = `REA Studio — ${short} & REA`;
  refreshChatRoleLabels();
}

function showTargetProgress(text) {
  if (!text) {
    els.targetProgress.classList.add("hidden");
    els.targetProgress.textContent = "";
  } else {
    els.targetProgress.classList.remove("hidden");
    els.targetProgress.textContent = text;
  }
}

function renderTargetWarnings(warnings) {
  const container = els.targetWarnings;
  if (!container) return;
  container.innerHTML = "";
  if (!Array.isArray(warnings) || warnings.length === 0) {
    container.classList.add("hidden");
    return;
  }
  const frag = document.createDocumentFragment();
  for (const w of warnings) {
    const card = document.createElement("div");
    card.className = `warning-card ${w?.severity === "info" ? "info" : "warn"}`;
    const title = document.createElement("div");
    title.className = "warning-card-title";
    title.textContent = w?.title || "Bilgi";
    const detail = document.createElement("div");
    detail.className = "warning-card-detail";
    detail.textContent = w?.detail || "";
    card.appendChild(title);
    if (w?.detail) card.appendChild(detail);
    frag.appendChild(card);
  }
  container.appendChild(frag);
  container.classList.remove("hidden");
}

function renderTargetMeta(target) {
  const parts = [target.kind.toUpperCase()];
  if (target.runtimeHint) parts.push(target.runtimeHint);
  if (target.runtimeHints?.length) parts.push(target.runtimeHints.join(", "));
  if (target.apkParts?.length > 1) parts.push(`${target.apkParts.length} APK parçası`);
  if (target.coverage?.summaryText) {
    parts.push(target.coverage.summaryText);
  } else if (target.totalItems !== undefined) {
    parts.push(`${target.totalItems} öğe`);
  }
  els.activeTargetMeta.textContent = parts.join(" · ");
}

function renderActiveTarget(target) {
  state.activeTarget = target;
  if (!target) {
    els.activeTargetName.textContent = "Henüz hedef seçilmedi";
    els.activeTargetMeta.textContent = "Sol üstten bir PC dosyası veya telefon paketi açın";
    renderTargetWarnings([]);
    els.explorerSearch.classList.add("hidden");
    els.targetActionsRow?.classList.add("hidden");
    els.explorerList.innerHTML = "";
    return;
  }

  els.activeTargetName.textContent = target.displayName;
  renderTargetMeta(target);
  renderTargetWarnings(target.warnings || []);
  const showDeepBtn =
    target.kind === "native" && target.ghidraStatus !== "ready" && target.ghidraStatus !== "rizin";
  els.targetActionsRow?.classList.toggle("hidden", !showDeepBtn);
  els.explorerSearch.classList.remove("hidden");
  state.explorerPagedItems = Array.isArray(target.items) ? [...target.items] : [];
  state.explorerPagedTotal = Number(target.totalItems ?? state.explorerPagedItems.length);
  state.explorerPagedQuery = "";
  renderExplorerItems();
}

let explorerQuerySeq = 0;
let explorerSearchTimer = null;

async function renderExplorerItems({ more = false } = {}) {
  const target = state.activeTarget;
  if (!target) return;
  const q = els.explorerSearch.value.trim();

  let shown = [];
  let totalCount = 0;
  let prevShown = 0;

  if (target.paginated && typeof api.queryTargetItems === "function") {
    const seq = ++explorerQuerySeq;
    const isSameQuery = q === (state.explorerPagedQuery || "");
    const offset = more && isSameQuery ? (state.explorerPagedItems || []).length : 0;
    prevShown = offset;
    if (more || !isSameQuery || offset > 0 || (state.explorerPagedItems || []).length === 0) {
      try {
        const res = await api.queryTargetItems({ query: q, offset, limit: EXPLORER_PAGE });
        if (seq !== explorerQuerySeq) return;
        const pageLabels = res.labels || (res.items || []).map((it) => it.displayLabel || String(it));
        state.explorerPagedItems =
          more && isSameQuery ? [...(state.explorerPagedItems || []), ...pageLabels] : pageLabels;
        state.explorerPagedTotal = Number(res.total ?? state.explorerPagedItems.length);
        state.explorerPagedQuery = q;
        if (res.coverage?.summaryText && els.activeTargetMeta) {
          target.coverage = res.coverage;
        }
      } catch {
        // Fallback to currently loaded items
      }
    }
    shown = state.explorerPagedItems || [];
    totalCount = state.explorerPagedTotal ?? shown.length;
  } else {
    const qLower = q.toLowerCase();
    const list = (target.items || []).filter((item) => !qLower || String(item).toLowerCase().includes(qLower));
    state.explorerShown = more ? state.explorerShown + EXPLORER_PAGE : EXPLORER_PAGE;
    shown = list.slice(0, state.explorerShown);
    totalCount = list.length;
    prevShown = more ? state.explorerShown - EXPLORER_PAGE : 0;
  }

  els.explorerList.innerHTML = "";
  if (shown.length === 0) {
    els.explorerList.innerHTML = `<div class="empty-note">Eşleşen öğe bulunamadı.</div>`;
    return;
  }

  const frag = document.createDocumentFragment();
  for (const item of shown) {
    const div = document.createElement("div");
    div.className = "explorer-item";
    div.title = `${item}\n(Tıkla: Sınıf / Fonksiyon kodunu çıkar)`;
    div.addEventListener("click", () => handleInspectDirect(item));

    const tagMatch = String(item).match(/^\[([^\]]+)\]\s*(.*)$/);
    if (tagMatch) {
      const tag = tagMatch[1];
      const name = tagMatch[2];
      const badge = document.createElement("span");
      badge.className = "explorer-badge" + (tag.includes("Harici") ? " dll-external" : "");
      badge.textContent = tag;
      const nameSpan = document.createElement("div");
      nameSpan.className = "explorer-name";
      nameSpan.textContent = name;
      div.appendChild(badge);
      div.appendChild(nameSpan);
    } else {
      div.textContent = item;
    }
    frag.appendChild(div);
  }

  if (totalCount > shown.length) {
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "explorer-more";
    moreBtn.setAttribute(
      "aria-label",
      `Daha fazla göster, ${shown.length} / ${totalCount} öğe gösteriliyor`,
    );
    const label = document.createElement("span");
    label.textContent = "Daha fazla göster";
    const count = document.createElement("span");
    count.className = "explorer-more-count";
    count.textContent = `${shown.length.toLocaleString("tr-TR")} / ${totalCount.toLocaleString("tr-TR")}`;
    moreBtn.appendChild(label);
    moreBtn.appendChild(count);
    moreBtn.addEventListener("click", () => renderExplorerItems({ more: true }));
    frag.appendChild(moreBtn);
  } else if (totalCount > EXPLORER_PAGE) {
    const end = document.createElement("div");
    end.className = "explorer-end";
    end.textContent = `${totalCount.toLocaleString("tr-TR")} öğenin tamamı gösteriliyor`;
    frag.appendChild(end);
  }

  els.explorerList.appendChild(frag);

  if (more && shown.length > prevShown) {
    const firstNew = els.explorerList.children[prevShown];
    if (firstNew) {
      const listRect = els.explorerList.getBoundingClientRect();
      const itemRect = firstNew.getBoundingClientRect();
      els.explorerList.scrollTop += itemRect.top - listRect.top - 4;
    }
  }
}

async function handleInspectDirect(item) {
  showTargetProgress(`Çıkarılıyor: ${item}...`);
  try {
    await api.inspectDirectItem({ item });
    showTargetProgress("");
  } catch (err) {
    showTargetProgress(`Hata: ${err?.message || err}`);
    setTimeout(() => showTargetProgress(""), 4000);
  }
}

// Target Tabs (PC / Phone)
document.querySelectorAll("[data-target-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    const tab = btn.dataset.targetTab;
    document.querySelectorAll("[data-target-tab]").forEach((b) => b.classList.toggle("active", b === btn));
    document.getElementById("tab-pc").classList.toggle("active", tab === "pc");
    document.getElementById("tab-phone").classList.toggle("active", tab === "phone");
  });
});

// Code Tabs (Extracted / Basket / Evidence)
document.querySelectorAll("[data-code-tab]").forEach((btn) => {
  btn.addEventListener("click", () => {
    state.activeCodeTab = btn.dataset.codeTab;
    document.querySelectorAll("[data-code-tab]").forEach((b) => b.classList.toggle("active", b === btn));
    renderCodeList();
  });
});

function syncCodeTabVisibility() {
  const evidenceMode = state.activeCodeTab === "evidence";
  const observationMode = state.activeCodeTab === "observations";
  const questionMode = state.activeCodeTab === "questions";
  const panelMode = evidenceMode || observationMode || questionMode;
  const knowledgeSplit = document.querySelector(".knowledge-split");
  if (knowledgeSplit) knowledgeSplit.classList.toggle("hidden", panelMode);
  if (els.codeItemsList) els.codeItemsList.classList.toggle("hidden", panelMode);
  if (els.codeViewer) els.codeViewer.classList.toggle("hidden", panelMode);
  if (els.evidencePanel) els.evidencePanel.classList.toggle("hidden", !evidenceMode);
  if (els.observationPanel) els.observationPanel.classList.toggle("hidden", !observationMode);
  if (els.questionPanel) els.questionPanel.classList.toggle("hidden", !questionMode);
  if (els.btnExportBasket) els.btnExportBasket.classList.toggle("hidden", panelMode);
}

function applyEvidenceState(evidenceState) {
  if (!evidenceState) return;
  state.evidenceItems = Array.isArray(evidenceState.evidence) ? evidenceState.evidence : [];
  state.claims = Array.isArray(evidenceState.claims) ? evidenceState.claims : [];
  state.conflicts = Array.isArray(evidenceState.conflicts) ? evidenceState.conflicts : [];
  renderEvidencePanel();
  renderObservationPanel();
  renderQuestions();
}

function applyObservationState(observationState) {
  if (!observationState) return;
  state.observationSchema = Array.isArray(observationState.schema) ? observationState.schema : [];
  state.observationRows = Array.isArray(observationState.rows) ? observationState.rows : [];
  renderObservationPanel();
}

function renderObservationPanel() {
  if (!els.observationRows) return;
  const schema = state.observationSchema;
  const rows = state.observationRows;
  if (els.observationCount) els.observationCount.textContent = String(rows.length);
  if (els.observationRowCount) els.observationRowCount.textContent = String(rows.length);

  if (els.observationSchemaInput && document.activeElement !== els.observationSchemaInput) {
    els.observationSchemaInput.value = schema.map((col) => col.label).join(", ");
  }

  // Yeni satır formu: sütun girdileri + bağlı kanıt seçimi.
  if (els.observationValueInputs) {
    els.observationValueInputs.innerHTML = schema.length
      ? schema
          .map(
            (col) => `<input class="text-input" type="text" data-obs-col="${escapeHtml(col.key)}" placeholder="${escapeHtml(
              col.label,
            )}" />`,
          )
          .join("")
      : `<div class="empty-note">Önce sütunları tanımla.</div>`;
  }
  if (els.observationEvidenceSelect) {
    const candidates = state.evidenceItems.filter((ev) => ["screenshot", "observation"].includes(ev.kind));
    const previous = els.observationEvidenceSelect.value;
    els.observationEvidenceSelect.innerHTML =
      `<option value="">Bağlı kanıt yok</option>` +
      candidates
        .map(
          (ev) =>
            `<option value="${escapeHtml(ev.id)}">${escapeHtml(
              `[${ev.kind === "screenshot" ? "Ekran" : "Gözlem"}] ${ev.title}`,
            )}</option>`,
        )
        .join("");
    if ([...els.observationEvidenceSelect.options].some((opt) => opt.value === previous)) {
      els.observationEvidenceSelect.value = previous;
    }
  }

  els.observationRows.innerHTML = rows.length
    ? rows
        .map((row) => {
          const linked = state.evidenceItems.find((ev) => ev.id === row.evidenceId);
          const cells = schema
            .map(
              (col) =>
                `<div class="observation-cell"><span class="observation-cell-key">${escapeHtml(col.label)}</span><span class="observation-cell-value">${escapeHtml(
                  row.values?.[col.key] || "—",
                )}</span></div>`,
            )
            .join("");
          const evidenceNote = linked
            ? `<div class="observation-evidence">Kanıt: ${escapeHtml(linked.title)}</div>`
            : "";
          return `
            <article class="observation-row">
              <div class="observation-row-head">
                <span class="observation-row-no">#${escapeHtml(String(row.rowIndex))}</span>
                <button class="btn btn-ghost btn-xs observation-delete" type="button" data-obs-delete="${escapeHtml(
                  row.id,
                )}" title="Satırı sil">Sil</button>
              </div>
              <div class="observation-cells">${cells}</div>
              ${evidenceNote}
            </article>`;
        })
        .join("")
    : `<div class="empty-note">Henüz gözlem yok. Sütunları tanımla, ekran görüntüsü kanıtını bağla ve satır ekle.</div>`;
}

const QUESTION_STATUS_LABELS = {
  open: "Açık",
  answered: "Cevaplandı",
  blocked: "Engellendi",
};

function applyQuestionState(questionState) {
  if (!questionState) return;
  state.questions = Array.isArray(questionState.questions) ? questionState.questions : [];
  renderQuestions();
}

function renderQuestions() {
  if (!els.questionsList) return;
  const questions = state.questions;
  if (els.questionCount) els.questionCount.textContent = String(questions.length);

  if (questions.length === 0) {
    els.questionsList.innerHTML = `<div class="empty-note">Henüz soru yok. “Şablon (10)” ile oyun-bağımsız araştırma sorularını ekle.</div>`;
    return;
  }

  const statusOptions = (current) =>
    Object.entries(QUESTION_STATUS_LABELS)
      .map(([key, label]) => `<option value="${key}" ${current === key ? "selected" : ""}>${label}</option>`)
      .join("");

  els.questionsList.innerHTML = questions
    .map((question) => {
      const status = QUESTION_STATUS_LABELS[question.status] || question.status || "Açık";
      const linkedClaim = state.claims.find((claim) => claim.id === question.claimId);
      const claimNote = linkedClaim
        ? `<div class="question-claim">Bağlı iddia: ${escapeHtml(linkedClaim.statement.slice(0, 120))}</div>`
        : "";
      return `
        <article class="question-item status-${escapeHtml(question.status || "open")}">
          <div class="question-head">
            <span class="question-position">#${escapeHtml(String(question.position))}</span>
            <span class="question-status status-${escapeHtml(question.status || "open")}">${escapeHtml(status)}</span>
          </div>
          <div class="question-text">${escapeHtml(question.text)}</div>
          <div class="question-controls">
            <select class="select-input question-select" data-question-status="${escapeHtml(question.id)}" aria-label="Soru durumu">${statusOptions(
              question.status,
            )}</select>
            <select class="select-input question-select" data-question-claim="${escapeHtml(question.id)}" aria-label="İddiaya bağla">
              <option value="">İddiaya bağlama</option>
              ${state.claims
                .map(
                  (claim) =>
                    `<option value="${escapeHtml(claim.id)}" ${question.claimId === claim.id ? "selected" : ""}>${escapeHtml(
                      claim.statement.slice(0, 60),
                    )}</option>`,
                )
                .join("")}
            </select>
            <button class="btn btn-ghost btn-xs" type="button" data-question-delete="${escapeHtml(question.id)}">Sil</button>
          </div>
          ${claimNote}
        </article>`;
    })
    .join("");
}

function formatEvidenceDate(value) {
  if (!value) return "tarih yok";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString("tr-TR");
}

// Aynı konuya sahip iddialar (örn. SSS %10 + ekran %12) yan yana gösterilir;
// kullanıcı isterse grubu çelişki olarak işaretler.
function renderConflicts() {
  if (!els.conflictsList) return;
  const conflicts = state.conflicts;
  if (els.conflictsWrap) els.conflictsWrap.classList.toggle("hidden", conflicts.length === 0);
  if (els.conflictCount) els.conflictCount.textContent = String(conflicts.length);

  els.conflictsList.innerHTML = conflicts
    .map((group) => {
      const cards = group.claims
        .map((claim) => {
          const claimEvidence = group.evidence.filter((ev) => (claim.evidenceIds || []).includes(ev.id));
          const sources = claimEvidence.length
            ? claimEvidence
                .map((ev) => `<div class="conflict-source">${escapeHtml(ev.title)} · ${escapeHtml(formatEvidenceDate(ev.capturedAt))}</div>`)
                .join("")
            : `<div class="conflict-source muted">Kaynak yok</div>`;
          const value = claim.value ? `${claim.value}${claim.unit ? ` ${claim.unit}` : ""}` : "—";
          return `
            <div class="conflict-claim status-${escapeHtml(claim.status || "unverified")}">
              <div class="conflict-value">Değer: ${escapeHtml(value)}</div>
              <div class="conflict-statement">${escapeHtml(claim.statement)}</div>
              ${sources}
              <span class="claim-status status-${escapeHtml(claim.status || "unverified")}">${escapeHtml(
                CLAIM_STATUS_LABELS[claim.status] || claim.status || "Doğrulanamadı",
              )}</span>
            </div>`;
        })
        .join("");
      const claimIds = group.claims.map((claim) => claim.id).join(",");
      return `
        <article class="conflict-group">
          <div class="conflict-head">
            <span class="conflict-title">Çelişkili grup — aynı konu, farklı değerler</span>
            <button class="btn btn-outline btn-xs" type="button" data-conflict-mark="${escapeHtml(
              claimIds,
            )}">Çelişki olarak işaretle</button>
          </div>
          <div class="conflict-claims">${cards}</div>
        </article>`;
    })
    .join("");
}

// Kanıt yakalama anından iddia zincirine kadar kronolojik görünüm.
function renderTimeline() {
  if (!els.timelineList) return;
  const items = [...state.evidenceItems].sort((a, b) =>
    String(a.capturedAt || a.createdAt || "").localeCompare(String(b.capturedAt || b.createdAt || "")),
  );
  if (els.timelineCount) els.timelineCount.textContent = String(items.length);
  if (items.length === 0) {
    els.timelineList.innerHTML = `<div class="empty-note">Kayıtlar yakalandıkları sırayla burada listelenir; iddialarla birlikte okunur.</div>`;
    return;
  }
  const claimByEvidence = new Map();
  for (const claim of state.claims) {
    for (const evidenceId of claim.evidenceIds || []) {
      if (!claimByEvidence.has(evidenceId)) claimByEvidence.set(evidenceId, []);
      claimByEvidence.get(evidenceId).push(claim);
    }
  }
  els.timelineList.innerHTML = items
    .map((ev) => {
      const linked = claimByEvidence.get(ev.id) || [];
      const claimsHtml = linked.length
        ? linked
            .map(
              (claim) => `<span class="timeline-claim status-${escapeHtml(claim.status || "unverified")}">${escapeHtml(
                claim.statement.slice(0, 80),
              )} · ${escapeHtml(CLAIM_STATUS_LABELS[claim.status] || claim.status || "Doğrulanamadı")}</span>`,
            )
            .join(" ")
        : `<span class="timeline-claim status-none">İddia bağlı değil</span>`;
      const when = formatEvidenceDate(ev.capturedAt || ev.createdAt);
      const kindLabel = EVIDENCE_KIND_LABELS[ev.kind] || ev.kind || "Kanıt";
      return `
        <div class="timeline-item">
          <div class="timeline-time">${escapeHtml(when)}</div>
          <div class="timeline-dot kind-${escapeHtml(ev.kind || "manual")}" title="${escapeHtml(kindLabel)}"></div>
          <div class="timeline-body">
            <div class="timeline-title">${escapeHtml(kindLabel)} — ${escapeHtml(ev.title || "Başlıksız kanıt")}</div>
            <div class="timeline-claims">${claimsHtml}</div>
          </div>
        </div>`;
    })
    .join("");
}

function renderEvidencePanel() {
  if (!els.evidenceList || !els.claimsList) return;
  if (els.evidenceCount) els.evidenceCount.textContent = String(state.evidenceItems.length);

  const query = (els.evidenceSearch?.value || "").trim().toLocaleLowerCase("tr");
  const evidenceList = query
    ? state.evidenceItems.filter((ev) =>
        `${ev.title || ""} ${ev.source || ""} ${ev.content || ""}`.toLocaleLowerCase("tr").includes(query),
      )
    : state.evidenceItems;

  if (els.evidenceListCount) els.evidenceListCount.textContent = String(evidenceList.length);
  els.evidenceList.innerHTML = evidenceList.length
    ? evidenceList
        .map((ev) => {
          const kindLabel = EVIDENCE_KIND_LABELS[ev.kind] || ev.kind || "Kanıt";
          const meta = [formatEvidenceDate(ev.capturedAt || ev.createdAt), ev.hash ? `hash ${String(ev.hash).slice(0, 12)}…` : ""]
            .filter(Boolean)
            .join(" · ");
          const source = ev.source
            ? `<div class="evidence-card-meta">Kaynak: ${escapeHtml(ev.source)}</div>`
            : "";
          const body = ev.content
            ? `<div class="evidence-card-body">${escapeHtml(String(ev.content).slice(0, 500))}</div>`
            : "";
          const itemMeta = ev.meta || {};
          let extra = "";
          if (itemMeta.origin === "ocr") {
            const conf = Number.isFinite(itemMeta.avgConfidence) ? `%${itemMeta.avgConfidence}` : "?";
            const numbers = Array.isArray(itemMeta.numbers) && itemMeta.numbers.length
              ? itemMeta.numbers.join(" · ")
              : "sayı yok";
            const approved = itemMeta.approved === true;
            extra = `
              <div class="ocr-footer ${approved ? "ocr-approved" : "ocr-pending"}">
                <div class="ocr-stats">Güven ${escapeHtml(conf)} · Sayılar: ${escapeHtml(numbers)}</div>
                <div class="ocr-approve-row">
                  <span class="ocr-badge ${approved ? "ocr-approved" : "ocr-pending"}">${approved ? "ONAYLI" : "ONAYSIZ"}</span>
                  ${
                    approved
                      ? `<button class="btn btn-outline btn-xs" type="button" data-ocr-reject="${escapeHtml(ev.id)}">Onayı Kaldır</button>`
                      : `<button class="btn btn-primary btn-xs" type="button" data-ocr-approve="${escapeHtml(ev.id)}">Onayla</button>`
                  }
                  <button class="btn btn-outline btn-xs" type="button" data-ocr-fix="${escapeHtml(ev.id)}">Düzelt</button>
                </div>
              </div>`;
          } else if (ev.kind === "screenshot" && itemMeta.filePath) {
            const imageUrl = toLocalFileUrl(itemMeta.filePath);
            extra = `
              <div class="ocr-footer">
                <img class="evidence-thumb" src="${escapeHtml(imageUrl)}" alt="Ekran görüntüsü önizleme" />
                <div class="ocr-actions">
                  <button class="btn btn-outline btn-xs" type="button" data-ocr-evidence="${escapeHtml(ev.id)}">OCR uygula</button>
                  <button class="btn btn-outline btn-xs" type="button" data-annotate-evidence="${escapeHtml(ev.id)}">İşaretle</button>
                </div>
              </div>`;
          }
          return `
            <article class="evidence-card">
              <div class="evidence-card-head">
                <span class="evidence-badge kind-${escapeHtml(ev.kind || "manual")}">${escapeHtml(kindLabel)}</span>
                <span class="evidence-card-title">${escapeHtml(ev.title || "Başlıksız kanıt")}</span>
              </div>
              <div class="evidence-card-meta">${escapeHtml(meta)}</div>
              ${source}
              ${body}
              ${extra}
            </article>`;
        })
        .join("")
    : `<div class="empty-note">${
        query ? "Aramayla eşleşen kanıt yok." : "Henüz kanıt yok. “+ Kanıt” ile ilk kaynağını ekle."
      }</div>`;

  if (els.claimListCount) els.claimListCount.textContent = String(state.claims.length);
  els.claimsList.innerHTML = state.claims.length
    ? state.claims
        .map((claim) => {
          const status = CLAIM_STATUS_LABELS[claim.status] || claim.status || "Doğrulanamadı";
          const linked = (claim.evidenceIds || [])
            .map((id) => state.evidenceItems.find((ev) => ev.id === id))
            .filter(Boolean);
          const valueText = claim.value ? `Değer: ${claim.value}${claim.unit ? ` ${claim.unit}` : ""} · ` : "";
          const linkedTitle = linked.length
            ? linked.map((ev) => ev.title).join(" · ")
            : "Bağlı kanıt yok — doğrulanamadı";
          const unlinked = state.evidenceItems.filter((ev) => !(claim.evidenceIds || []).includes(ev.id));
          const linkPanel = unlinked.length
            ? `
              <details class="claim-link">
                <summary>Kanıt bağla (${unlinked.length})</summary>
                <div class="claim-link-list">
                  ${unlinked
                    .map(
                      (ev) => `<label><input type="checkbox" data-claim-evidence="${escapeHtml(claim.id)}" value="${escapeHtml(
                        ev.id,
                      )}" /> <span>${escapeHtml(ev.title)}</span></label>`,
                    )
                    .join("")}
                </div>
                <button class="btn btn-outline btn-xs" type="button" data-claim-link="${escapeHtml(claim.id)}">Seçilenleri Bağla</button>
              </details>`
            : "";
          const statusOptions = Object.entries(CLAIM_STATUS_LABELS)
            .map(
              ([key, label]) =>
                `<option value="${key}" ${claim.status === key ? "selected" : ""}>${label}</option>`,
            )
            .join("");
          return `
            <article class="claim-card">
              <div class="claim-card-head">
                <span class="claim-statement">${escapeHtml(claim.statement || "İddia")}</span>
                <span class="claim-status status-${escapeHtml(claim.status || "unverified")}">${escapeHtml(status)}</span>
              </div>
              <div class="claim-meta">${escapeHtml(valueText)}${linked.length} kanıt</div>
              <div class="claim-evidence-title">${escapeHtml(linkedTitle)}</div>
              <select class="select-input claim-status-select" data-claim-status="${escapeHtml(claim.id)}"
                      aria-label="İddia durumunu değiştir">${statusOptions}</select>
              ${linkPanel}
            </article>`;
        })
        .join("")
    : `<div class="empty-note">Henüz iddia yok. Kanıtsız iddialar “Doğrulanamadı” olarak kalır.</div>`;

  renderConflicts();
  renderTimeline();
}

function populateClaimEvidencePicker() {
  if (!els.claimEvidencePicker) return;
  if (state.evidenceItems.length === 0) {
    els.claimEvidencePicker.innerHTML = `<div class="empty-note">Henüz kanıt yok. Önce bir kanıt ekle.</div>`;
    return;
  }
  els.claimEvidencePicker.innerHTML = state.evidenceItems
    .map(
      (ev) =>
        `<label><input type="checkbox" data-claim-evidence="new" value="${escapeHtml(ev.id)}" /> <span>${escapeHtml(
          ev.title,
        )}</span></label>`,
    )
    .join("");
}

function showEvidenceForm(which) {
  const showEvidence = which === "evidence";
  const showClaim = which === "claim";
  if (els.evidenceForm) els.evidenceForm.classList.toggle("hidden", !showEvidence);
  if (els.claimForm) els.claimForm.classList.toggle("hidden", !showClaim);
  if (showClaim) populateClaimEvidencePicker();
}

if (els.btnAddEvidence) {
  els.btnAddEvidence.addEventListener("click", () => showEvidenceForm("evidence"));
}
if (els.btnAddWeb) {
  els.btnAddWeb.addEventListener("click", async () => {
    const url = window.prompt("Web kaynağı URL'si (http/https):");
    if (!url || !url.trim()) return;
    try {
      let res = await api.readWebSource({ url: url.trim() });
      if (res?.requiresApproval) {
        const allowed = window.confirm(
          `${res.domain || url} alan adına daha önce onay verilmedi.\n\nBu siteyi okuyup kanıt defterine ekleyeyim mi?\nYalnızca güvenilir kaynaklar için onaylayın.`,
        );
        if (!allowed) return;
        res = await api.readWebSource({ url: url.trim(), approve: true });
      }
      if (res?.ok) {
        applyEvidenceState(res.evidenceState);
      } else {
        alert(res?.error || "Web kaynağı okunamadı.");
      }
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

if (els.btnAddClaim) {
  els.btnAddClaim.addEventListener("click", () => showEvidenceForm("claim"));
}
async function exportClaims(format) {
  try {
    const onlyVerified = els.chkExportOnlyVerified ? els.chkExportOnlyVerified.checked : true;
    const res = await api.exportClaims({ format, onlyVerified });
    if (res?.path) {
      await api.openPathInExplorer(res.path);
    } else {
      alert(res?.error || "Dışa aktarma başarısız.");
    }
  } catch (err) {
    alert(err?.message || String(err));
  }
}
for (const [exportEl, format] of [
  [els.btnExportClaims, "markdown"],
  [els.btnExportClaimsCsv, "csv"],
  [els.btnExportClaimsJson, "json"],
]) {
  if (exportEl) {
    exportEl.addEventListener("click", () => exportClaims(format));
  }
}
if (els.btnCancelEvidence) {
  els.btnCancelEvidence.addEventListener("click", () => showEvidenceForm(null));
}
if (els.btnCancelClaim) {
  els.btnCancelClaim.addEventListener("click", () => showEvidenceForm(null));
}
if (els.evidenceSearch) {
  els.evidenceSearch.addEventListener("input", () => renderEvidencePanel());
}

// Kanıt kartı eylemleri: OCR, onay/red/düzeltme.
if (els.evidenceList) {
  els.evidenceList.addEventListener("click", async (event) => {
    const annotateButton = event.target.closest("[data-annotate-evidence]");
    if (annotateButton) {
      const evidence = state.evidenceItems.find((item) => item.id === annotateButton.dataset.annotateEvidence);
      openAnnotation(evidence);
      return;
    }
    const ocrButton = event.target.closest("[data-ocr-evidence]");
    if (ocrButton) {
      try {
        const res = await api.ocrEvidence({ id: ocrButton.dataset.ocrEvidence });
        if (res?.ok) {
          ocrButton.textContent = "OCR kuyrukta…";
          ocrButton.disabled = true;
        } else {
          alert(res?.error || "OCR başlatılamadı.");
        }
      } catch (err) {
        alert(err?.message || String(err));
      }
      return;
    }
    const approveButton = event.target.closest("[data-ocr-approve]");
    if (approveButton) {
      try {
        const res = await api.ocrApprove({ id: approveButton.dataset.ocrApprove, approved: true });
        if (res?.ok) applyEvidenceState(res.evidenceState);
      } catch (err) {
        alert(err?.message || String(err));
      }
      return;
    }
    const rejectButton = event.target.closest("[data-ocr-reject]");
    if (rejectButton) {
      try {
        const res = await api.ocrApprove({ id: rejectButton.dataset.ocrReject, approved: false });
        if (res?.ok) applyEvidenceState(res.evidenceState);
      } catch (err) {
        alert(err?.message || String(err));
      }
      return;
    }
    const fixButton = event.target.closest("[data-ocr-fix]");
    if (fixButton) {
      const evidence = state.evidenceItems.find((item) => item.id === fixButton.dataset.ocrFix);
      const current = evidence?.content || "";
      const corrected = window.prompt("OCR metnini düzelt (boş bırakırsan değişmez):", current);
      if (corrected == null) return;
      try {
        const res = await api.ocrApprove({ id: fixButton.dataset.ocrFix, approved: true, correctedText: corrected });
        if (res?.ok) applyEvidenceState(res.evidenceState);
      } catch (err) {
        alert(err?.message || String(err));
      }
    }
  });
}

if (els.evidenceForm) {
  els.evidenceForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const title = els.evidenceTitle.value.trim();
    if (!title) return;
    try {
      const res = await api.addEvidence({
        kind: els.evidenceKind.value,
        title,
        source: els.evidenceSource.value.trim(),
        content: els.evidenceContent.value,
        meta: { origin: "manual" },
      });
      applyEvidenceState(res);
      els.evidenceForm.reset();
      showEvidenceForm(null);
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

if (els.claimForm) {
  els.claimForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const statement = els.claimStatement.value.trim();
    if (!statement) return;
    const evidenceIds = [...els.claimEvidencePicker.querySelectorAll('input[type="checkbox"]:checked')].map(
      (input) => input.value,
    );
    try {
      const res = await api.addClaim({
        statement,
        value: els.claimValue.value.trim() || null,
        unit: els.claimUnit.value.trim() || null,
        status: els.claimStatus.value,
        evidenceIds,
      });
      applyEvidenceState(res);
      els.claimForm.reset();
      showEvidenceForm(null);
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

if (els.claimsList) {
  els.claimsList.addEventListener("change", async (event) => {
    const select = event.target.closest("[data-claim-status]");
    if (!select) return;
    try {
      const res = await api.setClaimStatus({
        claimId: select.dataset.claimStatus,
        status: select.value,
      });
      applyEvidenceState(res);
    } catch (err) {
      alert(err?.message || String(err));
    }
  });

  els.claimsList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-claim-link]");
    if (!button) return;
    const claimId = button.dataset.claimLink;
    const evidenceIds = [
      ...els.claimsList.querySelectorAll(
        `input[data-claim-evidence="${claimId}"]:checked`,
      ),
    ].map((input) => input.value);
    if (evidenceIds.length === 0) {
      button.textContent = "Önce kanıt seç";
      return;
    }
    try {
      const res = await api.linkClaimEvidence({ claimId, evidenceIds });
      applyEvidenceState(res);
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

if (els.conflictsList) {
  els.conflictsList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-conflict-mark]");
    if (!button) return;
    const claimIds = button.dataset.conflictMark.split(",").map((s) => s.trim()).filter(Boolean);
    try {
      const res = await api.markConflicts({ claimIds });
      if (res?.ok) applyEvidenceState(res.evidenceState);
      else alert(res?.error || "İşaretlenemedi.");
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

// Görsel işaretleme (Faz 2.4) — kutular ve oklar kırmızı, kırpma geri kalanı atar.

const ANNOTATION_MAX_WIDTH = 1100;

const annotation = {
  image: null,
  sourceEvidenceId: null,
  tool: "box",
  shapes: [],
  draft: null,
  cropRect: null,
  scale: 1,
};

function normalizedRect(x1, y1, x2, y2) {
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  return { x, y, w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) };
}

function drawArrow(ctx, x1, y1, x2, y2) {
  const head = 12;
  const angle = Math.atan2(y2 - y1, x2 - x1);
  ctx.beginPath();
  ctx.moveTo(x1, y1);
  ctx.lineTo(x2, y2);
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(x2, y2);
  ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
  ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
  ctx.closePath();
  ctx.fillStyle = "#ff3b30";
  ctx.fill();
}

function drawAnnotationShape(ctx, shape) {
  ctx.lineWidth = 3;
  ctx.strokeStyle = "#ff3b30";
  ctx.fillStyle = "rgba(255, 59, 48, 0.16)";
  if (shape.type === "box" || shape.type === "crop") {
    ctx.strokeRect(shape.x, shape.y, shape.w, shape.h);
    if (shape.type === "box") ctx.fillRect(shape.x, shape.y, shape.w, shape.h);
  } else if (shape.type === "arrow") {
    drawArrow(ctx, shape.x1, shape.y1, shape.x2, shape.y2);
  }
}

function drawAnnotation() {
  const canvas = els.annotationCanvas;
  if (!canvas || !annotation.image) return;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(annotation.image, 0, 0, canvas.width, canvas.height);
  for (const shape of annotation.shapes) drawAnnotationShape(ctx, shape);
  if (annotation.draft) drawAnnotationShape(ctx, annotation.draft);
}

function layoutAnnotationCanvas() {
  const canvas = els.annotationCanvas;
  const image = annotation.image;
  const scale = Math.min(1, ANNOTATION_MAX_WIDTH / image.width);
  annotation.scale = scale;
  canvas.width = Math.max(50, Math.round(image.width * scale));
  canvas.height = Math.max(50, Math.round(image.height * scale));
}

function canvasPos(event) {
  const canvas = els.annotationCanvas;
  const rect = canvas.getBoundingClientRect();
  return {
    x: ((event.clientX - rect.left) * canvas.width) / rect.width,
    y: ((event.clientY - rect.top) * canvas.height) / rect.height,
  };
}

function openAnnotation(evidence) {
  const filePath = evidence?.meta?.filePath;
  if (!filePath) {
    alert("Bu kanıtın görsel dosyası yok.");
    return;
  }
  const image = new Image();
  image.onload = () => {
    annotation.image = image;
    annotation.sourceEvidenceId = evidence.id;
    annotation.tool = "box";
    annotation.shapes = [];
    annotation.draft = null;
    annotation.cropRect = null;
    els.annotationSourceName.textContent = evidence.title || "ekran";
    els.annotationNote.value = "";
    els.btnApplyCrop.disabled = true;
    document.querySelectorAll(".annotation-tool").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.tool === "box");
    });
    els.annotationModal.classList.remove("hidden");
    layoutAnnotationCanvas();
    drawAnnotation();
  };
  image.onerror = () => alert("Görsel yüklenemedi; dosya taşınmış veya silinmiş olabilir.");
  image.src = toLocalFileUrl(filePath);
}

if (els.annotationCanvas) {
  let drawing = false;
  let draftStart = null;
  els.annotationCanvas.addEventListener("mousedown", (event) => {
    if (!annotation.image) return;
    drawing = true;
    const pos = canvasPos(event);
    draftStart = pos;
    if (annotation.tool === "arrow") {
      annotation.draft = { type: "arrow", x1: pos.x, y1: pos.y, x2: pos.x, y2: pos.y };
    } else {
      annotation.draft = { type: annotation.tool, x: pos.x, y: pos.y, w: 0, h: 0 };
    }
    drawAnnotation();
  });
  els.annotationCanvas.addEventListener("mousemove", (event) => {
    if (!drawing || !annotation.draft || !draftStart) return;
    const pos = canvasPos(event);
    if (annotation.tool === "arrow") {
      annotation.draft.x2 = pos.x;
      annotation.draft.y2 = pos.y;
    } else {
      annotation.draft = { type: annotation.tool, ...normalizedRect(draftStart.x, draftStart.y, pos.x, pos.y) };
    }
    drawAnnotation();
  });
  const finishDraft = () => {
    if (!drawing || !annotation.draft) return;
    drawing = false;
    const draft = annotation.draft;
    annotation.draft = null;
    if ((draft.type === "box" || draft.type === "crop") && (draft.w < 6 || draft.h < 6)) {
      drawAnnotation();
      return;
    }
    if (draft.type === "crop") {
      annotation.cropRect = { x: draft.x, y: draft.y, w: draft.w, h: draft.h };
      els.btnApplyCrop.disabled = false;
      annotation.shapes.push(draft);
    } else {
      annotation.shapes.push(draft);
    }
    drawAnnotation();
  };
  els.annotationCanvas.addEventListener("mouseup", finishDraft);
  els.annotationCanvas.addEventListener("mouseleave", finishDraft);
}

document.querySelectorAll(".annotation-tool").forEach((btn) => {
  btn.addEventListener("click", () => {
    annotation.tool = btn.dataset.tool || "box";
    document.querySelectorAll(".annotation-tool").forEach((other) => other.classList.toggle("active", other === btn));
  });
});

if (els.btnClearAnnotation) {
  els.btnClearAnnotation.addEventListener("click", () => {
    annotation.shapes = [];
    annotation.cropRect = null;
    annotation.draft = null;
    els.btnApplyCrop.disabled = true;
    drawAnnotation();
  });
}

if (els.btnApplyCrop) {
  els.btnApplyCrop.addEventListener("click", () => {
    const image = annotation.image;
    const crop = annotation.cropRect;
    if (!image || !crop) return;
    const sx = Math.round(crop.x / annotation.scale);
    const sy = Math.round(crop.y / annotation.scale);
    const sw = Math.max(1, Math.round(crop.w / annotation.scale));
    const sh = Math.max(1, Math.round(crop.h / annotation.scale));
    const temp = document.createElement("canvas");
    temp.width = sw;
    temp.height = sh;
    temp.getContext("2d").drawImage(image, sx, sy, sw, sh, 0, 0, sw, sh);
    const cropped = new Image();
    cropped.onload = () => {
      annotation.image = cropped;
      annotation.shapes = [];
      annotation.cropRect = null;
      els.btnApplyCrop.disabled = true;
      layoutAnnotationCanvas();
      drawAnnotation();
    };
    cropped.src = temp.toDataURL("image/png");
  });
}

if (els.btnCloseAnnotation) {
  els.btnCloseAnnotation.addEventListener("click", () => els.annotationModal.classList.add("hidden"));
}

if (els.btnSaveAnnotation) {
  els.btnSaveAnnotation.addEventListener("click", async () => {
    if (!annotation.image || !annotation.sourceEvidenceId) return;
    const dataUrl = els.annotationCanvas.toDataURL("image/png");
    try {
      const res = await api.saveAnnotation({
        sourceEvidenceId: annotation.sourceEvidenceId,
        dataUrl,
        note: els.annotationNote.value,
      });
      if (res?.ok) {
        applyEvidenceState(res.evidenceState);
        els.annotationModal.classList.add("hidden");
        state.activeCodeTab = "evidence";
        document.querySelectorAll("[data-code-tab]").forEach((b) =>
          b.classList.toggle("active", b.dataset.codeTab === "evidence"),
        );
        renderCodeList();
        window.openInspectorPanel?.();
      } else {
        alert(res?.error || "Kaydedilemedi.");
      }
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

// Gözlem defteri

function showObservationSchemaError(message) {
  if (!els.observationSchemaError) return;
  els.observationSchemaError.textContent = message || "";
  els.observationSchemaError.classList.toggle("hidden", !message);
}

if (els.btnSaveObservationSchema) {
  els.btnSaveObservationSchema.addEventListener("click", async () => {
    const labels = (els.observationSchemaInput?.value || "")
      .split(/[,;]/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (labels.length === 0) {
      showObservationSchemaError("En az bir sütun adı yaz.");
      return;
    }
    try {
      const res = await api.setObservationSchema({ columns: labels.map((label) => ({ key: label, label })) });
      if (res?.ok) {
        showObservationSchemaError("");
        applyObservationState(res.observationState);
      } else {
        showObservationSchemaError(res?.error || "Sütunlar kaydedilemedi.");
      }
    } catch (err) {
      showObservationSchemaError(err?.message || String(err));
    }
  });
}

if (els.observationValuesForm) {
  els.observationValuesForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    const values = {};
    for (const input of els.observationValueInputs.querySelectorAll("[data-obs-col]")) {
      values[input.dataset.obsCol] = input.value;
    }
    const evidenceId = els.observationEvidenceSelect?.value || null;
    try {
      const res = await api.addObservation({ values, evidenceId });
      if (res?.ok) {
        applyObservationState(res.observationState);
        els.observationValuesForm.querySelectorAll("[data-obs-col]").forEach((input) => {
          input.value = "";
        });
      } else {
        alert(res?.error || "Satır eklenemedi.");
      }
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

if (els.observationRows) {
  els.observationRows.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-obs-delete]");
    if (!button) return;
    try {
      const res = await api.deleteObservation({ id: button.dataset.obsDelete });
      if (res?.ok) applyObservationState(res.observationState);
      else alert(res?.error || "Satır silinemedi.");
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

async function exportObservations(format) {
  try {
    const res = await api.exportObservations({ format });
    if (res?.path) {
      await api.openPathInExplorer(res.path);
    } else {
      alert(res?.error || "Dışa aktarma başarısız.");
    }
  } catch (err) {
    alert(err?.message || String(err));
  }
}
if (els.btnExportObservationsCsv) {
  els.btnExportObservationsCsv.addEventListener("click", () => exportObservations("csv"));
}
if (els.btnExportObservationsMd) {
  els.btnExportObservationsMd.addEventListener("click", () => exportObservations("markdown"));
}

// Soru listesi
if (els.btnSeedQuestions) {
  els.btnSeedQuestions.addEventListener("click", async () => {
    if (state.questions.length > 0) {
      const ok = window.confirm("Soru listesi yenilenecek; mevcut soruların durum ve iddia bağları silinir. Devam edilsin mi?");
      if (!ok) return;
    }
    try {
      const res = await api.seedQuestions();
      if (res?.ok) applyQuestionState(res.questionState);
      else alert(res?.error || "Şablon eklenemedi.");
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

if (els.btnQuestionAdd) {
  els.btnQuestionAdd.addEventListener("click", async () => {
    const text = (els.questionAddInput?.value || "").trim();
    if (!text) return;
    try {
      const res = await api.addQuestion({ text });
      if (res?.ok) {
        applyQuestionState(res.questionState);
        els.questionAddInput.value = "";
      } else {
        alert(res?.error || "Soru eklenemedi.");
      }
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

if (els.questionsList) {
  els.questionsList.addEventListener("change", async (event) => {
    const statusSelect = event.target.closest("[data-question-status]");
    if (statusSelect) {
      try {
        const res = await api.setQuestionStatus({ id: statusSelect.dataset.questionStatus, status: statusSelect.value });
        if (res?.ok) applyQuestionState(res.questionState);
      } catch (err) {
        alert(err?.message || String(err));
      }
      return;
    }
    const claimSelect = event.target.closest("[data-question-claim]");
    if (claimSelect) {
      const id = claimSelect.dataset.questionClaim;
      const claimId = claimSelect.value || null;
      const question = state.questions.find((q) => q.id === id);
      try {
        const res = await api.setQuestionStatus({
          id,
          status: claimId ? "answered" : question?.status || "open",
          claimId,
        });
        if (res?.ok) applyQuestionState(res.questionState);
      } catch (err) {
        alert(err?.message || String(err));
      }
    }
  });

  els.questionsList.addEventListener("click", async (event) => {
    const button = event.target.closest("[data-question-delete]");
    if (!button) return;
    try {
      const res = await api.deleteQuestion({ id: button.dataset.questionDelete });
      if (res?.ok) applyQuestionState(res.questionState);
      else alert(res?.error || "Soru silinemedi.");
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

// PC Actions
async function openLocalTargetPath(targetPath) {
  if (!targetPath) return;
  showTargetProgress("Hedef analiz ediliyor, lütfen bekleyin...");
  try {
    const target = await api.openLocalTarget(targetPath);
    renderActiveTarget(target);
    showTargetProgress("");
  } catch (err) {
    showTargetProgress(`Hedef açılamadı: ${err?.message || err}`);
  }
}

els.btnPickFile.addEventListener("click", async () => {
  const picked = await api.pickFile();
  if (picked) await openLocalTargetPath(picked);
});

els.btnPickFolder.addEventListener("click", async () => {
  const picked = await api.pickFolder();
  if (picked) await openLocalTargetPath(picked);
});

els.btnScanRunning.addEventListener("click", async () => {
  els.runningAppsContainer.classList.remove("hidden");
  els.runningAppsList.innerHTML = `<div class="empty-note">Çalışan pencereler taranıyor...</div>`;
  try {
    const apps = await api.listRunningApps();
    els.runningAppsList.innerHTML = "";
    if (!apps.length) {
      els.runningAppsList.innerHTML = `<div class="empty-note">Açık masaüstü uygulaması bulunamadı.</div>`;
      return;
    }
    for (const app of apps) {
      const row = document.createElement("div");
      row.className = "list-row";
      row.innerHTML = `
        <div class="list-row-main">
          <div class="list-row-title">${escapeHtml(app.title)}</div>
          <div class="list-row-sub">${escapeHtml(app.name)} · ${escapeHtml(app.path)}</div>
        </div>
        <button class="btn btn-primary btn-xs">Seç</button>
      `;
      row.addEventListener("click", () => openLocalTargetPath(app.path));
      els.runningAppsList.appendChild(row);
    }
  } catch (err) {
    els.runningAppsList.innerHTML = `<div class="empty-note">Hata: ${escapeHtml(err?.message || String(err))}</div>`;
  }
});

// Phone (ADB) Actions
async function scanDevices() {
  els.adbDeviceSelect.innerHTML = `<option value="">Taranıyor...</option>`;
  try {
    const devices = await api.listAdbDevices();
    els.adbDeviceSelect.innerHTML = "";
    if (!devices.length) {
      els.adbDeviceSelect.innerHTML = `<option value="">Bağlı telefon bulunamadı (USB Hata Ayıklama açık mı?)</option>`;
      return;
    }
    for (const d of devices) {
      const opt = document.createElement("option");
      opt.value = d.serial;
      opt.textContent = `${d.model || d.product || d.serial} (${d.state})`;
      els.adbDeviceSelect.appendChild(opt);
    }
    if (devices[0]?.serial) {
      await loadPhonePackages();
    }
  } catch (err) {
    els.adbDeviceSelect.innerHTML = `<option value="">Hata: ${escapeHtml(err?.message || String(err))}</option>`;
  }
}

async function loadPhonePackages() {
  const serial = els.adbDeviceSelect.value;
  if (!serial) return;
  els.adbPackagesList.innerHTML = `<div class="empty-note">Paketler listeleniyor...</div>`;
  try {
    const pkgs = await api.listAdbPackages(serial, els.adbScopeSelect.value);
    state.adbPackages = pkgs;
    renderAdbPackages();
  } catch (err) {
    els.adbPackagesList.innerHTML = `<div class="empty-note">Hata: ${escapeHtml(err?.message || String(err))}</div>`;
  }
}

function renderAdbPackages() {
  const q = els.adbFilterInput.value.trim().toLowerCase();
  const filtered = state.adbPackages.filter((p) => !q || p.package_name.toLowerCase().includes(q));
  els.adbPackagesList.innerHTML = "";
  if (!filtered.length) {
    els.adbPackagesList.innerHTML = `<div class="empty-note">Paket bulunamadı.</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  for (const p of filtered.slice(0, 150)) {
    const row = document.createElement("div");
    row.className = "list-row";
    row.innerHTML = `
      <div class="list-row-main">
        <div class="list-row-title">${escapeHtml(p.package_name)}</div>
        <div class="list-row-sub">${escapeHtml(p.base_apk_device_path)}</div>
      </div>
      <button class="btn btn-primary btn-xs">Aç</button>
    `;
    row.querySelector("button").addEventListener("click", (e) => {
      e.stopPropagation();
      openPhonePackage(p.package_name);
    });
    row.addEventListener("click", () => openPhonePackage(p.package_name));
    frag.appendChild(row);
  }
  els.adbPackagesList.appendChild(frag);
}

async function openPhonePackage(packageName) {
  const serial = els.adbDeviceSelect.value;
  if (!serial || !packageName) return;
  showTargetProgress(`Telefondan çekilip analiz ediliyor: ${packageName}...`);
  try {
    const target = await api.pullAndOpenAdbPackage(serial, packageName, false);
    renderActiveTarget(target);
    showTargetProgress("");
  } catch (err) {
    showTargetProgress(`Hata: ${err?.message || err}`);
  }
}

els.btnScanDevices.addEventListener("click", scanDevices);
els.btnLoadPackages.addEventListener("click", loadPhonePackages);
els.adbFilterInput.addEventListener("input", renderAdbPackages);
els.explorerSearch.addEventListener("input", () => {
  if (state.activeTarget?.paginated) {
    clearTimeout(explorerSearchTimer);
    explorerSearchTimer = setTimeout(() => renderExplorerItems(), 120);
  } else {
    renderExplorerItems();
  }
});

els.btnForegroundApp.addEventListener("click", async () => {
  const serial = els.adbDeviceSelect.value;
  if (!serial) {
    await scanDevices();
  }
  const activeSerial = els.adbDeviceSelect.value;
  if (!activeSerial) return;
  showTargetProgress("Telefonda açık uygulama okunuyor...");
  try {
    const fg = await api.getForegroundApp(activeSerial);
    if (!fg.packageName) {
      showTargetProgress("Ön plandaki uygulama algılanamadı (ekran açık mı?).");
      setTimeout(() => showTargetProgress(""), 3500);
      return;
    }
    els.adbFilterInput.value = fg.packageName;
    renderAdbPackages();
    await openPhonePackage(fg.packageName);
  } catch (err) {
    showTargetProgress(`Hata: ${err?.message || err}`);
  }
});

els.btnAdbScreenshot.addEventListener("click", async () => {
  const serial = els.adbDeviceSelect.value;
  if (!serial) {
    showTargetProgress("Önce bir cihaz seç (Telefonları Tara).");
    setTimeout(() => showTargetProgress(""), 2500);
    return;
  }
  showTargetProgress("Ekran görüntüsü alınıyor…");
  try {
    const res = await api.adbScreenshot({ serial });
    if (!res?.ok) {
      showTargetProgress(`Ekran görüntüsü alınamadı: ${res?.error || "bilinmeyen hata"}`);
      return;
    }
    applyEvidenceState(res.evidenceState);
    state.activeCodeTab = "evidence";
    document.querySelectorAll("[data-code-tab]").forEach((b) =>
      b.classList.toggle("active", b.dataset.codeTab === "evidence"),
    );
    renderCodeList();
    window.openInspectorPanel?.();
    showTargetProgress(`Ekran görüntüsü kaydedildi: ${res.path}`);
    setTimeout(() => showTargetProgress(""), 4000);
  } catch (err) {
    showTargetProgress(`Hata: ${err?.message || err}`);
  }
});

// Chat & Agent Streaming
let activeAssistantMsg = null;
let renderScheduled = false;

function clipText(text, maxChars = 220) {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms)) return "";
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`;
  return `${(ms / 1000).toFixed(1)} sn`;
}

function activityMetaText(msg) {
  const seconds = Math.max(1, Math.round((Date.now() - msg.activityStart) / 1000));
  return `${msg.activityItems.length} adım · ${seconds} sn · ${msg.codeCount} kod`;
}

function refreshActivitySummary(msg) {
  if (!msg?.activityEl) return;
  msg.activityEl.classList.toggle("hidden", msg.activityItems.length === 0);
  msg.activitySummaryMeta.textContent = activityMetaText(msg);
}

function addActivityItem(msg, { id, label, detail = "", status = "ok", durationMs = null } = {}) {
  if (!msg?.activityList) return null;
  const itemId = id || `a_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
  let item = msg.activityItems.find((el) => el.dataset.activityId === itemId);
  if (!item) {
    item = document.createElement("li");
    item.dataset.activityId = itemId;
    item.innerHTML = `
      <span class="activity-dot" aria-hidden="true"></span>
      <div class="activity-main">
        <div class="activity-label"></div>
        <div class="activity-detail"></div>
      </div>
      <span class="activity-time"></span>
    `;
    msg.activityList.appendChild(item);
    msg.activityItems.push(item);
  }
  item.className = `activity-item status-${status}`;
  item.querySelector(".activity-label").textContent = label || "Adım";
  const detailEl = item.querySelector(".activity-detail");
  detailEl.textContent = clipText(detail, 240);
  detailEl.classList.toggle("hidden", !detail);
  item.querySelector(".activity-time").textContent =
    durationMs != null ? formatDuration(durationMs) : status === "running" ? "…" : "";
  refreshActivitySummary(msg);
  els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
  return item;
}

function buildActivitySummary(msg) {
  return msg.activityItems
    .slice(-12)
    .map((item) => {
      const label = item.querySelector(".activity-label")?.textContent || "";
      const detail = item.querySelector(".activity-detail")?.textContent || "";
      return `- ${label}${detail ? `: ${detail}` : ""}`;
    })
    .join("\n")
    .slice(0, 1500);
}

function createMessageElement(role, initialText = "", useTaskMode = state.taskMode, researchMode = false) {
  const welcome = els.chatFeed.querySelector(".welcome-card");
  if (welcome) welcome.remove();

  const wrap = document.createElement("div");
  wrap.className = `msg msg-${role}`;
  if (role === "assistant") {
    wrap.dataset.researchMode = researchMode ? "1" : "0";
    wrap.dataset.taskMode = useTaskMode ? "1" : "0";
  }

  const roleEl = document.createElement("div");
  roleEl.className = "msg-role";
  roleEl.textContent =
    role === "user" ? "Sen" : assistantRoleLabel({ researchMode, taskMode: useTaskMode });
  wrap.appendChild(roleEl);

  if (role === "assistant") {
    const activityEl = document.createElement("details");
    activityEl.className = "activity-panel hidden";
    activityEl.open = true;
    activityEl.innerHTML = `
      <summary class="activity-summary">
        <span class="activity-summary-label">Arka plan</span>
        <span class="activity-summary-meta">0 adım</span>
      </summary>
      <ol class="activity-list"></ol>
    `;
    wrap.appendChild(activityEl);

    const toolsEl = document.createElement("div");
    toolsEl.className = "msg-tools hidden";
    wrap.appendChild(toolsEl);

    const thinkDetails = document.createElement("details");
    thinkDetails.className = "think-box hidden";
    thinkDetails.innerHTML = `<summary>Düşünme Süreci</summary><pre></pre>`;
    wrap.appendChild(thinkDetails);

    const bodyEl = document.createElement("div");
    bodyEl.className = "msg-body";
    wrap.appendChild(bodyEl);

    const statusEl = document.createElement("div");
    statusEl.className = "msg-status hidden";
    statusEl.innerHTML = `<span class="status-spinner"></span><span class="status-text"></span>`;
    wrap.appendChild(statusEl);

    els.chatFeed.appendChild(wrap);
    els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
    return {
      wrap,
      roleEl,
      activityEl,
      activityList: activityEl.querySelector(".activity-list"),
      activitySummaryMeta: activityEl.querySelector(".activity-summary-meta"),
      activityItems: [],
      activityStart: Date.now(),
      toolsEl,
      thinkDetails,
      bodyEl,
      statusEl,
      toolStarts: new Map(),
      rawText: "",
      thinkText: "",
      statusKey: "",
      codeCount: 0,
      typeSummaryCount: 0,
      evidence: null,
      failed: false,
      taskMode: Boolean(useTaskMode),
      researchMode: Boolean(researchMode),
    };
  } else {
    const bodyEl = document.createElement("div");
    bodyEl.className = "msg-body";
    bodyEl.textContent = initialText;
    wrap.appendChild(bodyEl);
    els.chatFeed.appendChild(wrap);
    els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
    return { wrap, bodyEl };
  }
}

const TOOL_STATUS_LABELS = {
  search_il2cpp_types: "Unity C# sınıfları aranıyor",
  inspect_il2cpp_type: "Unity C# sınıfı inceleniyor",
  search_il2cpp_strings: "Unity metin sabitleri aranıyor",
  decompile_il2cpp_method: "Unity metodu C koduna çevriliyor (Ghidra)",
  search_mono_types: "Unity Mono sınıfları aranıyor",
  inspect_mono_types: "Unity Mono sınıfı inceleniyor",
  search_mono_strings: "Unity Mono metinleri aranıyor",
  search_flutter_packages: "Flutter paketleri aranıyor",
  search_flutter_tokens: "Flutter sembolleri aranıyor",
  search_rn_bundle: "React Native bundle aranıyor",
  list_apk_assets: "APK varlıkları listeleniyor",
  read_apk_asset: "APK dosyası okunuyor",
  search_apk_strings: "APK metin kaynakları aranıyor",
  decompile_native_so: "Native .so C koduna çevriliyor",
  search_classes: "Sınıflar aranıyor",
  inspect_class: "Sınıf yapısı inceleniyor",
  decompile_method: "Metot decompile ediliyor",
  trace_references: "Referanslar izleniyor",
  read_manifest: "Manifest okunuyor",
  search_files: "Dosyalarda arama yapılıyor",
  read_source_file: "Kaynak dosya okunuyor",
  trace_feature: "Özellik akışı izleniyor",
  inspect_module_facts: "Modül yapısı inceleniyor",
  search_types: "Tipler aranıyor",
  inspect_types: "Tipler inceleniyor",
  search_user_strings: "Metin sabitleri aranıyor",
  search_functions: "Fonksiyonlar aranıyor",
  search_strings: "Metinler aranıyor",
  decompile_function: "Fonksiyon decompile ediliyor",
  get_xrefs: "Çapraz referanslar alınıyor",
};

function toolStatusText(name) {
  const label = TOOL_STATUS_LABELS[name];
  return `${label || `${String(name).replaceAll("_", " ")} çalıştırılıyor`}…`;
}

function setMessageStatus(msg, text, kind = "thinking") {
  if (!msg?.statusEl) return;
  const key = `${kind}|${text}`;
  if (msg.statusKey === key) return;
  msg.statusKey = key;
  msg.statusEl.className = `msg-status status-${kind}`;
  msg.statusEl.querySelector(".status-text").textContent = text;
  const spinner = msg.statusEl.querySelector(".status-spinner");
  spinner.textContent = kind === "done" ? "✓" : kind === "error" ? "!" : "";
  els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
}

async function enhanceCodeBlocksInContainer(container) {
  const pres = container.querySelectorAll("pre");
  for (const pre of pres) {
    if (pre.closest(".code-block-wrap")) continue;
    const codeEl = pre.querySelector("code");
    const rawCode = codeEl ? codeEl.textContent : pre.textContent;
    const langMatch = codeEl?.className?.match(/language-([a-zA-Z0-9_-]+)/);
    const lang = langMatch ? langMatch[1] : "plaintext";

    const wrapper = document.createElement("div");
    wrapper.className = "code-block-wrap";

    const head = document.createElement("div");
    head.className = "code-block-head";
    head.innerHTML = `<span>${escapeHtml(lang)}</span>`;

    const actions = document.createElement("div");
    actions.className = "code-block-actions";

    const btnBasket = document.createElement("button");
    btnBasket.className = "btn btn-outline btn-xs";
    btnBasket.textContent = "Sepete Ekle";
    btnBasket.addEventListener("click", async () => {
      await api.addSnippetToBasket({
        title: `Sohbet Kodu (${lang})`,
        language: lang,
        code: rawCode,
        source: state.activeTarget?.displayName || "sohbet",
      });
      btnBasket.textContent = "Sepete Eklendi";
      setTimeout(() => (btnBasket.textContent = "Sepete Ekle"), 1500);
    });

    const btnCopy = document.createElement("button");
    btnCopy.className = "btn btn-primary btn-xs";
    btnCopy.textContent = "Kopyala";
    btnCopy.addEventListener("click", async () => {
      await navigator.clipboard.writeText(rawCode);
      btnCopy.textContent = "Kopyalandı";
      setTimeout(() => (btnCopy.textContent = "Kopyala"), 1500);
    });

    actions.appendChild(btnBasket);
    actions.appendChild(btnCopy);
    head.appendChild(actions);

    pre.parentNode.insertBefore(wrapper, pre);
    wrapper.appendChild(head);
    wrapper.appendChild(pre);

    if (codeEl) {
      const highlighted = await api.highlightCode(rawCode, lang);
      codeEl.innerHTML = highlighted;
      codeEl.classList.add("hljs");
    }
  }
}

function scheduleAssistantRender() {
  if (renderScheduled || !activeAssistantMsg) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    if (!activeAssistantMsg) return;
    activeAssistantMsg.bodyEl.innerHTML = renderMarkdown(
      activeAssistantMsg.rawText || "_İnceleniyor..._",
    );
    els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
  });
}

async function sendChatMessage(customPrompt = null, { forceChat = false } = {}) {
  if (state.isGenerating) return;
  const text = (customPrompt ?? els.chatInput.value).trim();
  if (!text) return;

  const useTaskMode = Boolean(state.taskMode) && !forceChat;
  // Hedef seçilmemişse Görev Modu anahtarı "Araştırma Modu" olarak çalışır;
  // aynı anahtar korunur, ayrı bir düğme eklenmez.
  const useResearchMode = useTaskMode && !state.activeTarget;
  if (!customPrompt) els.chatInput.value = "";
  createMessageElement("user", text);
  activeAssistantMsg = createMessageElement("assistant", "", useTaskMode, useResearchMode);
  setMessageStatus(
    activeAssistantMsg,
    useResearchMode ? "Araştırma başlatılıyor…" : "Analiz başlatılıyor…",
    "thinking",
  );

  state.isGenerating = true;
  els.btnSendChat.classList.add("hidden");
  els.btnAbortChat.classList.remove("hidden");

  let chatOutcome = "done";

  try {
    const res = await api.sendChat({
      history: state.chatHistory,
      userMessage: text,
      mode: useResearchMode ? "research" : useTaskMode ? "task" : "chat",
      recentActivity: state.lastActivitySummary,
    });
    if (res.ok) {
      chatOutcome = "done";
      if (!activeAssistantMsg.rawText && res.text) {
        activeAssistantMsg.rawText = res.text;
      }
      if (res.evidence) activeAssistantMsg.evidence = res.evidence;
      state.chatHistory.push({ role: "user", content: text });
      state.chatHistory.push({ role: "assistant", content: res.text || activeAssistantMsg.rawText });

      // İlk mesajda "Yeni Sohbet" sekmesine otomatik, mesajdan türetilmiş ad ver.
      const active = state.threads.find((thread) => thread.id === state.activeThreadId);
      if (active && /^Yeni Sohbet\s*\d*$/.test(active.title)) {
        const autoTitle = text.replace(/\s+/g, " ").trim().slice(0, 48);
        if (autoTitle) {
          try {
            const rename = await api.renameThread({ threadId: active.id, title: autoTitle });
            if (rename?.ok) applyThreadState(rename);
          } catch {
            // Sekme adı önemli değil; akış durmaz.
          }
        }
      }
    } else {
      const isAbort = /durduruldu/i.test(res.error || "");
      chatOutcome = isAbort ? "aborted" : "error";
      if (res.error && !activeAssistantMsg.rawText) {
        activeAssistantMsg.rawText = isAbort
          ? "_İnceleme kullanıcı tarafından durduruldu._"
          : `**Hata:** ${res.error}`;
      }
    }
  } catch (err) {
    const msg = err?.message || String(err);
    const isAbort = /durduruldu/i.test(msg);
    chatOutcome = isAbort ? "aborted" : "error";
    if (!activeAssistantMsg.rawText) {
      activeAssistantMsg.rawText = isAbort ? "_İnceleme durduruldu._" : `**Hata:** ${msg}`;
    }
  } finally {
    if (activeAssistantMsg) {
      const evidence = activeAssistantMsg.evidence;
      const proofFailed =
        activeAssistantMsg.failed ||
        (evidence && evidence.requested && evidence.codeCount === 0);
      // agent:event "done"/"error" IPC yarışı olsa bile son durum etiketi asla "değerlendiriliyor..."da takılı kalmaz.
      if (chatOutcome === "error") {
        setMessageStatus(activeAssistantMsg, "Hata oluştu", "error");
      } else if (chatOutcome === "aborted") {
        setMessageStatus(activeAssistantMsg, "Durduruldu", "done");
      } else if (proofFailed) {
        setMessageStatus(activeAssistantMsg, "Kod çıkarılamadı", "error");
      } else {
        setMessageStatus(activeAssistantMsg, "Tamamlandı", "done");
      }
      activeAssistantMsg.activitySummaryMeta.textContent = activityMetaText(activeAssistantMsg);
      activeAssistantMsg.bodyEl.innerHTML = renderMarkdown(activeAssistantMsg.rawText || "");
      await enhanceCodeBlocksInContainer(activeAssistantMsg.bodyEl);
      state.lastActivitySummary = buildActivitySummary(activeAssistantMsg);
    }
    activeAssistantMsg = null;
    state.isGenerating = false;
    els.btnAbortChat.classList.add("hidden");
    els.btnSendChat.classList.remove("hidden");
  }
}

els.btnSendChat.addEventListener("click", () => sendChatMessage());
els.btnAbortChat.addEventListener("click", () => {
  if (activeAssistantMsg) setMessageStatus(activeAssistantMsg, "Durduruluyor…", "thinking");
  api.abortChat();
});

// Görev Modu anahtarı — tercih tarayıcıda saklanır.
if (els.taskModeToggle) {
  try {
    const saved = localStorage.getItem(TASK_MODE_KEY);
    if (saved !== null) state.taskMode = saved === "1";
  } catch {
    // localStorage kapalıysa varsayılan açık kalır.
  }
  els.taskModeToggle.checked = state.taskMode;
  els.taskModeToggle.addEventListener("change", () => {
    state.taskMode = els.taskModeToggle.checked;
    try {
      localStorage.setItem(TASK_MODE_KEY, state.taskMode ? "1" : "0");
    } catch {
      // ignore
    }
  });
}
els.chatInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendChatMessage();
  }
});

// Karşılama kartını beslemeye (feed) yeniden ekler; düğmeler her seferinde
// yeniden bağlanır.
function bindWelcomeTemplateButtons(root = document) {
  root.querySelectorAll(".welcome-template").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.dataset.action === "open-observations") {
        state.activeCodeTab = "observations";
        document.querySelectorAll("[data-code-tab]").forEach((b) =>
          b.classList.toggle("active", b.dataset.codeTab === "observations"),
        );
        renderCodeList();
        window.openInspectorPanel?.();
        return;
      }
      sendChatMessage(btn.dataset.prompt);
    });
  });
}

function showWelcomeCard() {
  if (!els.welcomeTemplate) return;
  const fragment = els.welcomeTemplate.content.cloneNode(true);
  els.chatFeed.appendChild(fragment);
  bindWelcomeTemplateButtons(els.chatFeed);
}

async function loadChatSnapshot(chatState) {
  state.chatHistory = [];
  state.lastActivitySummary = "";
  els.chatFeed.innerHTML = "";
  const messages = Array.isArray(chatState?.messages) ? chatState.messages : [];
  if (messages.length === 0) {
    showWelcomeCard();
    return;
  }
  await hydrateChatState(chatState);
}

function applyThreadState(threadState) {
  if (!threadState) return;
  state.threads = Array.isArray(threadState.threads) ? threadState.threads : [];
  state.activeThreadId = threadState.activeThreadId || null;
  renderThreadTabs();
}

function renderThreadTabs() {
  if (!els.threadTabs) return;
  els.threadTabs.innerHTML = "";
  for (const thread of state.threads) {
    const tab = document.createElement("div");
    tab.className = `thread-tab${thread.id === state.activeThreadId ? " active" : ""}`;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", thread.id === state.activeThreadId ? "true" : "false");
    tab.tabIndex = 0;
    tab.title = "Çift tıklayarak yeniden adlandır";
    tab.innerHTML = `
      <span class="thread-tab-title">${escapeHtml(thread.title)}</span>
      <button class="thread-tab-close" type="button" aria-label="Sekmeyi kapat" title="Sekmeyi kapat">×</button>
    `;
    tab.addEventListener("click", (event) => {
      if (event.target.closest(".thread-tab-close")) return;
      activateThread(thread.id);
    });
    tab.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        activateThread(thread.id);
      }
    });
    tab.addEventListener("dblclick", (event) => {
      if (event.target.closest(".thread-tab-close")) return;
      renameThreadPrompt(thread);
    });
    tab.querySelector(".thread-tab-close").addEventListener("click", () => closeThreadTab(thread.id));
    els.threadTabs.appendChild(tab);
  }
}

async function activateThread(threadId) {
  if (!threadId || threadId === state.activeThreadId) return;
  try {
    const res = await api.setActiveThread({ threadId });
    if (res?.ok) {
      applyThreadState(res);
      await loadChatSnapshot(res.chatState);
    } else {
      alert(res?.error || "Sekme açılamadı.");
    }
  } catch (err) {
    alert(err?.message || String(err));
  }
}

async function closeThreadTab(threadId) {
  const thread = state.threads.find((item) => item.id === threadId);
  const msg = `“${thread?.title || "Sekme"}” sohbetini kapat? Mesajları ve aktivite kaydı silinecek.`;
  const ok = window.appDialogConfirm ? await window.appDialogConfirm("Sekmeyi Kapat", msg) : window.confirm(msg);
  if (!ok) return;
  try {
    const res = await api.closeThread({ threadId });
    if (res?.ok) {
      applyThreadState(res);
      await loadChatSnapshot(res.chatState);
    } else {
      alert(res?.error || "Sekme kapatılamadı.");
    }
  } catch (err) {
    alert(err?.message || String(err));
  }
}

async function renameThreadPrompt(thread) {
  const title = window.appDialogPrompt
    ? await window.appDialogPrompt("Sekmeyi Yeniden Adlandır", "Yeni sekme adını yaz:", thread.title)
    : window.prompt("Sekme adı:", thread.title);
  if (title == null) return;
  const clean = title.trim().slice(0, 48);
  if (!clean) return;
  try {
    const res = await api.renameThread({ threadId: thread.id, title: clean });
    if (res?.ok) applyThreadState(res);
    else alert(res?.error || "Ad değiştirilemedi.");
  } catch (err) {
    alert(err?.message || String(err));
  }
}

if (els.btnThreadAdd) {
  els.btnThreadAdd.addEventListener("click", async () => {
    try {
      const res = await api.createThread({ title: "" });
      if (res?.ok) {
        applyThreadState(res);
        await loadChatSnapshot(res.chatState);
      } else {
        alert(res?.error || "Sekme açılamadı.");
      }
    } catch (err) {
      alert(err?.message || String(err));
    }
  });
}

document.querySelectorAll(".chip-btn").forEach((btn) => {
  btn.addEventListener("click", () => sendChatMessage(btn.dataset.prompt));
});

els.btnClearChat.addEventListener("click", async () => {
  state.chatHistory = [];
  state.lastActivitySummary = "";
  els.chatFeed.innerHTML = "";
  showWelcomeCard();
  try {
    await api.clearChat();
  } catch {
    // Kalıcılık temizliği başarısız olsa da ekran temizlenir.
  }
});

// Right Code Panel
function renderCodeList() {
  syncCodeTabVisibility();
  if (state.activeCodeTab === "evidence") {
    renderEvidencePanel();
    return;
  }
  if (state.activeCodeTab === "observations") {
    renderObservationPanel();
    return;
  }
  if (state.activeCodeTab === "questions") {
    renderQuestions();
    return;
  }
  const isAgentOnly = (i) => i.meta?.origin === "agent" && state.basketIds.includes(i.id);
  const extractedItems = state.codeItems.filter((i) => !isAgentOnly(i));

  els.extractedCount.textContent = String(extractedItems.length);
  els.basketCount.textContent = String(state.basketIds.length);

  const list =
    state.activeCodeTab === "basket"
      ? state.codeItems.filter((i) => state.basketIds.includes(i.id))
      : extractedItems;

  els.codeItemsList.innerHTML = "";
  if (!list.length) {
    els.codeItemsList.innerHTML = `<div class="empty-note">${
      state.activeCodeTab === "basket"
        ? "Kod sepetin boş. Modelin bulduğu kodlar otomatik olarak buraya eklenir; kendi açtığın kodları da 'Sepete Ekle' ile buraya toplayabilirsin."
        : "Henüz çıkarılan kod yok. Modelin bulduğu kodlar Kod Sepetim sekmesine eklenir."
    }</div>`;
    return;
  }

  const pageSize = state.codeListLimit;
  const visible = list.slice(0, pageSize);
  for (const item of visible) {
    const inBasket = state.basketIds.includes(item.id);
    const byAgent = item.meta?.origin === "agent";
    const isSummary = item.meta?.kind === "type_summary";
    const row = document.createElement("div");
    row.className = `code-item-row ${state.selectedCodeId === item.id ? "active" : ""}`;
    row.innerHTML = `
      <div class="list-row-main">
        <div class="list-row-title">${escapeHtml(item.title)}</div>
        <div class="list-row-sub">${escapeHtml(item.language)} · ${escapeHtml(item.source)}</div>
      </div>
      <span class="tool-badge">${byAgent ? (isSummary ? "Model · Özet" : "Model") : inBasket ? "Sepette" : "İncele"}</span>
      <button class="code-item-delete" type="button" title="Bu kaydı listeden kaldır" aria-label="Kaydı kaldır">×</button>
    `;
    row.querySelector(".code-item-delete").addEventListener("click", async (event) => {
      event.stopPropagation();
      const ok = window.confirm(`“${item.title}” listeden kaldırılsın mı?`);
      if (!ok) return;
      try {
        const res = await api.deleteCodeArtifact({ id: item.id });
        if (!res?.ok) alert(res?.error || "Kaldırılamadı.");
      } catch (err) {
        alert(err?.message || String(err));
      }
    });
    row.addEventListener("click", () => selectCodeArtifact(item.id));
    els.codeItemsList.appendChild(row);
  }
  if (list.length > visible.length) {
    const more = document.createElement("button");
    more.className = "btn btn-ghost btn-sm code-list-more";
    more.type = "button";
    more.textContent = `Daha fazla göster (${list.length - visible.length} kaldı)`;
    more.addEventListener("click", () => {
      state.codeListLimit += 100;
      renderCodeList();
    });
    els.codeItemsList.appendChild(more);
  }
}

async function selectCodeArtifact(itemId) {
  state.selectedCodeId = itemId;
  renderCodeList();
  const item = state.codeItems.find((i) => i.id === itemId);
  if (!item) return;

  els.viewerTitle.textContent = item.title;
  els.viewerSource.textContent = `${item.source} · ${item.language}`;
  els.btnCopySelected.disabled = false;
  els.btnToggleBasketSelected.disabled = false;
  els.btnExplainSelected.disabled = false;
  els.btnRunXref.disabled = false;
  els.btnRunFlow.disabled = false;
  els.btnExtractConsts.disabled = false;
  els.btnToggleBasketSelected.textContent = state.basketIds.includes(item.id)
    ? "Sepetten Çıkar"
    : "Sepete Ekle";

  const highlighted = await api.highlightCode(item.code, item.language);
  els.viewerCode.innerHTML = highlighted;
}

// Derin analiz paneli (Faz 3)

function showAnalysisPanel(title) {
  els.analysisTitle.textContent = title || "Analiz";
  els.analysisPanel.classList.remove("hidden");
}

function selectedArtifact() {
  return state.codeItems.find((item) => item.id === state.selectedCodeId) || null;
}

function renderCallGraph({ root, callers = [], externalFirst = false }) {
  const ordered = externalFirst
    ? [...callers].sort((a, b) => Number(a.external) - Number(b.external))
    : callers;
  const rows = ordered.length
    ? ordered
        .map(
          (caller) => `<div class="analysis-caller${caller.external ? " external" : ""}">
            <span class="analysis-caller-name">${escapeHtml(caller.label)}</span>
            <span class="analysis-caller-addr">${escapeHtml(caller.address || "")}</span>
            ${caller.external ? `<span class="analysis-caller-flag">harici</span>` : ""}
          </div>`,
        )
        .join("")
    : `<div class="empty-note">Çağıran bulunamadı veya hedef desteklenmiyor.</div>`;
  els.analysisResults.innerHTML = `
    <div class="analysis-graph">
      <div class="analysis-root">${escapeHtml(root)}</div>
      <div class="analysis-arrow">↑ çağırır</div>
      <div class="analysis-callers">${rows}</div>
    </div>`;
}

if (els.btnRunXref) {
  els.btnRunXref.addEventListener("click", async () => {
    const item = selectedArtifact();
    if (!item) return;
    const metaRvas = Array.isArray(item.meta?.rvas) ? item.meta.rvas : [];
    const fromSource = (String(item.source || "").match(/0x[0-9a-fA-F]+/g) || []).map((s) => s.toLowerCase());
    const rvas = [...new Set([...metaRvas.map((r) => String(r).toLowerCase()), ...fromSource])];
    showAnalysisPanel(`XREF — ${item.title}`);
    els.analysisResults.innerHTML = `<div class="empty-note">XREF sorgusu sürüyor…</div>`;

    if (rvas.length === 0) {
      // IL2CPP / Java / Electron: Ghidra adresi yoksa REA'ya gövdeyi sor.
      try {
        const res = await api.analyzeFunction({ procedure: item.title.split("::").pop() || item.title });
        if (!res?.ok) {
          els.analysisResults.innerHTML = `<div class="empty-note">${escapeHtml(res?.error || "Analiz yapılamadı.")}</div>`;
          return;
        }
        const calleesHtml = (res.callees || [])
          .map(
            (callee) => `<div class="analysis-caller"><span class="analysis-caller-name">${escapeHtml(
              callee.label,
            )}</span><span class="analysis-caller-addr">${escapeHtml(callee.address || "")}</span></div>`,
          )
          .join("");
        const stringsHtml = (res.strings || [])
          .map((s) => `<div class="analysis-caller"><span class="analysis-caller-name">${escapeHtml(s)}</span></div>`)
          .join("");
        els.analysisResults.innerHTML = `
          <div class="analysis-caption">REA analiz dosyası — hedef: ${escapeHtml(res.procedure)}</div>
          <div class="evidence-section-title">Çağırdıkları</div>
          <div class="analysis-callers">${calleesHtml || `<div class="empty-note">Kayıt yok.</div>`}</div>
          <div class="evidence-section-title">Baktığı stringler</div>
          <div class="analysis-callers">${stringsHtml || `<div class="empty-note">Kayıt yok.</div>`}</div>
          ${stringsHtml ? `<button id="btnXrefAddEvidence" class="btn btn-primary btn-xs" type="button">String'leri kanıta ekle</button>` : ""}`;
        const addButton = document.getElementById("btnXrefAddEvidence");
        if (addButton) {
          addButton.addEventListener("click", async () => {
            try {
              const joined = (res.strings || []).join("\n");
              const added = await api.addEvidence({
                kind: "code",
                title: `XREF stringleri — ${res.procedure}`,
                source: `REA analyze_function · ${res.procedure}`,
                content: joined,
                meta: { origin: "xref" },
              });
              applyEvidenceState(added);
            } catch (err) {
              alert(err?.message || String(err));
            }
          });
        }
      } catch (err) {
        els.analysisResults.innerHTML = `<div class="empty-note">${escapeHtml(err?.message || String(err))}</div>`;
      }
      return;
    }

    try {
      const res = await api.getXrefs({ address: rvas[0] });
      if (!res?.ok) {
        els.analysisResults.innerHTML = `<div class="empty-note">${escapeHtml(res?.error || "XREF başarısız.")}</div>`;
        return;
      }
      renderCallGraph({ root: `${item.title} · ${res.address}`, callers: res.callers });
    } catch (err) {
      els.analysisResults.innerHTML = `<div class="empty-note">${escapeHtml(err?.message || String(err))}</div>`;
    }
  });
}

if (els.btnRunFlow) {
  els.btnRunFlow.addEventListener("click", async () => {
    const item = selectedArtifact();
    if (!item) return;
    showAnalysisPanel(`Akış — ${item.title}`);
    els.analysisResults.innerHTML = `<div class="empty-note">REA analiz dosyası isteniyor…</div>`;
    const procedure = item.title.split("::").pop() || item.title;
    try {
      const res = await api.getUiFlow({ title: item.title, procedure });
      if (!res?.ok) {
        els.analysisResults.innerHTML = `<div class="empty-note">${escapeHtml(res?.error || "Akış kurulamadı.")}</div>`;
        return;
      }
      const nodes = res.flow?.nodes || [];
      const nodeHtml = nodes
        .map(
          (node) => `<div class="flow-node kind-${escapeHtml(node.kind)}">
            <span class="flow-node-label">${escapeHtml(node.label)}</span>
            ${node.address ? `<span class="flow-node-addr">${escapeHtml(node.address)}</span>` : ""}
          </div>`,
        )
        .join('<div class="analysis-arrow">↓</div>');
      els.analysisResults.innerHTML = `
        <div class="analysis-flow">${nodeHtml || `<div class="empty-note">Zincir kurulamadı.</div>`}</div>
        <button id="btnCopyFlowMd" class="btn btn-outline btn-xs" type="button">Markdown Kopyala</button>`;
      const copyButton = document.getElementById("btnCopyFlowMd");
      if (copyButton) {
        copyButton.addEventListener("click", async () => {
          await navigator.clipboard.writeText(res.flow?.markdown || "");
          copyButton.textContent = "Kopyalandı";
          setTimeout(() => (copyButton.textContent = "Markdown Kopyala"), 1500);
        });
      }
    } catch (err) {
      els.analysisResults.innerHTML = `<div class="empty-note">${escapeHtml(err?.message || String(err))}</div>`;
    }
  });
}

if (els.btnExtractConsts) {
  els.btnExtractConsts.addEventListener("click", async () => {
    const item = selectedArtifact();
    if (!item) return;
    showAnalysisPanel(`Sabitler — ${item.title}`);
    try {
      const res = await api.extractConsts({ code: item.code });
      const constants = res?.constants || [];
      if (constants.length === 0) {
        els.analysisResults.innerHTML = `<div class="empty-note">Sabit/alan/enum bulunamadı.</div>`;
        return;
      }
      const rows = constants
        .map(
          (entry) => `<div class="analysis-const ${entry.verdict.includes("sunucudan") ? "server" : "client"}">
            <span class="analysis-const-name">${escapeHtml(entry.name)}</span>
            <span class="analysis-const-type">${escapeHtml(entry.type)}</span>
            <span class="analysis-const-value">${escapeHtml(entry.value ?? "—")}</span>
            <span class="analysis-const-verdict">${escapeHtml(entry.verdict)}</span>
          </div>`,
        )
        .join("");
      els.analysisResults.innerHTML = `<div class="analysis-table">${rows}</div>`;
    } catch (err) {
      els.analysisResults.innerHTML = `<div class="empty-note">${escapeHtml(err?.message || String(err))}</div>`;
    }
  });
}

if (els.btnExtractEndpoints) {
  els.btnExtractEndpoints.addEventListener("click", async () => {
    showAnalysisPanel("Ağ Uçları (istek atılmaz)");
    els.analysisResults.innerHTML = `<div class="empty-note">Kod artifact'leri taranıyor…</div>`;
    try {
      const res = await api.extractEndpoints();
      const hosts = res?.hosts || [];
      if (hosts.length === 0) {
        els.analysisResults.innerHTML = `<div class="empty-note">Kod içinde http(s) ucu bulunamadı; önce hedef açıp kod çıkar.</div>`;
        return;
      }
      els.analysisResults.innerHTML = hosts
        .map(
          (host) => `<div class="analysis-host">
            <div class="analysis-host-title">${escapeHtml(host.host)} <span>(${host.count})</span></div>
            ${host.endpoints
              .map(
                (entry) => `<div class="analysis-endpoint"><code>${escapeHtml(entry.endpoint)}</code><span>${escapeHtml(
                  entry.artifactTitle,
                )}</span></div>`,
              )
              .join("")}
          </div>`,
        )
        .join("");
    } catch (err) {
      els.analysisResults.innerHTML = `<div class="empty-note">${escapeHtml(err?.message || String(err))}</div>`;
    }
  });
}

if (els.btnExtractConfig) {
  els.btnExtractConfig.addEventListener("click", () => {
    showAnalysisPanel("Config Sayıları");
    els.analysisResults.innerHTML = `
      <input id="configName" class="text-input" type="text" placeholder="Config adı (örn. store_balance.json)" />
      <textarea id="configContent" class="evidence-textarea" rows="8" placeholder="JSON / CSV / XML içeriği yapıştır…"></textarea>
      <button id="btnRunConfigExtract" class="btn btn-primary btn-xs" type="button">Sayıları Çıkar ve Kanıta Yaz</button>
      <div id="configExtractResult" class="analysis-caption"></div>`;
    document.getElementById("btnRunConfigExtract").addEventListener("click", async () => {
      const name = document.getElementById("configName").value.trim() || "config";
      const content = document.getElementById("configContent").value;
      const out = document.getElementById("configExtractResult");
      out.textContent = "Çıkarılıyor…";
      try {
        const res = await api.extractConfig({ name, content });
        applyEvidenceState(res.evidenceState);
        out.textContent = `${res.count} sayı bulundu; ilk ${res.registered} tanesi kanıt defterine yazıldı.`;
      } catch (err) {
        out.textContent = err?.message || String(err);
      }
    });
  });
}

if (els.btnCloseAnalysis) {
  els.btnCloseAnalysis.addEventListener("click", () => els.analysisPanel.classList.add("hidden"));
}

if (els.btnCompareVersions) {
  els.btnCompareVersions.addEventListener("click", async () => {
    const oldDir = await api.pickFolder();
    if (!oldDir) return;
    const newDir = await api.pickFolder();
    if (!newDir) return;
    showTargetProgress("Sürümler karşılaştırılıyor…");
    try {
      const res = await api.compareVersions({ oldDir, newDir });
      showTargetProgress(res?.ok ? `${res.verdict} · ${res.diffCount} değişen dosya · Rapor kod sepetine eklendi.` : `Karşılaştırma başarısız: ${res?.error}`);
      setTimeout(() => showTargetProgress(""), 5000);
    } catch (err) {
      showTargetProgress(`Hata: ${err?.message || err}`);
    }
  });
}

els.btnCopySelected.addEventListener("click", async () => {
  const item = state.codeItems.find((i) => i.id === state.selectedCodeId);
  if (!item) return;
  await navigator.clipboard.writeText(item.code);
  els.btnCopySelected.textContent = "Kopyalandı";
  setTimeout(() => (els.btnCopySelected.textContent = "Kopyala"), 1500);
});

els.btnToggleBasketSelected.addEventListener("click", async () => {
  if (!state.selectedCodeId) return;
  await api.toggleBasket(state.selectedCodeId);
});

els.btnExplainSelected.addEventListener("click", () => {
  const item = state.codeItems.find((i) => i.id === state.selectedCodeId);
  if (!item) return;
  const snippet = item.code.slice(0, 8000);
  sendChatMessage(
    `Şu çıkarılan kodu (${item.title}) adım adım anlat, önemli mantığını ve nasıl çalıştığını açıkla:\n\n\`\`\`${item.language}\n${snippet}\n\`\`\``,
    { forceChat: true },
  );
});

els.btnExportBasket.addEventListener("click", async () => {
  try {
    const res = await api.exportCodeBundle("ozellik-kodlari");
    await api.openPathInExplorer(res.path);
  } catch (err) {
    alert(err?.message || String(err));
  }
});

// Logs & Settings
els.btnLogsToggle.addEventListener("click", () => {
  els.logDrawer.classList.toggle("hidden");
});
els.btnClearLogs.addEventListener("click", () => {
  els.logOutput.textContent = "";
});

els.thinkingToggle.addEventListener("change", async () => {
  await api.saveSettings({ enableThinking: els.thinkingToggle.checked });
});

els.btnStartEngines.addEventListener("click", async () => {
  els.btnStartEngines.disabled = true;
  const lbl = els.btnStartEngines.querySelector(".btn-label");
  if (lbl) lbl.textContent = "Başlatılıyor…";
  else els.btnStartEngines.textContent = "Başlatılıyor...";
  try {
    await api.startEngines();
  } finally {
    els.btnStartEngines.disabled = false;
    if (lbl) lbl.textContent = "Yeniden Başlat";
    else els.btnStartEngines.textContent = "Motorları Yeniden Başlat";
  }
});

// Sağlık paneli — model, llama-server, Ghidra, Java, ADB, internet.
const HEALTH_STATUS_LABELS = { ok: "Hazır", warn: "Uyarı", fail: "Eksik" };

function renderHealthReport(report) {
  if (!report || !els.healthList) return;
  const summary = report.summary || {};
  const overallLabel = HEALTH_STATUS_LABELS[report.overall] || "Bilinmiyor";
  els.healthSummary.className = `health-summary health-${report.overall || "warn"}`;
  els.healthSummary.textContent = `Genel durum: ${overallLabel} · ${Number(summary.ok || 0)} hazır, ${Number(
    summary.warn || 0,
  )} uyarı, ${Number(summary.fail || 0)} eksik.`;

  els.healthList.innerHTML = (report.components || [])
    .map((item) => {
      const status = item.status || "warn";
      const label = HEALTH_STATUS_LABELS[status] || status;
      const suggestion = item.suggestion
        ? `<div class="health-suggestion">Çözüm: ${escapeHtml(item.suggestion)}</div>`
        : "";
      return `
        <article class="health-card health-${escapeHtml(status)}">
          <div class="health-card-head">
            <span class="health-card-title">${escapeHtml(item.label || item.id || "Bileşen")}</span>
            <span class="health-badge health-${escapeHtml(status)}">${escapeHtml(label)}</span>
          </div>
          <div class="health-detail">${escapeHtml(item.detail || "")}</div>
          ${suggestion}
        </article>`;
    })
    .join("");
}

async function refreshHealth() {
  if (!els.healthList) return;
  els.healthSummary.className = "health-summary health-warn";
  els.healthSummary.textContent = "Denetim çalışıyor…";
  els.healthList.innerHTML = `<div class="empty-note">Bileşenler kontrol ediliyor…</div>`;
  try {
    renderHealthReport(await api.healthCheck());
  } catch (err) {
    els.healthSummary.className = "health-summary health-fail";
    els.healthSummary.textContent = "Sağlık denetimi başarısız.";
    els.healthList.innerHTML = `<div class="empty-note">${escapeHtml(err?.message || String(err))}</div>`;
  }
}

if (els.btnHealth) {
  els.btnHealth.addEventListener("click", () => {
    els.healthModal.classList.remove("hidden");
    refreshHealth();
  });
}
if (els.btnCloseHealth) {
  els.btnCloseHealth.addEventListener("click", () => els.healthModal.classList.add("hidden"));
}
if (els.btnRefreshHealth) {
  els.btnRefreshHealth.addEventListener("click", refreshHealth);
}

function pathBaseName(filePath) {
  const text = String(filePath || "").trim();
  return text.split(/[\\/]/).pop() || text;
}

// Seçili model diskte taranan listede yoksa (elle taşınmış/eski kayıt), onu da
// listeye ekle; aksi halde select boş görünür ve kaydetme modeli kaybeder.
function fillModelSelect(select, selectedPath) {
  if (!select) return;
  select.innerHTML = "";
  const models = [...state.models];
  if (selectedPath && !models.some((m) => m.path === selectedPath)) {
    models.unshift({ name: pathBaseName(selectedPath), path: selectedPath, sizeGb: null });
  }
  for (const m of models) {
    const opt = document.createElement("option");
    opt.value = m.path;
    opt.textContent = Number.isFinite(m.sizeGb) ? `${m.name} (${m.sizeGb} GB)` : m.name;
    if (m.path === selectedPath) opt.selected = true;
    select.appendChild(opt);
  }
}

// Ayarlarda listelenmeyen özel bir bağlam değeri varsa kaybolmasın.
function setSelectValueIncludingCustom(select, value, suffix = " (mevcut)") {
  if (!select) return;
  const text = String(value ?? "").trim();
  if (!text) return;
  if (select.tagName === "SELECT" && select.options) {
    if (!Array.from(select.options).some((opt) => opt.value === text)) {
      const opt = document.createElement("option");
      opt.value = text;
      opt.textContent = `${text}${suffix}`;
      select.appendChild(opt);
    }
  }
  select.value = text;
}

const PROVIDER_PRESETS = {
  custom: { baseUrl: "", exampleModel: "", thinkingParam: "auto" },
  strata: { baseUrl: "http://127.0.0.1:47831/v1", exampleModel: "", thinkingParam: "off" },
  lmstudio: { baseUrl: "http://127.0.0.1:1234/v1", exampleModel: "", thinkingParam: "auto" },
  ollama: { baseUrl: "http://127.0.0.1:11434/v1", exampleModel: "qwen2.5-coder:14b", thinkingParam: "auto" },
  openai: { baseUrl: "https://api.openai.com/v1", exampleModel: "gpt-4.1-mini", thinkingParam: "off" },
  openrouter: { baseUrl: "https://openrouter.ai/api/v1", exampleModel: "deepseek/deepseek-chat-v3-0324", thinkingParam: "off" },
  deepseek: { baseUrl: "https://api.deepseek.com/v1", exampleModel: "deepseek-chat", thinkingParam: "off" },
  groq: { baseUrl: "https://api.groq.com/openai/v1", exampleModel: "llama-3.3-70b-versatile", thinkingParam: "off" },
  gemini: { baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", exampleModel: "gemini-2.5-flash", thinkingParam: "off" },
  "local-proxy": { baseUrl: "http://127.0.0.1:8317/v1", exampleModel: "", thinkingParam: "off" },
};

function syncStrataControls() {
  const strata = els.setExternalProviderPreset?.value === "strata";
  els.btnDetectStrata?.classList.toggle("hidden", !strata);
  els.strataDetectHint?.classList.toggle("hidden", !strata);
}

function syncEngineModeFields() {
  const mode = els.setEngineMode.value;
  const embedded = mode === "embedded";
  const external = mode === "external";
  const cli = mode === "cli";
  els.groupModelSelect?.classList.toggle("hidden", !embedded);
  els.groupCliConfig?.classList.toggle("hidden", !cli);
  els.groupExternalPreset?.classList.toggle("hidden", !external);
  els.groupExternalModel?.classList.toggle("hidden", !external);
  els.groupExternalApiKey?.classList.toggle("hidden", !external);
  els.groupExternalUrl?.classList.toggle("hidden", !external);
  els.groupExternalThinkingMode?.classList.toggle("hidden", !external);
  document.getElementById("groupContextSize")?.classList.toggle("hidden", cli);
  document.getElementById("groupCliBinaryPath")?.classList.toggle("hidden", !cli);
  document.getElementById("groupModelProfiles")?.classList.toggle("hidden", !embedded);
  syncStrataControls();
}

els.setEngineMode.addEventListener("change", syncEngineModeFields);

els.setExternalProviderPreset?.addEventListener("change", (event) => {
  const preset = PROVIDER_PRESETS[event.target.value];
  if (!preset) return;
  if (preset.baseUrl) els.setExternalUrl.value = preset.baseUrl;
  els.setExternalModelName.placeholder = preset.exampleModel
    ? `Örnek: ${preset.exampleModel}`
    : "Boş bırakılırsa sunucudaki ilk model kullanılır";
  if (els.setExternalThinkingMode) {
    els.setExternalThinkingMode.value = preset.thinkingParam || "auto";
  }
  if (event.target.value === "strata" && els.strataDetectHint) {
    els.strataDetectHint.textContent =
      "Strata açıkken gerçek portu ve yüklü modeli bulur; hiçbir uygulamayı kapatmaz.";
  }
  syncStrataControls();
});

els.btnToggleApiKey?.addEventListener("click", () => {
  if (!els.setExternalApiKey) return;
  const isHidden = els.setExternalApiKey.type === "password";
  els.setExternalApiKey.type = isHidden ? "text" : "password";
  els.btnToggleApiKey.textContent = isHidden ? "Gizle" : "Göster";
});

function populateRemoteModelSelect(selectEl, models, currentValue, defaultLabel) {
  if (!selectEl) return;
  selectEl.innerHTML = "";
  const defOpt = document.createElement("option");
  defOpt.value = "";
  defOpt.textContent = defaultLabel;
  selectEl.appendChild(defOpt);
  const list = Array.isArray(models) ? models : [];
  if (currentValue && !list.includes(currentValue)) {
    const curOpt = document.createElement("option");
    curOpt.value = currentValue;
    curOpt.textContent = `${currentValue} (mevcut)`;
    selectEl.appendChild(curOpt);
  }
  for (const modelId of list) {
    const opt = document.createElement("option");
    opt.value = modelId;
    opt.textContent = modelId;
    selectEl.appendChild(opt);
  }
  selectEl.value = currentValue || "";
}

async function detectStrata() {
  if (!els.btnDetectStrata) return;
  els.btnDetectStrata.disabled = true;
  els.btnDetectStrata.textContent = "Aranıyor…";
  if (els.strataDetectHint) els.strataDetectHint.textContent = "Strata yerel sunucusu ve yüklü model aranıyor…";
  try {
    const res = await api.detectStrata({
      engineMode: "external",
      externalProviderPreset: "strata",
      externalBaseUrl: els.setExternalUrl?.value.trim() || "",
      externalApiKey: els.setExternalApiKey?.value.trim() || "",
    });
    if (!res?.ok) {
      if (els.strataDetectHint) {
        els.strataDetectHint.textContent = res?.error || "Strata bulunamadı.";
      }
      return;
    }
    if (els.setExternalUrl) els.setExternalUrl.value = res.baseUrl || els.setExternalUrl.value;
    populateRemoteModelSelect(
      els.setExternalModelSelect,
      res.models || [],
      els.setExternalModelName?.value.trim() || "",
      "(Otomatik — ilk model)",
    );
    if (!els.setExternalModelName?.value.trim() && res.models?.length === 1) {
      els.setExternalModelName.value = res.models[0];
    }
    if (res.requiresApiKey) {
      if (els.strataDetectHint) els.strataDetectHint.textContent = res.error;
      return;
    }
    if (res.requiresLoad) {
      const available = (res.availableModels || []).map((m) => m.label).join(", ");
      if (els.strataDetectHint) {
        els.strataDetectHint.textContent = available
          ? `Strata bulundu (port ${res.port}), ancak yüklü model yok. Strata'da şu modeli yükle: ${available}.`
          : `Strata bulundu (port ${res.port}), ancak yüklü model yok. Strata penceresinde bir model yükle.`;
      }
      return;
    }
    if (els.strataDetectHint) {
      els.strataDetectHint.textContent = `Strata bulundu (port ${res.port}). Yüklü modeller: ${(res.models || []).join(", ")}.`;
    }
  } catch (err) {
    if (els.strataDetectHint) els.strataDetectHint.textContent = `Hata: ${err?.message || String(err)}`;
  } finally {
    els.btnDetectStrata.disabled = false;
    els.btnDetectStrata.textContent = "Strata'yı Bul";
  }
}

async function fetchExternalModels() {
  if (!els.btnFetchExternalModels || !els.setExternalModelSelect) return;
  const strata = els.setExternalProviderPreset?.value === "strata";
  const baseUrl = els.setExternalUrl.value.trim();
  if (!baseUrl && !strata) {
    if (els.externalModelFetchHint) els.externalModelFetchHint.textContent = "Önce Harici Sunucu URL'sini gir.";
    return;
  }
  els.btnFetchExternalModels.disabled = true;
  els.btnFetchExternalModels.textContent = "Getiriliyor…";
  if (els.externalModelFetchHint) {
    els.externalModelFetchHint.textContent = strata
      ? "Strata yerel sunucusu ve yüklü model aranıyor…"
      : "Sunucudan modeller çekiliyor…";
  }
  try {
    const res = await api.listRemoteModels({
      engineMode: "external",
      externalProviderPreset: els.setExternalProviderPreset?.value || "custom",
      externalBaseUrl: baseUrl,
      externalApiKey: els.setExternalApiKey?.value.trim() || "",
      externalModelName: els.setExternalModelName.value.trim(),
    });
    if (!res?.ok) {
      const available = (res?.strata?.availableModels || []).map((m) => m.label).join(", ");
      if (els.externalModelFetchHint) {
        els.externalModelFetchHint.textContent = available
          ? `${res?.error || "Strata'da yüklü model yok."} Yüklenebilir: ${available}.`
          : `Alınamadı: ${res?.error || "Bağlantı hatası"}`;
      }
      return;
    }
    if (res.strata?.baseUrl) els.setExternalUrl.value = res.strata.baseUrl;
    populateRemoteModelSelect(
      els.setExternalModelSelect,
      res.models || [],
      els.setExternalModelName.value.trim(),
      "(Otomatik — ilk model)",
    );
    if (els.externalModelFetchHint) {
      els.externalModelFetchHint.textContent = res.strata
        ? `Strata bulundu${res.strata.port ? ` (port ${res.strata.port})` : ""}. ${(res.models || []).length} model yüklü.`
        : `${(res.models || []).length} model listelendi. Yukarıdan seçebilirsin.`;
    }
  } catch (err) {
    if (els.externalModelFetchHint) {
      els.externalModelFetchHint.textContent = `Hata: ${err?.message || String(err)}`;
    }
  } finally {
    els.btnFetchExternalModels.disabled = false;
    els.btnFetchExternalModels.textContent = "Modelleri Getir";
  }
}

async function fetchCliModels() {
  if (!els.btnFetchCliModels || !els.setCliModelSelect) return;
  els.btnFetchCliModels.disabled = true;
  els.btnFetchCliModels.textContent = "Getiriliyor…";
  if (els.cliModelFetchHint) els.cliModelFetchHint.textContent = "CLI modelleri alınıyor…";
  try {
    const res = await api.listRemoteModels({
      engineMode: "cli",
      cliProvider: els.setCliProvider?.value || "opencode",
      cliBinaryPath: els.setCliBinaryPath?.value.trim() || "",
    });
    populateRemoteModelSelect(
      els.setCliModelSelect,
      res?.models || [],
      els.setCliModel?.value.trim() || "",
      "(CLI varsayılanı)",
    );
    if (els.cliModelFetchHint) {
      if (!res?.ok && res?.error) {
        els.cliModelFetchHint.textContent = `${res.error} (hazır liste gösteriliyor)`;
      } else {
        const tag = res?.source === "live" ? "canlı CLI listesi" : "hazır liste";
        els.cliModelFetchHint.textContent = `${(res?.models || []).length} model listelendi (${tag}).`;
      }
    }
  } catch (err) {
    if (els.cliModelFetchHint) {
      els.cliModelFetchHint.textContent = `Hata: ${err?.message || String(err)}`;
    }
  } finally {
    els.btnFetchCliModels.disabled = false;
    els.btnFetchCliModels.textContent = "Modelleri Getir";
  }
}

els.btnDetectStrata?.addEventListener("click", () => {
  detectStrata();
});

els.btnFetchExternalModels?.addEventListener("click", () => {
  fetchExternalModels();
});

els.setExternalModelSelect?.addEventListener("change", () => {
  if (els.setExternalModelSelect.value) {
    els.setExternalModelName.value = els.setExternalModelSelect.value;
  }
});

els.btnFetchCliModels?.addEventListener("click", () => {
  fetchCliModels();
});

els.setCliModelSelect?.addEventListener("change", () => {
  els.setCliModel.value = els.setCliModelSelect.value;
});

els.setCliProvider?.addEventListener("change", () => {
  fetchCliModels();
});

els.btnSettings.addEventListener("click", () => {
  const s = state.settings;
  if (!s) return;
  els.setEngineMode.value = s.engineMode || "embedded";
  if (els.setExternalProviderPreset) {
    els.setExternalProviderPreset.value = s.externalProviderPreset || "custom";
  }
  setSelectValueIncludingCustom(els.setContextSize, s.contextSize || 24576);
  els.setExternalUrl.value = s.externalBaseUrl || "";
  if (els.setExternalApiKey) {
    els.setExternalApiKey.value = s.externalApiKey || "";
    els.setExternalApiKey.type = "password";
    if (els.btnToggleApiKey) els.btnToggleApiKey.textContent = "Göster";
  }
  els.setExternalModelName.value = s.externalModelName || "";
  if (els.setExternalThinkingMode) {
    els.setExternalThinkingMode.value = s.externalSendThinkingParam || "auto";
  }
  if (els.setCliProvider) els.setCliProvider.value = s.cliProvider || "opencode";
  if (els.setCliModel) els.setCliModel.value = s.cliModel || "";
  if (els.setCliBinaryPath) els.setCliBinaryPath.value = s.cliBinaryPath || "";
  els.setAdbPath.value = s.adbPath || "";
  els.setGhidraDir.value = s.ghidraInstallDir || "";
  els.setJavaHome.value = s.javaHome || "";
  els.setJadxJar.value = s.jadxMcpJar || "";
  els.setTesseractPath.value = s.tesseractPath || "";

  fillModelSelect(els.setExtractorModel, s.profiles?.extractor?.modelPath || s.modelPath);
  fillModelSelect(els.setExplainerModel, s.profiles?.explainer?.modelPath || s.modelPath);
  fillModelSelect(els.setModelPath, s.modelPath);
  if (els.setExtractorTemp) els.setExtractorTemp.value = String(s.profiles?.extractor?.temperature ?? 0);
  if (els.setExplainerTemp) els.setExplainerTemp.value = String(s.profiles?.explainer?.temperature ?? 0.7);
  setSelectValueIncludingCustom(
    els.setExtractorContext,
    s.profiles?.extractor?.contextSize ?? s.contextSize ?? 24576,
  );
  setSelectValueIncludingCustom(
    els.setExplainerContext,
    s.profiles?.explainer?.contextSize ?? s.contextSize ?? 24576,
  );
  syncEngineModeFields();
  els.settingsModal.classList.remove("hidden");
  if (els.setEngineMode.value === "cli") {
    fetchCliModels();
  }
});

els.btnCloseSettings.addEventListener("click", () => {
  els.settingsModal.classList.add("hidden");
});

els.btnSaveSettings.addEventListener("click", async () => {
  const appearance = window.getAppearanceSettings ? window.getAppearanceSettings() : {};
  const updated = await api.saveSettings({
    engineMode: els.setEngineMode.value,
    ...(appearance.uiTheme ? { uiTheme: appearance.uiTheme } : {}),
    ...(typeof appearance.transparentSidebar === "boolean"
      ? { transparentSidebar: appearance.transparentSidebar }
      : {}),
    externalProviderPreset: els.setExternalProviderPreset?.value || "custom",
    modelPath: els.setModelPath.value,
    contextSize: Number(els.setContextSize.value),
    externalBaseUrl: els.setExternalUrl.value.trim(),
    externalApiKey: els.setExternalApiKey?.value.trim() || "",
    externalModelName: els.setExternalModelName.value.trim(),
    externalSendThinkingParam: els.setExternalThinkingMode?.value || "auto",
    cliProvider: els.setCliProvider?.value || "opencode",
    cliModel: els.setCliModel?.value.trim() || "",
    cliBinaryPath: els.setCliBinaryPath?.value.trim() || "",
    adbPath: els.setAdbPath.value.trim(),
    ghidraInstallDir: els.setGhidraDir.value.trim(),
    javaHome: els.setJavaHome.value.trim(),
    tesseractPath: els.setTesseractPath.value.trim(),
    profiles: {
      extractor: {
        name: "Hızlı Çıkarıcı",
        modelPath: els.setExtractorModel.value,
        contextSize: Number(els.setExtractorContext.value),
        temperature: Number(els.setExtractorTemp.value),
      },
      explainer: {
        name: "Açıklayıcı",
        modelPath: els.setExplainerModel.value,
        contextSize: Number(els.setExplainerContext.value),
        temperature: Number(els.setExplainerTemp.value),
      },
    },
    jadxMcpJar: els.setJadxJar.value.trim(),
  });
  state.settings = updated.settings;
  applyModelIdentity({
    modelLabel: updated.modelLabel,
    modelShortLabel: updated.modelShortLabel,
    appVersion: state.appVersion,
  });
  els.settingsModal.classList.add("hidden");
  await api.startEngines();
});

// Event Listeners from Main
api.onEvent("llm:status", (st) => updatePill(els.llmPill, els.llmPillText, "Model", st));
api.onEvent("rea:status", (st) => updatePill(els.reaPill, els.reaPillText, "REA", st));
api.onEvent("model:identity", (identity) => applyModelIdentity(identity));
api.onEvent("log:line", appendLog);
api.onEvent("target:progress", showTargetProgress);
api.onEvent("target:coverage", ({ path, coverage, limitations }) => {
  if (state.activeTarget?.path !== path) return;
  Object.assign(state.activeTarget, { coverage, limitations });
  renderTargetMeta(state.activeTarget);
});

api.onEvent("code:updated", (codeState) => {
  const prevLen = state.codeItems.length;
  state.codeItems = codeState.items || [];
  state.basketIds = codeState.basketIds || [];
  renderCodeList();
  const selectedExists = state.selectedCodeId && state.codeItems.some((i) => i.id === state.selectedCodeId);
  if (state.codeItems.length > 0 && (!state.selectedCodeId || state.codeItems.length > prevLen)) {
    selectCodeArtifact(state.codeItems[0].id);
  } else if (selectedExists) {
    selectCodeArtifact(state.selectedCodeId);
  } else if (state.selectedCodeId) {
    // Seçili kayıt silindiyse görüntüleyiciyi sıfırla.
    state.selectedCodeId = null;
    els.viewerTitle.textContent = "Kod seçilmedi";
    els.viewerSource.textContent = "—";
    els.viewerCode.textContent = "// İncelemek için bir kod parçası seçin...";
    els.btnCopySelected.disabled = true;
    els.btnToggleBasketSelected.disabled = true;
    els.btnExplainSelected.disabled = true;
    els.btnRunXref.disabled = true;
    els.btnRunFlow.disabled = true;
    els.btnExtractConsts.disabled = true;
  }
});

api.onEvent("session:updated", async (data) => {
  if (!data) return;
  applyEvidenceState(data.evidenceState);
  applyObservationState(data.observationState);
  applyQuestionState(data.questionState);
  applyThreadState(data.chatState);
  await loadChatSnapshot(data.chatState);
});

api.onEvent("evidence:updated", (data) => {
  if (!data) return;
  applyEvidenceState(data);
  applyObservationState(data.observationState);
});

api.onEvent("job:event", (event) => {
  const job = event?.job;
  if (!job) return;
  if (event.type === "job_failed" || event.type === "job_canceled") {
    document.querySelectorAll("[data-ocr-evidence][disabled]").forEach((btn) => {
      btn.disabled = false;
      btn.textContent = "OCR uygula";
    });
  }
  if (!activeAssistantMsg) return;
  const labels = {
    job_start: `Arka plan: ${job.label}`,
    job_done: `Arka plan tamamlandı: ${job.label}`,
    job_failed: `Arka plan başarısız: ${job.label}`,
    job_canceled: `Arka plan iptal edildi: ${job.label}`,
  };
  const statuses = { job_start: "running", job_done: "ok", job_failed: "fail", job_canceled: "warn" };
  addActivityItem(activeAssistantMsg, {
    id: `job_${job.id}`,
    label: labels[event.type] || `Arka plan: ${job.label}`,
    detail: event.type === "job_failed" ? job.error || "bilinmeyen hata" : job.type || "",
    status: statuses[event.type] || "ok",
    durationMs: job.durationMs ?? null,
  });
});

api.onEvent("agent:event", ({ type, data }) => {
  if (!activeAssistantMsg) return;
  const msg = activeAssistantMsg;

  if (type === "research_start") {
    msg.researchMode = true;
    msg.wrap.dataset.researchMode = "1";
    msg.roleEl.textContent = assistantRoleLabel({ researchMode: true, taskMode: msg.taskMode });
    addActivityItem(msg, {
      id: "research_start",
      label: "Araştırma Modu başladı",
      detail: "Hedef yok; kanıt defteri üzerinden çalışılıyor.",
      status: "running",
    });
    setMessageStatus(msg, "Araştırma: kaynaklar ve iddialar toplanıyor…", "tool");
  } else if (type === "task_start") {
    msg.taskMode = true;
    msg.wrap.dataset.taskMode = "1";
    msg.roleEl.textContent = assistantRoleLabel({ researchMode: msg.researchMode, taskMode: true });
    addActivityItem(msg, {
      id: "task_start",
      label: "Görev Modu başladı",
      detail: data?.title || "",
      status: "running",
    });
    setMessageStatus(msg, "Görev Modu: arka plan hattı çalışıyor…", "tool");
  } else if (type === "task_step") {
    const statusMap = { running: "running", ok: "ok", warn: "warn", fail: "fail" };
    addActivityItem(msg, {
      id: data?.id,
      label: data?.label || "Adım",
      detail: data?.detail || "",
      status: statusMap[data?.status] || "ok",
    });
    if (data?.status === "running") {
      setMessageStatus(msg, `${data.label}…`, "tool");
    }
  } else if (type === "task_end") {
    addActivityItem(msg, {
      id: "task_start",
      label: "Görev Modu tamamlandı",
      detail: `${data?.stepCount || 0} adım · ${data?.codeCount || 0} kod · ${formatDuration(data?.elapsedMs)}`,
      status: data?.status === "fail" ? "fail" : data?.status === "fallback" ? "warn" : "ok",
      durationMs: data?.elapsedMs,
    });
    if (data?.status === "fail" && (data?.codeCount || 0) === 0) {
      msg.failed = true;
    }
  } else if (type === "task_failed") {
    msg.failed = true;
    addActivityItem(msg, {
      id: "evidence_gate",
      label: "Kanıt kapısı: kod çıkarılamadı",
      detail: (data?.blockers || []).slice(-3).join(" · ") || data?.reason || "",
      status: "fail",
    });
    setMessageStatus(msg, "Kod çıkarılamadı", "error");
  } else if (type === "claim_audit") {
    const summary = data?.summary || {};
    const unverified = Array.isArray(data?.unverified) ? data.unverified : [];
    addActivityItem(msg, {
      id: "claim_audit",
      label: "Kanıt denetimi",
      detail: `${Number(summary.verified || 0)}/${Number(summary.total || 0)} doğrulandı${
        unverified.length ? ` · ${unverified.map((item) => item.raw).slice(0, 5).join(" · ")}` : ""
      }`,
      status: Number(summary.unverified || 0) > 0 ? "warn" : "ok",
    });
  } else if (type === "code_artifact") {
    const isSummary = data?.meta?.kind === "type_summary";
    if (isSummary) msg.typeSummaryCount += 1;
    else msg.codeCount += 1;
    addActivityItem(msg, {
      id: `code_${data?.id || Date.now()}`,
      label: isSummary ? "Tip özeti Kod Sepetim'e eklendi" : "Kod Sepetim'e eklendi",
      detail: data?.title || "",
      status: "ok",
    });
  } else if (type === "thinking") {
    msg.thinkDetails.classList.remove("hidden");
    msg.thinkText += data;
    msg.thinkDetails.querySelector("pre").textContent = msg.thinkText;
    setMessageStatus(msg, "Düşünüyor…", "thinking");
  } else if (type === "token") {
    msg.rawText += data;
    scheduleAssistantRender();
    setMessageStatus(msg, "Yanıt yazılıyor…", "writing");
  } else if (type === "tool_start") {
    msg.toolsEl.classList.remove("hidden");
    const badge = document.createElement("span");
    badge.className = "tool-badge";
    badge.dataset.toolId = data.id;
    badge.textContent = `${data.name}...`;
    badge.title = JSON.stringify(data.args);
    msg.toolsEl.appendChild(badge);
    msg.toolStarts.set(data.id, { at: Date.now(), name: data.name });
    addActivityItem(msg, {
      id: `tool_${data.id}`,
      label: `Araç: ${data.name}`,
      detail: JSON.stringify(data.args || {}),
      status: "running",
    });
    setMessageStatus(msg, toolStatusText(data.name), "tool");
  } else if (type === "tool_result") {
    const badge = msg.toolsEl.querySelector(`[data-tool-id="${data.id}"]`);
    if (badge) {
      badge.textContent = data.ok ? `${data.name} ✓` : `${data.name} ✗`;
      if (!data.ok) badge.classList.add("err");
    }
    const started = msg.toolStarts.get(data.id);
    addActivityItem(msg, {
      id: `tool_${data.id}`,
      label: `Araç: ${data.name}`,
      detail: data.ok ? data.preview || "" : `Hata: ${data.preview || ""}`,
      status: data.ok ? "ok" : "fail",
      durationMs: started ? Date.now() - started.at : null,
    });
    setMessageStatus(
      msg,
      data.ok ? "Sonuç değerlendiriliyor…" : "Araç hata verdi, alternatif deneniyor…",
      data.ok ? "thinking" : "error",
    );
  } else if (type === "status") {
    setMessageStatus(msg, String(data || "İşleniyor…"), "thinking");
  } else if (type === "done") {
    if (data?.evidence) msg.evidence = data.evidence;
    const proofFailed = Boolean(data?.evidence?.requested && data?.evidence?.codeCount === 0);
    if (proofFailed) {
      msg.failed = true;
      addActivityItem(msg, {
        id: "evidence_gate",
        label: "Kanıt kapısı: kod çıkarılamadı",
        detail: (data.evidence.blockers || []).slice(-3).join(" · "),
        status: "fail",
      });
      setMessageStatus(msg, "Kod çıkarılamadı", "error");
    } else {
      setMessageStatus(msg, "Tamamlandı", "done");
    }
    msg.activitySummaryMeta.textContent = activityMetaText(msg);
  } else if (type === "error") {
    const aborted = /durduruldu/i.test(data.message);
    setMessageStatus(msg, aborted ? "Durduruldu" : "Hata oluştu", aborted ? "done" : "error");
    addActivityItem(msg, {
      id: "error",
      label: aborted ? "İşlem durduruldu" : "Hata",
      detail: data.message,
      status: aborted ? "warn" : "fail",
    });
    msg.rawText += aborted ? "\n\n_İnceleme durduruldu._" : `\n\n**Hata:** ${data.message}`;
    scheduleAssistantRender();
  }
});

function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Markdown is produced by the local model, so raw HTML it emits must never be
// trusted: strip active content and unsafe URL schemes before injecting it.
const BLOCKED_TAGS = new Set([
  "SCRIPT", "STYLE", "IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED",
  "APPLET", "LINK", "META", "BASE", "FORM", "INPUT", "BUTTON", "TEXTAREA",
  "SELECT", "OPTION", "TEMPLATE", "SVG", "MATH",
]);

function sanitizeMarkdownHtml(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_ELEMENT);
  const doomed = [];
  while (walker.nextNode()) {
    const el = walker.currentNode;
    const tag = el.tagName.toUpperCase();
    if (BLOCKED_TAGS.has(tag)) {
      doomed.push(el);
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith("on") || name === "style" || name === "srcdoc") {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "href" || name === "src" || name === "xlink:href") {
        const compact = value.replace(/[\s\u0000-\u001f]/g, "").toLowerCase();
        const isSafeDataImage = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(compact);
        if (/^(javascript|vbscript|file):/.test(compact) || (compact.startsWith("data:") && !isSafeDataImage)) {
          el.removeAttribute(attr.name);
        }
      }
    }
    if (tag === "A" && el.hasAttribute("href")) {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    }
  }
  for (const el of doomed) el.remove();
  return tpl.innerHTML;
}

function toLocalFileUrl(filePath) {
  const normalized = String(filePath || "").replaceAll("\\", "/");
  return `file:///${encodeURI(normalized).replaceAll("#", "%23").replaceAll("?", "%3F")}`;
}

function renderMarkdown(text) {
  if (!window.marked) return escapeHtml(text);
  try {
    return sanitizeMarkdownHtml(window.marked.parse(text || ""));
  } catch {
    return escapeHtml(text);
  }
}

// Bootstrap
function replayActivityId(ev, index) {
  if (ev.type === "task_end") return "task_start";
  if (ev.type === "task_failed") return "evidence_gate";
  if (ev.type === "tool_start" || ev.type === "tool_result") return `tool_${ev.label || ev.id}`;
  return `hist_${ev.id || index}`;
}

async function hydrateChatState(chatState) {
  const messages = Array.isArray(chatState?.messages) ? chatState.messages : [];
  const activity = Array.isArray(chatState?.activity) ? chatState.activity : [];
  if (messages.length === 0) return;

  state.chatHistory = messages.map((m) => ({ role: m.role, content: m.content }));
  let activityIndex = 0;

  for (const message of messages) {
    const stamp = message.createdAt || "";
    const bucket = [];
    while (activityIndex < activity.length && (activity[activityIndex].createdAt || "") <= stamp) {
      bucket.push(activity[activityIndex]);
      activityIndex += 1;
    }

    if (message.role === "user") {
      createMessageElement("user", message.content);
      continue;
    }

    const isTask = bucket.some((ev) =>
      ["task_start", "task_step", "task_end", "task_failed"].includes(ev.type),
    );
    const isResearch = bucket.some((ev) => ev.type === "research_start");
    const msg = createMessageElement("assistant", "", isTask, isResearch);
    bucket.forEach((ev, index) => {
      addActivityItem(msg, {
        id: replayActivityId(ev, index),
        label: ev.label || ev.type,
        detail: ev.detail || "",
        status: ev.status || "ok",
        durationMs: ev.durationMs,
      });
    });
    msg.bodyEl.innerHTML = renderMarkdown(message.content || "");
    await enhanceCodeBlocksInContainer(msg.bodyEl);
    msg.activitySummaryMeta.textContent = activityMetaText(msg);
    const taskFailed = isTask && bucket.some((ev) => ev.type === "task_failed");
    setMessageStatus(msg, taskFailed ? "Kod çıkarılamadı" : "Tamamlandı", taskFailed ? "error" : "done");
    state.lastActivitySummary = buildActivitySummary(msg);
  }

  els.chatFeed.scrollTop = els.chatFeed.scrollHeight;
}

async function init() {
  const initData = await api.getInitState();
  state.settings = initData.settings;
  window.syncAppearanceFromSettings?.(state.settings);
  state.models = initData.models || [];
  state.appVersion = initData.appVersion || "";
  applyModelIdentity(initData);
  els.thinkingToggle.checked = Boolean(initData.settings?.enableThinking);
  syncAnalysisModeUi(initData.settings?.analysisMode || "deep");

  updatePill(els.llmPill, els.llmPillText, "Model", initData.llmStatus);
  updatePill(els.reaPill, els.reaPillText, "REA", initData.reaStatus);

  if (initData.activeTarget) renderActiveTarget(initData.activeTarget);
  if (initData.codeState) {
    state.codeItems = initData.codeState.items || [];
    state.basketIds = initData.codeState.basketIds || [];
    renderCodeList();
  }
  applyEvidenceState(initData.evidenceState);
  applyObservationState(initData.observationState);
  applyQuestionState(initData.questionState);
  applyThreadState(initData.chatState);
  await loadChatSnapshot(initData.chatState);

  // Uygulama açılışında REA MCP ve yapılandırılmış model motorunu başlat.
  api.startEngines().catch((err) => {
    appendLog(`[Başlatma] Motor başlatılamadı: ${err?.message || String(err)}`);
  });
}

init().catch((err) => {
  console.error("REA Studio init hatası:", err);
});

// Clean Room / Deep Mode, Lazy Ghidra & Rebuild Studio
function syncAnalysisModeUi(mode) {
  const isClean = mode === "clean-room";
  if (els.btnAnalysisModeToggle) {
    els.btnAnalysisModeToggle.dataset.mode = isClean ? "clean-room" : "deep";
    const opts = els.btnAnalysisModeToggle.querySelectorAll("[data-mode-opt]");
    if (opts.length > 0) {
      opts.forEach((opt) => opt.classList.toggle("active", opt.dataset.modeOpt === (isClean ? "clean-room" : "deep")));
    } else {
      els.btnAnalysisModeToggle.textContent = isClean ? "Clean Room" : "Deep Mod";
    }
  }
  if (els.rebuildModeBadge) {
    els.rebuildModeBadge.textContent = isClean ? "Clean Room" : "Deep";
  }
}

els.btnAnalysisModeToggle?.addEventListener("click", async () => {
  const next = state.settings?.analysisMode === "clean-room" ? "deep" : "clean-room";
  try {
    const res = await api.setAnalysisMode(next);
    if (res?.settings) state.settings = res.settings;
    syncAnalysisModeUi(next);
  } catch (err) {
    appendLog(`[MOD] Değiştirilemedi: ${err?.message || String(err)}`);
  }
});

els.btnRunGhidraDeep?.addEventListener("click", async () => {
  if (!els.btnRunGhidraDeep) return;
  els.btnRunGhidraDeep.disabled = true;
  els.btnRunGhidraDeep.textContent = "Derin Analiz Çalışıyor…";
  try {
    const updated = await api.runDeepGhidra();
    if (updated) renderActiveTarget(updated);
  } catch (err) {
    appendLog(`[Analiz] Derin analiz hatası: ${err?.message || String(err)}`);
    alert(`Derin analiz tamamlanamadı: ${err?.message || String(err)}`);
  } finally {
    els.btnRunGhidraDeep.disabled = false;
    els.btnRunGhidraDeep.textContent = "Hızlı Derin Analiz Başlat";
  }
});

function appendRebuildLog(line) {
  if (!els.rebuildLog) return;
  els.rebuildLog.textContent += `\n${line}`;
  els.rebuildLog.scrollTop = els.rebuildLog.scrollHeight;
}

api.onEvent("rebuild:log", (line) => appendRebuildLog(line));

els.btnRebuildOpen?.addEventListener("click", () => {
  syncAnalysisModeUi(state.settings?.analysisMode || "deep");
  els.rebuildModal?.classList.remove("hidden");
});

els.btnCloseRebuild?.addEventListener("click", () => {
  els.rebuildModal?.classList.add("hidden");
});

els.btnPickRebuildDir?.addEventListener("click", async () => {
  const dir = await api.pickFolder();
  if (dir && els.rebuildOutputDir) els.rebuildOutputDir.value = dir;
});

els.btnRebuildOpenDir?.addEventListener("click", async () => {
  const dir = els.rebuildOutputDir?.value.trim();
  if (dir) await api.openPathInExplorer(dir);
});

els.btnRebuildSpec?.addEventListener("click", async () => {
  const outputDir = els.rebuildOutputDir?.value.trim();
  if (!outputDir) {
    alert("Önce bir çıktı klasörü seç.");
    return;
  }
  els.btnRebuildSpec.disabled = true;
  els.btnRebuildSpec.textContent = "SPEC.md Üretiliyor…";
  try {
    const res = await api.generateRebuildSpec({
      outputDir,
      userGoal: els.rebuildGoal?.value.trim() || "",
      targetStack: els.rebuildStack?.value || "electron",
    });
    appendRebuildLog(`[TAMAM] SPEC.md hazır: ${res.specPath}`);
  } catch (err) {
    appendRebuildLog(`[HATA] ${err?.message || String(err)}`);
  } finally {
    els.btnRebuildSpec.disabled = false;
    els.btnRebuildSpec.textContent = "1. SPEC.md Üret";
  }
});

els.btnRebuildStart?.addEventListener("click", async () => {
  const outputDir = els.rebuildOutputDir?.value.trim();
  if (!outputDir) {
    alert("Önce bir çıktı klasörü seç.");
    return;
  }
  els.btnRebuildStart.disabled = true;
  els.btnRebuildAbort?.classList.remove("hidden");
  try {
    await api.startRebuild({
      outputDir,
      userGoal: els.rebuildGoal?.value.trim() || "",
      targetStack: els.rebuildStack?.value || "electron",
    });
  } catch (err) {
    appendRebuildLog(`[HATA] ${err?.message || String(err)}`);
  } finally {
    els.btnRebuildStart.disabled = false;
    els.btnRebuildAbort?.classList.add("hidden");
  }
});

els.btnRebuildAbort?.addEventListener("click", async () => {
  await api.abortRebuild();
});

// Basit / Gelişmiş Arayüz Modu (Craft Anything tarzı sakin varsayılan)
const btnUiSimple = document.getElementById("btnUiSimple");
const btnUiAdvanced = document.getElementById("btnUiAdvanced");

function applyUiMode(mode) {
  const isSimple = mode !== "advanced";
  document.body.classList.toggle("ui-simple", isSimple);
  btnUiSimple?.classList.toggle("active", isSimple);
  btnUiAdvanced?.classList.toggle("active", !isSimple);
  try {
    localStorage.setItem("reaStudio.uiMode", isSimple ? "simple" : "advanced");
  } catch {
    // ignore storage errors
  }
}

btnUiSimple?.addEventListener("click", () => applyUiMode("simple"));
btnUiAdvanced?.addEventListener("click", () => applyUiMode("advanced"));
applyUiMode((() => {
  try {
    return localStorage.getItem("reaStudio.uiMode") || "simple";
  } catch {
    return "simple";
  }
})());

// ============================================================
// İnceleme Planı & Modül Alt Sohbetleri (Sub-Chat Workflow)
// ============================================================
const planEls = {
  drawer: document.getElementById("planDrawer"),
  progress: document.getElementById("planProgressText"),
  goalInput: document.getElementById("planGoalInput"),
  btnGenerate: document.getElementById("btnGeneratePlan"),
  btnClear: document.getElementById("btnClearPlan"),
  btnRunNext: document.getElementById("btnPlanRunNext"),
  btnAutopilot: document.getElementById("btnPlanAutopilot"),
  btnStop: document.getElementById("btnPlanStop"),
  list: document.getElementById("planItemsList"),
};

let activePlan = null;
let planAutopilotRunning = false;
let planAutopilotStopRequested = false;

function renderInvestigationPlan(plan) {
  activePlan = plan || null;
  if (!planEls.list || !planEls.progress) return;

  const items = Array.isArray(plan?.items) ? plan.items : [];
  if (items.length === 0) {
    planEls.progress.textContent = "Plan yok";
    planEls.list.innerHTML =
      '<div class="empty-note">Büyük uygulamaları modül modül takip etmek için yukarıya amacını yazıp <strong>Plan Oluştur</strong>\'a tıkla. Her modül kendi alt sohbet sekmesinde açılır.</div>';
    return;
  }

  const activeItems = items.filter((i) => i.status !== "skipped");
  const doneCount = activeItems.filter((i) => i.status === "done").length;
  planEls.progress.textContent = `${doneCount}/${activeItems.length} tamamlandı`;
  if (plan?.goal && planEls.goalInput && !planEls.goalInput.value) {
    planEls.goalInput.value = plan.goal;
  }

  const icons = {
    pending: "<svg xmlns='http://www.w3.org/2000/svg' class='icon' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><circle cx='12' cy='12' r='8' stroke-dasharray='2 3.2'/></svg>",
    running: "<svg xmlns='http://www.w3.org/2000/svg' class='icon icon-spin' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><path d='M12 4a8 8 0 1 0 8 8'/></svg>",
    done: "<svg xmlns='http://www.w3.org/2000/svg' class='icon' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><circle cx='12' cy='12' r='8'/><path d='M8.5 12.2l2.5 2.5 4.5-5'/></svg>",
    skipped: "<svg xmlns='http://www.w3.org/2000/svg' class='icon' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round' aria-hidden='true'><circle cx='12' cy='12' r='8'/><path d='M8.5 12h7'/></svg>",
  };
  planEls.list.innerHTML = items
    .map((item, idx) => {
      const statusKey = item.status || "pending";
      const icon = `<span class="plan-status-icon status-${escapeHtml(statusKey)}">${icons[statusKey] || icons.pending}</span>`;
      const openBtn = item.threadId
        ? `<button class="btn btn-ghost btn-xs" type="button" data-plan-open="${escapeHtml(item.threadId)}">Alt Sohbete Git</button>`
        : "";
      const runLabel = item.status === "done" ? "Tekrar İncele" : "Alt Sohbette İncele";
      const runBtn =
        item.status !== "skipped"
          ? `<button class="btn btn-outline btn-xs" type="button" data-plan-run="${escapeHtml(item.id)}">${runLabel}</button>`
          : "";
      const skipLabel = item.status === "skipped" ? "Dahil Et" : "Atla";
      return `
        <div class="plan-item status-${escapeHtml(item.status || "pending")}">
          <div class="plan-item-info">
            <div class="plan-item-title">${icon} ${idx + 1}. ${escapeHtml(item.title)}</div>
            <div class="plan-item-focus">${escapeHtml(item.focus || "")}</div>
          </div>
          <div class="plan-item-actions">
            ${openBtn}
            ${runBtn}
            <button class="btn btn-ghost btn-xs" type="button" data-plan-skip="${escapeHtml(item.id)}">${skipLabel}</button>
          </div>
        </div>`;
    })
    .join("");
}

async function refreshInvestigationPlan() {
  try {
    const res = await api.getPlan();
    renderInvestigationPlan(res?.plan || null);
  } catch {
    // ignore
  }
}

async function runPlanModuleInSubChat(itemId) {
  if (!activePlan || state.isGenerating) return false;
  const item = (activePlan.items || []).find((i) => i.id === itemId);
  if (!item) return false;

  const idx = activePlan.items.indexOf(item) + 1;
  let threadId = item.threadId;

  try {
    if (threadId) {
      const switched = await api.setActiveThread({ threadId });
      if (switched?.ok && switched?.chatState) {
        applyThreadState(switched);
        await loadChatSnapshot(switched.chatState);
      } else {
        threadId = null;
      }
    }
    if (!threadId) {
      const created = await api.createThread({ title: `${idx}. ${item.title.slice(0, 28)}` });
      if (created?.ok && created?.activeThreadId) {
        threadId = created.activeThreadId;
        applyThreadState(created);
        await loadChatSnapshot(created.chatState);
      }
    }

    const updatedRunning = await api.updatePlanItem({
      itemId: item.id,
      patch: { status: "running", threadId },
    });
    renderInvestigationPlan(updatedRunning?.plan);

    await sendChatMessage(item.prompt);

    const updatedDone = await api.updatePlanItem({
      itemId: item.id,
      patch: { status: "done", threadId },
    });
    renderInvestigationPlan(updatedDone?.plan);
    return true;
  } catch (err) {
    appendLog(`[PLAN] Modül çalıştırılamadı (${item.title}): ${err?.message || String(err)}`);
    const reverted = await api.updatePlanItem({
      itemId: item.id,
      patch: { status: "pending", threadId },
    });
    renderInvestigationPlan(reverted?.plan);
    return false;
  }
}

planEls.btnGenerate?.addEventListener("click", async () => {
  const goal = planEls.goalInput?.value.trim() || "Uygulamanın tüm temel sistemlerini modül modül incele";
  planEls.btnGenerate.disabled = true;
  planEls.btnGenerate.textContent = "Oluşturuluyor…";
  try {
    const res = await api.generatePlan({ userGoal: goal });
    renderInvestigationPlan(res?.plan || null);
    if (planEls.drawer) planEls.drawer.open = true;
  } catch (err) {
    alert(`Plan oluşturulamadı: ${err?.message || String(err)}`);
  } finally {
    planEls.btnGenerate.disabled = false;
    planEls.btnGenerate.textContent = "Plan Oluştur";
  }
});

planEls.btnClear?.addEventListener("click", async () => {
  await api.clearPlan();
  if (planEls.goalInput) planEls.goalInput.value = "";
  renderInvestigationPlan(null);
});

planEls.btnRunNext?.addEventListener("click", async (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  const next = (activePlan?.items || []).find((i) => i.status === "pending");
  if (!next) {
    if (planEls.drawer) planEls.drawer.open = true;
    return;
  }
  await runPlanModuleInSubChat(next.id);
});

planEls.btnAutopilot?.addEventListener("click", async (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  if (planAutopilotRunning) return;
  const pending = (activePlan?.items || []).filter((i) => i.status === "pending");
  if (pending.length === 0) {
    if (planEls.drawer) planEls.drawer.open = true;
    return;
  }
  planAutopilotRunning = true;
  planAutopilotStopRequested = false;
  planEls.btnAutopilot.classList.add("hidden");
  planEls.btnStop?.classList.remove("hidden");
  try {
    for (const mod of pending) {
      if (planAutopilotStopRequested) break;
      const ok = await runPlanModuleInSubChat(mod.id);
      if (!ok || planAutopilotStopRequested) break;
    }
  } finally {
    planAutopilotRunning = false;
    planEls.btnAutopilot.classList.remove("hidden");
    planEls.btnStop?.classList.add("hidden");
  }
});

planEls.btnStop?.addEventListener("click", async (ev) => {
  ev.preventDefault();
  ev.stopPropagation();
  planAutopilotStopRequested = true;
  await api.abortChat();
});

planEls.list?.addEventListener("click", async (ev) => {
  const openBtn = ev.target.closest("[data-plan-open]");
  if (openBtn) {
    const res = await api.setActiveThread({ threadId: openBtn.dataset.planOpen });
    if (res?.ok && res?.chatState) {
      applyThreadState(res);
      await loadChatSnapshot(res.chatState);
    }
    return;
  }
  const runBtn = ev.target.closest("[data-plan-run]");
  if (runBtn) {
    await runPlanModuleInSubChat(runBtn.dataset.planRun);
    return;
  }
  const skipBtn = ev.target.closest("[data-plan-skip]");
  if (skipBtn) {
    const item = (activePlan?.items || []).find((i) => i.id === skipBtn.dataset.planSkip);
    if (!item) return;
    const nextStatus = item.status === "skipped" ? "pending" : "skipped";
    const res = await api.updatePlanItem({
      itemId: item.id,
      patch: { status: nextStatus, skipped: nextStatus === "skipped" },
    });
    renderInvestigationPlan(res?.plan);
  }
});

api.onEvent("session:updated", () => {
  refreshInvestigationPlan();
});

refreshInvestigationPlan();

// ===== Desktop Shell (Appearance, Inspector, Jobs, Modals) =====
(function initDesktopShell() {
  "use strict";
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => Array.from(r.querySelectorAll(s));
  const body = document.body;
  const root = document.documentElement;
  const VALID_THEMES = ["dark", "light", "warm"];
  const THEME_KEY = "rea-studio-theme";
  const SIDEBAR_KEY = "rea-studio-sidebar-transparent";
  const MODAL_IDS = ["settingsModal", "healthModal", "annotationModal", "rebuildModal", "appDialogModal"];
  const log = (...a) => { try { console.log("[shell]", ...a); } catch {} };
  const apiRef = () => (typeof api !== "undefined" ? api : window.reaStudio);

  /* ---------- Appearance ---------- */
  const storedTheme = localStorage.getItem(THEME_KEY);
  const storedSidebar = localStorage.getItem(SIDEBAR_KEY);
  let themeOverridden = VALID_THEMES.includes(storedTheme);
  let sidebarOverridden = storedSidebar !== null;
  let currentTheme = themeOverridden ? storedTheme : "dark";
  let currentTransparent = storedSidebar === "1";

  function applyTheme(theme, persist = false) {
    if (!VALID_THEMES.includes(theme)) theme = "dark";
    currentTheme = theme;
    root.dataset.theme = theme;
    $$(".theme-card[data-theme-choice]").forEach((c) =>
      c.classList.toggle("active", c.dataset.themeChoice === theme));
    try { apiRef()?.setTitlebarTheme?.(theme); } catch (e) { log(e); }
    if (persist) localStorage.setItem(THEME_KEY, theme);
  }
  function applyTransparentSidebar(on, persist = false) {
    currentTransparent = Boolean(on);
    body.classList.toggle("sidebar-transparent", currentTransparent);
    const chk = $("#chkTransparentSidebar");
    if (chk) chk.checked = currentTransparent;
    if (persist) localStorage.setItem(SIDEBAR_KEY, currentTransparent ? "1" : "0");
  }
  window.syncAppearanceFromSettings = (settings) => {
    if (!settings) return;
    if (!themeOverridden && VALID_THEMES.includes(settings.uiTheme)) applyTheme(settings.uiTheme);
    if (!sidebarOverridden && typeof settings.transparentSidebar === "boolean")
      applyTransparentSidebar(settings.transparentSidebar);
  };
  window.getAppearanceSettings = () => ({ uiTheme: currentTheme, transparentSidebar: currentTransparent });

  $$(".theme-card[data-theme-choice]").forEach((card) =>
    card.addEventListener("click", () => {
      themeOverridden = true;
      applyTheme(card.dataset.themeChoice, true);
    }));
  $("#chkTransparentSidebar")?.addEventListener("change", (e) => {
    sidebarOverridden = true;
    applyTransparentSidebar(e.target.checked, true);
  });

  /* ---------- Views, Left Panel & Inspector ---------- */
  const LEFT_KEY = "rea-studio-left-collapsed";
  const RIGHT_KEY = "rea-studio-right-collapsed";
  const HEADINGS = { workbench: "Özellik İnceleme", plan: "İnceleme Planı & Alt Sohbetler" };
  const toggleBtn = () => $("#btnToggleInspector");
  const leftToggleBtn = () => $("#btnToggleLeftPanel");
  const syncToggle = () => {
    const inspectorOpen = body.dataset.view === "workbench" && !body.classList.contains("inspector-collapsed");
    toggleBtn()?.classList.toggle("active", inspectorOpen || body.dataset.view === "knowledge");
    leftToggleBtn()?.classList.toggle("active", !body.classList.contains("left-panel-collapsed"));
  };
  function setLeftCollapsed(collapsed, persist = false) {
    body.classList.toggle("left-panel-collapsed", Boolean(collapsed));
    if (persist) localStorage.setItem(LEFT_KEY, collapsed ? "1" : "0");
    syncToggle();
  }
  function setInspectorCollapsed(collapsed, persist = false) {
    body.classList.toggle("inspector-collapsed", Boolean(collapsed));
    body.classList.toggle("right-drawer-open", !collapsed);
    if (persist) localStorage.setItem(RIGHT_KEY, collapsed ? "1" : "0");
    syncToggle();
  }

  function switchMainView(view) {
    if (["workbench", "plan", "knowledge"].includes(view)) $("#rebuildModal")?.classList.add("hidden");
    if (view === "rebuild") { $("#btnRebuildOpen")?.click(); return; }
    body.dataset.view = view;
    $$("[data-view-btn]").forEach((b) => b.classList.toggle("active", b.dataset.viewBtn === view));
    const heading = $("#centerPanelHeading");
    if (heading && HEADINGS[view]) heading.textContent = HEADINGS[view];
    if (view === "plan") {
      $("#planDrawer")?.classList.remove("hidden");
      $("#planDrawer")?.classList.add("open");
    }
    syncToggle();
  }
  function openInspectorPanel() {
    const v = body.dataset.view;
    if (v === "workbench") {
      setInspectorCollapsed(false, true);
    } else if (v === "plan") {
      switchMainView("knowledge");
    }
    syncToggle();
  }
  function closeRightDrawer() {
    const v = body.dataset.view;
    if (v === "workbench") setInspectorCollapsed(true, true);
    else if (v === "knowledge") switchMainView("workbench");
    syncToggle();
  }
  window.switchMainView = switchMainView;
  window.openInspectorPanel = openInspectorPanel;

  $$("[data-view-btn]").forEach((b) =>
    b.addEventListener("click", () => switchMainView(b.dataset.viewBtn)));
  $("#btnOpenPlanView")?.addEventListener("click", () => switchMainView("plan"));
  $("#btnCloseRightDrawer")?.addEventListener("click", closeRightDrawer);
  $("#llmPill")?.addEventListener("click", () => {
    $("#enginePopover")?.classList.add("hidden");
    $("#btnHealth")?.click();
  });
  leftToggleBtn()?.addEventListener("click", () => {
    setLeftCollapsed(!body.classList.contains("left-panel-collapsed"), true);
  });
  toggleBtn()?.addEventListener("click", () => {
    const v = body.dataset.view;
    if (v === "plan") return switchMainView("knowledge");
    if (v === "knowledge") return switchMainView("workbench");
    setInspectorCollapsed(!body.classList.contains("inspector-collapsed"), true);
  });

  /* ---------- Engine Popover ---------- */
  const engineBtn = $("#btnEnginePopover");
  const enginePop = $("#enginePopover");
  const closeEnginePop = () => {
    enginePop?.classList.add("hidden");
    engineBtn?.setAttribute("aria-expanded", "false");
  };
  engineBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    const willOpen = enginePop?.classList.contains("hidden");
    enginePop?.classList.toggle("hidden", !willOpen);
    engineBtn.setAttribute("aria-expanded", willOpen ? "true" : "false");
  });
  document.addEventListener("click", (e) => {
    if (!enginePop || enginePop.classList.contains("hidden")) return;
    if (!e.target.closest(".engine-status-wrap")) closeEnginePop();
  });
  $("#btnPopoverHealth")?.addEventListener("click", () => {
    closeEnginePop();
    $("#btnHealth")?.click();
  });

  /* ---------- Inspector Tab Descriptions ---------- */
  const TAB_HINTS = {
    extracted: "Decompile edilen veya sol panelden açtığın tüm kod parçaları.",
    basket: "Dışa aktaracağın veya Yeniden İnşa'da kullanacağın seçili kod paketi.",
    evidence: "Doğrulanmış web/ekran/kod kanıtları, sayısal iddialar ve çelişki takibi.",
    observations: "Tur veya ekran bazlı kendi sütunlarınla tuttuğun manuel gözlem tablosu.",
    questions: "Araştırma sırasında cevaplanacak açık sorular ve bağlı kanıtlar.",
  };
  function syncTabHint(tabName) {
    const el = $("#inspectorTabHint");
    if (el && TAB_HINTS[tabName]) el.textContent = TAB_HINTS[tabName];
  }
  $$("[data-code-tab]").forEach((btn) =>
    btn.addEventListener("click", () => syncTabHint(btn.dataset.codeTab)));
  syncTabHint("extracted");

  /* ---------- External Tools Auto-Detect & Update Check ---------- */
  const TOOL_INPUT_MAP = {
    adbPath: "#setAdbPath",
    ghidraInstallDir: "#setGhidraDir",
    javaHome: "#setJavaHome",
    jadxMcpJar: "#setJadxJar",
    tesseractPath: "#setTesseractPath",
  };
  function renderToolsStatus(tools, onlineChecked = false) {
    const box = $("#toolsStatusList");
    if (!box) return;
    box.classList.remove("hidden");
    box.innerHTML = (tools || []).map((t) => {
      let badgeCls = "missing";
      let badgeTxt = "Bulunamadı";
      if (t.found) {
        if (t.updateAvailable && t.latestVersion) {
          badgeCls = "warn";
          badgeTxt = `Yeni: v${t.latestVersion}`;
        } else if (onlineChecked && t.checkedOnline && t.latestVersion) {
          badgeCls = "ok";
          badgeTxt = "Güncel";
        } else {
          badgeCls = "ok";
          badgeTxt = t.installedVersion ? `v${t.installedVersion}` : "Bulundu";
        }
      }
      const verMeta = t.found
        ? `Yüklü: ${t.installedVersion ? `v${t.installedVersion}` : "tespit edildi"}${t.latestVersion ? ` · Son sürüm: v${t.latestVersion}` : ""}`
        : `Sistemde bulunamadı${t.latestVersion ? ` · Son sürüm: v${t.latestVersion}` : ""}`;
      const showDownload = !t.found || t.updateAvailable;
      const dlUrl = t.downloadUrl || t.releaseUrl || "";
      return `<div class="tool-card">
        <div class="tool-card-info">
          <div class="tool-card-name">${esc(t.name)}</div>
          <div class="tool-card-meta">${esc(verMeta)}</div>
        </div>
        <div class="tool-card-right">
          <span class="tool-badge ${badgeCls}">${esc(badgeTxt)}</span>
          ${showDownload && dlUrl ? `<button type="button" class="btn btn-outline btn-xs" data-tool-download="${esc(dlUrl)}">İndir</button>` : ""}
        </div>
      </div>`;
    }).join("");
  }
  function applyDetectedToolPaths(tools) {
    for (const t of tools || []) {
      const sel = TOOL_INPUT_MAP[t.settingKey];
      const input = sel ? $(sel) : null;
      if (input && t.found && t.path) input.value = t.path;
    }
  }
  $("#btnAutoDetectTools")?.addEventListener("click", async () => {
    const btn = $("#btnAutoDetectTools");
    if (btn) { btn.disabled = true; btn.textContent = "Aranıyor…"; }
    try {
      const res = await apiRef().detectTools();
      if (res?.ok) {
        applyDetectedToolPaths(res.tools);
        renderToolsStatus(res.tools, false);
      }
    } catch (e) { log("detectTools error", e); }
    finally { if (btn) { btn.disabled = false; btn.textContent = "Otomatik Algıla"; } }
  });
  $("#btnCheckToolUpdates")?.addEventListener("click", async () => {
    const btn = $("#btnCheckToolUpdates");
    if (btn) { btn.disabled = true; btn.textContent = "Denetleniyor…"; }
    try {
      const res = await apiRef().checkToolUpdates();
      if (res?.ok) {
        applyDetectedToolPaths(res.tools);
        renderToolsStatus(res.tools, true);
      }
    } catch (e) { log("checkToolUpdates error", e); }
    finally { if (btn) { btn.disabled = false; btn.textContent = "Güncellemeleri Denetle"; } }
  });
  $("#toolsStatusList")?.addEventListener("click", async (e) => {
    const dl = e.target.closest("[data-tool-download]");
    if (!dl) return;
    try { await apiRef().openExternalUrl(dl.dataset.toolDownload); } catch (err) { log(err); }
  });

  /* ---------- Engines & Jobs ---------- */
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  async function refreshJobsList() {
    const el = $("#jobsList");
    if (!el) return;
    try {
      const res = await apiRef().listJobs();
      const jobs = Array.isArray(res) ? res : res?.jobs || [];
      if (!jobs.length) {
        el.innerHTML = '<div class="empty-note">Aktif arka plan işi yok.</div>';
        return;
      }
      el.innerHTML = jobs.map((job) => {
        const active = job.status === "running" || job.status === "queued";
        const pct = Number.isFinite(job.progress) ? ` · %${Math.round(job.progress)}` : "";
        return `<div class="job-item"><span class="job-meta">${esc(job.label || job.id)}</span>` +
          `<span class="job-status ${esc(job.status)}">${esc(job.status)}${pct}</span>` +
          (active ? `<button type="button" class="btn btn-outline btn-xs" data-cancel-job="${esc(job.id)}">İptal</button>` : "") +
          `</div>`;
      }).join("");
    } catch (e) {
      el.innerHTML = '<div class="empty-note">Aktif arka plan işi yok.</div>';
      log(e);
    }
  }
  $("#jobsList")?.addEventListener("click", async (e) => {
    const btn = e.target.closest("[data-cancel-job]");
    if (!btn) return;
    btn.disabled = true;
    try { await apiRef().cancelJob(btn.dataset.cancelJob); } catch (err) { log(err); }
    refreshJobsList();
  });
  $("#btnRefreshJobs")?.addEventListener("click", refreshJobsList);
  try { apiRef()?.onEvent?.("job:event", refreshJobsList); } catch (e) { log(e); }

  ["#btnStopEngines", "#btnSettingsStopLlm"].forEach((sel) => {
    const btn = $(sel);
    btn?.addEventListener("click", async () => {
      btn.disabled = true;
      try { log("stopLlm", await apiRef().stopLlm()); }
      catch (e) { log("stopLlm error", e); }
      finally { btn.disabled = false; }
    });
  });

  /* ---------- Modals, tabs, shortcuts ---------- */
  const modals = () => MODAL_IDS.map((id) => document.getElementById(id)).filter(Boolean);
  const isOpen = (m) => !m.classList.contains("hidden");
  function closeAllModals() { modals().forEach((m) => m.classList.add("hidden")); }
  function closeModal(m) {
    if (m.id === "appDialogModal") $("#btnAppDialogCancel")?.click();
    else m.classList.add("hidden");
  }
  $$(".modal-backdrop").forEach((bd) =>
    bd.addEventListener("click", (e) => { if (e.target === bd) closeModal(bd); }));
  $("#btnCancelSettings")?.addEventListener("click", () => $("#settingsModal")?.classList.add("hidden"));

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (enginePop && !enginePop.classList.contains("hidden")) {
        e.preventDefault();
        closeEnginePop();
        return;
      }
      const open = modals().filter(isOpen);
      if (open.length) {
        const top = open.find((m) => m.id === "appDialogModal") || open[open.length - 1];
        e.preventDefault();
        closeModal(top);
      }
      return;
    }
    if (!e.ctrlKey || e.altKey || e.metaKey) return;
    const map = { 1: "workbench", 2: "plan", 3: "knowledge", 4: "rebuild" };
    if (map[e.key]) { e.preventDefault(); switchMainView(map[e.key]); }
    else if (e.key === ",") { e.preventDefault(); $("#btnSettings")?.click(); }
    else if (e.key.toLowerCase() === "b") { e.preventDefault(); setLeftCollapsed(!body.classList.contains("left-panel-collapsed"), true); }
  });

  function selectSettingsTab(name) {
    $$("[data-settings-tab]").forEach((t) => t.classList.toggle("active", t.dataset.settingsTab === name));
    $$("[data-settings-pane]").forEach((p) => {
      const on = p.dataset.settingsPane === name;
      p.classList.toggle("active", on);
      p.classList.toggle("hidden", !on);
    });
    if (name === "system") refreshJobsList();
  }
  $$("[data-settings-tab]").forEach((t) =>
    t.addEventListener("click", () => selectSettingsTab(t.dataset.settingsTab)));

  [["#btnSettingsOpenHealth", "#btnHealth"],
   ["#btnSettingsToggleLogs", "#btnLogsToggle"],
   ["#btnSettingsRestartEngines", "#btnStartEngines"]].forEach(([from, to]) =>
    $(from)?.addEventListener("click", () => {
      $("#settingsModal")?.classList.add("hidden");
      $(to)?.click();
    }));

  /* ---------- App dialogs ---------- */
  let dialogDone = null;
  function showDialog({ title, message, withInput, value, confirmText }) {
    return new Promise((resolve) => {
      const modal = $("#appDialogModal"), input = $("#appDialogInput");
      if (!modal) return resolve(withInput ? null : false);
      dialogDone?.(withInput ? null : false);
      $("#appDialogTitle").textContent = title || "";
      $("#appDialogMessage").textContent = message || "";
      const confirmBtn = $("#btnAppDialogConfirm");
      if (confirmBtn && confirmText) confirmBtn.textContent = confirmText;
      if (input) {
        input.classList.toggle("hidden", !withInput);
        input.value = withInput ? value ?? "" : "";
      }
      modal.classList.remove("hidden");
      (withInput ? input : confirmBtn)?.focus();
      if (withInput) input?.select();
      const finish = (ok) => {
        modal.classList.add("hidden");
        cleanup();
        dialogDone = null;
        resolve(withInput ? (ok ? input.value : null) : ok);
      };
      const onConfirm = () => finish(true);
      const onCancel = () => finish(false);
      const onKey = (e) => {
        if (e.key === "Enter" && !e.shiftKey && e.target?.tagName !== "TEXTAREA") {
          e.preventDefault(); finish(true);
        }
      };
      function cleanup() {
        $("#btnAppDialogConfirm")?.removeEventListener("click", onConfirm);
        $("#btnAppDialogCancel")?.removeEventListener("click", onCancel);
        $("#btnCloseAppDialog")?.removeEventListener("click", onCancel);
        modal.removeEventListener("keydown", onKey);
      }
      $("#btnAppDialogConfirm")?.addEventListener("click", onConfirm);
      $("#btnAppDialogCancel")?.addEventListener("click", onCancel);
      $("#btnCloseAppDialog")?.addEventListener("click", onCancel);
      modal.addEventListener("keydown", onKey);
      dialogDone = finish;
    });
  }
  window.appDialogConfirm = (titleOrMsg, msgOrOpts) => {
    if (typeof msgOrOpts === "string") {
      return showDialog({ title: titleOrMsg || "Onay", message: msgOrOpts });
    }
    const opts = msgOrOpts || {};
    return showDialog({ title: opts.title || "Onay", message: titleOrMsg, confirmText: opts.confirmText });
  };
  window.appDialogPrompt = function (titleOrMsg, msgOrDefault = "", defaultValue = "") {
    if (arguments.length >= 3 || (typeof msgOrDefault === "string" && msgOrDefault.endsWith(":"))) {
      return showDialog({ title: titleOrMsg || "Giriş", message: msgOrDefault, withInput: true, value: defaultValue });
    }
    return showDialog({ title: "Giriş", message: titleOrMsg, withInput: true, value: msgOrDefault });
  };

  /* ---------- Delegated clicks & observers ---------- */
  $("#explorerList")?.addEventListener("click", (e) => {
    if (e.target.closest(".explorer-item")) openInspectorPanel();
  });
  $("#planItemsList")?.addEventListener("click", (e) => {
    if (e.target.closest("[data-plan-open], [data-plan-run]")) switchMainView("workbench");
  });

  const observe = (sel, fn) => {
    const el = $(sel);
    if (!el) return;
    new MutationObserver(fn).observe(el, { childList: true, characterData: true, subtree: true });
    fn();
  };
  observe("#planProgressText", () => {
    const text = ($("#planProgressText")?.textContent || "").trim();
    const empty = !text || /^plan yok$/i.test(text);
    const mini = $("#planMiniText");
    if (mini) mini.textContent = text;
    $("#planMiniBar")?.classList.toggle("hidden", empty);
    const badge = $("#railPlanBadge");
    if (badge) {
      badge.textContent = empty ? "" : text;
      badge.classList.toggle("hidden", empty);
    }
  });
  observe("#activeTargetName", () => {
    const txt = ($("#activeTargetName")?.textContent || "").trim();
    const empty = !txt || /hedef seçilmedi/i.test(txt);
    const crumb = $("#topbarTargetCrumb");
    if (crumb) {
      crumb.textContent = empty ? "" : txt;
      crumb.classList.toggle("hidden", empty);
    }
  });
  const syncKnowledge = () => {
    const n = ["#extractedCount", "#basketCount", "#evidenceCount"]
      .reduce((s, id) => s + (parseInt($(id)?.textContent, 10) || 0), 0);
    const badge = $("#railKnowledgeBadge");
    if (!badge) return;
    badge.textContent = n > 0 ? String(n) : "";
    badge.classList.toggle("hidden", n <= 0);
  };
  ["#extractedCount", "#basketCount", "#evidenceCount"].forEach((s) => observe(s, syncKnowledge));

  /* ---------- Init ---------- */
  applyTheme(currentTheme);
  applyTransparentSidebar(currentTransparent);
  setLeftCollapsed(localStorage.getItem(LEFT_KEY) === "1", false);
  setInspectorCollapsed(localStorage.getItem(RIGHT_KEY) === "1", false);
  switchMainView("workbench");
})();
