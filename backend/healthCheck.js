// Decompile Studio — bileşen sağlık denetimi.
//
// Her bileşen için durum (`ok` / `warn` / `fail`), kısa açıklama ve çözüm
// önerisi döndürür. Dosya yolu denetimleri saf ve test edilebilir tutulur;
// yalnızca internet yoklaması dışarıdan enjekte edilebilir.

import fs from "node:fs";
import path from "node:path";
import { isStrataSettings } from "./modelIdentity.js";

const STATUS_RANK = Object.freeze({ ok: 0, warn: 1, fail: 2 });

function component(id, label, status, detail, suggestion = "", extra = {}) {
  return {
    id,
    label,
    status: STATUS_RANK[status] === undefined ? "fail" : status,
    detail,
    suggestion,
    ...extra,
  };
}

function pathOrEmpty(value) {
  return typeof value === "string" ? value.trim() : "";
}

function missingPathStatus(id, expectedLabel) {
  return component(
    id,
    expectedLabel,
    "fail",
    `${expectedLabel} yolu boş.`,
    `Ayarlar bölümünden ${expectedLabel} yolunu seç.`,
  );
}

function checkFile({ id, label, filePath, hint, required = true }) {
  const clean = pathOrEmpty(filePath);
  if (!clean) {
    return missingPathStatus(id, label);
  }
  if (!fs.existsSync(clean)) {
    return component(
      id,
      label,
      required ? "fail" : "warn",
      `${label} bulunamadı: ${clean}`,
      hint,
      { path: clean },
    );
  }
  return component(id, label, "ok", `${label} hazır: ${clean}`, "", { path: clean });
}

