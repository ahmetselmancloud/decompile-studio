import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

// Strata masaüstü uygulaması, kendi yerel modelini OpenAI uyumlu bir /v1
// yüzeyiyle sunar. Port Strata tarafından seçilebildiği için sabit bir port
// varsaymak yerine sırayla ayarlar, ortam, Strata tercihleri ve çalışan
// süreç denenir. Hiçbir adımda Strata veya başka bir uygulama kapatılmaz.

export const STRATA_DEFAULT_PORT = 47831;
export const STRATA_PORT_CANDIDATES = 5;

export function isLoopbackHost(hostname = "") {
  const host = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host === "0.0.0.0" ||
    host.startsWith("127.") ||
    host.endsWith(".localhost")
  );
}

export function validStrataPort(value) {
  const port = Number(value);
  return Number.isInteger(port) && port >= 1024 && port <= 65535;
}

/**
 * Kullanıcı ister kök adresi ister /v1 adresini yazsın, loopback API kökünü
 * tek biçimde döndürür. Uzak adresler kabul edilmez: Strata yalnızca bu
 * bilgisayardaki yerel sunucudur.
 */
export function normalizeStrataBaseUrl(value = "") {
  let raw = String(value || "").trim();
  if (!raw) return "";
  if (!/^https?:\/\//i.test(raw)) raw = `http://${raw}`;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "";
    if (!isLoopbackHost(parsed.hostname)) return "";
    let pathPart = parsed.pathname.replace(/\/+$/, "");
    if (pathPart.toLowerCase().endsWith("/v1")) pathPart = pathPart.slice(0, -3);
    return `${parsed.origin}${pathPart}/v1`;
  } catch {
    return "";
  }
}

export function strataAppBaseUrl(v1BaseUrl = "") {
  const normalized = normalizeStrataBaseUrl(v1BaseUrl);
  if (!normalized) return "";
  return normalized.replace(/\/v1$/, "");
}

function prefsCandidates({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const files = [];
  const local = env.LOCALAPPDATA || env.XDG_DATA_HOME;
  const roaming = env.APPDATA;
  if (platform === "win32") {
    if (local) files.push(path.join(local, "Strata", "shell-prefs.json"));
    if (roaming) files.push(path.join(roaming, "Strata", "shell-prefs.json"));
  } else if (platform === "darwin") {
    files.push(path.join(home, "Library", "Application Support", "Strata", "shell-prefs.json"));
  } else {
    files.push(path.join(env.XDG_DATA_HOME || path.join(home, ".local", "share"), "Strata", "shell-prefs.json"));
  }
  return [...new Set(files)];
}

/** Strata'nın kendi port tercihi (0 = "boş port seç" anlamına gelir). */
export function readStrataPreferredPort({ env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  for (const file of prefsCandidates({ env, platform, home })) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (validStrataPort(raw?.port) && Number(raw.port) > 0) return Number(raw.port);
    } catch {
      // Dosya yok veya okunamıyor: sonraki adaya geç.
    }
  }
  return 0;
}

/**
 * Aday URL'ler: açık ayar → ortam → Strata tercihi → bilinen varsayılan ve
 * yakın portlar. Sıra önemlidir; ilk yanıt veren kullanılır.
 */
export function strataCandidateBaseUrls({ settings = {}, env = process.env, platform = process.platform, home = os.homedir() } = {}) {
  const candidates = [];
  const add = (value) => {
    const normalized = normalizeStrataBaseUrl(value);
    if (normalized && !candidates.includes(normalized)) candidates.push(normalized);
  };

  const addPort = (value) => {
    if (validStrataPort(value) && Number(value) > 0) add(`http://127.0.0.1:${Number(value)}`);
  };

  add(settings.strataBaseUrl || settings.externalBaseUrl);
  add(env.REA_STRATA_BASE_URL);
  add(env.STRATA_BASE_URL);
  addPort(settings.strataPort);
  addPort(env.STRATA_PORT);
  addPort(readStrataPreferredPort({ env, platform, home }));
  addPort(STRATA_DEFAULT_PORT);
  for (let offset = 1; offset <= STRATA_PORT_CANDIDATES; offset++) addPort(STRATA_DEFAULT_PORT + offset);
  return candidates;
}

/**
 * Windows'ta Strata'nın Node host sürecini bulup yalnızca dinlediği
 * portları okur. Hiçbir süreç durdurulmaz; yalnızca sorgulanır.
 */
