import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, "..");

// Paketlenmiş uygulamada kod klasörü salt-okunur olabilir; kalıcı veriler
// kullanıcı profilinde tutulur. Geliştirme modunda (electron .) eski davranış
// korunur: proje klasöründeki workspace/config kullanılır.
const ELECTRON_RUNTIME = Boolean(process.versions.electron);
export const IS_PACKAGED = ELECTRON_RUNTIME && !process.defaultApp;
export const DATA_ROOT = process.env.REA_STUDIO_DATA_DIR
  ? path.resolve(process.env.REA_STUDIO_DATA_DIR)
  : IS_PACKAGED
    ? path.join(
        process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
        "REA Studio",
      )
    : PROJECT_ROOT;
export const WORKSPACE_DIR = path.join(DATA_ROOT, "workspace");
export const PULLS_DIR = path.join(WORKSPACE_DIR, "pulls");
export const EXPORTS_DIR = path.join(WORKSPACE_DIR, "exports");
export const SETTINGS_PATH = path.join(DATA_ROOT, "config", "user-settings.json");

function exists(targetPath) {
  try {
    return Boolean(targetPath) && fs.existsSync(targetPath);
  } catch {
    return false;
  }
}

function listNewestMatch(parentDir, prefix, subFile = null) {
  if (!exists(parentDir)) return null;
  try {
    const entries = fs
      .readdirSync(parentDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && d.name.startsWith(prefix))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const name of entries) {
      const candidate = subFile ? path.join(parentDir, name, subFile) : path.join(parentDir, name);
      if (exists(candidate)) return candidate;
    }
  } catch {
    return null;
  }
  return null;
}

export function discoverLocalModels() {
  const home = os.homedir();
  const modelsRoot = path.join(home, ".lmstudio", "models");
  const found = [];
  if (!exists(modelsRoot)) return found;

  function walk(dir, depth = 0) {
    if (depth > 4) return;
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(full, depth + 1);
      } else if (
        item.isFile() &&
        item.name.toLowerCase().endsWith(".gguf") &&
        !item.name.toLowerCase().startsWith("mmproj")
      ) {
        let sizeBytes = 0;
        try {
          sizeBytes = fs.statSync(full).size;
        } catch {
          sizeBytes = 0;
        }
        found.push({
          name: item.name,
          path: full,
          sizeGb: Number((sizeBytes / (1024 ** 3)).toFixed(2)),
        });
      }
    }
  }

  walk(modelsRoot);
  // Belirli bir modele öncelik verilmez; liste ada göre kararlı sıralanır.
  found.sort((a, b) => a.name.localeCompare(b.name));
  return found;
}

