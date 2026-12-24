// Dış araçların uygun sürümü "en yeni" değil, kurulu rea-agents'ın kabul ettiği sürümdür; sayılar ondan okunur.
import fs from "node:fs";
import path from "node:path";

const load = (file) => import(`rea-agents/dist/${file}`).catch(() => ({}));
const [{ JADX_RELEASE }, ghidra] = await Promise.all([load("android/JadxRelease.js"), load("ghidra/GhidraReleasePolicy.js")]);

const major = (version) => Number(String(version).match(/^\d+/)?.[0] ?? NaN);

/** Ghidra kendi en düşük Java sürümünü bildirir; kurulum yoksa REA'nın doğruladığı sürüm geçerlidir. */
export function requiredJavaMajor(ghidraDir) {
  try {
    const props = fs.readFileSync(path.join(ghidraDir, "Ghidra", "application.properties"), "utf8");
    const min = Number(props.match(/^application\.java\.min\s*=\s*(\d+)/m)?.[1]);
    if (min) return min;
  } catch {
    // kurulum yok ya da okunamadı
  }
  return ghidra.SUPPORTED_GHIDRA_JAVA_MAJOR ?? null;
}

/** Gereken sürüm ve indirme adresi; sınır koyulmayan araçta null. */
export function requiredTool(id, { ghidraDir } = {}) {
  if (id === "jadx" && JADX_RELEASE) return { version: JADX_RELEASE.version, url: JADX_RELEASE.url };
  if (id === "ghidra" && ghidra.SUPPORTED_GHIDRA_VERSION) {
    const version = ghidra.SUPPORTED_GHIDRA_VERSION;
    return { version, url: `https://github.com/NationalSecurityAgency/ghidra/releases/tag/Ghidra_${version}_build` };
  }
  if (id === "java") {
    const min = requiredJavaMajor(ghidraDir);
    return min ? { version: String(min), url: "" } : null;
  }
  return null;
}

/** true/false; sürüm ya da kural bilinmiyorsa null (kullanıcı boşuna uyarılmaz). */
export function isCompatible(id, version, options) {
  const required = requiredTool(id, options);
  if (!required || !version) return null;
  if (id === "jadx") return version === required.version;
  if (id === "ghidra") return ghidra.ghidraReleaseAccepted?.(version) ?? null;
  return major(version) >= major(required.version);
}

export const versionInName = (file) => (path.basename(file || "").match(/\d+\.\d+(?:\.\d+)?/) || [""])[0];

/** Uyumsuz olduğu bilinen yolları sona alır; kalan sıra korunur. */
export function preferCompatible(id, paths, options) {
  const bad = (p) => isCompatible(id, versionInName(p), options) === false;
  return [...paths.filter((p) => !bad(p)), ...paths.filter(bad)];
}

/** APK açılırken JADX'in neden çalışmadığını kullanıcıya anlatan uyarı. */
export function jadxWarning(error, jarPath) {
  const message = error?.message || String(error);
  const required = requiredTool("jadx");
  const found = message.match(/Expected engine \S+; JAR reported ([\w.-]*\w)/)?.[1];
  const missing = !found && ![jarPath, process.env.REA_JADX_MCP_JAR].some((p) => p && fs.existsSync(p));
  const base = { severity: "warning", detail: message };
  if (required && (found || missing)) {
    return {
      ...base,
      code: missing ? "apk_jadx_missing" : "apk_jadx_incompatible",
      title: missing ? `JADX kurulu değil, v${required.version} gerekli` : `JADX v${found} uyumsuz, v${required.version} gerekli`,
      detail: "Java kodu açılamaz; sınıf adları, manifest, uygulama metinleri ve native kod kullanılabilir. Doğru sürümü indirip Ayarlar > Araçlar bölümünde JADX yolunu seç.",
      downloadUrl: required.url,
    };
  }
  if (/time[d ]*\s?out|timeout/i.test(message)) {
    return { ...base, code: "apk_jadx_pkg_timeout", title: "JADX paket özeti zaman aşımına uğradı (yerel APK tarayıcı ile açıldı)" };
  }
  return { ...base, code: "apk_jadx_failed", title: "JADX çalışmadı (yerel APK tarayıcı ile açıldı)" };
}
