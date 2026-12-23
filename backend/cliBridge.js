import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

export const CLI_PROVIDERS = {
  opencode: {
    id: "opencode",
    label: "OpenCode CLI",
    binaries: ["opencode.cmd", "opencode.exe", "opencode"],
    exampleModel: "opencode/deepseek-v4.1-flash-free",
    hint: "OpenCode ücretsiz ve abonelik modelleri",
  },
  claude: {
    id: "claude",
    label: "Claude Code CLI",
    binaries: ["claude.exe", "claude.cmd", "claude"],
    exampleModel: "sonnet",
    hint: "Claude Pro/Max aboneliği (Claude Code CLI)",
  },
  gemini: {
    id: "gemini",
    label: "Gemini CLI",
    binaries: ["gemini.cmd", "gemini.exe", "gemini"],
    exampleModel: "pro",
    hint: "Google Gemini CLI hesap kotası",
  },
  codex: {
    id: "codex",
    label: "Codex CLI",
    binaries: ["codex.cmd", "codex.exe", "codex"],
    hint: "ChatGPT Plus/Pro aboneliği (Codex CLI)",
  },
};

const SAFE_MODEL = /^[A-Za-z0-9._:/-]{1,120}$/;
const ABORT_MSG = "İşlem kullanıcı tarafından durduruldu.";
const IS_WIN = process.platform === "win32";

export function resolveCliBinary(providerId, customPath = "") {
  if (customPath && customPath.trim() && fs.existsSync(customPath.trim())) {
    return path.resolve(customPath.trim());
  }
  const provider = CLI_PROVIDERS[providerId] || CLI_PROVIDERS.opencode;
  const home = os.homedir();
  const dirs = [
    ...(process.env.PATH || "").split(path.delimiter),
    path.join(home, "AppData", "Roaming", "npm"),
    path.join(home, ".local", "bin"),
    path.join(home, ".opencode", "bin"),
  ].filter(Boolean);

  const seen = new Set();
  for (const dir of dirs) {
    const key = IS_WIN ? dir.toLowerCase() : dir;
    if (seen.has(key)) continue;
    seen.add(key);
    for (const name of provider.binaries) {
      const candidate = path.join(dir, name);
      try {
        if (fs.existsSync(candidate)) return candidate;
      } catch {
        // ignore inaccessible directories
      }
    }
  }
  return null;
}

function killTree(proc) {
  if (!proc) return;
  if (IS_WIN && proc.pid) {
    try {
      const killer = spawn("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        windowsHide: true,
        detached: true,
        stdio: "ignore",
      });
      killer.on("error", () => {
        try {
          proc.kill("SIGTERM");
        } catch {
          // ignore
        }
      });
      killer.unref();
      return;
    } catch {
      // fallback below
    }
  }
  try {
    proc.kill("SIGTERM");
  } catch {
    // ignore
  }
}