export async function findStrataListeningPorts({ execFileImpl = execFile, timeoutMs = 5000, platform = process.platform } = {}) {
  if (platform !== "win32") return [];
  const script = [
    "$ids = @(Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'Strata' -and $_.CommandLine -match 'index\\.mjs' } | ForEach-Object { $_.ProcessId });",
    "if ($ids.Count -gt 0) { Get-NetTCPConnection -State Listen -ErrorAction SilentlyContinue | Where-Object { $ids -contains $_.OwningProcess } | ForEach-Object { $_.LocalPort } | Sort-Object -Unique }",
  ].join(" ");
  const stdout = await new Promise((resolve) => {
    try {
      execFileImpl(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        { windowsHide: true, timeout: timeoutMs },
        (error, out) => resolve(error ? "" : String(out || "")),
      );
    } catch {
      resolve("");
    }
  });
  return [...new Set(
    stdout
      .split(/\r?\n/)
      .map((line) => Number(line.trim()))
      .filter((port) => validStrataPort(port)),
  )];
}

function authHeaders(apiKey = "") {
  const headers = { Accept: "application/json" };
  const key = String(apiKey || "").trim();
  if (key) headers.Authorization = `Bearer ${key}`;
  return headers;
}

async function getJson(url, { fetchImpl = fetch, timeoutMs = 2000, apiKey = "" } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { method: "GET", headers: authHeaders(apiKey), signal: controller.signal });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = null;
    }
    return { res, data, text };
  } finally {
    clearTimeout(timer);
  }
}

function modelEntriesFromOpenAi(data) {
  const rows = Array.isArray(data?.data) ? data.data : [];
  const entries = [];
  const seen = new Set();
  for (const row of rows) {
    const id = typeof row?.id === "string" ? row.id.trim() : "";
    if (!id || seen.has(id)) continue;
    seen.add(id);
    entries.push({
      id,
      label: String(row?.meta?.label || row?.name || id),
      contextLength: Number(row?.context_length || row?.meta?.n_ctx || 0) || null,
      aliases: Array.isArray(row?.meta?.aliases) ? row.meta.aliases.filter(Boolean) : [],
    });
  }
  return entries;
}

