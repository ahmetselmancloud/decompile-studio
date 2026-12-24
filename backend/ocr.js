// Decompile Studio — OCR adaptörü (Tesseract TSV).
//
// Tesseract yoksa çağıran taraf manuel transkripte düşer; bu modül "bozuk geri
// dönüş" üretmez, net `TESSERACT_MISSING`/`OCR_FAILED` hatası verir. Çıktı:
// metin, kelimeler, ortalama güven skoru ve sayı listesi.

import { execFile } from "node:child_process";
import fs from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const NUMBER_RE = /-?\d+(?:[.,]\d+)?/g;

export function findTesseract({ tesseractPath = "" } = {}) {
  const bin = String(tesseractPath || "").trim();
  if (bin && fs.existsSync(bin)) return bin;
  return "";
}

export function parseTesseractTsv(tsv) {
  const lines = String(tsv ?? "").split(/\r?\n/).filter(Boolean);
  const words = [];
  for (const line of lines.slice(1)) {
    const parts = line.split("\t");
    if (parts.length < 12) continue;
    if (Number(parts[0]) !== 5) continue; // yalnızca kelime satırları
    const conf = Number(parts[10]);
    const text = parts.slice(11).join("\t").trim();
    if (!text) continue;
    words.push({ text, conf: Number.isFinite(conf) ? conf : 0 });
  }
  const text = words.map((word) => word.text).join(" ");
  const avgConf = words.length
    ? Math.round(words.reduce((sum, word) => sum + word.conf, 0) / words.length)
    : 0;
  return { text, words, avgConfidence: avgConf };
}

export function extractNumbers(text) {
  const matches = String(text ?? "").match(NUMBER_RE) || [];
  return [...new Set(matches)];
}

// runImpl: testlerde sahte tesseract döndürmek için enjekte edilir.
export async function ocrImage({
  imagePath,
  language = "tur+eng",
  tesseractPath = "",
  runImpl = null,
} = {}) {
  const bin = findTesseract({ tesseractPath });
  if (!bin && !runImpl) {
    return {
      ok: false,
      code: "TESSERACT_MISSING",
      message:
        "Tesseract bulunamadı. Ayarlar → Tesseract Yolu alanına tesseract.exe seç (install: winget install tesseract-ocr). Yoksa ekran görüntüsüne manuel transkript gir.",
    };
  }
  if (!imagePath || !fs.existsSync(imagePath)) {
    return {
      ok: false,
      code: "IMAGE_MISSING",
      message: `OCR için görsel bulunamadı: ${imagePath || "(boş)"}`,
    };
  }

  const args = [imagePath, "stdout", "-l", language, "--dpi", "300", "tsv"];
  try {
    const tsv = runImpl
      ? await runImpl({ binary: bin || "tesseract", args, language, imagePath })
      : String(
          (
            await execFileAsync(bin, args, {
              timeout: 60_000,
              maxBuffer: 16 * 1024 * 1024,
              windowsHide: true,
            })
          ).stdout,
        );
    const parsed = parseTesseractTsv(tsv);
    return {
      ok: true,
      text: parsed.text,
      words: parsed.words,
      avgConfidence: parsed.avgConfidence,
      numbers: extractNumbers(parsed.text),
      language,
    };
  } catch (err) {
    return {
      ok: false,
      code: "OCR_FAILED",
      message: `OCR başarısız oldu: ${err?.message || err}`,
    };
  }
}
