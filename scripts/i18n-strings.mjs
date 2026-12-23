// Arayüzde görünen Türkçe metinleri kaynak koddan çıkarır; sözlük kapsam testi bunu kullanır.
import fs from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";

const TURKISH = /[çğıöşüÇĞİÖŞÜ]/;
const clean = (s) => s.replace(/\s+/g, " ").trim();

/** HTML parçasını metin düğümlerine ve görünen niteliklere ayırır; düz metni olduğu gibi döndürür. */
export function visibleParts(source) {
  if (!/<[a-z!/][^>]*>/i.test(source)) return [clean(source)];
  const html = source.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  const attrs = [...html.matchAll(/\s(?:title|placeholder|aria-label)="([^"]*)"/g)].map((m) => m[1]);
  const text = html.replace(/<(?:"[^"]*"|'[^']*'|[^'">])*>/g, "\n").split("\n\n").join("\n").split("\n");
  return [...attrs, ...text].map((t) => clean(t.replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<")));
}

/** Kaynaktaki dizgeler: { text, line }. Şablonlarda her ifade `{}` olur. */
export function sourceStrings(code) {
  const out = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach(visit);
    if (node.type === "ImportDeclaration") return;
    // Araç şemalarındaki açıklamaları yalnızca model okur.
    if (node.type === "ObjectProperty" && node.key.name === "description") return;
    if (node.type === "StringLiteral") out.push({ text: node.value, line: node.loc.start.line });
    if (node.type === "TemplateLiteral") out.push({ text: node.quasis.map((q) => q.value.cooked).join("{}"), line: node.loc.start.line });
    for (const [key, value] of Object.entries(node)) if (key !== "loc" && !key.endsWith("Comments")) visit(value);
  };
  visit(parse(code, { sourceType: "module" }).program);
  return out;
}

// Yalnızca modele giden metinler: bu dosyalar ve uzun komut metinleri çevrilmez.
const MODEL_ONLY = /(?:investigationMemory|structuredOutput|contextGuard)\.js$/;
const MAX_VISIBLE = 250;

export function turkishStrings(file) {
  if (MODEL_ONLY.test(file)) return [];
  const source = fs.readFileSync(file, "utf8");
  const raw = path.extname(file) === ".html" ? [{ text: source, line: 1 }] : sourceStrings(source);
  return raw.flatMap(({ text, line }) => visibleParts(text).map((part) => ({ text: part, line }))).filter(({ text }) => TURKISH.test(text) && text.length <= MAX_VISIBLE);
}
