import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { PROJECT_ROOT } from "../config/defaults.js";

const require = createRequire(import.meta.url);

function resolveNodeExecutable() {
  const candidates = [
    "C:\\Program Files\\nodejs\\node.exe",
    "C:\\Program Files (x86)\\nodejs\\node.exe",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return "node";
}

function resolveReaEntrypoint() {
  const localPath = path.join(PROJECT_ROOT, "node_modules", "rea-agents", "scripts", "rea.mjs");
  if (fs.existsSync(localPath)) return localPath;
  try {
    const pkgPath = require.resolve("rea-agents/package.json");
    const candidate = path.join(path.dirname(pkgPath), "scripts", "rea.mjs");
    if (fs.existsSync(candidate)) return candidate;
  } catch {
    // ignore
  }
  throw new Error("rea-agents paketi bulunamadı. `npm install` çalıştırın.");
}

export function buildReaEnv(settings) {
  const env = { ...process.env };
  const pathAdditions = [];

  if (settings.javaHome && fs.existsSync(settings.javaHome)) {
    env.JAVA_HOME = settings.javaHome;
    const javaBin = path.join(settings.javaHome, "bin");
    if (fs.existsSync(javaBin)) pathAdditions.push(javaBin);
  }
  if (settings.ghidraInstallDir && fs.existsSync(settings.ghidraInstallDir)) {
    env.GHIDRA_INSTALL_DIR = settings.ghidraInstallDir;
  }
  if (settings.jadxMcpJar && fs.existsSync(settings.jadxMcpJar)) {
    env.REA_JADX_MCP_JAR = settings.jadxMcpJar;
  }
  if (settings.adbPath && fs.existsSync(settings.adbPath)) {
    env.REA_ADB_PATH = settings.adbPath;
    pathAdditions.push(path.dirname(settings.adbPath));
  }

  if (pathAdditions.length > 0) {
    env.PATH = [...pathAdditions, env.PATH || ""].filter(Boolean).join(path.delimiter);
  }

  // Electron parent env may set ELECTRON_RUN_AS_NODE; never leak it into external node
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

export class ReaClientManager {
  constructor(onLog = () => {}, onStatus = () => {}) {
    this.onLog = onLog;
    this.onStatus = onStatus;
    this.client = null;
    this.transport = null;
    this.status = "stopped"; // stopped | starting | ready | error
    this.availableTools = new Set();
    this.detailTools = new Set();
    this.lastSettingsKey = "";
  }

  setStatus(status, detail = "") {
    this.status = status;
    this.onStatus({ status, detail, toolCount: this.availableTools.size });
  }

  settingsSignature(settings) {
    return JSON.stringify([
      settings.adbPath,
      settings.ghidraInstallDir,
      settings.javaHome,
      settings.jadxMcpJar,
    ]);
  }

  async ensureConnected(settings) {
    const sig = this.settingsSignature(settings);
    if (this.client && this.status === "ready" && sig === this.lastSettingsKey) {
      return this.client;
    }
    if (this.client) {
      await this.close();
    }

    const nodeExe = resolveNodeExecutable();
    const reaScript = resolveReaEntrypoint();
    const env = buildReaEnv(settings);

    this.setStatus("starting", "REA MCP sunucusu bağlanıyor...");
    this.onLog(`[REA] Başlatılıyor: ${nodeExe} ${reaScript} mcp`);

    const transport = new StdioClientTransport({
      command: nodeExe,
      args: [reaScript, "mcp"],
      env,
      stderr: "pipe",
      maxBufferSize: 64 * 1024 * 1024,
    });

    if (transport.stderr) {
      transport.stderr.on("data", (chunk) => {
        const text = chunk.toString("utf8").trim();
        if (text) this.onLog(`[REA stderr] ${text.slice(0, 400)}`);
      });
    }

    const client = new Client(
      { name: "rea-studio", version: "1.0.0" },
      { capabilities: {} },
    );

    transport.onclose = () => {
      if (this.status !== "stopped") {
        this.setStatus("stopped", "REA bağlantısı kapandı");
      }
    };
    transport.onerror = (err) => {
      this.onLog(`[REA error] ${err?.message || String(err)}`);
    };

    try {
      await client.connect(transport);
      const listRes = await client.listTools();
      this.availableTools = new Set((listRes?.tools || []).map((t) => t.name));
      this.detailTools = new Set(
        (listRes?.tools || []).filter((t) => t.inputSchema?.properties?.detail?.enum?.includes("complete")).map((t) => t.name),
      );
      this.client = client;
      this.transport = transport;
      this.lastSettingsKey = sig;
      this.setStatus("ready", `REA Hazır (${this.availableTools.size} araç)`);
      this.onLog(`[REA] Bağlandı: ${this.availableTools.size} MCP aracı yüklendi.`);
      return this.client;
    } catch (err) {
      this.setStatus("error", err?.message || String(err));
      try {
        await transport.close();
      } catch {
        // ignore
      }
      throw err;
    }
  }

  parseToolResult(rawResult) {
    const texts = [];
    if (Array.isArray(rawResult?.content)) {
      for (const item of rawResult.content) {
        if (item?.type === "text" && typeof item.text === "string") {
          texts.push(item.text);
        }
      }
    }
    const joinedText = texts.join("\n").trim();

    let parsed = rawResult?.structuredContent;
    if (parsed === undefined && joinedText) {
      try {
        parsed = JSON.parse(joinedText);
      } catch {
        parsed = null;
      }
    }

    if (rawResult?.isError) {
      const msg =
        parsed?.error?.message ||
        parsed?.message ||
        joinedText ||
        "REA aracı hata döndürdü.";
      // REA genel bir cümle döner; asıl neden (ör. yanlış JADX sürümü) details.reason içindedir.
      const reason = parsed?.error?.details?.reason;
      const err = new Error(typeof reason === "string" && !msg.includes(reason) ? `${msg} ${reason}` : msg);
      err.reaData = parsed;
      throw err;
    }

    return {
      raw: rawResult,
      data: parsed,
      text: joinedText,
    };
  }

  async callTool(settings, name, args = {}, timeoutMs = 240_000) {
    const client = await this.ensureConnected(settings);
    // rea-agents 7: detail verilmezse 32 KB üstü sonuç sessizce özete iner; uygulama tam sonuç bekler.
    if (this.detailTools.has(name) && args.detail === undefined) args = { ...args, detail: "complete" };
    this.onLog(`[REA ->] ${name}(${JSON.stringify(args).slice(0, 180)})`);
    const result = await client.callTool(
      { name, arguments: args },
      {
        timeout: timeoutMs,
        resetTimeoutOnProgress: true,
        maxTotalTimeout: Math.max(timeoutMs * 2, 600_000),
      },
    );
    const parsed = this.parseToolResult(result);
    return parsed;
  }

  async close() {
    this.status = "stopped";
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    this.availableTools.clear();

    try {
      if (client) await client.close();
    } catch {
      // ignore
    }
    try {
      if (transport) await transport.close();
    } catch {
      // ignore
    }
    this.setStatus("stopped", "REA durduruldu");
  }
}
