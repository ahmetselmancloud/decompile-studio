// backend/specIr.js
// Decompile Studio v2.0 Wave 2A: Machine-Readable Spec IR, SPEC.md renderer, obligation mapper.
import fs from "node:fs";
import path from "node:path";
import { isEvidenceAllowedInCleanRoom } from "./rebuildEngine.js";

export const SPEC_IR_SCHEMA_VERSION = 1;
export const LEGAL_SEPARATION_NOTICE =
  "Teknik Clean Room ayrımı denetlenebilir süreç güvencesi sağlar; hukuki görüş yerine geçmez.";

const MODES = ["clean-room", "deep"];
const NO_EVIDENCE = "Kanıt bağlantısı eksik";
const FILTERED_EVIDENCE = "Bağlı kanıtlar Clean Room filtresinde elendi";
const NO_BEHAVIOR = "Henüz doğrulanmış davranış kanıtı eklenmedi";
const REJECTED = new Set(["rejected", "refuted", "disproven", "invalid"]);
const VERIFIED = new Set(["verified", "confirmed", "linked", "accepted"]);

const ADDRESS_MARKER = /0x[0-9a-f]{6,}/i;
const TAINT_MARKERS = [
  ["__cdecl", /__cdecl/i],
  ["FUN_", /FUN_/],
  ["sub_XXXX", /sub_[0-9a-f]{4,}/i],
  ["bellek adresi (0x...)", ADDRESS_MARKER],
  ["yerel sürücü yolu", /[A-Za-z]:\\/],
];

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const asArray = (v) => (Array.isArray(v) ? v : []);
const filled = (v) => typeof v === "string" && v.trim().length > 0;

function toText(value) {
  if (value === undefined || value === null) return "";
  return (typeof value === "object" ? JSON.stringify(value) : String(value)).trim();
}

function toList(value) {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]).map(toText).filter(Boolean);
}

const firstText = (...values) => values.map(toText).find(Boolean) ?? "";

function evidenceIdsOf(item) {
  const raw = item.evidenceIds ?? item.evidence_ids ?? item.evidenceId ?? item.evidence_id;
  return [...new Set(toList(raw))];
}

function toSpec(item, index, fallbackCategory) {
  const id = `SPEC-${String(index).padStart(3, "0")}`;
  const evidenceIds = evidenceIdsOf(item);
  const title = firstText(item.title, item.summary, item.statement, item.claim, item.text, item.description, `Davranış ${id}`);
  const spec = {
    id,
    sourceId: toText(item.id) || null,
    title: title.length > 120 ? `${title.slice(0, 117)}...` : title,
    category: firstText(item.category, fallbackCategory),
    observableBehavior: firstText(item.behavior, item.observableBehavior, item.description, item.statement, item.claim, item.text, item.summary, title),
    inputs: toList(item.inputs),
    preconditions: toList(item.preconditions),
    postconditions: toList(item.postconditions),
    errorCodes: toList(item.errorCodes ?? item.error_codes),
    tolerance: isObject(item.tolerance) ? item.tolerance : (toText(item.tolerance) || null),
    evidenceIds,
    openQuestion: evidenceIds.length === 0 || item.openQuestion === true,
  };
  if (spec.openQuestion) {
    spec.openQuestionReason = evidenceIds.length === 0 ? NO_EVIDENCE : firstText(item.openQuestionReason, spec.title);
  }
  return spec;
}

export function mapObligationsToSpecs(obligations = [], startIndex = 1) {
  return asArray(obligations)
    .filter(isObject)
    .map((item, offset) => toSpec(item, startIndex + offset, "obligation"));
}

function isUsableClaim(claim) {
  if (!isObject(claim)) return false;
  const status = toText(claim.status).toLowerCase();
  if (REJECTED.has(status)) return false;
  return claim.verified === true || VERIFIED.has(status) || evidenceIdsOf(claim).length > 0;
}

