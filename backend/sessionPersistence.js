// Decompile Studio — oturum kalıcılığı.
//
// `CodeEvidenceStore` bellekte çalışmaya devam eder; bu sınıf onu `ProjectStore`
// üzerinden SQLite'a bağlar. Hedef açıldığında proje oluşturur/yükler, sepeti,
// sohbeti ve aktivite zaman çizelgesini yeniden açar.

import { locale, tr } from "../ui/lib/i18n.js";
import fs from "node:fs";
import path from "node:path";
import { EXPORTS_DIR } from "../config/defaults.js";
import { ProjectStore, DEFAULT_QUESTION_TEMPLATES } from "./projectStore.js";
import { buildRagContext } from "./rag.js";

const DEFAULT_PROJECT_NAME = "Genel Çalışma";

function cleanText(value) {
  return typeof value === "string" ? value : String(value ?? "");
}

function targetName(target) {
  if (!target) return DEFAULT_PROJECT_NAME;
  return (
    target.displayName ||
    target.packageName ||
    (target.path ? String(target.path).split(/[\\/]/).pop() : "") ||
    DEFAULT_PROJECT_NAME
  );
}

function targetSlug(target) {
  if (!target) return null;
  // Paket adı sürümden bağımsızdır; aynı oyunun yeni sürümü aynı projeye düşer.
  return target.packageName || targetName(target);
}

function activityStatus(value) {
  return ["running", "ok", "warn", "fail"].includes(value) ? value : "ok";
}

export class StudioSession {
  constructor({ store = null, codeStore = null, dbPath = null } = {}) {
    this.store = store || new ProjectStore(dbPath ? { dbPath } : undefined);
    this.codeStore = codeStore;
    this.activeProject = null;
    this.activeThreadId = null;
  }

  close() {
    this.store.close();
  }

  // ------------------------------------------------------------------ project

  useProject(project) {
    this.activeProject = project || null;
    // Proje değişince geçmiş aktif sekmesi sorulur.
    this.activeThreadId = null;
    this.hydrateCodeStore();
    return this.activeProject;
  }

  activateTarget(target) {
    if (!target) return this.activeProject;
    const name = cleanText(targetName(target)).trim() || DEFAULT_PROJECT_NAME;
    const project = this.store.upsertProject({
      name,
      slug: targetSlug(target),
      targetKind: target.kind || null,
      packageName: target.packageName || null,
      targetPath: target.path || null,
    });
    return this.useProject(project);
  }

  restoreLastProject() {
    const projects = this.store.listProjects();
    if (projects.length === 0) return null;
    return this.useProject(projects[0]);
  }

  ensureProject() {
    if (this.activeProject) return this.activeProject;
    const last = this.store.listProjects()[0];
    if (last) return this.useProject(last);
    const created = this.store.createProject({ name: DEFAULT_PROJECT_NAME });
    return this.useProject(created);
  }

  // --------------------------------------------------------- chat threads

  _activeThreadKey() {
    return this.activeProject ? `active_thread:${this.activeProject.id}` : null;
  }

  _ensureActiveThread() {
    if (!this.activeProject) return null;
    const key = this._activeThreadKey();
    const saved = key ? this.store.getAppState(key) : null;
    const savedThread = saved ? this.store.getThread(saved) : null;
    if (savedThread && savedThread.projectId === this.activeProject.id) {
      this.activeThreadId = savedThread.id;
      return savedThread.id;
    }
    const id = this.store.defaultThreadId(this.activeProject.id);
    this.activeThreadId = id;
    if (key) this.store.setAppState(key, id);
    return id;
  }

  threadState() {
    if (!this.activeProject) return { threads: [], activeThreadId: null };
    const activeThreadId = this._ensureActiveThread();
    return {
      threads: this.store.listThreads(this.activeProject.id),
      activeThreadId,
    };
  }

  setActiveThread(threadId) {
    if (!this.activeProject) throw new Error("Proje seçili değil.");
    const thread = this.store.getThread(threadId);
    if (!thread || thread.projectId !== this.activeProject.id) {
      throw new Error("Sekme bulunamadı.");
    }
    this.activeThreadId = thread.id;
    this.store.setAppState(this._activeThreadKey(), thread.id);
    return this.threadState();
  }

