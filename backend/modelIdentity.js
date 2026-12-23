import fs from "node:fs";
import path from "node:path";

// Model adı yalnızca ayarlardan türetilir; marka/başlık/sohbet etiketlerinde
// sabit model adı kullanılmaz. Böylece kullanıcı farklı bir GGUF seçtiğinde
// arayüzdeki tüm model etiketleri aynı anda güncellenir.

export function modelFileLabel(filePath = "") {
  const base = path.basename(String(filePath || "").trim());
  return base.replace(/\.(gguf|bin|safetensors)$/i, "") || "";
}

const CLI_LABELS = {
  opencode: "OpenCode CLI",
  claude: "Claude CLI",
  gemini: "Gemini CLI",
  codex: "Codex CLI",
};

// Strata, REA'nın harici OpenAI uyumlu sunucu akışını kullanan yerel bir
// sağlayıcıdır. Ayrı bir engineMode eklemek yerine bu önayar ile ayrılır;
// böylece model kimliği ve mevcut harici sunucu kodu korunur.
export function isStrataSettings(settings = {}) {
  return (
    settings?.engineMode === "external" &&
    String(settings?.externalProviderPreset || "").toLowerCase() === "strata"
  );
}

export function modelDisplayName(settings = {}, discoveredName = "") {
  if (settings?.engineMode === "cli") {
    const providerLabel = CLI_LABELS[settings.cliProvider] || "CLI";
    const cliModel = String(settings.cliModel || "").trim();
    return cliModel ? `${providerLabel} (${cliModel})` : providerLabel;
  }
  if (settings?.engineMode === "external") {
    const external = String(settings.externalModelName || "").trim();
    const discovered = String(discoveredName || "").trim();
    // Strata'da gerçekten yüklü olan model keşiften gelir; başka bir
    // sağlayıcıdan kalan eski model adı etiketi yanlış göstermemeli.
    if (isStrataSettings(settings)) return discovered || external || "Strata Modeli";
    return external || discovered || "Harici Model";
  }
  return modelFileLabel(settings?.modelPath) || "Yerel Model";
}

/**
 * Küçük yerel modeller (≤ 14B) daha sıkı yönlendirilir. Boyut adından okunur; adında yazmıyorsa gömülü modelde dosya boyutuna bakılır.
 */
export function isSmallModel(settings = {}, modelId = "") {
  const embedded = settings?.engineMode === "embedded";
  if (!embedded && settings?.engineMode !== "external") return false;
  const name = embedded ? path.basename(String(settings?.modelPath || "")) : String(modelId || settings?.externalModelName || "");
  const sizes = [...name.matchAll(/(\d+(?:\.\d+)?)b(?![a-z0-9])/gi)].map((m) => Number(m[1]));
  if (sizes.length) return Math.max(...sizes) <= 14;
  if (!embedded) return false;
  try {
    return fs.statSync(settings.modelPath).size < 10 * 1024 ** 3;
  } catch {
    return true;
  }
}

export function modelShortName(settings = {}, maxLength = 48, discoveredName = "") {
  const full = modelDisplayName(settings, discoveredName);
  const limit = Math.max(8, Number(maxLength) || 48);
  return full.length > limit ? `${full.slice(0, limit - 1)}…` : full;
}

export function llamaBackendLabel(settings = {}) {
  if (settings?.engineMode === "cli") return "CLI";
  if (isStrataSettings(settings)) return "Strata";
  if (settings?.engineMode === "external") return "harici";
  const serverPath = String(settings?.llamaServerPath || "").toLowerCase();
  if (serverPath.includes("cuda")) return "CUDA";
  if (serverPath.includes("vulkan")) return "Vulkan";
  if (serverPath.includes("rocm") || serverPath.includes("hip")) return "ROCm";
  if (serverPath.includes("metal")) return "Metal";
  if (serverPath.includes("avx") || serverPath.includes("cpu")) return "CPU";
  return "yerel";
}

// llama-server `--alias` ile sohbet isteğindeki `model` alanı aynı olmalı.
// Dosya adındaki boşluk/özel karakterler alias için sadeleştirilir.
export function embeddedModelAlias(settings = {}) {
  const label = modelFileLabel(settings?.modelPath) || "local-model";
  const simplified = label.replace(/[^\w.\-]+/g, "-").replace(/^-+|-+$/g, "");
  return simplified.slice(0, 96) || "local-model";
}