function restrictEvidence(spec, allowedIds) {
  const kept = spec.evidenceIds.filter((id) => allowedIds.has(id));
  if (kept.length === spec.evidenceIds.length) return spec;
  // Kanıtlardan biri bile Clean Room filtresinde elendiyse (karışık kod+web dahil) metin temizlenir.
  return {
    ...spec,
    evidenceIds: kept,
    openQuestion: true,
    openQuestionReason: FILTERED_EVIDENCE,
    title: `${spec.id}: Siyah-kutu gözlemle doğrulanacak davranış`,
    observableBehavior:
      "Bu maddenin bağlı kanıtları Clean Room filtresinde elendiği için içerik kaldırıldı; davranış siyah-kutu gözlemle yeniden tanımlanmalıdır.",
    inputs: [],
    preconditions: [],
    postconditions: [],
    errorCodes: [],
  };
}

export function buildSpecIr({
  projectName = "Project",
  analysisMode = "clean-room",
  targetStack = "electron",
  userGoal = "",
  evidenceList = [],
  observations = [],
  claims = [],
  obligations = [],
  generatedAt = new Date().toISOString(),
} = {}) {
  const obligationItems = asArray(obligations).filter(isObject);
  const claimItems = asArray(claims).filter(isObject);
  let specs = mapObligationsToSpecs(obligationItems);

  const append = (items, category) => {
    for (const item of items) specs.push(toSpec(item, specs.length + 1, category));
  };
  append(claimItems.filter(isUsableClaim), "claim");

  if (obligationItems.length === 0 && claimItems.length === 0) {
    const normalized = asArray(observations)
      .map((o) => (typeof o === "string" ? { text: o } : o))
      .filter((o) => isObject(o) && !REJECTED.has(toText(o.status).toLowerCase()));
    append(normalized, "observation");
  }

  const evidence = asArray(evidenceList);
  if (analysisMode === "clean-room" && evidence.length > 0) {
    const allowedIds = new Set(
      evidence
        .filter((e) => isObject(e) && isEvidenceAllowedInCleanRoom(e))
        .map((e) => toText(e.id ?? e.evidenceId ?? e.evidence_id))
        .filter(Boolean),
    );
    specs = specs.map((spec) => restrictEvidence(spec, allowedIds));
  }

  if (specs.length === 0) {
    specs.push({ ...toSpec({ title: NO_BEHAVIOR }, 1, "placeholder"), openQuestionReason: NO_BEHAVIOR });
  }

  const openQuestions = specs
    .filter((spec) => spec.openQuestion)
    .map((spec, i) => ({
      id: `OQ-${String(i + 1).padStart(3, "0")}`,
      specId: spec.id,
      question: spec.openQuestionReason || spec.title,
      blocking: true,
    }));

  return {
    schemaVersion: SPEC_IR_SCHEMA_VERSION,
    projectName,
    analysisMode,
    targetStack,
    userGoal,
    generatedAt,
    specs,
    openQuestions,
    legalNotice: LEGAL_SEPARATION_NOTICE,
  };
}

function findTaint(spec) {
  const fields = ["title", "observableBehavior", "category", "inputs", "preconditions", "postconditions", "errorCodes", "tolerance", "openQuestionReason"];
  const found = [];
  for (const field of fields) {
    const text = [spec[field]].flat().map(toText).join("\n");
    for (const [label, pattern] of TAINT_MARKERS) {
      if (field === "errorCodes" && pattern === ADDRESS_MARKER) continue;
      if (pattern.test(text)) found.push(`${field} alanında ${label}`);
    }
  }
  return found;
}