  createChatThread(title = "") {
    const project = this.ensureProject();
    const thread = this.store.createThread(project.id, String(title || "").trim() || "Yeni Sohbet");
    this.activeThreadId = thread.id;
    this.store.setAppState(this._activeThreadKey(), thread.id);
    return this.threadState();
  }

  renameChatThread(threadId, title) {
    this.store.renameThread(threadId, title);
    return this.threadState();
  }

  closeChatThread(threadId) {
    const project = this.ensureProject();
    const thread = this.store.getThread(threadId);
    if (!thread || thread.projectId !== project.id) {
      throw new Error("Sekme bulunamadı.");
    }
    this.store.deleteThread(threadId);
    if (this.activeThreadId === threadId) {
      this.activeThreadId = null;
      this._ensureActiveThread();
    }
    return this.threadState();
  }

  // -------------------------------------------------------------- code basket

  hydrateCodeStore() {
    if (!this.codeStore || !this.activeProject) return;
    const artifacts = this.store.listCodeArtifacts(this.activeProject.id);
    const items = artifacts.map((artifact) => {
      const meta = { ...(artifact.meta || {}) };
      delete meta.basket;
      return {
        id: artifact.id,
        key: meta.key || `${artifact.source}::${artifact.title}`,
        title: artifact.title,
        source: artifact.source,
        language: artifact.language,
        code: artifact.code,
        meta,
        updatedAt: meta.updatedAt || artifact.createdAt,
      };
    });
    const basketIds = artifacts.filter((artifact) => artifact.meta?.basket).map((artifact) => artifact.id);
    this.codeStore.hydrate({ items, basketIds });
  }

  syncCodeState(codeState) {
    if (!this.activeProject || !codeState) return;
    const projectId = this.activeProject.id;
    const basket = new Set(codeState.basketIds || []);
    for (const item of codeState.items || []) {
      if (!item?.id || !item?.title) continue;
      this.store.addCodeArtifact({
        id: item.id,
        projectId,
        title: item.title,
        language: item.language || "",
        source: item.source || "",
        code: item.code || "",
        meta: {
          ...(item.meta || {}),
          key: item.key || `${item.source}::${item.title}`,
          basket: basket.has(item.id),
          updatedAt: item.updatedAt || new Date().toISOString(),
        },
      });
    }
  }

  // ------------------------------------------------------------- evidence ledger

  addEvidence({ kind = "manual", title, source = "", content = "", capturedAt = null, meta = {} }) {
    const project = this.ensureProject();
    if (!project) throw new Error("Proje oluşturulamadı.");
    return this.store.addEvidence({
      projectId: project.id,
      kind,
      title,
      source,
      content,
      capturedAt,
      meta: { ...(meta || {}), enteredBy: meta?.enteredBy || "user" },
    });
  }

  searchEvidence(query, { limit = 100 } = {}) {
    if (!this.activeProject) return [];
    const term = cleanText(query).trim();
    if (!term) return this.store.listEvidence(this.activeProject.id, { limit });
    return this.store.searchEvidence(this.activeProject.id, term, { limit });
  }

  addClaim({ statement, value = null, unit = null, status = "unverified", evidenceIds = [] }) {
    const project = this.ensureProject();
    if (!project) throw new Error("Proje oluşturulamadı.");
    return this.store.addClaim({
      projectId: project.id,
      statement,
      value,
      unit,
      status,
      evidenceIds,
    });
  }

  linkClaimEvidence({ claimId, evidenceIds = [] }) {
    const unique = [...new Set((Array.isArray(evidenceIds) ? evidenceIds : []).filter(Boolean))];
    for (const evidenceId of unique) {
      this.store.linkClaimEvidence(claimId, evidenceId);
    }
    return this.store.getClaim(claimId);
  }

  setClaimStatus(claimId, status) {
    return this.store.setClaimStatus(claimId, status);
  }

  evidenceSnapshot({ query = "" } = {}) {
    if (!this.activeProject) return { evidence: [], claims: [], conflicts: [] };
    return {
      evidence: this.searchEvidence(query, { limit: 200 }),
      claims: this.store.listClaims(this.activeProject.id, { limit: 200 }),
      conflicts: this.store.findClaimConflicts(this.activeProject.id),
    };
  }