export async function checkCliHealth(settings = {}) {
  const providerId = CLI_PROVIDERS[settings.cliProvider] ? settings.cliProvider : "opencode";
  const provider = CLI_PROVIDERS[providerId];
  const binary = resolveCliBinary(providerId, settings.cliBinaryPath || settings.cliPath || "");
  if (!binary) {
    return {
      ok: false,
      error: `${provider.label} bulunamadı. CLI'ı kurun veya Ayarlar → CLI Yolu alanına tam yolu girin.`,
    };
  }

  const modelLabel = String(settings.cliModel || "").trim() || `${provider.id}-cli`;
  const shell = IS_WIN && /\.(cmd|bat)$/i.test(binary);

  return new Promise((resolve) => {
    let out = "";
    let err = "";
    let done = false;
    const finish = (result) => {
      if (done) return;
      done = true;
      resolve(result);
    };

    let proc;
    try {
      proc = spawn(binary, ["--version"], {
        windowsHide: true,
        shell,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (e) {
      return finish({ ok: false, error: e.message });
    }

    const timer = setTimeout(() => {
      killTree(proc);
      finish({ ok: true, binary, version: "", models: [modelLabel] });
    }, 5000);

    proc.stdout.on("data", (d) => {
      out += d;
    });
    proc.stderr.on("data", (d) => {
      err += d;
    });

    proc.on("error", (e) => {
      clearTimeout(timer);
      if (e.code === "ENOENT" || e.code === "EACCES") {
        return finish({ ok: false, error: `${provider.label} çalıştırılamadı: ${e.message}` });
      }
      finish({ ok: true, binary, version: "", models: [modelLabel] });
    });

    proc.on("close", (code) => {
      clearTimeout(timer);
      const firstLine = (out || err).trim().split(/\r?\n/)[0] || "";
      finish({
        ok: true,
        binary,
        version: code === 0 ? firstLine : "",
        models: [modelLabel],
      });
    });
  });
}

const FENCE = "```";

export function buildCliPrompt(messages = [], tools = []) {
  const roleTag = { system: "SYSTEM", user: "USER", assistant: "ASSISTANT", tool: "TOOL" };
  const parts = messages.map((m) => {
    const role = String(m.role || "user").toLowerCase();
    const tag = roleTag[role] || role.toUpperCase();
    let body;
    if (typeof m.content === "string") {
      body = m.content;
    } else if (Array.isArray(m.content)) {
      body = m.content.map((p) => p.text || "").join("\n");
    } else {
      body = JSON.stringify(m.content ?? "");
    }
    const calls = (m.tool_calls || []).map((c) => `${FENCE}tool_call\n{"name": ${JSON.stringify(c.function.name)}, "arguments": ${c.function.arguments || "{}"}}\n${FENCE}`);
    return [`[${tag}]`, body, ...calls].filter(Boolean).join("\n");
  });

  if (tools.length > 0) {
    parts.push(
      [
        "[INSTRUCTIONS]",
        "You have no native function calls here; they fail. The tools below work only as text blocks.",
        "To call a tool, output a block exactly like this:",
        `${FENCE}tool_call`,
        '{"name": "<tool name>", "arguments": {...}}',
        FENCE,
        "Stop right after the block; the result arrives in the next message. Never write a tool result yourself.",
        "Available tools (JSON, one per line):",
        ...tools.map((t) => JSON.stringify(t.function || t)),
      ].join("\n"),
    );
  }

  return parts.join("\n\n");
}

export function parseCliToolCalls(text = "") {
  const toolCalls = [];
  const re = /```tool_call\s*([\s\S]*?)```/g;
  const cleanText = String(text).replace(re, (match, body) => {
    try {
      const obj = JSON.parse(body.trim());
      if (obj && typeof obj.name === "string") {
        toolCalls.push({
          id: `cli_tc_${toolCalls.length}`,
          type: "function",
          function: {
            name: obj.name,
            arguments: JSON.stringify(obj.arguments || {}),
          },
        });
        return "";
      }
    } catch {
      // keep raw text if JSON is malformed
    }
    return match;
  });
  return { cleanText: cleanText.trim(), toolCalls };
}

/**
 * OpenCode `--format json` satırlarını okur. Bazı modeller uygulamanın araçlarını metin bloğu yerine
 * doğrudan çağırıyor; OpenCode bunları "No tool named" ile reddeder. Listemizdeki adlar burada
 * gerçek çağrıya çevrilir, izin denetimi çağıranda aynen işler.
 */
export function createOpencodeReader(tools = [], onText = () => {}) {
  const known = new Set(tools.map((t) => (t.function || t).name));
  const out = { text: "", error: "", toolCalls: [], ready: false };
  let buffer = "";
  const readLine = (line) => {
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      event = null;
    }
    const part = event?.part;
    if (!event?.type) {
      out.text += line;
      onText(line);
    } else if (event.type === "text" && !out.toolCalls.length) {
      out.text += part?.text || "";
      onText((part?.text || "").split(`${FENCE}tool_call`)[0]);
    } else if (event.type === "error") {
      out.error = event.error?.message || "";
    } else if (event.type === "tool_use" && known.has(part?.tool)) {
      out.toolCalls.push({
        id: `cli_native_${out.toolCalls.length}`,
        type: "function",
        function: { name: part.tool, arguments: JSON.stringify(part.state?.input || {}) },
      });
    } else if (event.type === "step_finish" && out.toolCalls.length) out.ready = true;
  };
  return {
    out,
    push(chunk) {
      buffer += chunk;
      const lines = buffer.split(/(?<=\n)/);
      buffer = lines.at(-1).endsWith("\n") ? "" : lines.pop();
      lines.forEach(readLine);
    },
    end() {
      if (buffer) readLine(buffer);
      buffer = "";
    },
  };
}

// İstem, incelenen dosyadan gelen metin taşır: CLI bu metinle kandırılsa bile araç çalıştıramamalıdır.
// OpenCode 2 çalışma klasöründeki opencode.json'u uygulamıyor; yasak yalnızca ortam değişkeniyle işliyor (gerçek CLI ile denendi).
// permission: yerleşik araçları modele hiç göstermez; görürse uygulamanın araçlarını da onlar gibi çağırıp hata alıyordu.
const OPENCODE_LOCK = JSON.stringify({
  permission: { "*": "deny" },
  policies: ["tool.use", "mcp.use", "skill.use", "websearch.use"].map((action) => ({ action, resource: "*", effect: "deny" })),
});
const lockCapable = new Set();

/** Yasağı tanımayan eski OpenCode kilitsiz çalışırdı; sürümü doğrulanamayan da çalıştırılmaz. */
async function assertOpencodeLock(binary, settings) {
  if (lockCapable.has(binary)) return;
  const { version = "" } = await checkCliHealth(settings);
  if (!(Number(/(\d+)\.\d+/.exec(version)?.[1]) >= 2)) {
    throw new Error("Güvenlik kilidi için OpenCode 2 veya yenisi gerekli. OpenCode'u güncelleyip yeniden deneyin.");
  }
  lockCapable.add(binary);
}

export function buildCliArgs(providerId, model = "") {
  const modelArgs = (flag) => (model ? [flag, model] : []);
  const argsByProvider = {
    // Arka plan servisi yerine özel sunucu: yasak bu sürecin ortamından okunur.
    opencode: ["run", "--standalone", "--format", "json", ...modelArgs("--model")],
    claude: [
      "-p",
      ...modelArgs("--model"),
      ...["--tools", "", "--strict-mcp-config", "--safe-mode", "--disable-slash-commands", "--no-session-persistence"],
    ],
    gemini: [...modelArgs("-m"), "--approval-mode", "plan", "--skip-trust", "-e", "none", "-p", ""],
    codex: ["exec", ...modelArgs("-m"), "--sandbox", "read-only", "--skip-git-repo-check", "-"],
  };
  return argsByProvider[providerId] || argsByProvider.opencode;
}

export async function runCliCompletion({
  settings = {},
  messages = [],
  tools: toolList = null,
  signal = null,
  onToken = () => {},
} = {}) {
  const providerId = CLI_PROVIDERS[settings.cliProvider] ? settings.cliProvider : "opencode";
  const provider = CLI_PROVIDERS[providerId];
  const model = String(settings.cliModel || "").trim();
  const tools = toolList || []; // düzeltme ve özet turları null gönderir

  if (model && !SAFE_MODEL.test(model)) {
    throw new Error("Geçersiz CLI model adı.");
  }

  const useTestScript = Boolean(settings._testCliScript);
  const binary = useTestScript
    ? settings._testCliScript
    : resolveCliBinary(providerId, settings.cliBinaryPath || settings.cliPath || "");
  if (!binary) {
    throw new Error(`${provider.label} bulunamadı. Ayarlar → CLI Yolu alanını kontrol edin.`);
  }

  const cmd = useTestScript ? process.execPath : binary;
  const shell = !useTestScript && IS_WIN && /\.(cmd|bat)$/i.test(binary);
  const cliArgs = buildCliArgs(providerId, model);
  // cmd.exe boş argümanları düşürür; `--tools ""` ve `-p ""` ancak tırnaklı geçerse kalır.
  const finalArgs = useTestScript ? [settings._testCliScript, ...cliArgs] : shell ? cliArgs.map((a) => a || '""') : cliArgs;
  const prompt = buildCliPrompt(messages, tools);

  if (signal?.aborted) throw new Error(ABORT_MSG);

  if (providerId === "opencode" && !useTestScript) await assertOpencodeLock(binary, settings);
  // Her çağrı için boş geçici klasör; CLI proje dosyalarını veya talimat dosyalarını görmez.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "rea-cli-"));
  const removeCwd = () => fs.rm(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }, () => {});
  return new Promise((resolve, reject) => {
    let proc;
    let settled = false;
    let stdout = "";
    let stderr = "";
    const emit = (text) => {
      try {
        onToken(text);
      } catch {
        // ignore listener errors
      }
    };
    const reader = providerId === "opencode" ? createOpencodeReader(tools, emit) : null;

    const cleanup = () => {
      if (signal) signal.removeEventListener("abort", onAbort);
    };

    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      killTree(proc);
      reject(new Error(ABORT_MSG));
    };

    try {
      proc = spawn(cmd, finalArgs, {
        cwd,
        env: providerId === "opencode" ? { ...process.env, OPENCODE_CONFIG_CONTENT: OPENCODE_LOCK } : process.env,
        windowsHide: true,
        shell,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      removeCwd();
      return reject(e);
    }
    proc.once("close", removeCwd);
    proc.once("error", removeCwd);

    if (signal) signal.addEventListener("abort", onAbort, { once: true });

    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");

    proc.stdout.on("data", (chunk) => {
      if (!reader) {
        stdout += chunk;
        return emit(chunk);
      }
      reader.push(chunk);
      // Çağrı alındı; OpenCode aynı aracı yeniden denemesin diye süreç burada biter.
      if (reader.out.ready && !settled) {
        settled = true;
        cleanup();
        killTree(proc);
        resolve({ content: reader.out.text.trim(), reasoning: "", toolCalls: reader.out.toolCalls });
      }
    });
    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    proc.on("error", (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(e);
    });

    proc.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      reader?.end();
      if (reader) stdout = reader.out.text;
      if (reader?.out.toolCalls.length) return resolve({ content: stdout.trim(), reasoning: "", toolCalls: reader.out.toolCalls });
      if (code !== 0 || reader?.out.error) {
        const snippet = (reader?.out.error || stderr || stdout).trim().slice(-500);
        return reject(new Error(`${provider.label} çıkış kodu ${code}: ${snippet}`));
      }
      const { cleanText, toolCalls } = parseCliToolCalls(stdout);
      resolve({ content: cleanText, reasoning: "", toolCalls });
    });

    proc.stdin.on("error", () => {});
    proc.stdin.end(prompt);
  });
}