export function validateSpecIr(ir) {
  const errors = [];
  const stats = { total: 0, evidenceBacked: 0, openQuestions: 0, unlinked: 0 };
  if (!isObject(ir)) return { ok: false, errors: ["Spec IR bir nesne olmalı"], stats };

  if (ir.schemaVersion !== SPEC_IR_SCHEMA_VERSION) errors.push(`schemaVersion ${SPEC_IR_SCHEMA_VERSION} olmalı`);
  if (!filled(ir.projectName)) errors.push("projectName boş olamaz");
  if (!MODES.includes(ir.analysisMode)) errors.push(`Geçersiz analysisMode: ${toText(ir.analysisMode)}`);
  if (!Array.isArray(ir.specs)) errors.push("specs bir dizi olmalı");

  const seen = new Set();
  const specs = asArray(ir.specs);
  stats.total = specs.length;

  specs.forEach((spec, i) => {
    if (!isObject(spec)) {
      errors.push(`specs[${i}] bir nesne olmalı`);
      stats.unlinked += 1;
      return;
    }
    const label = filled(spec.id) ? spec.id : `specs[${i}]`;
    if (typeof spec.id !== "string" || !/^SPEC-\d{3,}$/.test(spec.id)) errors.push(`${label}: geçersiz id`);
    else if (seen.has(spec.id)) errors.push(`${label}: yinelenen id`);
    seen.add(spec.id);
    if (!filled(spec.title)) errors.push(`${label}: title boş`);
    if (!filled(spec.observableBehavior)) errors.push(`${label}: observableBehavior boş`);

    const linked = Array.isArray(spec.evidenceIds) && spec.evidenceIds.length > 0;
    if (linked) stats.evidenceBacked += 1;
    if (spec.openQuestion === true) stats.openQuestions += 1;
    if (!linked && spec.openQuestion !== true) {
      stats.unlinked += 1;
      errors.push(`${label}: kanıt bağlantısı veya openQuestion zorunlu`);
    }
    if (ir.analysisMode === "clean-room") {
      for (const taint of findTaint(spec)) errors.push(`${label}: Clean Room ihlali, ${taint}`);
    }
  });

  return { ok: errors.length === 0, errors, stats };
}

const inline = (v) => toText(v).replace(/\s*[\r\n]+\s*/g, " ").replace(/</g, "&lt;");
const cell = (v) => inline(v).replace(/\|/g, "\\|") || "-";
const bullets = (items) => (asArray(items).length ? items.map((item) => `- ${inline(item)}`) : ["- Belirtilmedi"]);

export function renderSpecMarkdown(ir) {
  const specs = asArray(ir?.specs);
  const lines = [
    `# ${inline(ir?.projectName)} - SPEC`,
    "",
    `- **Stack:** ${inline(ir?.targetStack)}`,
    `- **Mode:** ${inline(ir?.analysisMode)}`,
    `- **Schema version:** ${inline(ir?.schemaVersion)}`,
    `- **Üretim zamanı:** ${inline(ir?.generatedAt)}`,
    "",
    `> ${inline(ir?.legalNotice || LEGAL_SEPARATION_NOTICE)}`,
    "",
    "## Özet",
    "",
    "| SPEC ID | Başlık | Kategori | Kanıtlar | Durum |",
    "| --- | --- | --- | --- | --- |",
  ];

  for (const s of specs) {
    const status = s.openQuestion ? "Açık soru" : "Kanıtlı";
    lines.push(`| ${cell(s.id)} | ${cell(s.title)} | ${cell(s.category)} | ${cell(asArray(s.evidenceIds).join(", "))} | ${status} |`);
  }

  for (const s of specs) {
    lines.push(
      "", `## ${inline(s.id)}: ${inline(s.title)}`,
      "", "### Inputs", "", ...bullets(s.inputs),
      "", "### Gözlenebilir Davranış", "", inline(s.observableBehavior),
      "", "### Ön/Son Koşullar", "", "**Ön koşullar**", "", ...bullets(s.preconditions),
      "", "**Son koşullar**", "", ...bullets(s.postconditions),
      "", "### Hata Kodları", "", ...bullets(s.errorCodes),
      "", "### Tolerans", "", inline(s.tolerance) || "Belirtilmedi",
    );
  }

  const questions = asArray(ir?.openQuestions);
  if (questions.length) {
    lines.push("", "## Open Questions", "");
    for (const q of questions) {
      lines.push(`- **${inline(q.id)}** (${inline(q.specId)}${q.blocking ? ", engelleyici" : ""}): ${inline(q.question)}`);
    }
  }

  return `${lines.join("\n")}\n`;
}

export function writeSpecBundle(outputDir, ir) {
  const validation = validateSpecIr(ir);
  if (!validation.ok) {
    throw new Error(`Geçersiz Spec IR:\n${validation.errors.join("\n")}`);
  }
  fs.mkdirSync(outputDir, { recursive: true });
  const irPath = path.join(outputDir, "spec-ir.json");
  const specPath = path.join(outputDir, "SPEC.md");
  fs.writeFileSync(irPath, `${JSON.stringify(ir, null, 2)}\n`, "utf8");
  fs.writeFileSync(specPath, renderSpecMarkdown(ir), "utf8");
  return { specPath, irPath, validation };
}
