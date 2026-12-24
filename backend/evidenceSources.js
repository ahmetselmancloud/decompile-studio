// Decompile Studio — kanıt kaynak adaptörleri.
//
// Web/OCR/manuel/işaretleme/gözlem kaynakları aynı sözleşmeye normalize edilir:
// { kind, title, source, content, capturedAt, meta }. Her adaptör aynı alanları
// üretir; kanıt defteri ayrım yapmaz. Sözleşme testlerle kilitlenir.

export const EVIDENCE_SOURCE_KINDS = Object.freeze(["web", "ocr", "manual", "annotation", "observation"]);

function clean(value, fallback = "") {
  const text = String(value ?? "").trim();
  return text || fallback;
}

function stamp(value) {
  const parsed = Date.parse(value || "");
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : new Date().toISOString();
}

function required(value, field) {
  const text = clean(value);
  if (!text) throw new Error(`${field} zorunlu.`);
  return text;
}

export function adaptWebSource(source) {
  if (!source || typeof source !== "object") throw new Error("Web kaynağı nesnesi gerekli.");
  const finalUrl = clean(source.finalUrl || source.url);
  const title = clean(source.title, finalUrl);
  return {
    kind: "web",
    title,
    source: finalUrl,
    content: clean(source.text).slice(0, 60_000),
    capturedAt: stamp(source.retrievedAt),
    meta: {
      origin: "web",
      url: source.url || finalUrl,
      finalUrl,
      domain: source.domain || "",
      canonicalUrl: source.canonicalUrl || finalUrl,
      date: source.date || null,
      hash: source.hash || "",
      bytes: Number.isFinite(Number(source.bytes)) ? Number(source.bytes) : null,
      snapshotPath: source.snapshotPath || "",
    },
  };
}

export function adaptOcrResult({ text = "", language = "tur+eng", avgConfidence = 0, numbers = [], sourceImage = "", sourceTitle = "", sourceEvidenceId = "", capturedAt = null } = {}) {
  const body = clean(text);
  if (!body) throw new Error("OCR metni boş.");
  return {
    kind: "observation",
    title: `${sourceTitle ? `OCR: ${sourceTitle}` : "OCR çıktısı"}`,
    source: sourceImage ? `OCR (${language}) — ${sourceImage}` : `OCR (${language})`,
    content: body,
    capturedAt: stamp(capturedAt || undefined),
    meta: {
      origin: "ocr",
      approved: false,
      avgConfidence: Number.isFinite(Number(avgConfidence)) ? Number(avgConfidence) : 0,
      numbers: Array.isArray(numbers) ? numbers.map(String) : [],
      filePath: sourceImage,
      sourceEvidenceId: clean(sourceEvidenceId),
      history: [{ action: "ocr", at: new Date().toISOString() }],
    },
  };
}

export function adaptManualNote({ title, content, source = "manuel", kind = "manual", capturedAt = null } = {}) {
  return {
    kind: clean(kind, "manual"),
    title: required(title, "title"),
    source: clean(source, "manuel"),
    content: clean(content),
    capturedAt: stamp(capturedAt || undefined),
    meta: { origin: "manual" },
  };
}

export function adaptAnnotation({ sourceTitle = "", sourceEvidenceId = "", note = "", filePath = "", bytes = 0, hash = "", capturedAt = null } = {}) {
  return {
    kind: "screenshot",
    title: `İşaretli: ${clean(sourceTitle, "ekran")}`,
    source: `İşaretleme — ${clean(sourceTitle, "ekran")}`,
    content: clean(note),
    capturedAt: stamp(capturedAt || undefined),
    meta: {
      origin: "annotation",
      sourceEvidenceId: clean(sourceEvidenceId),
      note: clean(note),
      filePath: clean(filePath),
      bytes: Number.isFinite(Number(bytes)) ? Number(bytes) : 0,
      hash: clean(hash),
      annotatedAt: stamp(capturedAt || undefined),
    },
  };
}

export function adaptObservationRow({ rowIndex, values = {}, evidenceId = null, capturedAt = null } = {}) {
  const entries = Object.entries(values);
  if (entries.length === 0) throw new Error("Gözlem satırı boş.");
  return {
    kind: "observation",
    title: `Gözlem #${Number(rowIndex) || 0}`,
    source: "gözlem defteri",
    content: entries.map(([key, value]) => `${key}: ${value}`).join(" | "),
    capturedAt: stamp(capturedAt || undefined),
    meta: { origin: "observation", rowIndex: Number(rowIndex) || 0, values, evidenceId: clean(evidenceId) },
  };
}

export const EVIDENCE_SOURCE_ADAPTERS = Object.freeze({
  web: adaptWebSource,
  ocr: adaptOcrResult,
  manual: adaptManualNote,
  annotation: adaptAnnotation,
  observation: adaptObservationRow,
});

// Sözleşmeyi doğrular; adaptör çıktısı bu kontrolden geçmeden deftere girmez.
export function validateEvidencePayload(payload) {
  if (!payload || typeof payload !== "object") throw new Error("Adaptör çıktısı nesne olmalı.");
  if (!["web", "screenshot", "observation", "manual", "code"].includes(payload.kind)) {
    throw new Error(`Geçersiz kanıt türü: ${payload.kind}`);
  }
  if (!clean(payload.title)) throw new Error("Başlık zorunlu.");
  return payload;
}