// Yalnızca eskimeyen takma adlar; OpenCode listesi canlı alınır, buradaki yedektir.
export const CLI_PRESET_MODELS = {
  opencode: [
    "opencode/deepseek-v4.1-flash-free",
    "opencode/mimo-v2.6-flash-free",
  ],
  claude: ["sonnet", "opus", "haiku"],
  gemini: ["auto", "pro", "flash", "flash-lite"],
  codex: [], // takma ad yok, sürümlü adlar eskiyor: CLI'ın kendi varsayılanı kullanılır
};

const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const OPENCODE_MODEL_RE = /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:@-]+$/;

function parseOpencodeModels(output) {
  const text = String(output || "").replace(ANSI_RE, "");
  const models = new Set();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line && OPENCODE_MODEL_RE.test(line)) models.add(line);
  }
  return [...models].sort();
}

function runOpencodeModels(binary) {
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };

    let child;
    try {
      child = spawn(binary, ["models"], {
        windowsHide: true,
        shell: IS_WIN && /\.(cmd|bat)$/i.test(binary),
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      return finish("");
    }

    timer = setTimeout(() => {
      try {
        killTree(child);
      } catch {
        // ignore
      }
      finish(out);
    }, 8000);

    child.stdout?.on("data", (chunk) => {
      out += chunk;
    });
    child.on("error", () => finish(""));
    child.on("close", () => finish(out));
  });
}

