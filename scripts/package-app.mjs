import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { packager } from "@electron/packager";
import { packagedDataRoot } from "../config/defaults.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = path.join(ROOT, "release");
const APP_NAME = "Decompile Studio";
const APP_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")).version;

const CORE_EXE = path.join(ROOT, "native", "rea-core", "target", "release", "rea-core.exe");

export function sha256Of(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * İmzalama sonrası nihai paketli ikili ve uygulama dosyalarından
 * `rea-core.sha256`, `SHA256SUMS.txt` ve `release-manifest.json` üretir.
 * ÖNEMLİ: `signFn` her zaman hash hesabından ÖNCE çalışmalıdır (imza baytları değiştirir).
 */
export function finalizePackagedIntegrity({
  appDir,
  exePath,
  coreSrcPath,
  appName = APP_NAME,
  appVersion = APP_VERSION,
  signed = false,
  signFn = null,
}) {
  const binDir = path.join(appDir, "resources", "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const packagedCore = path.join(binDir, "rea-core.exe");
  fs.copyFileSync(coreSrcPath, packagedCore);

  if (typeof signFn === "function") {
    for (const bin of [exePath, packagedCore]) signFn(bin);
  }

  const coreHash = sha256Of(packagedCore);
  fs.writeFileSync(path.join(binDir, "rea-core.sha256"), `${coreHash}  rea-core.exe\n`);

  const files = [
    { name: `${appName}.exe`, sha256: sha256Of(exePath), size: fs.statSync(exePath).size },
    { name: "resources/bin/rea-core.exe", sha256: coreHash, size: fs.statSync(packagedCore).size },
  ];
  for (const rel of ["resources/app/package.json", "resources/app/electron/main.js", "resources/app/electron/preload.cjs"]) {
    const full = path.join(appDir, rel);
    if (fs.existsSync(full)) {
      files.push({ name: rel, sha256: sha256Of(full), size: fs.statSync(full).size });
    }
  }

  const manifest = {
    app: appName,
    version: appVersion,
    platform: "win32",
    arch: "x64",
    generatedAt: new Date().toISOString(),
    signed: Boolean(signed),
    files,
  };
  fs.writeFileSync(path.join(appDir, "SHA256SUMS.txt"), files.map((f) => `${f.sha256}  ${f.name}`).join("\n") + "\n");
  fs.writeFileSync(path.join(appDir, "release-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return { manifest, packagedCore, coreHash };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  if (!fs.existsSync(CORE_EXE)) {
    throw new Error(`rea-core.exe yok: ${CORE_EXE}\nÖnce "npm run build:core" çalıştırın.`);
  }

  console.log("[1/2] Electron uygulaması paketleniyor...");
  const [appDir] = await packager({
    dir: ROOT,
    name: APP_NAME,
    platform: "win32",
    arch: "x64",
    out: OUT_DIR,
    overwrite: true,
    asar: false,
    prune: true,
    icon: path.join(ROOT, "build", "icon.ico"),
    appVersion: APP_VERSION,
    appCopyright: "Decompile Studio",
    win32metadata: {
      CompanyName: "Decompile Studio",
      FileDescription: "Decompile Studio - Tersine Muhendislik ve Arastirma Asistani",
      ProductName: APP_NAME,
      InternalName: APP_NAME,
      OriginalFilename: `${APP_NAME}.exe`,
    },
    ignore: [
      /^\/release($|\/)/,
      /^\/workspace($|\/)/,
      /^\/docs($|\/)/,
      /^\/native($|\/)/,
      /^\/scripts($|\/)/,
      /^\/build($|\/)/,
      /^\/\.git($|\/)/,
      /^\/Decompile Studio\.bat$/,
      /^\/package-lock\.json$/,
      /^\/config\/user-settings\.json$/,
    ],
  });

  const exePath = path.join(appDir, `${APP_NAME}.exe`);
  if (!fs.existsSync(exePath)) {
    throw new Error(`Paket çıktısında exe bulunamadı: ${exePath}`);
  }

  // Opsiyonel kod imzalama: hash'ten ÖNCE çalışır (imza dosya baytlarını değiştirir).
  const signed = Boolean(process.env.SIGNTOOL_PFX || process.env.SIGNTOOL_CERT_SHA1);
  let signFn = null;
  if (signed) {
    const { execFileSync } = await import("node:child_process");
    const signArgs = ["sign", "/fd", "SHA256", "/tr", process.env.SIGNTOOL_TIMESTAMP || "http://timestamp.digicert.com", "/td", "SHA256"];
    if (process.env.SIGNTOOL_PFX) signArgs.push("/f", process.env.SIGNTOOL_PFX);
    if (process.env.SIGNTOOL_CERT_SHA1) signArgs.push("/sha1", process.env.SIGNTOOL_CERT_SHA1);
    signFn = (bin) => execFileSync("signtool.exe", [...signArgs, bin], { stdio: "inherit" });
  }

  finalizePackagedIntegrity({ appDir, exePath, coreSrcPath: CORE_EXE, signed, signFn });

  // Kullanıcı verileri (sohbetler, projeler, kanıtlar) %APPDATA%\Decompile Studio
  // altında tutulur; yeniden paketleme bu verilere dokunmaz.
  console.log("[2/2] Hazır.");
  console.log(`      Uygulama: ${exePath}`);
  console.log(`      Manifest: ${path.join(appDir, "SHA256SUMS.txt")}`);
  console.log(`      Veriler : ${packagedDataRoot(process.env.APPDATA || "")}`);
}
