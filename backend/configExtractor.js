// Decompile Studio — config / denge dosyası çıkarımı.
//
// JSON (ScriptableObject benzeri), CSV ve XML içeriklerindeki sayıları yollarıyla
// birlikte arar. Bulunan her sayı kanıt defterine yazılmaya hazır bir kaynak
// olur; hiçbir sayı uydurulmaz.

import { hashText } from "./webSource.js";

function flattenJson(value, prefix = "$", out = []) {
  if (value == null) return out;
  if (typeof value === "number" && Number.isFinite(value)) {
    out.push({ path: prefix, value });
    return out;
  }
  if (typeof value === "string") {
    const numeric = value.trim();
    if (/^-?\d+(?:[.,]\d+)?$/.test(numeric)) {
      out.push({ path: prefix, value: Number(numeric.replace(",", ".")) });
    }
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => flattenJson(item, `${prefix}[${index}]`, out));
    return out;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      flattenJson(child, `${prefix}.${key}`, out);
    }
  }
  return out;
}

export function extractConfigNumbers({ content = "", format = "auto", max = 200 } = {}) {
  const text = String(content ?? "");
  const detected = format === "auto" ? detectFormat(text) : format;
  if (detected === "json") {
    try {
      return flattenJson(JSON.parse(text)).slice(0, max);
    } catch {
      return [];
    }
  }
  if (detected === "csv") {
    return extractCsv(text, max);
  }
  if (detected === "xml") {
    return extractXml(text, max);
  }
  return [];
}

function detectFormat(text) {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) return "json";
  if (/^<\?xml|<\w+[^>]*>/.test(trimmed)) return "xml";
  return "csv";
}

function extractCsv(text, max) {
  const lines = text.split(/\r?\n/).filter((line) => line.trim());
  if (lines.length < 2) return [];
  const headers = lines[0].split(",").map((cell) => cell.trim().replace(/^"|"$/g, ""));
  const out = [];
  const dataLines = lines.slice(1);
  for (let rowIdx = 0; rowIdx < dataLines.length; rowIdx += 1) {
    if (out.length >= max) break;
    const cells = dataLines[rowIdx].split(",").map((cell) => cell.trim().replace(/^"|"$/g, ""));
    for (let index = 0; index < headers.length; index += 1) {
      const raw = cells[index];
      if (raw == null || raw === "") continue;
      const value = Number(String(raw).replace(",", "."));
      if (Number.isFinite(value)) {
        out.push({ path: `satir[${rowIdx}].${headers[index] || index}`, value });
      }
    }
  }
  return out;
}

function extractXml(text, max) {
  const out = [];
  for (const match of text.matchAll(/<([\w.-]+)[^>]*>\s*(-?\d+(?:[.,]\d+)?)\s*<\/\1>/g)) {
    if (out.length >= max) break;
    out.push({ path: `xml.${match[1]}`, value: Number(match[2].replace(",", ".")) });
  }
  return out;
}

// Bulunan sayıları kanıt defterine yazmaya hazır kanıt nesnelerine çevirir.
export function configNumbersToEvidence({ name, numbers }) {
  const title = String(name || "config");
  return (Array.isArray(numbers) ? numbers : []).map((entry) => ({
    kind: "code",
    title: `${title} · ${entry.path}`,
    source: `config: ${title}`,
    content: `${entry.path} = ${entry.value}`,
    meta: {
      origin: "config",
      config: title,
      path: entry.path,
      value: entry.value,
      hash: hashText(`${title}|${entry.path}|${entry.value}`),
    },
  }));
}