export async function listCliModels(settings = {}) {
  const providerId = String(settings.cliProvider || settings.providerId || settings.provider || "opencode").toLowerCase();

  if (providerId === "claude" || providerId === "gemini" || providerId === "codex") {
    return { ok: true, models: CLI_PRESET_MODELS[providerId], source: "preset" };
  }

  if (providerId !== "opencode") {
    return { ok: false, models: [], source: "preset", error: "Bilinmeyen CLI sağlayıcısı." };
  }

  if (typeof settings._testModelsOutput === "string") {
    const models = parseOpencodeModels(settings._testModelsOutput);
    return models.length >= 1
      ? { ok: true, models, source: "live" }
      : { ok: true, models: CLI_PRESET_MODELS.opencode, source: "preset" };
  }

  const binary = resolveCliBinary("opencode", settings.cliBinaryPath || settings.cliPath || "");
  if (!binary) {
    return {
      ok: false,
      models: CLI_PRESET_MODELS.opencode,
      source: "preset",
      error: "OpenCode CLI bulunamadı.",
    };
  }

  const output = await runOpencodeModels(binary);
  const models = parseOpencodeModels(output);
  return models.length >= 1
    ? { ok: true, models, source: "live" }
    : { ok: true, models: CLI_PRESET_MODELS.opencode, source: "preset" };
}
