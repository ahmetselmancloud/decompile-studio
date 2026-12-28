// Arayüzde görünen Türkçe metinleri kaynak koddan çıkarır; sözlük kapsam testi bunu kullanır.
import fs from "node:fs";
import path from "node:path";
import { parse } from "@babel/parser";
import { EN } from "../ui/lib/en.js";

const TURKISH = /[çğıöşüÇĞİÖŞÜ]/;
// "Eklenen" gibi sade harfli metinler için: sözlüğün Türkçe tarafında geçen, İngilizce tarafında hiç geçmeyen sözcükler.
const words = (s) => s.toLowerCase().match(/[a-zçğıöşü]{4,}/g) ?? [];
const english = new Set(Object.values(EN).flatMap(words));
const turkishWords = new Set(Object.keys(EN).flatMap(words).filter((w) => !english.has(w)));
const clean = (s) => s.replace(/\s+/g, " ").trim();

/** HTML parçasını metin düğümlerine ve görünen niteliklere ayırır; düz metni olduğu gibi döndürür. */
export function visibleParts(source) {
  if (!/<[a-z!/][^>]*>/i.test(source)) return [clean(source)];
  const html = source.replace(/<!--[\s\S]*?-->|<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  const attrs = [...html.matchAll(/\s(?:title|placeholder|aria-label)="([^"]*)"/g)].map((m) => m[1]);
  const text = html.replace(/<(?:"[^"]*"|'[^']*'|[^'">])*>/g, "\n").split("\n\n").join("\n").split("\n");
  return [...attrs, ...text].map((t) => clean(t.replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<")));
}

/** Kaynaktaki dizgeler: { text, line, viaTr }. viaTr: metin doğrudan tr() içinde, yani kesin ekrana çıkar. Şablonlarda her ifade `{}` olur. */
export function sourceStrings(code) {
  const out = [];
  const visit = (node, viaTr = false) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) return node.forEach((child) => visit(child, viaTr));
    if (node.type === "ImportDeclaration") return;
    // Araç şemalarındaki açıklamaları yalnızca model okur.
    if (node.type === "ObjectProperty" && node.key.name === "description") return;
    if (node.type === "StringLiteral") out.push({ text: node.value, line: node.loc.start.line, viaTr });
    if (node.type === "TemplateLiteral") out.push({ text: node.quasis.map((q) => q.value.cooked).join("{}"), line: node.loc.start.line, viaTr });
    if (node.type === "CallExpression" && node.callee.name === "tr") return visit(node.arguments, true);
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
  const html = path.extname(file) === ".html";
  const raw = html ? [{ text: source, line: 1 }] : sourceStrings(source);
  // Koddaki tek sözcük çoğunlukla arama anahtarı veya dosya adıdır; HTML'de ve tr() içinde ise ekrana çıkar.
  const isTurkish = (text, viaTr) => TURKISH.test(text) || (viaTr && /[a-z]{2}/i.test(text)) ||
    ((html || /\S\s+\S/.test(text)) && words(text).some((w) => turkishWords.has(w)));
  return raw
    .flatMap(({ text, line, viaTr }) => visibleParts(text).map((part) => ({ text: part, line, viaTr })))
    .filter(({ text, viaTr }) => isTurkish(text, viaTr) && text.length <= MAX_VISIBLE);
}