  markClaimConflicts(claimIds = []) {
    const project = this.ensureProject();
    if (!project) throw new Error("Proje oluşturulamadı.");
    return this.store.markClaimConflicts(project.id, claimIds);
  }

  // OCR çıktısını onaylar/reddeder. Onaysız OCR denetim corpus'una girmez;
  // onaylanan OCR kanıt sayılır. `correctedText` ile transkript düzeltilir ve
  // düzeltme geçmişi meta'da saklanır.
  approveOcrEvidence(id, { approved = true, correctedText = null } = {}) {
    const evidence = this.store.getEvidence(id);
    if (!evidence) throw new Error(`Kanıt bulunamadı: ${id}`);
    if (evidence.meta?.origin !== "ocr") {
      throw new Error("Yalnızca OCR kayıtları onaylanabilir.");
    }
    const meta = { ...(evidence.meta || {}) };
    const history = Array.isArray(meta.history) ? meta.history.slice(-20) : [];
    history.push({
      action: approved ? "approve" : "reject",
      at: new Date().toISOString(),
      ...(correctedText != null ? { corrected: true } : {}),
    });
    meta.history = history;
    meta.approved = Boolean(approved);
    const nextContent = correctedText != null ? String(correctedText) : evidence.content;
    return this.store.updateEvidence(id, { content: nextContent, meta });
  }

  // Yerel RAG: FTS5/BM25 ile seçilen kırıkları bütçe içinde döndürür.
  ragContext(query, { budgetChars = 8000 } = {}) {
    if (!this.activeProject) return buildRagContext({ query, entries: [], budgetChars });
    const projectId = this.activeProject.id;
    const evidence = this.store.searchEvidence(projectId, query, { limit: 20 });
    const code = this.store.searchCodeArtifacts(projectId, query, { limit: 10 });
    const observations = this.store
      .listObservations(projectId, { limit: 200 })
      .map((obs) => ({
        id: obs.id,
        kind: "observation",
        title: `Gözlem #${obs.rowIndex}`,
        source: "gözlem defteri",
        content: Object.values(obs.values).join(" "),
      }));
    const entries = [
      ...evidence.map((ev) => ({ ...ev, content: ev.content })),
      ...code.map((artifact) => ({
        id: artifact.id,
        kind: "code",
        title: artifact.title,
        source: artifact.source,
        content: artifact.code,
      })),
      ...observations,
    ];
    return buildRagContext({ query, entries, budgetChars });
  }

  // Denetçiye verilecek kalıcı kanıtlar. Kod artifact'leri bu turun araç
  // çıktılarından ayrıca eklenir; eski kod yeni iddiayı yanlışlıkla doğrulamasın.
  // Gözlem defteri satırları da denetime girer.
  auditCorpus() {
    if (!this.activeProject) return [];
    // Onaylanmamış OCR çıktısı denetim corpus'una girmez; onaysız OCR iddia
    // doğrulanamaz.
    const evidence = this.store
      .listEvidence(this.activeProject.id, { limit: 200 })
      .filter((ev) => !(ev.meta?.origin === "ocr" && ev.meta?.approved !== true))
      .map((ev) => ({
        id: ev.id,
        title: ev.title,
        kind: ev.kind,
        source: ev.source,
        content: ev.content,
      }));
    const observations = this.store.listObservations(this.activeProject.id, { limit: 200 }).map((obs) => ({
      id: obs.id,
      title: `Gözlem #${obs.rowIndex}`,
      kind: "observation",
      source: "gözlem defteri",
      content: Object.values(obs.values).join(" | "),
    }));
    return [...evidence, ...observations];
  }

  // ------------------------------------------------------- observation ledger

  setObservationSchema(columns) {
    const project = this.ensureProject();
    if (!project) throw new Error("Proje oluşturulamadı.");
    return this.store.setObservationSchema(project.id, columns);
  }

  addObservation({ values = {}, evidenceId = null }) {
    const project = this.ensureProject();
    if (!project) throw new Error("Proje oluşturulamadı.");
    return this.store.addObservation({ projectId: project.id, values, evidenceId });
  }

