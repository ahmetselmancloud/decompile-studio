// Kaynak dil Türkçedir; İngilizce modda metin ekrana (veya yanıta) çıkarken sözlükten çevrilir.
// Ana süreç ve arayüz aynı modülü kullanır.
import { EN } from "./en.js";

const TURKISH = /[çğıöşüÇĞİÖŞÜ]/;
const PLACEHOLDER = /\{\}/;
const MAX_CACHE = 5000;
let language = "tr";

const patterns = Object.entries(EN)
  .filter(([source]) => PLACEHOLDER.test(source))
  // Sabit kısmı uzun olan kalıp daha belirlidir, önce denenir.
  .sort(([a], [b]) => b.replaceAll("{}", "").length - a.replaceAll("{}", "").length)
  .map(([source, target]) => ({
    turkish: TURKISH.test(source),
    target,
    regex: new RegExp(`^${source.split("{}").map((s) => s.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&").replace(/\s+/g, "\\s+")).join("(.*?)")}$`, "s"),
  }));
const cache = new Map();

export const resolveLanguage = (setting, systemLocale) =>
  setting === "tr" || setting === "en" ? setting : /^tr\b/i.test(systemLocale || "") ? "tr" : "en";
export function setLanguage(next) {
  language = next === "en" ? "en" : "tr";
}
export const getLanguage = () => language;
export const locale = () => (language === "en" ? "en-US" : "tr-TR");

function lookup(text) {
  if (Object.hasOwn(EN, text)) return EN[text];
  const turkish = TURKISH.test(text);
  for (const { regex, target, turkish: needsTurkish } of patterns) {
    if (needsTurkish && !turkish) continue;
    const match = regex.exec(text);
    if (match) return target.replace(/\{(\d+)\}/g, (_, i) => tr(match[Number(i) + 1]));
  }
  if (/^%\d+$/.test(text)) return `${text.slice(1)}%`;
  const prefixed = /^(\d+\.|\[[^\]\n]+\]) ([^\n]+)$/.exec(text);
  if (prefixed) return `${tr(prefixed[1])} ${tr(prefixed[2])}`;
  for (const separator of ["\n", " · ", " → "]) {
    if (text.includes(separator)) return text.split(separator).map(tr).join(separator);
  }
  return text;
}

/** Türkçe metni seçili dile çevirir; sözlükte yoksa aynen döndürür. */
export function tr(value) {
  if (language !== "en" || typeof value !== "string") return value;
  const [, lead, body, tail] = /^(\s*)([\s\S]*?)(\s*)$/.exec(value);
  if (!body) return value;
  let translated = cache.get(body);
  if (translated === undefined) {
    translated = lookup(body.includes("\n") ? body : body.replace(/\s+/g, " "));
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(body, translated);
  }
  return lead + translated + tail;
}

/** Sistem talimatları Türkçe kalır; modelin yanıt dilini bu satır belirler. */
export const replyLanguageRule = () =>
  language === "en"
    ? "\n\nOUTPUT LANGUAGE: Write everything the user reads in English, even though these instructions are in Turkish. Where they ask for 'doğrulanamadı', write 'unverified'."
    : "";

const ATTRIBUTES = ["title", "placeholder", "aria-label"];
// Kullanıcının ve hedefin kendi metni çevrilmez.
const RAW = "pre code, .code-viewer-pre, textarea, script, style, .msg-user .msg-body, .explorer-item, [data-raw-text]";

function translateAttributes(element) {
  for (const name of ATTRIBUTES) {
    const value = element.getAttribute(name);
    const next = tr(value);
    if (next !== value) element.setAttribute(name, next);
  }
}

function translateNode(node) {
  if (node.nodeType === Node.TEXT_NODE) {
    if (node.parentElement?.closest(RAW)) return;
    const next = tr(node.data);
    if (next !== node.data) node.data = next;
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  translateAttributes(node);
  for (const child of node.childNodes) translateNode(child);
}

/** Sayfayı ve sonradan eklenen her metni, ekrana çizilmeden önce çevirir. */
export function startPageTranslation() {
  document.documentElement.lang = language;
  if (language !== "en") return;
  translateNode(document.body);
  new MutationObserver((records) => {
    for (const { type, target, addedNodes } of records) {
      if (type === "childList") addedNodes.forEach(translateNode);
      else if (type === "characterData") translateNode(target);
      else translateAttributes(target);
    }
  }).observe(document.body, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRIBUTES });
  for (const name of ["alert", "confirm", "prompt"]) {
    const native = window[name].bind(window);
    window[name] = (message, ...rest) => native(tr(message), ...rest);
  }
}
