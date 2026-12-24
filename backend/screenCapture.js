// Decompile Studio — ADB ekran görüntüsü yakalama.
//
// `adb -s <cihaz> exec-out screencap -p` çıktısı doğrudan PNG olarak proje
// klasörüne yazılır; dosya yolu ve hash kanıt meta'sına gider. Cihaz/emülatör
// kullanıcı tarafından soldan seçilir; hatalar düz mesajla döner.

import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function safeSerial(serial) {
  return String(serial).replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80) || "cihaz";
}

export async function captureAdbScreenshot({
  adbPath,
  serial,
  outDir,
  timeoutMs = 30_000,
  runImpl = null,
} = {}) {
  const cleanSerial = String(serial || "").trim();
  if (!cleanSerial) throw new Error("Cihaz/emülatör seçilmedi. Sol panelden bir cihaz seç.");
  const bin = String(adbPath || "").trim();
  if (!bin) {
    throw new Error("ADB yolu tanımlı değil. Ayarlar → ADB Yolu alanına platform-tools/adb.exe'yi yaz.");
  }
  if (!fs.existsSync(bin)) {
    throw new Error(`ADB bulunamadı: ${bin}. Ayarlar → ADB Yolu'nu kontrol et.`);
  }
  const dir = String(outDir || "").trim();
  if (!dir) throw new Error("Kayıt klasörü tanımlı değil.");

  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const filePath = path.join(dir, `ekran_${safeSerial(cleanSerial)}_${stamp}.png`);

  const runner =
    runImpl ||
    (async (args, options) => {
      const { stdout } = await execFileAsync(bin, args, {
        ...options,
        encoding: "buffer",
        timeout: timeoutMs,
        maxBuffer: 32 * 1024 * 1024,
      });
      return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
    });

  let buffer;
  try {
    buffer = await runner(["-s", cleanSerial, "exec-out", "screencap", "-p"], {
      timeout: timeoutMs,
    });
  } catch (err) {
    const message = err?.message || String(err);
    if (/ENOENT/i.test(message)) {
      throw new Error(`ADB çalıştırılamadı: ${bin} (${message})`);
    }
    if (/timeout/i.test(message)) {
      throw new Error(`Ekran görüntüsü zaman aşımına uğradı (${timeoutMs} ms). Cihaz kilitli veya bağlantı zayıf olabilir.`);
    }
    throw new Error(`Ekran görüntüsü alınamadı (${cleanSerial}): ${message}`);
  }

  if (!Buffer.isBuffer(buffer)) buffer = Buffer.from(String(buffer ?? ""), "binary");
  if (buffer.length < 64) {
    throw new Error("ADB ekran görüntüsü boş döndü. Cihaz bağlı mı ve ekran kilidi açık mı?");
  }
  const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (!buffer.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error("ADB geçerli bir PNG döndürmedi. Cihaz ekranı kapalıysa veya screencap desteklenmiyorsa oluşabilir.");
  }

  fs.writeFileSync(filePath, buffer);
  return { path: filePath, bytes: buffer.length, serial: cleanSerial };
}