  updateObservation(id, patch) {
    return this.store.updateObservation(id, patch || {});
  }

  deleteObservation(id) {
    return this.store.deleteObservation(id);
  }

  observationSnapshot() {
    if (!this.activeProject) return { schema: [], rows: [] };
    const { columns } = this.store.getObservationSchema(this.activeProject.id);
    return {
      schema: columns,
      rows: this.store.listObservations(this.activeProject.id, { limit: 500 }),
    };
  }

  // ----------------------------------------------------------- question list

  seedQuestionTemplate() {
    const project = this.ensureProject();
    if (!project) throw new Error("Proje oluşturulamadı.");
    return this.store.seedQuestionTemplate(project.id);
  }

  addQuestion(text) {
    const project = this.ensureProject();
    if (!project) throw new Error("Proje oluşturulamadı.");
    return this.store.addQuestion({ projectId: project.id, text });
  }

  setQuestionStatus(id, status, { claimId = undefined } = {}) {
    return this.store.setQuestionStatus(id, status, { claimId });
  }

  deleteQuestion(id) {
    return this.store.deleteQuestion(id);
  }

  questionSnapshot() {
    if (!this.activeProject) return { questions: [], defaults: DEFAULT_QUESTION_TEMPLATES.length };
    return {
      questions: this.store.listQuestions(this.activeProject.id),
      defaults: DEFAULT_QUESTION_TEMPLATES.length,
    };
  }

  exportObservations({ format = "csv", exportsDir = EXPORTS_DIR } = {}) {
    const project = this.ensureProject();
    const safeFormat = ["csv", "markdown", "json"].includes(format) ? format : "csv";
    const text = this.store.serializeObservations(project.id, { format: safeFormat });
    const rows = this.store.listObservations(project.id, { limit: 2000 }).length;
    fs.mkdirSync(exportsDir, { recursive: true });
    const safeName = String(project.slug || "proje").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const extension = safeFormat === "markdown" ? "md" : safeFormat;
    const outPath = path.join(exportsDir, `${safeName}_gozlemler_${stamp}.${extension}`);
    fs.writeFileSync(outPath, text, "utf8");
    return { path: outPath, count: rows, format: safeFormat };
  }

