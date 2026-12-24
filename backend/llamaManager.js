import { spawn, execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { embeddedModelAlias, isStrataSettings, llamaBackendLabel, modelShortName } from "./modelIdentity.js";
import { checkCliHealth } from "./cliBridge.js";
import { STRATA_DEFAULT_PORT, discoverStrataServer, normalizeStrataBaseUrl } from "./strataServer.js";

/**
 * Node fetch hatalarını kullanıcıya anlaşılır biçimde açar.
 * EPROTO / "TLS handshake failed" = istemci HTTPS konuşuyor, sunucu düz HTTP konuşuyor.
 */
export function describeFetchFailure(err) {
  const cause = err?.cause;
  const code = cause?.code || err?.code || "";
  const raw = cause?.message || err?.message || String(err);
  if (isTlsMismatchError(err)) {
    return `${raw}. Sunucu HTTPS değil, düz HTTP konuşuyor olabilir; adresi http:// ile dene (örn. http://127.0.0.1:1234/v1).`;
  }
  if (code === "ECONNREFUSED") {
    return `${raw}. Sunucu çalışmıyor veya port kapalı.`;
  }
  if (code === "UND_ERR_CONNECT_TIMEOUT") {
    return `${raw}. Sunucuya ulaşılamadı (zaman aşımı); adres ve portu kontrol et.`;
  }
  return raw;
}

/**
 * TLS istemcisi düz HTTP sunucuya bağlanınca oluşan hata mı?
 * Node sürümüne göre EPROTO veya ERR_SSL_WRONG_VERSION_NUMBER dönebilir.
 */
export function isTlsMismatchError(err) {
  const cause = err?.cause;
  const code = String(cause?.code || err?.code || "");
  const raw = String(cause?.message || err?.message || err || "");
  return /EPROTO|ERR_SSL_WRONG_VERSION_NUMBER|TLS handshake|speak TLS|wrong version number/i.test(
    `${code} ${raw}`,
  );
}

/**
 * https://localhost... adresini http://localhost... adresine çevirir.
 * Yalnızca loopback adresleri için; uzak sunucuların TLS'i korunur.
 */
export function localHttpFallbackUrl(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return null;
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    const isLoopback =
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.endsWith(".localhost");
    if (!isLoopback) return null;
    parsed.protocol = "http:";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * TLS uyuşmazlığında loopback adresini bir kez HTTP ile dener.
 * Böylece yanlışlıkla https:// yazılmış yerel model sunucusu işlemi durdurmaz.
 */
export async function fetchWithLocalHttpFallback(url, options = {}, onFallback = null) {
  try {
    return await fetch(url, options);
  } catch (err) {
    if (!isTlsMismatchError(err)) throw err;
    const fallback = localHttpFallbackUrl(url);
    if (!fallback) throw err;
    if (onFallback) onFallback(url, fallback);
    return await fetch(fallback, options);
  }
}

/** Yalnızca bu bilgisayar. `.local` ve ev ağı adresleri başka bir makine olabilir, bu yüzden yerel sayılmaz. */
export function isLocalBaseUrl(url) {
  try {
    const parsed = new URL(String(url || ""));
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      host === "localhost" ||
      host === "127.0.0.1" ||
      host === "::1" ||
      host === "0.0.0.0" ||
      host.endsWith(".localhost")
    );
  } catch {
    return false;
  }
}

export function buildExternalHeaders(settings = {}, extra = {}) {
  const headers = { ...extra };
  if (settings?.engineMode === "external") {
    const apiKey = String(settings.externalApiKey || "").trim();
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    try {
      const host = new URL(String(settings.externalBaseUrl || "")).hostname.toLowerCase();
      if (host === "api.anthropic.com") {
        // Model listesi Bearer kabul etmez; sohbet uç noktası iki başlığı da tanır.
        if (apiKey) headers["x-api-key"] = apiKey;
        headers["anthropic-version"] = "2023-06-01";
      }
      if (host === "openrouter.ai" || host.endsWith(".openrouter.ai")) {
        if (!headers["HTTP-Referer"]) headers["HTTP-Referer"] = "https://github.com/ahmetselmancloud/decompile-studio";
        if (!headers["X-Title"]) headers["X-Title"] = "Decompile Studio";
      }
    } catch {
      // ignore invalid URL
    }
  }
  return headers;
}

export function shouldSendThinkingParam(settings = {}, baseUrl = "") {
  if (settings?.engineMode !== "external") return true;
  // Strata düşünme ayarını reasoning_effort ile alır; llama.cpp'nin
  // chat_template_kwargs alanını göndermek yerine kendi alanını kullanır.
  if (isStrataSettings(settings)) return false;
  const mode = String(settings.externalSendThinkingParam || "auto").toLowerCase();
  if (mode === "on") return true;
  if (mode === "off") return false;
  return isLocalBaseUrl(baseUrl || settings.externalBaseUrl);
}

export class LlamaManager {
  constructor(onLog = () => {}, onStatus = () => {}) {
    this.onLog = onLog;
    this.onStatus = onStatus;
    this.proc = null;
    this.status = "stopped"; // stopped | starting | ready | error
    this.lastError = null;
    this.activeConfig = null;
    this.activeExternalModel = "";
    // Sunucunun bildirdiği görünen ad (örn. Strata "Inkling-2-Mini SQ-15").
    // İsteklerdeki model kimliği ayrı kalır; bu yalnızca arayüz etiketidir.
    this.activeExternalLabel = "";
    // Strata keşfi: gerçek port her açılışta değişebilir.
    this.strataBaseUrl = "";
    this.strataDiscovery = null;
    // https://loopback → http://loopback düzeltmeleri (tekrar denemeyi önlemek için).
    this.httpsFallbacks = new Map();
  }

  getBaseUrl(settings) {
    if (settings.engineMode === "external") {
      if (isStrataSettings(settings)) {
        const discovered = this.strataBaseUrl || normalizeStrataBaseUrl(settings.externalBaseUrl);
        if (discovered) return this.httpsFallbacks.get(discovered) || discovered;
        return `http://127.0.0.1:${STRATA_DEFAULT_PORT}/v1`;
      }
      const raw = (settings.externalBaseUrl || "http://127.0.0.1:1234/v1").replace(/\/+$/, "");
      return this.httpsFallbacks.get(raw) || raw;
    }
    return `http://127.0.0.1:${settings.embeddedPort || 18432}/v1`;
  }

  getModelId(settings) {
    if (settings.engineMode === "cli") {
      return String(settings.cliModel || "").trim() || `${settings.cliProvider || "opencode"}-cli`;
    }
    if (settings.engineMode === "external") {
      const explicit = String(settings.externalModelName || "").trim();
      // Strata'da kullanıcı başka bir sağlayıcıdan kalan eski bir model adı
      // taşıyabilir; yüklü olmayan bu ad yerine keşfedilen model kullanılır.
      if (isStrataSettings(settings)) {
        return this.activeExternalModel || explicit || "local-model";
      }
      return explicit || this.activeExternalModel || "local-model";
    }
    return embeddedModelAlias(settings);
  }

  setStatus(status, detail = "") {
    this.status = status;
    this.onStatus({ status, detail, error: this.lastError });
  }

  async checkHealth(settings) {
    if (settings?.engineMode === "cli") {
      return await checkCliHealth(settings);
    }
    if (isStrataSettings(settings)) {
      return await this.checkStrataHealth(settings);
    }
    const baseUrl = this.getBaseUrl(settings);
    const timeoutMs = isLocalBaseUrl(baseUrl) ? 3000 : 8000;
    const headers = buildExternalHeaders(settings);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchWithLocalHttpFallback(
        `${baseUrl}/models`,
        { signal: controller.signal, headers },
        (from, to) => {
          this.httpsFallbacks.set(from.replace(/\/models$/, ""), to.replace(/\/models$/, ""));
          this.onLog(
            `[LLM] ${from} HTTPS konuşmuyor (TLS uyuşmazlığı); http:// üzerinden denendi: ${to}`,
          );
        },
      );
      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          status: res.status,
          error: `API anahtarı geçersiz veya eksik (HTTP ${res.status}). Ayarlar → API Anahtarı alanını kontrol et.`,
        };
      }
      if ((res.status === 404 || res.status === 405) && settings.engineMode === "external") {
        const explicit = String(settings.externalModelName || "").trim();
        if (explicit) {
          this.activeExternalModel = explicit;
          return { ok: true, models: [explicit] };
        }
      }
      if (!res.ok) return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      const data = await res.json();
      const models = Array.isArray(data?.data) ? data.data.map((m) => m.id) : [];
      if (settings.engineMode === "external" && models[0]) {
        this.activeExternalModel = models[0];
      }
      return { ok: true, models };
    } catch (err) {
      return { ok: false, error: describeFetchFailure(err) };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Strata'nın portunu ve yüklü modelini keşfeder. Model yüklü değilse
   * bunu "sunucu yok" hatasından ayırır; kullanıcı Strata'da model yükleyip
   * yeniden deneyebilir. Hiçbir süreç kapatılmaz veya başlatılmaz.
   */
  async checkStrataHealth(settings) {
    const discovery = await discoverStrataServer({ settings });
    this.strataDiscovery = discovery;
    if (!discovery.ok) {
      this.strataBaseUrl = "";
      this.activeExternalLabel = "";
      return { ok: false, error: discovery.error, strata: discovery };
    }
    this.strataBaseUrl = discovery.baseUrl;
    const portInfo = discovery.port ? `port ${discovery.port}` : discovery.baseUrl;
    if (discovery.requiresApiKey) {
      this.activeExternalLabel = "";
      return { ok: false, error: discovery.error, strata: discovery };
    }
    if (discovery.servingPaused) {
      this.activeExternalLabel = "";
      return {
        ok: false,
        error: "Strata'da API istekleri duraklatılmış. Strata → Serving bölümünden devam ettir.",
        strata: discovery,
      };
    }
    if (discovery.requiresLoad || discovery.models.length === 0) {
      this.activeExternalLabel = "";
      return {
        ok: false,
        error: discovery.error || `Strata açık (${portInfo}) ancak yüklü model yok.`,
        strata: discovery,
      };
    }
    const explicit = String(settings.externalModelName || "").trim();
    const knownNames = new Set(discovery.models);
    for (const entry of discovery.modelEntries || []) {
      for (const alias of entry.aliases || []) knownNames.add(alias);
    }
    this.activeExternalModel = knownNames.has(explicit) ? explicit : discovery.models[0];
    const selected = (discovery.modelEntries || []).find(
      (entry) =>
        entry.id === this.activeExternalModel ||
        (entry.aliases || []).includes(this.activeExternalModel),
    );
    this.activeExternalLabel = String(selected?.label || this.activeExternalModel).trim();
    this.onLog(`[LLM] Strata bulundu: ${discovery.baseUrl} (${discovery.models.join(", ")})`);
    return {
      ok: true,
      models: discovery.models,
      baseUrl: discovery.baseUrl,
      strata: { ...discovery, portInfo },
    };
  }

  async ensureStarted(settings) {
    if (settings.engineMode === "cli") {
      if (this.proc) await this.stop();
      this.setStatus("starting", "CLI / Abonelik motoru kontrol ediliyor...");
      const check = await checkCliHealth(settings);
      if (!check.ok) {
        this.lastError = check.error || "CLI motoru bulunamadı.";
        this.setStatus("error", this.lastError);
        throw new Error(this.lastError);
      }
      this.lastError = null;
      const modelId = this.getModelId(settings);
      this.setStatus("ready", `CLI hazır (${modelId}${check.version ? ` • ${check.version}` : ""})`);
      return { baseUrl: "cli://local", models: check.models || [modelId] };
    }
    if (settings.engineMode === "external") {
      const strata = isStrataSettings(settings);
      this.setStatus("starting", strata ? "Strata yerel sunucusu aranıyor..." : "Harici model sunucusu kontrol ediliyor...");
      const check = await this.checkHealth(settings);
      if (!check.ok) {
        this.lastError = strata
          ? check.error
          : `Harici sunucuya (${this.getBaseUrl(settings)}) erişilemedi: ${check.error}`;
        this.setStatus("error", this.lastError);
        throw new Error(this.lastError);
      }
      this.lastError = null;
      if (strata) {
        const explicit = String(settings.externalModelName || "").trim();
        this.activeExternalModel =
          (explicit && check.models.includes(explicit) ? explicit : "") ||
          this.activeExternalModel ||
          check.models[0] ||
          "local-model";
      } else {
        this.activeExternalModel =
          String(settings.externalModelName || "").trim() ||
          check.models[0] ||
          this.activeExternalModel ||
          "local-model";
        this.activeExternalLabel = "";
      }
      this.setStatus(
        "ready",
        strata
          ? `Strata bağlı (${this.strataDiscovery?.port ? `port ${this.strataDiscovery.port}, ` : ""}${this.activeExternalModel})`
          : `Harici sunucu bağlı (${this.activeExternalModel})`,
      );
      return { baseUrl: this.getBaseUrl(settings), models: check.models, strata: check.strata || null };
    }

    if (this.proc && this.status === "ready") {
      const sameModel = this.activeConfig?.modelPath === settings.modelPath;
      const sameCtx = this.activeConfig?.contextSize === settings.contextSize;
      const sameGpu = this.activeConfig?.gpuLayers === String(settings.gpuLayers ?? "all");
      const sameServer = this.activeConfig?.serverPath === settings.llamaServerPath;
      if (sameModel && sameCtx && sameGpu && sameServer) {
        return { baseUrl: this.getBaseUrl(settings), models: [this.getModelId(settings)] };
      }
      await this.stop();
    }

    if (!settings.llamaServerPath || !fs.existsSync(settings.llamaServerPath)) {
      this.lastError = `llama-server.exe bulunamadı: ${settings.llamaServerPath || "(boş)"}. Ayarlar → Model & Motor bölümünden dosyayı seçin veya Harici API / CLI kullanın.`;
      this.setStatus("error", this.lastError);
      throw new Error(this.lastError);
    }
    if (!settings.modelPath || !fs.existsSync(settings.modelPath)) {
      this.lastError = `GGUF model dosyası bulunamadı: ${settings.modelPath || "(boş)"}. Ayarlar → Model & Motor bölümünden bir model seçin.`;
      this.setStatus("error", this.lastError);
      throw new Error(this.lastError);
    }

    const port = Number(settings.embeddedPort || 18432);
    const ctxSize = Number(settings.contextSize || 24576);
    const gpuLayers = String(settings.gpuLayers ?? "all");
    const serverDir = path.dirname(settings.llamaServerPath);

    const pathParts = [serverDir];
    if (settings.llamaVendorPath && fs.existsSync(settings.llamaVendorPath)) {
      pathParts.push(settings.llamaVendorPath);
    }
    if (process.env.PATH) {
      pathParts.push(process.env.PATH);
    }

    const env = {
      ...process.env,
      PATH: pathParts.join(path.delimiter),
    };

    const args = [
      "-m",
      settings.modelPath,
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "-ngl",
      gpuLayers,
      "--fit",
      "on",
      "-c",
      String(ctxSize),
      "--parallel",
      "1",
      "--jinja",
      "--reasoning",
      "auto",
      "--alias",
      embeddedModelAlias(settings),
    ];

    this.lastError = null;
    this.activeConfig = {
      modelPath: settings.modelPath,
      serverPath: settings.llamaServerPath,
      contextSize: ctxSize,
      gpuLayers,
      port,
    };
    this.setStatus(
      "starting",
      `${modelShortName(settings, 40)} motoru başlatılıyor (${llamaBackendLabel(settings)}, port ${port})...`,
    );
    this.onLog(`[LLM] Başlatılıyor: ${path.basename(settings.modelPath)} (ctx=${ctxSize}, ngl=${gpuLayers})`);

    this.proc = spawn(settings.llamaServerPath, args, {
      cwd: serverDir,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    const handleOutput = (chunk) => {
      const text = chunk.toString("utf8");
      for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        if (
          line.includes("error") ||
          line.includes("CUDA") ||
          line.includes("loaded") ||
          line.includes("listening") ||
          line.includes("offloaded") ||
          line.includes("kv_size") ||
          line.includes("VRAM")
        ) {
          this.onLog(`[llama] ${line}`);
        }
      }
    };

    this.proc.stdout.on("data", handleOutput);
    this.proc.stderr.on("data", handleOutput);

    let exitedEarly = false;
    let exitInfo = "";
    this.proc.once("exit", (code, signal) => {
      exitedEarly = true;
      exitInfo = `code=${code}, signal=${signal}`;
      if (this.status !== "stopped") {
        this.lastError = `llama-server kapandı (${exitInfo})`;
        this.setStatus("error", this.lastError);
        this.onLog(`[LLM] Süreç sonlandı: ${exitInfo}`);
      }
      this.proc = null;
    });

    const deadline = Date.now() + 120_000;
    while (Date.now() < deadline) {
      if (exitedEarly) {
        throw new Error(`Model motoru başlatılamadı (${exitInfo})`);
      }
      const health = await this.checkHealth(settings);
      if (health.ok) {
        this.lastError = null;
        this.setStatus(
          "ready",
          `${modelShortName(settings, 40)} Hazır (${ctxSize} bağlam, ${llamaBackendLabel(settings)})`,
        );
        this.onLog(`[LLM] Hazır: ${this.getBaseUrl(settings)}`);
        return { baseUrl: this.getBaseUrl(settings), models: health.models };
      }
      await new Promise((r) => setTimeout(r, 800));
    }

    await this.stop();
    this.lastError = "llama-server 120 saniye içinde hazır hale gelmedi.";
    this.setStatus("error", this.lastError);
    throw new Error(this.lastError);
  }

  async stop() {
    this.status = "stopped";
    const current = this.proc;
    this.proc = null;
    if (!current) {
      this.setStatus("stopped", "Motor durduruldu");
      return;
    }
    const pid = current.pid;
    try {
      current.kill("SIGTERM");
    } catch {
      // ignore
    }
    await new Promise((resolve) => {
      let done = false;
      let forceTimer = null;
      const finish = () => {
        if (!done) {
          done = true;
          if (forceTimer) clearTimeout(forceTimer);
          resolve();
        }
      };
      current.once("exit", finish);
      forceTimer = setTimeout(() => {
        if (done) return;
        if (process.platform === "win32" && pid) {
          execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => finish());
        } else {
          try {
            current.kill("SIGKILL");
          } catch {
            // ignore
          }
          finish();
        }
      }, 2500);
    });
    this.setStatus("stopped", "Motor durduruldu");
  }
}