export const EXTERNAL_PROVIDER_PRESETS = [
  { id: "custom", label: "Özel / Custom", baseUrl: "", exampleModel: "", thinkingParam: "auto" },
  // Strata portu çalışma zamanında değişebilir; bu adres yalnızca ilk adaydır.
  // Gerçek adres Strata'nın /api/serving yanıtından doğrulanır.
  { id: "strata", label: "Strata (Yerel Sunucu)", baseUrl: "http://127.0.0.1:47831/v1", exampleModel: "", thinkingParam: "off" },
  { id: "lmstudio", label: "LM Studio (Yerel)", baseUrl: "http://127.0.0.1:1234/v1", exampleModel: "", thinkingParam: "auto" },
  { id: "ollama", label: "Ollama (Yerel)", baseUrl: "http://127.0.0.1:11434/v1", exampleModel: "llama3.1:8b", thinkingParam: "auto" },
  { id: "openai", label: "OpenAI API", baseUrl: "https://api.openai.com/v1", exampleModel: "gpt-4.1-mini", thinkingParam: "off" },
  { id: "openrouter", label: "OpenRouter API", baseUrl: "https://openrouter.ai/api/v1", exampleModel: "deepseek/deepseek-chat-v3-0324", thinkingParam: "off" },
  { id: "deepseek", label: "DeepSeek API", baseUrl: "https://api.deepseek.com/v1", exampleModel: "deepseek-chat", thinkingParam: "off" },
  { id: "groq", label: "Groq API", baseUrl: "https://api.groq.com/openai/v1", exampleModel: "llama-3.3-70b-versatile", thinkingParam: "off" },
  { id: "gemini", label: "Google Gemini (OpenAI API)", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", exampleModel: "gemini-2.5-flash", thinkingParam: "off" },
  { id: "local-proxy", label: "Yerel Proxy (CLIProxyAPI / LiteLLM)", baseUrl: "http://127.0.0.1:8317/v1", exampleModel: "", thinkingParam: "off" },
];

export function detectEnvironmentDefaults() {
  const home = os.homedir();
  const backendsDir = path.join(home, ".lmstudio", "extensions", "backends");
  const vendorDir = path.join(backendsDir, "vendor");

  const llamaServerPath =
    listNewestMatch(backendsDir, "llama.cpp-win-x86_64-nvidia-cuda12-avx2-", "llama-server.exe") ||
    listNewestMatch(backendsDir, "llama.cpp-win-x86_64-nvidia-cuda-avx2-", "llama-server.exe") ||
    listNewestMatch(backendsDir, "llama.cpp-win-x86_64-vulkan-avx2-", "llama-server.exe") ||
    listNewestMatch(backendsDir, "llama.cpp-win-x86_64-avx2-", "llama-server.exe") ||
    "";

  let llamaVendorPath = "";
  if (llamaServerPath.includes("nvidia-cuda12")) {
    const candidate = path.join(vendorDir, "win-llama-cuda12-vendor-v2");
    if (exists(candidate)) llamaVendorPath = candidate;
  } else if (llamaServerPath.includes("nvidia-cuda")) {
    const candidate = path.join(vendorDir, "win-llama-cuda-vendor-v2");
    if (exists(candidate)) llamaVendorPath = candidate;
  } else if (llamaServerPath.includes("vulkan")) {
    const candidate = path.join(vendorDir, "win-llama-vulkan-vendor-v2");
    if (exists(candidate)) llamaVendorPath = candidate;
  }

  const models = discoverLocalModels();
  // İlk kurulumda kullanıcı Ayarlar'dan modeli seçer; burada yalnızca
  // keşfedilen ilk dosya başlangıç değeri olur.
  const preferredModel = models[0]?.path || "";

  const adbCandidate = path.join(home, "AppData", "Local", "Android", "Sdk", "platform-tools", "adb.exe");
  const adbPath = exists(adbCandidate) ? adbCandidate : "";

  const tesseractCandidates = [
    process.env.TESSERACT_PATH || "",
    "C:\\Program Files\\Tesseract-OCR\\tesseract.exe",
    "C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe",
    listNewestMatch("C:\\Tools", "Tesseract", "tesseract.exe"),
  ].filter(Boolean);
  const tesseractPath = tesseractCandidates.find((candidate) => exists(candidate)) || "";

  const ghidraInstallDir =
    (exists(process.env.GHIDRA_INSTALL_DIR) ? process.env.GHIDRA_INSTALL_DIR : null) ||
    listNewestMatch("C:\\Tools", "ghidra_") ||
    "";

  const javaHome =
    listNewestMatch("C:\\Tools", "jdk-") ||
    (exists(process.env.JAVA_HOME) ? process.env.JAVA_HOME : null) ||
    "";

  let jadxMcpJar = "";
  const reaAndroidDir = "C:\\Tools\\rea-android";
  if (exists(reaAndroidDir)) {
    try {
      const jar = fs
        .readdirSync(reaAndroidDir)
        .filter((f) => f.startsWith("jadx-headless-mcp") && f.endsWith(".jar"))
        .sort()
        .reverse()[0];
      if (jar) jadxMcpJar = path.join(reaAndroidDir, jar);
    } catch {
      jadxMcpJar = "";
    }
  }

  return {
    engineMode: "embedded", // "embedded" | "external" | "cli"
    analysisMode: "deep", // "deep" | "clean-room"
    decompileCacheMaxMb: 2048, // cache.db tavanı; aşılınca en eski kullanılanlar silinir
    language: "", // "" (sistem dili) | "tr" | "en"
    uiTheme: "dark", // "dark" | "light" | "warm"
    transparentSidebar: false,
    externalProviderPreset: "custom",
    externalBaseUrl: "http://127.0.0.1:1234/v1",
    externalApiKey: "",
    // Boş bırakılırsa harici sunucunun /v1/models listesindeki ilk model kullanılır.
    externalModelName: "",
    externalSendThinkingParam: "auto", // "auto" | "on" | "off"
    cliProvider: "opencode", // "opencode" | "claude" | "gemini" | "codex"
    cliModel: "",
    cliBinaryPath: "",
    embeddedPort: 18432,
    contextSize: 24576,
    profiles: {
      // Aynı gömülü motor iki role hizmet eder; farklı model için Harici modu kullanın.
      extractor: { name: "Hızlı Çıkarıcı", modelPath: preferredModel, contextSize: 24576, temperature: 0.0 },
      explainer: { name: "Açıklayıcı", modelPath: preferredModel, contextSize: 24576, temperature: 0.7 },
    },
    gpuLayers: "all",
    enableThinking: false,
    llamaServerPath,
    llamaVendorPath,
    modelPath: preferredModel,
    adbPath,
    tesseractPath,
    ghidraInstallDir,
    javaHome,
    jadxMcpJar,
    pullsDir: PULLS_DIR,
    exportsDir: EXPORTS_DIR,
  };
}

export function loadSettings() {
  const defaults = detectEnvironmentDefaults();
  if (!exists(SETTINGS_PATH)) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
    return {
      ...defaults,
      ...raw,
      pullsDir: raw.pullsDir || defaults.pullsDir,
      exportsDir: raw.exportsDir || defaults.exportsDir,
    };
  } catch {
    return defaults;
  }
}

export function saveSettings(partial) {
  const merged = { ...loadSettings(), ...partial };
  fs.mkdirSync(path.dirname(SETTINGS_PATH), { recursive: true });
  fs.writeFileSync(SETTINGS_PATH, JSON.stringify(merged, null, 2), "utf8");
  return merged;
}

export function ensureWorkspaceDirs(settings) {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
  fs.mkdirSync(settings.pullsDir || PULLS_DIR, { recursive: true });
  fs.mkdirSync(settings.exportsDir || EXPORTS_DIR, { recursive: true });
}