  // Varsayılan davranış: yalnızca doğrulanmış iddialar dışa aktarılır;
  // "doğrulanamadı" satırları kaynak dosyaya sızmaz. `onlyVerified: false`
  // ile tüm iddialar (kanıtlarıyla birlikte) dışa aktarılabilir.
  exportClaims({ format = "markdown", onlyVerified = true, exportsDir = EXPORTS_DIR } = {}) {
    const project = this.ensureProject();
    const claims = this.store.listClaims(project.id, { limit: 1000 });
    const verified = claims.filter((claim) => claim.status === "verified");
    const rows = onlyVerified ? verified : claims;
    if (rows.length === 0) {
      throw new Error(
        onlyVerified
          ? "Dışa aktarılacak doğrulanmış iddia yok. “Doğrulanamadı” durumundaki iddialar dışa aktarılmaz."
          : "Dışa aktarılacak iddia yok.",
      );
    }

    const safeFormat = ["markdown", "csv", "json"].includes(format) ? format : "markdown";
    const sourcesFor = (claim) =>
      (claim.evidenceIds || [])
        .map((id) => this.store.getEvidence(id))
        .filter(Boolean)
        .map((ev) => ({
          title: ev.title,
          source: ev.source || "",
          kind: ev.kind,
          capturedAt: ev.capturedAt,
        }));
    const cell = (text) => String(text ?? "—").replaceAll("|", "\\|").replaceAll("\n", " ");
    const valueText = (claim) =>
      claim.value ? `${claim.value}${claim.unit ? ` ${claim.unit}` : ""}` : "";

    let text;
    if (safeFormat === "json") {
      text = JSON.stringify(
        {
          project: { name: project.name, slug: project.slug },
          generatedAt: new Date().toISOString(),
          onlyVerified,
          count: rows.length,
          claims: rows.map((claim) => ({
            statement: claim.statement,
            value: claim.value,
            unit: claim.unit,
            status: claim.status,
            evidence: sourcesFor(claim),
          })),
        },
        null,
        2,
      );
    } else if (safeFormat === "csv") {
      const escapeCsv = (value) => {
        const str = String(value ?? "");
        return /[",\n\r]/.test(str) ? `"${str.replaceAll('"', '""')}"` : str;
      };
      const lines = [["İddia", "Değer", "Birim", "Durum", "Kanıt"].map(escapeCsv).join(",")];
      for (const claim of rows) {
        const sources = sourcesFor(claim)
          .map((ev) => `${ev.title}${ev.source ? ` — ${ev.source}` : ""}`)
          .join(" · ");
        lines.push(
          [claim.statement, valueText(claim), claim.unit || "", claim.status, sources].map(escapeCsv).join(","),
        );
      }
      text = lines.join("\n");
    } else {
      const lines = [
        `# ${project.name} — ${tr(onlyVerified ? "Doğrulanmış İddialar" : "İddialar")}`,
        `${tr("Tarih")}: ${new Date().toLocaleString(locale())}`,
        `${tr(`Dışa aktarılan: ${rows.length} / ${claims.length} iddia`)}${onlyVerified ? tr(" (yalnızca doğrulanmışlar)") : ""}`,
        "",
        tr("| İddia | Değer | Birim | Durum | Kanıt |"),
        "|---|---|---|---|---|",
      ];
      for (const claim of rows) {
        const sources = sourcesFor(claim)
          .map((ev) => `${ev.title}${ev.source ? ` — ${ev.source}` : ""}`)
          .join(" · ");
        lines.push(
          `| ${cell(claim.statement)} | ${cell(claim.value)} | ${cell(claim.unit)} | ${cell(claim.status)} | ${cell(sources)} |`,
        );
      }
      lines.push("");
      text = lines.join("\n");
    }

    fs.mkdirSync(exportsDir, { recursive: true });
    const safeName = String(project.slug || "proje").replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 60);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const extension = safeFormat === "markdown" ? "md" : safeFormat;
    const outPath = path.join(exportsDir, `${safeName}_iddialar_${stamp}.${extension}`);
    fs.writeFileSync(outPath, text, "utf8");
    return {
      path: outPath,
      count: rows.length,
      skipped: claims.length - rows.length,
      format: safeFormat,
      onlyVerified,
    };
  }

  // --------------------------------------------------------------- chat/activity

  recordChatMessage(role, content) {
    const body = cleanText(content);
    if (!body.trim()) return null;
    const project = this.ensureProject();
    if (!project) return null;
    const threadId = this._ensureActiveThread();
    return this.store.addChatMessage({ projectId: project.id, role, content: body, threadId });
  }

  // Çıkarılan koddan tekil kaldırır: SQLite + bellek senkron; sepet kaydı da düşer.
  deleteCodeArtifact(id) {
    const project = this.ensureProject();
    const artifactId = String(id || "").trim();
    if (!artifactId) throw new Error("Artifact kimliği gerekli.");
    const existing = this.store.getCodeArtifact(artifactId);
    if (!existing) return { ok: true, removed: false };
    if (project && existing.projectId !== project.id) {
      throw new Error("Bu kod başka bir projeye ait; kaldırılamaz.");
    }
    this.store.deleteCodeArtifact(artifactId);
    this.codeStore?.removeArtifact(artifactId);
    return { ok: true, removed: true };
  }

  clearChat() {
    if (!this.activeProject) return { chatMessages: 0, activityEvents: 0 };
    const threadId = this._ensureActiveThread();
    const chatMessages = this.store.clearChatMessages(this.activeProject.id, threadId);
    const activityEvents = this.store.clearActivityEvents(this.activeProject.id, threadId);
    return { chatMessages, activityEvents };
  }

