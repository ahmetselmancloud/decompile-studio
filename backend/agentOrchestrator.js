import path from "node:path";
import { compactMessagesForPrompt } from "./agent/context.js";
import { runFeatureTask } from "./agent/featureTask.js";
import { runResearchTurn, runChatTurn } from "./agent/loop.js";
import { modelTemperature, callModelStream, loopStart } from "./agent/model.js";
import { pagedManagedTypes, pagedManagedStrings, pagedFlutterCollection, ensureAndroidIl2CppSo, decompileRvas } from "./agent/session.js";
import { guardCloudCall, isCloudSettings } from "./agent/router.js";
import { runGates, finalizeAnswer, reviewAnswer, regenerator, applyClaimAudit } from "./agent/verify.js";
import { InvestigationMemory } from "./investigationMemory.js";
import { getToolsForTarget, executeTool } from "./tools/registry.js";
import { readJsBundle } from "./tools/web.js";
import { WORKSPACE_DIR } from "../config/defaults.js";

export { getToolsForTarget, loopStart };

/** Ayarlar'daki inceleme derinliği: "normal" kurucudaki varsayılanlardır. */
const DEPTH_LIMITS = {
  quick: { maxSteps: 3, maxToolCallsTotal: 5, maxSearchCallsPerTurn: 3, maxPlanNudges: 0, maxWallMs: 60_000, researchSteps: 2, researchToolCalls: 4 },
  deep: { maxSteps: 14, maxToolCallsTotal: 30, maxSearchCallsPerTurn: 14, maxSearchOnlySteps: 6, maxPlanNudges: 4, minToolCalls: 5, maxWallMs: 480_000, researchSteps: 8, researchToolCalls: 20 },
};

/** Araç, istem, döngü ve doğrulama parçaları backend/tools ve backend/agent altındadır; bu sınıf ortak durumu tutar. */
export class AgentOrchestrator {
  constructor({ llamaManager, reaClient, targetSession, codeStore, limits = {}, decompileImpl = null, approveTool = null, cloudPolicy = () => ({}) }) {
    /** `{ localOnly, projectId, audit }`: etkin projenin bulut kuralı ve istek kaydı. */
    this.cloudPolicy = cloudPolicy;
    this.approveTool = approveTool;
    this.llama = llamaManager;
    this.rea = reaClient;
    this.targetSession = targetSession;
    this.codeStore = codeStore;
    // Testlerde Ghidra olmadan hattı doğrulamak için enjekte edilebilir.
    this.decompileImpl = decompileImpl;
    this.limitOverrides = limits;
    this.limits = {
      maxSteps: 6,
      maxToolCallsPerStep: 4,
      maxToolCallsTotal: 12,
      maxConsecutiveDuplicates: 3,
      maxConsecutiveFailuresPerTool: 2,
      maxSearchOnlySteps: 3,
      maxSearchCallsPerTurn: 6,
      maxWallMs: 180_000,
      maxPlanNudges: 1,
      minToolCalls: 0,
      researchSteps: 4,
      researchToolCalls: 8,
      ...limits,
    };
    this.memory = new InvestigationMemory(path.join(WORKSPACE_DIR, "investigation"));
    this.managedTypesCache = null;
    this.managedStringsCache = null;
    this.flutterPackagesCache = null;
    this.flutterTokensCache = null;
    this.apkStringsCache = null;
  }

  _limitsFor(settings) {
    return { ...this.limits, ...DEPTH_LIMITS[settings?.researchDepth], ...this.limitOverrides };
  }

  resetCaches() {
    this.managedTypesCache = null;
    this.managedStringsCache = null;
    this.flutterPackagesCache = null;
    this.flutterTokensCache = null;
    this.apkStringsCache = null;
  }

  _pagedManagedTypes(...args) {
    return pagedManagedTypes(this, ...args);
  }

  _pagedManagedStrings(...args) {
    return pagedManagedStrings(this, ...args);
  }

  _pagedFlutterCollection(...args) {
    return pagedFlutterCollection(this, ...args);
  }

  _ensureAndroidIl2CppSo(...args) {
    return ensureAndroidIl2CppSo(this, ...args);
  }

  _decompileRvas(...args) {
    return decompileRvas(this, ...args);
  }

  _readJsBundle(...args) {
    return readJsBundle(this, ...args);
  }

  isLocalOnly() {
    return this.cloudPolicy().localOnly === true;
  }

  /** Buluta giden her model isteğini kayda geçirir; proje yalnızca yerelse fırlatır. */
  guardCloud({ settings = {}, baseUrl = "", modelId = "", messages = [], task }) {
    const cli = settings.engineMode === "cli";
    guardCloudCall({
      ...this.cloudPolicy(),
      isCloud: isCloudSettings(settings, baseUrl),
      task,
      provider: cli ? settings.cliProvider : settings.externalProviderPreset,
      model: cli ? settings.cliModel : modelId,
      endpoint: cli ? "" : baseUrl,
      chars: messages.reduce((n, m) => n + String(m.content || "").length, 0),
    });
  }

  executeTool(...args) {
    return executeTool(this, ...args);
  }

  _compactMessagesForPrompt(...args) {
    return compactMessagesForPrompt(this, ...args);
  }

  _modelTemperature(...args) {
    return modelTemperature(this, ...args);
  }

  _callModelStream(...args) {
    return callModelStream(this, ...args);
  }

  _runGates(...args) {
    return runGates(this, ...args);
  }

  _finalizeAnswer(...args) {
    return finalizeAnswer(this, ...args);
  }

  _reviewAnswer(...args) {
    return reviewAnswer(this, ...args);
  }

  _regenerator(...args) {
    return regenerator(this, ...args);
  }

  _applyClaimAudit(...args) {
    return applyClaimAudit(this, ...args);
  }

  runResearchTurn(...args) {
    return runResearchTurn(this, ...args);
  }

  runChatTurn(...args) {
    return runChatTurn(this, ...args);
  }

  runFeatureTask(...args) {
    return runFeatureTask(this, ...args);
  }
}