function installedFromNative(data) {
  const ready = [];
  const available = [];
  const seen = new Set();
  for (const instance of Array.isArray(data?.instances) ? data.instances : []) {
    if (instance?.status !== "ready") continue;
    const id = String(instance.apiModelId || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ready.push({
      id,
      label: String(instance.label || id),
      contextLength: Number(instance?.metrics?.engine?.max_context || instance?.context || 0) || null,
      aliases: Array.isArray(instance.aliases) ? instance.aliases.filter(Boolean) : [],
    });
  }
  for (const model of Array.isArray(data?.installed?.models) ? data.installed.models : []) {
    const id = String(model?.model_name || model?.model || "").trim();
    if (!id || !model?.ready || seen.has(id)) continue;
    seen.add(id);
    available.push({
      id,
      label: String(model.model_name || id),
      contextLength: Number(model.context || 0) || null,
    });
  }
  return { ready, available };
}

/**
 * Tek bir Strata host adresini yoklar. Önce uygulama API'sinden portu ve
 * OpenAI uçlarını doğrular, sonra /v1/models listesini okur. Model yüklü
 * değilse Strata'nın kendi durumundan yüklü/yüklenebilir modelleri ayırır.
 */
export async function probeStrataServer(baseUrl, { fetchImpl = fetch, apiKey = "", timeoutMs = 2000 } = {}) {
  const normalized = normalizeStrataBaseUrl(baseUrl);
  if (!normalized) return { ok: false, error: "Geçersiz veya yerel olmayan Strata adresi." };
  const appBaseUrl = strataAppBaseUrl(normalized);
  let serving;
  try {
    serving = await getJson(`${appBaseUrl}/api/serving`, { fetchImpl, timeoutMs });
  } catch (err) {
    return { ok: false, error: err?.message || String(err), baseUrl: normalized };
  }
  if (!serving.res.ok || !serving.data || typeof serving.data !== "object") {
    return { ok: false, error: `HTTP ${serving.res.status}`, baseUrl: normalized };
  }
  const reportedUrl = normalizeStrataBaseUrl(serving.data.localUrl || serving.data.baseUrl || "");
  if (!reportedUrl) {
    return { ok: false, error: "Yanıt Strata sunucusuna benzemiyor.", baseUrl: normalized };
  }
  const port = Number(serving.data.port) || Number(new URL(reportedUrl).port) || null;
  const endpoints = serving.data.endpoints && typeof serving.data.endpoints === "object" ? serving.data.endpoints : {};

  let models = [];
  let modelsError = "";
  try {
    const listed = await getJson(`${reportedUrl}/models`, { fetchImpl, timeoutMs, apiKey });
    if (listed.res.ok) {
      models = modelEntriesFromOpenAi(listed.data);
    } else if (listed.res.status === 401 || listed.res.status === 403) {
      return {
        ok: true,
        baseUrl: reportedUrl,
        appBaseUrl,
        port,
        endpoints,
        models: [],
        modelEntries: [],
        requiresApiKey: true,
        requiresLoad: false,
        availableModels: [],
        apiKeySet: Boolean(serving.data?.access?.apiKeySet),
        access: serving.data.access || null,
        servingPaused: serving.data.pauseServing === true,
        serverRunning: serving.data.running === true,
        error: "Strata API anahtarı istiyor. Ayarlar → API Anahtarı alanına Strata'da tanımlı anahtarı gir.",
      };
    } else {
      modelsError = `Model listesi alınamadı (HTTP ${listed.res.status}).`;
    }
  } catch (err) {
    modelsError = `Model listesi alınamadı: ${err?.message || String(err)}`;
  }

  let availableModels = [];
  let nativeError = "";
  if (models.length === 0) {
    try {
      const native = await getJson(`${appBaseUrl}/api/native`, { fetchImpl, timeoutMs: Math.max(timeoutMs, 4000) });
      if (native.res.ok && native.data) {
        const parsed = installedFromNative(native.data);
        if (parsed.ready.length > 0) {
          models = parsed.ready;
        }
        availableModels = parsed.available;
      } else if (!native.res.ok) {
        nativeError = `Strata durumu okunamadı (HTTP ${native.res.status}).`;
      }
    } catch (err) {
      nativeError = err?.message || String(err);
    }
  }

  const requiresLoad = models.length === 0;
  return {
    ok: true,
    baseUrl: reportedUrl,
    appBaseUrl,
    port,
    endpoints,
    models: models.map((entry) => entry.id),
    modelEntries: models,
    requiresApiKey: false,
    requiresLoad,
    availableModels,
    apiKeySet: Boolean(serving.data?.access?.apiKeySet),
    access: serving.data.access || null,
    servingPaused: serving.data.pauseServing === true,
    serverRunning: serving.data.running === true,
    error: requiresLoad
      ? availableModels.length > 0
        ? `Strata açık (port ${port ?? "?"}) ancak yüklü model yok. Strata'da şu modeli yükle: ${availableModels.map((m) => m.label).join(", ")}.`
        : `Strata açık (port ${port ?? "?"}) ancak yüklü model yok. Strata penceresinde bir model yükle.`
      : "",
    warning: requiresLoad ? "" : modelsError || nativeError || "",
  };
}

/**
 * Sırayla adayları dener; bulunursa uygulama API'sinin bildirdiği gerçek
 * baseUrl ile döner. Hiçbiri yanıt vermezse süreç dinleme portlarını da
 * (Windows) denetler. Strata kapalıysa yalnızca açıklayıcı hata döner.
 */
export async function discoverStrataServer({
  settings = {},
  fetchImpl = fetch,
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  timeoutMs = 2000,
  scanProcesses = true,
  execFileImpl = execFile,
} = {}) {
  const apiKey = String(settings.externalApiKey || settings.strataApiKey || "").trim();
  const tried = [];
  const attempts = [];
  const candidates = strataCandidateBaseUrls({ settings, env, platform, home });

  for (const candidate of candidates) {
    tried.push(candidate);
    const result = await probeStrataServer(candidate, { fetchImpl, apiKey, timeoutMs });
    if (result.ok) {
      return { ...result, source: "probe", tried };
    }
    attempts.push({ url: candidate, error: result.error });
  }

  if (scanProcesses && platform === "win32") {
    try {
      const ports = await findStrataListeningPorts({ execFileImpl, platform });
      for (const port of ports) {
        const candidate = normalizeStrataBaseUrl(`http://127.0.0.1:${port}`);
        if (!candidate || tried.includes(candidate)) continue;
        tried.push(candidate);
        const result = await probeStrataServer(candidate, { fetchImpl, apiKey, timeoutMs });
        if (result.ok) {
          return { ...result, source: "process", tried };
        }
        attempts.push({ url: candidate, error: result.error });
      }
    } catch {
      // Süreç taraması isteğe bağlı; adaylar zaten denendi.
    }
  }

  return {
    ok: false,
    error:
      "Strata yerel sunucusu bulunamadı. Strata açık mı? Strata'yı açıp bir model yükledikten sonra tekrar dene.",
    tried,
    attempts,
  };
}