function checkGhidra(settings) {
  const dir = pathOrEmpty(settings.ghidraInstallDir);
  if (!dir) {
    return component(
      "ghidra",
      "Ghidra",
      "fail",
      "Ghidra kurulum klasörü boş.",
      "Ayarlar → Ghidra Klasörü (GHIDRA_INSTALL_DIR) alanına ghidra_* klasörünü yaz.",
    );
  }
  if (!fs.existsSync(dir)) {
    return component(
      "ghidra",
      "Ghidra",
      "fail",
      `Ghidra klasörü bulunamadı: ${dir}`,
      "Ayarlar → Ghidra Klasörü yolunu kontrol et; klasör silinmiş veya taşınmış olabilir.",
      { path: dir },
    );
  }
  const headless = path.join(dir, "support", process.platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless");
  if (!fs.existsSync(headless)) {
    return component(
      "ghidra",
      "Ghidra",
      "fail",
      `Ghidra klasörü var ama analyzeHeadless bulunamadı: ${headless}`,
      "Ghidra kurulumunun eksiksiz olduğundan emin ol; support/analyzeHeadless dosyası gerekli.",
      { path: dir },
    );
  }
  return component("ghidra", "Ghidra", "ok", `Ghidra headless hazır: ${dir}`, "", { path: dir });
}

function javaBinaryFor(home) {
  return path.join(home, "bin", process.platform === "win32" ? "java.exe" : "java");
}

function checkJava(settings) {
  const javaHome = pathOrEmpty(settings.javaHome);
  // Ayarlarda açıkça verilen yol hatalıysa sessizce JAVA_HOME'a düşmek yerine
  // kullanıcıya yanlış yolu bildir.
  if (javaHome) {
    const candidate = javaBinaryFor(javaHome);
    if (fs.existsSync(candidate)) {
      return component("java", "Java", "ok", `Java hazır: ${candidate}`, "", { path: candidate });
    }
    return component(
      "java",
      "Java",
      "fail",
      `Java çalıştırılabilir dosyası bulunamadı: ${candidate}`,
      "Ayarlar → JDK Klasörü alanına bin/java.exe içeren JDK 25+ klasörünü yaz.",
    );
  }

  const envHome = pathOrEmpty(process.env.JAVA_HOME);
  if (!envHome) {
    return component(
      "java",
      "Java",
      "fail",
      "Java yolu tanımlı değil (JAVA_HOME boş).",
      "Ghidra için JDK 25+ gerekir. Ayarlar → JDK Klasörü alanına jdk-25 gibi bir klasör yaz.",
    );
  }
  const envCandidate = javaBinaryFor(envHome);
  if (fs.existsSync(envCandidate)) {
    return component("java", "Java", "ok", `Java hazır (JAVA_HOME): ${envCandidate}`, "", {
      path: envCandidate,
    });
  }
  return component(
    "java",
    "Java",
    "fail",
    `JAVA_HOME Java çalıştırılabilir dosyası içermiyor: ${envCandidate}`,
    "Ayarlar → JDK Klasörü alanına bin/java.exe içeren JDK 25+ klasörünü yaz.",
  );
}

function checkAdb(settings) {
  return checkFile({
    id: "adb",
    label: "ADB",
    filePath: settings.adbPath,
    hint: "Android hedefleri için Ayarlar → ADB Yolu alanına platform-tools/adb.exe yolunu yaz.",
  });
}

async function checkLlm({ settings, llamaManager }) {
  if (settings.engineMode === "cli") {
    if (!llamaManager?.checkHealth) {
      return component("llm", "CLI motoru", "warn", "CLI sağlık denetimi kullanılamıyor.");
    }
    const health = await llamaManager.checkHealth(settings);
    if (!health.ok) {
      return component(
        "llm",
        "CLI motoru",
        "fail",
        health.error || "CLI motoru bulunamadı.",
        "Ayarlar → CLI Sağlayıcısı ve CLI Yolu alanlarını kontrol et.",
      );
    }
    return component(
      "llm",
      "CLI motoru",
      "ok",
      `CLI hazır: ${health.binary}${health.version ? ` (${health.version})` : ""}`,
    );
  }
  if (settings.engineMode === "external") {
    const strata = isStrataSettings(settings);
    const label = strata ? "Strata yerel sunucusu" : "Model sunucusu";
    if (!llamaManager?.checkHealth) {
      return component(
        "llm",
        label,
        "warn",
        strata ? "Strata modu seçili ancak sağlık denetimi kullanılamıyor." : "Harici mod seçili ancak sağlık denetimi kullanılamıyor.",
        "Motorları başlatıp tekrar dene veya Dahili motor moduna geç.",
      );
    }
    const health = await llamaManager.checkHealth(settings);
    if (!health.ok) {
      return component(
        "llm",
        label,
        "fail",
        strata
          ? health.error || "Strata yerel sunucusuna erişilemedi."
          : `Harici sunucuya erişilemedi: ${health.error || "bilinmeyen hata"}`,
        strata
          ? "Strata'nın açık olduğundan ve içinde bir model yüklü olduğundan emin ol. Ayarlar → Sağlayıcı Önayarları → Strata (Yerel Sunucu)."
          : `Harici modda sunucu açık mı? Ayarlar → Harici Sunucu URL: ${
              settings.externalBaseUrl || "http://127.0.0.1:1234/v1"
            }`,
      );
    }
    return component(
      "llm",
      label,
      "ok",
      strata
        ? `Strata bağlı${health.strata?.port ? ` (port ${health.strata.port})` : ""}. Modeller: ${
            (health.models || []).join(", ") || "(liste boş)"
          }`
        : `Harici sunucu yanıt veriyor. Modeller: ${(health.models || []).join(", ") || "(liste boş)"}`,
    );
  }

  if (!pathOrEmpty(settings.llamaServerPath)) {
    return component(
      "llm",
      "llama-server",
      "fail",
      "llama-server.exe yolu boş.",
      "llama-server arka ucunu kur veya Ayarlar → llama-server yolunu seç.",
    );
  }
  if (!fs.existsSync(settings.llamaServerPath)) {
    return component(
      "llm",
      "llama-server",
      "fail",
      `llama-server.exe bulunamadı: ${settings.llamaServerPath}`,
      "Dosya taşınmış veya arka uç güncellenmiş olabilir; Ayarlar → llama-server yolunu güncelle.",
      { path: settings.llamaServerPath },
    );
  }
  return component(
    "llm",
    "llama-server",
    "ok",
    `llama-server hazır: ${settings.llamaServerPath}`,
    "",
    { path: settings.llamaServerPath },
  );
}

function checkModel(settings) {
  if (settings.engineMode === "external") {
    return component(
      "model",
      "Model",
      "ok",
      isStrataSettings(settings)
        ? `Strata modeli: ${settings.externalModelName || "(Strata'da yüklü model)"}`
        : `Harici model: ${settings.externalModelName || "(sunucudan otomatik)"}`,
    );
  }
  if (!pathOrEmpty(settings.modelPath)) {
    return component(
      "model",
      "Model",
      "fail",
      "GGUF model yolu boş.",
      "Ayarlar → Yerel GGUF Model Seçimi alanından bir model seç.",
    );
  }
  if (!fs.existsSync(settings.modelPath)) {
    return component(
      "model",
      "Model",
      "fail",
      `GGUF model dosyası bulunamadı: ${settings.modelPath}`,
      "Model dosyası taşınmış olabilir; Ayarlar → Yerel GGUF Model Seçimi ile yeniden seç.",
      { path: settings.modelPath },
    );
  }
  return component("model", "Model", "ok", `Model hazır: ${settings.modelPath}`, "", {
    path: settings.modelPath,
  });
}

async function defaultProbeInternet() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4000);
  try {
    const res = await fetch("https://example.com", {
      method: "HEAD",
      signal: controller.signal,
      redirect: "follow",
    });
    return { ok: res.ok || res.status < 500, detail: `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, detail: err?.message || String(err) };
  } finally {
    clearTimeout(timer);
  }
}

async function checkInternet(probeInternet) {
  try {
    const result = await probeInternet();
    if (result?.ok) {
      return component("internet", "İnternet", "ok", `Bağlantı var (${result.detail || "yanıt alındı"}).`);
    }
    return component(
      "internet",
      "İnternet",
      "warn",
      `İnternet yoklaması başarısız: ${result?.detail || "yanıt yok"}`,
      "Web araştırması ve kaynak indirme çalışmaz; yerel tersine mühendislik araçları çevrimdışı çalışabilir.",
    );
  } catch (err) {
    return component(
      "internet",
      "İnternet",
      "warn",
      `İnternet yoklaması başarısız: ${err?.message || err}`,
      "Ağ bağlantısını kontrol et; çevrimdışı çalışmaya devam edebilirsin.",
    );
  }
}

export async function runHealthCheck({ settings = {}, llamaManager = null, probeInternet = defaultProbeInternet } = {}) {
  const components = [
    checkModel(settings),
    await checkLlm({ settings, llamaManager }),
    checkGhidra(settings),
    checkJava(settings),
    checkAdb(settings),
    await checkInternet(probeInternet),
  ];

  const overall = components.reduce(
    (worst, item) => (STATUS_RANK[item.status] > STATUS_RANK[worst] ? item.status : worst),
    "ok",
  );

  return {
    checkedAt: new Date().toISOString(),
    overall,
    components,
    summary: {
      ok: components.filter((c) => c.status === "ok").length,
      warn: components.filter((c) => c.status === "warn").length,
      fail: components.filter((c) => c.status === "fail").length,
    },
  };
}
