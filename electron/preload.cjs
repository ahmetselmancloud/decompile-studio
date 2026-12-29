const { contextBridge, ipcRenderer, webUtils } = require("electron");

contextBridge.exposeInMainWorld("reaStudio", {
  // Settings & System
  getInitState: () => ipcRenderer.invoke("app:get-init-state"),
  healthCheck: () => ipcRenderer.invoke("app:health-check"),
  saveSettings: (partial) => ipcRenderer.invoke("app:save-settings", partial),
  setAnalysisMode: (mode) => ipcRenderer.invoke("app:set-analysis-mode", mode),
  setTitlebarTheme: (theme) => ipcRenderer.invoke("app:set-titlebar-theme", theme),
  listRemoteModels: (draftSettings) => ipcRenderer.invoke("models:list-remote", draftSettings),
  detectStrata: (draftSettings) => ipcRenderer.invoke("strata:detect", draftSettings),
  startEngines: () => ipcRenderer.invoke("app:start-engines"),
  cacheStats: () => ipcRenderer.invoke("cache:stats"),
  clearCache: () => ipcRenderer.invoke("cache:clear"),
  stopLlm: () => ipcRenderer.invoke("app:stop-llm"),
  detectTools: () => ipcRenderer.invoke("tools:detect"),
  checkToolUpdates: () => ipcRenderer.invoke("tools:check-updates"),
  openExternalUrl: (url) => ipcRenderer.invoke("shell:open-external", url),

  // File / Folder Pickers
  pickEngineFile: (kind) => ipcRenderer.invoke("dialog:pick-engine-file", kind),
  pickFile: () => ipcRenderer.invoke("dialog:pick-file"),
  pickFolder: () => ipcRenderer.invoke("dialog:pick-folder"),

  // PC Targets
  pathForFile: (file) => webUtils.getPathForFile(file),
  listRecentTargets: () => ipcRenderer.invoke("target:list-recent"),
  listRunningApps: () => ipcRenderer.invoke("target:list-running-apps"),
  openLocalTarget: (targetPath) => ipcRenderer.invoke("target:open-local", targetPath),
  runDeepGhidra: () => ipcRenderer.invoke("target:run-ghidra"),
  queryTargetItems: (payload) => ipcRenderer.invoke("target:query-items", payload),

  // Adres bazlı görünümler
  workbench: (method, args) => ipcRenderer.invoke("workbench:call", { method, args }),
  exportNotes: (format) => ipcRenderer.invoke("workbench:export-notes", { format }),
  importNotes: () => ipcRenderer.invoke("workbench:import-notes"),
  getPrivacy: () => ipcRenderer.invoke("privacy:get"),
  setLocalOnly: (value) => ipcRenderer.invoke("privacy:set-local-only", value),

  // Rebuild (Study -> Spec -> Build)
  generateRebuildSpec: (payload) => ipcRenderer.invoke("rebuild:generate-spec", payload),
  startRebuild: (payload) => ipcRenderer.invoke("rebuild:start", payload),
  abortRebuild: () => ipcRenderer.invoke("rebuild:abort"),

  // Investigation Plan (Module Sub-Chats)
  getPlan: () => ipcRenderer.invoke("plan:get"),
  generatePlan: (payload) => ipcRenderer.invoke("plan:generate", payload),
  updatePlanItem: (payload) => ipcRenderer.invoke("plan:update-item", payload),
  clearPlan: () => ipcRenderer.invoke("plan:clear"),

  // Phone (ADB) Targets
  listAdbDevices: () => ipcRenderer.invoke("adb:list-devices"),
  listAdbPackages: (serial, scope) => ipcRenderer.invoke("adb:list-packages", { serial, scope }),
  getForegroundApp: (serial) => ipcRenderer.invoke("adb:foreground-app", { serial }),
  pullAndOpenAdbPackage: (serial, packageName, forceFresh) =>
    ipcRenderer.invoke("adb:pull-and-open", { serial, packageName, forceFresh }),

  // Direct Code Inspection (click item in sidebar)
  inspectDirectItem: (payload) => ipcRenderer.invoke("target:inspect-direct", payload),

  // Chat & Agent
  sendChat: (payload) => ipcRenderer.invoke("agent:send-chat", payload),
  abortChat: () => ipcRenderer.invoke("agent:abort-chat"),
  clearChat: () => ipcRenderer.invoke("chat:clear"),
  listThreads: () => ipcRenderer.invoke("thread:list"),
  createThread: (payload) => ipcRenderer.invoke("thread:create", payload),
  setActiveThread: (payload) => ipcRenderer.invoke("thread:set-active", payload),
  renameThread: (payload) => ipcRenderer.invoke("thread:rename", payload),
  closeThread: (payload) => ipcRenderer.invoke("thread:close", payload),

  // Evidence Ledger / Claims
  readWebSource: (payload) => ipcRenderer.invoke("web:read", payload),
  listEvidence: (payload) => ipcRenderer.invoke("evidence:list", payload),
  addEvidence: (payload) => ipcRenderer.invoke("evidence:add", payload),
  addClaim: (payload) => ipcRenderer.invoke("claim:add", payload),
  linkClaimEvidence: (payload) => ipcRenderer.invoke("claim:link", payload),
  setClaimStatus: (payload) => ipcRenderer.invoke("claim:status", payload),
  // Phase 2 — capture & OCR
  adbScreenshot: (payload) => ipcRenderer.invoke("adb:screenshot", payload),
  ocrEvidence: (payload) => ipcRenderer.invoke("evidence:ocr", payload),
  ocrApprove: (payload) => ipcRenderer.invoke("evidence:ocr-approve", payload),
  saveAnnotation: (payload) => ipcRenderer.invoke("evidence:annotate", payload),

  // Phase 3 — deep analysis
  analyzeFunction: (payload) => ipcRenderer.invoke("rea:analyze-function", payload),
  getXrefs: (payload) => ipcRenderer.invoke("rea:xrefs", payload),
  getUiFlow: (payload) => ipcRenderer.invoke("analysis:flow", payload),
  extractConsts: (payload) => ipcRenderer.invoke("analysis:consts", payload),
  extractConfig: (payload) => ipcRenderer.invoke("analysis:config", payload),
  extractEndpoints: () => ipcRenderer.invoke("analysis:endpoints"),
  compareVersions: (payload) => ipcRenderer.invoke("analysis:compare-versions", payload),

  // Observation Ledger
  getObservations: () => ipcRenderer.invoke("observation:get"),
  setObservationSchema: (payload) => ipcRenderer.invoke("observation:schema:set", payload),
  addObservation: (payload) => ipcRenderer.invoke("observation:add", payload),
  deleteObservation: (payload) => ipcRenderer.invoke("observation:delete", payload),
  exportObservations: (payload) => ipcRenderer.invoke("observation:export", payload),

  // Question List
  listQuestions: () => ipcRenderer.invoke("question:list"),
  seedQuestions: () => ipcRenderer.invoke("question:seed"),
  addQuestion: (payload) => ipcRenderer.invoke("question:add", payload),
  setQuestionStatus: (payload) => ipcRenderer.invoke("question:status", payload),
  deleteQuestion: (payload) => ipcRenderer.invoke("question:delete", payload),

  // Background jobs
  listJobs: () => ipcRenderer.invoke("job:list"),
  cancelJob: (id) => ipcRenderer.invoke("job:cancel", { id }),

  // Claim export
  exportClaims: (payload) => ipcRenderer.invoke("claim:export", payload || {}),
  markConflicts: (payload) => ipcRenderer.invoke("claim:mark-conflicts", payload),

  // Code Basket / Export
  getCodeArtifact: (itemId) => ipcRenderer.invoke("code:get-artifact", itemId),
  toggleBasket: (itemId) => ipcRenderer.invoke("code:toggle-basket", itemId),
  deleteCodeArtifact: (payload) => ipcRenderer.invoke("code:delete-artifact", payload),
  addSnippetToBasket: (snippet) => ipcRenderer.invoke("code:add-snippet", snippet),
  exportCodeBundle: (featureTitle) => ipcRenderer.invoke("code:export-bundle", featureTitle),
  highlightCode: (code, language) => ipcRenderer.invoke("code:highlight", { code, language }),
  openPathInExplorer: (targetPath) => ipcRenderer.invoke("shell:open-path", targetPath),

  // Events
  onEvent: (channel, cb) => {
    const allowed = new Set([
      "llm:status",
      "rea:status",
      "log:line",
      "target:progress",
      "target:coverage",
      "annotations:changed",
      "agent:event",
      "code:updated",
      "session:updated",
      "job:event",
      "evidence:updated",
      "model:identity",
      "rebuild:log",
    ]);
    if (!allowed.has(channel)) return () => {};
    const handler = (_event, data) => cb(data);
    ipcRenderer.on(channel, handler);
    return () => ipcRenderer.removeListener(channel, handler);
  },
});
