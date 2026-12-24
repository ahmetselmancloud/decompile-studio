// Decompile Studio — yapılandırılmış çıktı doğrulaması.
//
// Modelin ürettiği iddia JSON'u katı biçimde doğrulanır; bilinmeyen alan,
// eksik statement veya geçersiz durum reddedilir. Uydurma alan desteği YOK.

export const CLAIM_STATUSES = Object.freeze(["verified", "unverified", "conflict"]);
const CLAIM_STATUS_SET = new Set(CLAIM_STATUSES);
const CLAIM_FIELDS = Object.freeze(new Set(["statement", "value", "unit", "status", "evidenceIds", "evidence_ids"]));

function cleanText(value, field) {
  if (typeof value !== "string") throw new Error(`${field} metin olmalı.`);
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`${field} boş olamaz.`);
  return trimmed.slice(0, 500);
}

function cleanOptionalText(value, field) {
  if (value == null) return null;
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error(`${field} metin veya sayı olmalı.`);
  }
  return String(value).trim().slice(0, 120) || null;
}

// Model çıktısı JSON nesnesi (veya JSON metni) olarak gelir.
export function validateClaimPayload(input) {
  let payload = input;
  if (typeof input === "string") {
    try {
      payload = JSON.parse(input);
    } catch {
      throw new Error("İddia çıktısı geçerli JSON değil.");
    }
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("İddia çıktısı bir nesne olmalı.");
  }
  for (const key of Object.keys(payload)) {
    if (!CLAIM_FIELDS.has(key)) {
      throw new Error(`Bilinmeyen alan reddedildi: ${key}`);
    }
  }
  const statement = cleanText(payload.statement, "statement");
  const value = cleanOptionalText(payload.value, "value");
  const unit = cleanOptionalText(payload.unit, "unit");
  const status = payload.status == null ? "unverified" : String(payload.status);
  if (!CLAIM_STATUS_SET.has(status)) {
    throw new Error(`Geçersiz durum: ${status} (verified|unverified|conflict)`);
  }
  const rawIds = payload.evidenceIds ?? payload.evidence_ids ?? [];
  if (!Array.isArray(rawIds)) throw new Error("evidenceIds dizi olmalı.");
  const evidenceIds = [...new Set(rawIds.map((id) => String(id ?? "").trim()).filter(Boolean))];
  // Kanıtsız "verified" kabul edilmez; katı davranış.
  const finalStatus = evidenceIds.length === 0 && status === "verified" ? "unverified" : status;
  return { statement, value, unit, status: finalStatus, evidenceIds };
}
