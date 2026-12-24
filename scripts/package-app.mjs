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

const binDir = path.join(appDir, "resources", "bin");
fs.mkdirSync(binDir, { recursive: true });
fs.copyFileSync(CORE_EXE, path.join(binDir, "rea-core.exe"));
const coreHash = crypto.createHash("sha256").update(fs.readFileSync(CORE_EXE)).digest("hex");
fs.writeFileSync(path.join(binDir, "rea-core.sha256"), `${coreHash}  rea-core.exe\n`);

// Kullanıcı verileri (sohbetler, projeler, kanıtlar) %APPDATA%\Decompile Studio
// altında tutulur; yeniden paketleme bu verilere dokunmaz.
console.log("[2/2] Hazır.");
console.log(`      Uygulama: ${exePath}`);
console.log(`      Veriler : ${packagedDataRoot(process.env.APPDATA || "")}`);
