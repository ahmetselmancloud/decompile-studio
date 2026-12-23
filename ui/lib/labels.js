import { locale } from "./i18n.js";

export const EVIDENCE_KIND_LABELS = {
  code: "Kod",
  web: "Web",
  screenshot: "Ekran",
  observation: "Gözlem",
  manual: "Manuel",
};

export const CLAIM_STATUS_LABELS = {
  verified: "Doğrulandı",
  unverified: "Doğrulanamadı",
  conflict: "Çelişki",
};

export function formatEvidenceDate(value) {
  if (!value) return "tarih yok";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString(locale());
}
