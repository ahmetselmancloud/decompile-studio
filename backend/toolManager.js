import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { isCompatible, preferCompatible, requiredTool } from "./toolCompatibility.js";

const URLS = {
  adbZip: "https://dl.google.com/android/repository/platform-tools-latest-windows.zip",
  adbRelease: "https://developer.android.com/tools/releases/platform-tools",
  ghidraRelease: "https://github.com/NationalSecurityAgency/ghidra/releases/latest",
  jadxRelease: "https://github.com/1013503897/jadx-headless-mcp/releases/latest",
  javaPage: "https://adoptium.net/temurin/releases/?version=25&os=windows&arch=x64",
  tesseractRelease: "https://github.com/UB-Mannheim/tesseract/releases/latest"
};

const HOME = process.env.USERPROFILE || os.homedir();
const LOCAL = process.env.LOCALAPPDATA || path.join(HOME, "AppData", "Local");

const exists = (p) => {
  try { return !!p && fs.existsSync(p); } catch { return false; }
};

function run(cmd, args = [], timeout = 2500) {
  try {
    const out = execFileSync(cmd, args, { timeout, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    return String(out || "");
  } catch (e) {
    return String((e && (e.stdout || e.stderr)) || "");
  }
}

function where(name) {
  try {
    const out = execFileSync("where", [name], { timeout: 2500, windowsHide: true, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

function listDir(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; }
}

function parseVer(v) {
  const m = String(v || "").match(/(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  return m ? [Number(m[1]), Number(m[2] || 0), Number(m[3] || 0)] : null;
}

export function compareSemver(a, b) {
  const x = parseVer(a);
  const y = parseVer(b);
  if (!x && !y) return 0;
  if (!x) return -1;
  if (!y) return 1;
  for (let i = 0; i < 3; i++) {
    if (x[i] !== y[i]) return x[i] > y[i] ? 1 : -1;
  }
  return 0;
}
const compareVersions = compareSemver;

function newest(names) {
  return [...names].sort((a, b) => compareSemver(b.ver, a.ver) || b.name.localeCompare(a.name));
}

function newestDirs(root, regex) {
  const items = listDir(root)
    .filter((d) => d.isDirectory() && regex.test(d.name))
    .map((d) => ({ name: d.name, full: path.join(root, d.name), ver: (d.name.match(/(\d+\.\d+(?:\.\d+)?)/) || [])[1] || "" }));
  return newest(items).map((i) => i.full);
}

function newestFiles(root, regexes) {
  const items = listDir(root)
    .filter((d) => d.isFile() && regexes.some((r) => r.test(d.name)))
    .map((d) => ({ name: d.name, full: path.join(root, d.name), ver: (d.name.match(/(\d+\.\d+(?:\.\d+)?)/) || [])[1] || "" }));
  return newest(items).map((i) => i.full);
}

function firstExisting(list, check = exists) {
  for (const p of list) if (p && check(p)) return p;
  return "";
}

function detectAdb(s) {
  const p = firstExisting([
    s.adbPath, ...where("adb"),
    path.join(LOCAL, "Android", "Sdk", "platform-tools", "adb.exe"),
    "C:\\Tools\\platform-tools\\adb.exe",
    path.join(HOME, "scoop", "shims", "adb.exe"),
    "C:\\ProgramData\\chocolatey\\bin\\adb.exe"
  ]);
  const version = p ? (run(p, ["--version"]).match(/Android Debug Bridge version\s+(\d+\.\d+(?:\.\d+)?)/i) || [])[1] || "" : "";
  return { path: p, installedVersion: version };
}

function detectGhidra(s) {
  const isGhidra = (d) => exists(path.join(d, "ghidraRun.bat")) || exists(path.join(d, "Ghidra"));
  const roots = ["C:\\Tools", "C:\\Program Files", path.join(HOME, "Tools")];
  const candidates = [s.ghidraInstallDir, process.env.GHIDRA_INSTALL_DIR];
  for (const r of roots) candidates.push(...newestDirs(r, /^ghidra_/i));
  candidates.push(path.join(HOME, "scoop", "apps", "ghidra", "current"));
  candidates.push(...newestDirs("D:\\Tools", /^ghidra_/i));
  const p = firstExisting(preferCompatible("ghidra", candidates), isGhidra);
  let version = p ? (path.basename(p).match(/ghidra_(\d+\.\d+(?:\.\d+)?)/i) || [])[1] || "" : "";
  if (p && !version) {
    try {
      const props = fs.readFileSync(path.join(p, "Ghidra", "application.properties"), "utf8");
      version = (props.match(/^application\.version\s*=\s*(.+)$/m) || [])[1]?.trim() || "";
    } catch { /* ignore */ }
  }
  return { path: p, installedVersion: version };
}

function detectJava(s, options) {
  const hasJava = (d) => exists(path.join(d, "bin", "java.exe"));
  const candidates = [s.javaHome, process.env.JAVA_HOME];
  for (const r of ["C:\\Tools", "C:\\Program Files\\Eclipse Adoptium", "C:\\Program Files\\Java", "C:\\Program Files\\Microsoft"]) {
    candidates.push(...newestDirs(r, /^jdk-?/i));
  }
  for (const w of where("java")) {
    if (/\\bin\\java\.exe$/i.test(w)) candidates.push(path.dirname(path.dirname(w)));
  }
  const p = firstExisting(preferCompatible("java", candidates, options), hasJava);
  let version = "";
  if (p) {
    const out = run(path.join(p, "bin", "java.exe"), ["-version"]);
    version =
      (out.match(/version "(\d+(?:\.\d+){0,2})/i) || out.match(/(\d+\.\d+\.\d+)/) || [])[1] ||
      (path.basename(p).match(/jdk-?(\d+(?:\.\d+){0,2})/i) || [])[1] ||
      "";
  }
  return { path: p, installedVersion: version };
}

function detectJadx(s) {
  const candidates = [s.jadxMcpJar];
  for (const r of ["C:\\Tools\\rea-android", "C:\\Tools\\jadx", path.join(HOME, ".rea")]) {
    candidates.push(...newestFiles(r, [/^jadx-headless-mcp.*\.jar$/i]));
    candidates.push(...newestFiles(r, [/^jadx.*\.jar$/i]));
  }
  const p = firstExisting(preferCompatible("jadx", candidates));
  const version = p ? (path.basename(p).match(/(\d+\.\d+(?:\.\d+)?)/) || [])[1] || "" : "";
  return { path: p, installedVersion: version };
}

function detectTesseract(s) {
  const candidates = [s.tesseractPath, process.env.TESSERACT_PATH, ...where("tesseract"),
    "C:\\Program Files\\Tesseract-OCR\\tesseract.exe",
    "C:\\Program Files (x86)\\Tesseract-OCR\\tesseract.exe"];
  for (const d of newestDirs("C:\\Tools", /^tesseract/i)) candidates.push(path.join(d, "tesseract.exe"));
  candidates.push(path.join(HOME, "scoop", "shims", "tesseract.exe"));
  const p = firstExisting(candidates);
  const version = p ? (run(p, ["--version"]).match(/tesseract\s+v?(\d+\.\d+(?:\.\d+)?)/i) || [])[1] || "" : "";
  return { path: p, installedVersion: version };
}

export async function detectExternalTools(currentSettings = {}) {
  const s = currentSettings || {};
  const defs = [
    { id: "adb", name: "ADB (Android Platform Tools)", settingKey: "adbPath", detect: detectAdb, downloadUrl: URLS.adbZip, releaseUrl: URLS.adbRelease },
    { id: "ghidra", name: "Ghidra", settingKey: "ghidraInstallDir", detect: detectGhidra, downloadUrl: URLS.ghidraRelease, releaseUrl: URLS.ghidraRelease },
    { id: "java", name: "JDK 25 LTS (Java)", settingKey: "javaHome", detect: detectJava, downloadUrl: URLS.javaPage, releaseUrl: URLS.javaPage },
    { id: "jadx", name: "JADX MCP / JADX", settingKey: "jadxMcpJar", detect: detectJadx, downloadUrl: URLS.jadxRelease, releaseUrl: URLS.jadxRelease },
    { id: "tesseract", name: "Tesseract OCR", settingKey: "tesseractPath", detect: detectTesseract, downloadUrl: URLS.tesseractRelease, releaseUrl: URLS.tesseractRelease }
  ];
  // Gereken Java sürümünü seçilen Ghidra belirler; defs'te Ghidra Java'dan önce gelir.
  const options = { ghidraDir: s.ghidraInstallDir };
  const tools = defs.map(({ detect, ...meta }) => {
    let r = { path: "", installedVersion: "" };
    try { r = detect(s, options); } catch { /* defensive */ }
    if (meta.id === "ghidra" && r.path) options.ghidraDir = r.path;
    const required = requiredTool(meta.id, options);
    return {
      ...meta,
      downloadUrl: required?.url || meta.downloadUrl,
      path: r.path || "",
      found: !!r.path,
      installedVersion: r.installedVersion || "",
      requiredVersion: required?.version || "",
      compatible: r.path ? isCompatible(meta.id, r.installedVersion, options) : null,
    };
  });
  return { ok: true, tools, ghidraDir: options.ghidraDir };
}

async function fetchJson(url) {
  const res = await fetch(url, {
    signal: AbortSignal.timeout(6000),
    headers: { Accept: "application/json", "User-Agent": "Decompile-Studio" }
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}

const zipAsset = (j) => (j?.assets || []).find((a) => /\.zip$/i.test(a?.name || ""))?.browser_download_url || "";

const fetchers = {
  async ghidra() {
    const j = await fetchJson("https://api.github.com/repos/NationalSecurityAgency/ghidra/releases/latest");
    return { version: (String(j.tag_name || "").match(/(\d+\.\d+(?:\.\d+)?)/) || [])[1] || "", url: zipAsset(j) };
  },
  async jadx() {
    // REA, JADX'in kendisini değil bu MCP JAR'ını kullanır; sürüm numaraları farklıdır.
    const j = await fetchJson("https://api.github.com/repos/1013503897/jadx-headless-mcp/releases/latest");
    const pick = (j?.assets || []).find((a) => /^jadx-headless-mcp.*\.jar$/i.test(a?.name || ""));
    return { version: (String(j.tag_name || "").match(/(\d+\.\d+(?:\.\d+)?)/) || [])[1] || "", url: pick?.browser_download_url || "" };
  },
  async java() {
    // Ghidra 12.2: application.java.min=25
    const j = await fetchJson("https://api.adoptium.net/v3/assets/latest/25/hotspot?os=windows&architecture=x64&image_type=jdk");
    const a = Array.isArray(j) ? j[0] : null;
    const semver = String(a?.version?.semver || "");
    const version = (semver.match(/(\d+\.\d+\.\d+)/) || [])[1] || "";
    const pkg = a?.binary?.installer || null;
    const url = pkg?.link && /\.msi$/i.test(pkg.link) ? pkg.link : "";
    return { version, url };
  },
  async tesseract() {
    const j = await fetchJson("https://api.github.com/repos/UB-Mannheim/tesseract/releases/latest");
    const setup = (j?.assets || []).find((a) => /^tesseract-ocr-w64-setup.*\.exe$/i.test(a?.name || ""));
    return { version: (String(j.tag_name || "").match(/(\d+\.\d+(?:\.\d+)?)/) || [])[1] || "", url: setup?.browser_download_url || URLS.tesseractRelease };
  },
  async adb() {
    return { version: "", url: URLS.adbZip };
  }
};

export async function checkToolUpdates(currentSettings = {}) {
  const detected = await detectExternalTools(currentSettings);
  const results = await Promise.allSettled(
    detected.tools.map((t) => (fetchers[t.id] ? fetchers[t.id]() : Promise.reject(new Error("no fetcher"))))
  );
  const tools = detected.tools.map((tool, i) => {
    const r = results[i];
    const ok = r.status === "fulfilled" && r.value;
    const latestVersion = ok ? r.value.version || "" : "";
    // REA'nın kabul etmediği yeni sürüm önerilmez; indirme gereken sürüme gider.
    const latestSupported = isCompatible(tool.id, latestVersion, { ghidraDir: detected.ghidraDir }) !== false;
    const downloadUrl = (ok && latestSupported && r.value.url) || tool.downloadUrl;
    const checkedOnline = !!ok && (tool.id === "adb" ? true : !!latestVersion);
    let status;
    let updateAvailable = false;
    if (!tool.found) {
      status = "missing";
    } else if (tool.compatible === false) {
      status = "incompatible";
    } else if (latestVersion && tool.installedVersion) {
      updateAvailable = latestSupported && compareVersions(latestVersion, tool.installedVersion) > 0;
      status = updateAvailable ? "outdated" : "up-to-date";
    } else {
      status = "installed";
    }
    return { ...tool, latestVersion, latestSupported, updateAvailable, status, downloadUrl, checkedOnline };
  });
  return { ok: true, tools };
}
