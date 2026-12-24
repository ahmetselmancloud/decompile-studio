// Decompile Studio — çoklu model profili.
//
// Aynı yerel model farklı sıcaklıklarla iki role hizmet verir: hızlı,
// deterministik çıkarıcı ve akıcı açıklayıcı. Farklı model dosyası için
// harici OpenAI uyumlu sunucu kullanılabilir; ayarlar bu nesne üzerinden kalıcıdır.

export const DEFAULT_PROFILES = Object.freeze({
  extractor: Object.freeze({
    name: "Hızlı Çıkarıcı",
    modelPath: "",
    contextSize: 24576,
    temperature: 0.0,
  }),
  explainer: Object.freeze({
    name: "Açıklayıcı",
    modelPath: "",
    contextSize: 24576,
    temperature: 0.7,
  }),
});

function cleanText(value, fallback) {
  const text = String(value ?? "").trim();
  return text || fallback;
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

function clampFloat(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, num));
}

function cleanPath(value, fallback) {
  const text = String(value ?? "").trim();
  return text || fallback;
}

export function resolveModelProfiles(settings = {}) {
  const raw = settings?.profiles && typeof settings.profiles === "object" ? settings.profiles : {};
  const fallbackModel = cleanPath(settings?.modelPath, "");
  const fallbackContext = clampInt(settings?.contextSize, 2048, 262144, 24576);
  const resolved = {};
  for (const role of ["extractor", "explainer"]) {
    const base = DEFAULT_PROFILES[role];
    const given = raw[role] && typeof raw[role] === "object" ? raw[role] : {};
    resolved[role] = {
      name: cleanText(given.name, base.name),
      modelPath: cleanPath(given.modelPath, fallbackModel),
      contextSize: clampInt(given.contextSize, 2048, 262144, fallbackContext),
      temperature: clampFloat(given.temperature, 0, 2, base.temperature),
    };
  }
  return resolved;
}

export function validateProfiles(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    throw new Error("profiles nesne olmalı.");
  }
  const resolved = {};
  for (const [role, value] of Object.entries(input)) {
    if (!["extractor", "explainer"].includes(role)) {
      throw new Error(`Bilinmeyen profil rolü: ${role}`);
    }
    if (!value || typeof value !== "object") throw new Error(`${role} profili nesne olmalı.`);
    resolved[role] = {
      name: cleanText(value.name, DEFAULT_PROFILES[role].name),
      modelPath: cleanText(value.modelPath, ""),
      contextSize: clampInt(value.contextSize, 2048, 262144, DEFAULT_PROFILES[role].contextSize),
      temperature: clampFloat(value.temperature, 0, 2, DEFAULT_PROFILES[role].temperature),
    };
  }
  return resolved;
}