  // Agent akışındaki olayları zaman çizelgesine yazar. Bilinmeyen olaylar atlanır.
  recordAgentEvent(type, data = {}) {
    let label = "";
    let detail = "";
    let status = "ok";
    let durationMs = null;

    if (type === "task_start") {
      label = "Görev Modu başladı";
      detail = cleanText(data.title);
      status = "running";
    } else if (type === "research_start") {
      label = "Araştırma Modu başladı";
      detail = "Hedef yok; kanıt defteri üzerinden çalışılıyor.";
      status = "running";
    } else if (type === "task_step") {
      label = cleanText(data.label) || "Adım";
      detail = cleanText(data.detail);
      status = activityStatus(data.status);
      durationMs = data.durationMs ?? null;
    } else if (type === "task_end") {
      label = "Görev Modu tamamlandı";
      detail = `${Number(data.stepCount || 0)} adım · ${Number(data.codeCount || 0)} kod`;
      status = data.status === "fail" ? "fail" : data.status === "fallback" ? "warn" : "ok";
      durationMs = data.elapsedMs ?? null;
    } else if (type === "task_failed") {
      label = "Kanıt kapısı: kod çıkarılamadı";
      detail = (Array.isArray(data.blockers) ? data.blockers.slice(-2).join(" · ") : "") || cleanText(data.reason);
      status = "fail";
    } else if (type === "tool_start" || type === "tool_result") {
      const name = cleanText(data.name) || "araç";
      label = `Araç: ${name}`;
      if (type === "tool_start") {
        detail = JSON.stringify(data.args || {});
        status = "running";
      } else {
        detail = data.ok ? cleanText(data.preview) : `Hata: ${cleanText(data.preview)}`;
        status = data.ok ? "ok" : "fail";
      }
    } else if (type === "code_artifact") {
      label = "Kod Sepetim'e eklendi";
      detail = cleanText(data.title);
      status = "ok";
    } else if (type === "anti_tamper") {
      label = "Obfuscation / anti-tamper";
      detail = cleanText(data.message || data.detail).slice(0, 400);
      status = "warn";
    } else if (type === "claim_audit") {
      const summary = data.summary || {};
      label = "Kanıt denetimi";
      detail = `${Number(summary.verified || 0)}/${Number(summary.total || 0)} doğrulandı · ${Number(
        summary.unverified || 0,
      )} doğrulanamadı`;
      status = Number(summary.unverified || 0) > 0 ? "warn" : "ok";
    } else if (type === "job_start" || type === "job_done" || type === "job_failed" || type === "job_canceled") {
      const name = cleanText(data.label) || cleanText(data.type) || "iş";
      if (type === "job_start") {
        label = `Arka plan: ${name}`;
        detail = cleanText(data.type);
        status = "running";
      } else if (type === "job_done") {
        label = `Arka plan tamamlandı: ${name}`;
        detail = `%${Math.round(Number(data.progress || 100))} tamamlandı`;
        status = "ok";
        durationMs = data.durationMs ?? null;
      } else if (type === "job_failed") {
        label = `Arka plan başarısız: ${name}`;
        detail = cleanText(data.error) || "bilinmeyen hata";
        status = "fail";
        durationMs = data.durationMs ?? null;
      } else {
        label = `Arka plan iptal edildi: ${name}`;
        detail = "Kullanıcı tarafından iptal edildi";
        status = "warn";
        durationMs = data.durationMs ?? null;
      }
    } else {
      return null;
    }

    const project = this.ensureProject();
    if (!project) return null;
    const threadId = this._ensureActiveThread();
    return this.store.addActivityEvent({
      projectId: project.id,
      threadId,
      type,
      label,
      detail,
      status,
      durationMs,
    });
  }

  chatSnapshot() {
    if (!this.activeProject) {
      return { messages: [], activity: [], threads: [], activeThreadId: null };
    }
    const threadId = this._ensureActiveThread();
    return {
      messages: this.store
        .listChatMessages(this.activeProject.id, { threadId })
        .map(({ role, content, createdAt }) => ({ role, content, createdAt })),
      activity: this.store
        .listActivityEvents(this.activeProject.id, { threadId, limit: 500 })
        .reverse(),
      threads: this.store.listThreads(this.activeProject.id),
      activeThreadId: threadId,
    };
  }

  snapshot() {
    return {
      project: this.activeProject,
      codeState: this.codeStore ? this.codeStore.getState() : null,
      chatState: this.chatSnapshot(),
      evidenceState: this.evidenceSnapshot(),
      observationState: this.observationSnapshot(),
      questionState: this.questionSnapshot(),
    };
  }
}
