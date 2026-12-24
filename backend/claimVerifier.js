// Decompile Studio — sayı / iddia denetçisi.
//
// Modelin açıklamasındaki sayı, yüzde, çarpan, düğme adı ve metot adlarını
// çıkarır; bunları yalnızca verilen kanıt metinlerinde (kod artifact'leri,
// araç çıktıları, kanıt defteri kayıtları) arar. Eşleşmeyen her ifade
// "unverified" kalır — modelin kendi cümlesi kanıt sayılmaz.

import { tr } from "../ui/lib/i18n.js";

const KIND_LABELS = Object.freeze({
  percent: "yüzde",
  multiplier: "çarpan",
  number: "sayı",
  method: "metot",
  label: "düğme/etiket",
});

const UNIT_WORDS =
  /(₺|tl|try|\$|€|usd|eur|oran|vergi|indirim|fiyat|ücret|maaş|seviye|gün|saat|adet|düğme|buton|kat|puan|altın|elmas|coin|kredi|enerji|can|hasar|\b(?:rate|tax|discount|price|fee|level|days?|hours?|minutes?|seconds?|buttons?|times|points?|gold|credits?|energy|health|damage)\b)/iu;

// Yanıtta geçen araç adları iddia değildir.
const INTERNAL_TOOL_NAMES = new Set([
  "search_strings",
  "search_functions",
  "trace_feature",
  "decompile_function",
  "get_xrefs",
  "read_source_file",
  "search_files",
  "search_code",
  "search_classes",
  "inspect_class",
  "decompile_method",
  "search_il2cpp_types",
  "inspect_il2cpp_type",
  "decompile_il2cpp_method",
  "search_il2cpp_strings",
  "read_web_source",
  "add_evidence",
  "search_evidence",
]);

function turkishLower(value) {
  return String(value ?? "")
    .toLocaleLowerCase("tr")
    .replaceAll("ı", "i")
    .replaceAll("ş", "s")
    .replaceAll("ğ", "g")
    .replaceAll("ü", "u")
    .replaceAll("ö", "o")
    .replaceAll("ç", "c");
}

function formatValue(value) {
  if (!Number.isFinite(value)) return "";
  return String(Number(value.toFixed(6)));
}

// "1.234,56" / "1,234.56" / "1,5" / "0.80" biçimlerini tek sayıya indirger.
export function parseLocalizedNumber(raw) {
  let text = String(raw ?? "")
    .replace(/\s+/g, "")
    .trim();
  if (!text) return NaN;
  const hasDot = text.includes(".");
  const hasComma = text.includes(",");
  if (hasDot && hasComma) {
    if (text.lastIndexOf(",") > text.lastIndexOf(".")) {
      text = text.replaceAll(".", "").replace(",", ".");
    } else {
      text = text.replaceAll(",", "");
    }
  } else if (hasComma) {
    const parts = text.split(",");
    if (parts.length === 2 && parts[1].length <= 2) {
      text = `${parts[0]}.${parts[1]}`;
    } else {
      text = text.replaceAll(",", "");
    }
  }
  const value = Number(text);
  return Number.isFinite(value) ? value : NaN;
}

function numericVariants(raw) {
  const primary = parseLocalizedNumber(raw);
  const values = [];
  if (Number.isFinite(primary)) values.push(primary);
  // 27.336 gibi Türkçe binlik ayıracı hem 27.336 hem 27336 okunabilir.
  if (/^\d{1,3}(?:[.,]\d{3})+$/.test(String(raw).replace(/\s+/g, ""))) {
    const collapsed = Number(String(raw).replace(/[.,]/g, ""));
    if (Number.isFinite(collapsed)) values.push(collapsed);
  }
  return [...new Set(values)];
}

function collectPattern(regex, text, kind, toValue, { minLength = 0 } = {}) {
  const claims = [];
  const ranges = [];
  for (const match of String(text).matchAll(regex)) {
    const raw = match[0].trim();
    if (!raw || raw.length < minLength) continue;
    const valueRaw = match.slice(1).find((group) => group !== undefined) ?? raw;
    const value = toValue(valueRaw, match);
    if (!Number.isFinite(value)) continue;
    claims.push({
      kind,
      raw,
      value,
      canonical:
        kind === "percent"
          ? `%${formatValue(value)}`
          : kind === "multiplier"
            ? `×${formatValue(value)}`
            : `#${formatValue(value)}`,
    });
    ranges.push([match.index, match.index + match[0].length]);
  }
  return { claims, ranges };
}

function overlaps(ranges, start, end) {
  return ranges.some(([a, b]) => start < b && end > a);
}

function looksLikeClaimNumber(raw, context) {
  const cleaned = String(raw).replace(/\s+/g, "");
  if (/[.,]/.test(cleaned)) return true;
  const value = parseLocalizedNumber(cleaned);
  if (!Number.isFinite(value)) return false;
  if (value >= 10) return true;
  return UNIT_WORDS.test(context);
}

export function extractClaims(text, { maxClaims = 40 } = {}) {
  // Kalın yazı işareti ("**31 bayt**") çarpma sanılmasın.
  const source = String(text ?? "").replace(/\*\*/g, "");
  if (!source.trim()) return [];

  const all = [];
  const ranges = [];

  const add = (result) => {
    if (result.claims.length === 0) return;
    all.push(...result.claims);
    ranges.push(...result.ranges);
  };

  // Yüzdeler: %10, 10%, yüzde 10
  add(
    collectPattern(/(?:%\s*(\d+(?:[.,]\d+)?))/gu, source, "percent", (raw) =>
      parseLocalizedNumber(raw),
    ),
  );
  add(
    collectPattern(/(?:(\d+(?:[.,]\d+)?)\s*%)/gu, source, "percent", (raw) =>
      parseLocalizedNumber(raw),
    ),
  );
  add(
    collectPattern(/(?:yüzde\s+(\d+(?:[.,]\d+)?)|(\d+(?:[.,]\d+)?)\s+percent\b)/giu, source, "percent", (raw) =>
      parseLocalizedNumber(raw),
    ),
  );

  // Çarpanlar: ×0,80, x1.5, 1,5x, çarpan 0.8, 2 kat (x86/x64 CPU mimarileri ve satır başı Markdown '*' hariç)
  add(
    collectPattern(/(?:×\s*(\d+(?:[.,]\d+)?)|(?<![\n\r^])\*\s*(\d+(?:[.,]\d+)?))/gu, source, "multiplier", (raw) =>
      parseLocalizedNumber(raw),
    ),
  );
  add(
    collectPattern(/(?<![\p{L}\p{N}_])[xX](?!86\b|64\b|32\b)\s*(\d+(?:[.,]\d+)?)/gu, source, "multiplier", (raw) =>
      parseLocalizedNumber(raw),
    ),
  );
  add(
    collectPattern(/(?:(\d+(?:[.,]\d+)?)\s*[×xX](?![\p{L}\p{N}_]))/gu, source, "multiplier", (raw) =>
      parseLocalizedNumber(raw),
    ),
  );
  add(
    collectPattern(
      /(?:(?:çarpan(?:ı)?|kat(?:ı)?|kata|\bmultiplier(?: of)?)\s*[:=]?\s*(\d+(?:[.,]\d+)?))/giu,
      source,
      "multiplier",
      (raw) => parseLocalizedNumber(raw),
    ),
  );

  // Sayılar: yüzdelerin/çarpanların içindeki sayıları tekrar sayma.
  const numberRegex =
    /(?<![\p{L}\p{N}_])(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?![\p{L}\p{N}_])/gu;
  for (const match of source.matchAll(numberRegex)) {
    const raw = match[0].trim();
    const start = match.index;
    const end = start + match[0].length;
    if (overlaps(ranges, start, end)) continue;
    const context = source.slice(Math.max(0, start - 18), Math.min(source.length, end + 24));
    if (!looksLikeClaimNumber(raw, context)) continue;
    const value = parseLocalizedNumber(raw);
    if (!Number.isFinite(value)) continue;
    all.push({
      kind: "number",
      raw,
      value,
      canonical: `#${formatValue(value)}`,
    });
    ranges.push([start, end]);
  }

  // Metot / sınıf adları: Foo::Bar, Foo.Bar ve `FooBar` biçimi.
  const methodRegex = /\b[\p{Lu}][\p{L}\p{N}_]*(?:::|\.)[\p{L}_][\p{L}\p{N}_]*\b/gu;
  const capturedMethods = new Set();
  for (const match of source.matchAll(methodRegex)) {
    const raw = match[0];
    if (raw.length < 4) continue;
    capturedMethods.add(raw);
    all.push({
      kind: "method",
      raw,
      value: null,
      canonical: `fn:${turkishLower(raw)}`,
    });
  }
  for (const match of source.matchAll(/`([\p{L}_][\p{L}\p{N}_]{3,80})`/gu)) {
    const raw = match[1];
    if (!/[A-Z_]/.test(raw) || INTERNAL_TOOL_NAMES.has(raw)) continue;
    capturedMethods.add(raw);
    all.push({
      kind: "method",
      raw,
      value: null,
      canonical: `fn:${turkishLower(raw)}`,
    });
  }
  // Ayrılmamış camelCase/PascalCase/snake_case adlar (MinValue, SendOffer,
  // get_balance). Tamamı büyük kısaltmalar (HTTP, JSON) metot sayılmaz.
  const identifierRegex = /\b[\p{L}_][\p{L}\p{N}_]{2,80}\b/gu;
  for (const match of source.matchAll(identifierRegex)) {
    const raw = match[0];
    if (raw.length < 4 || INTERNAL_TOOL_NAMES.has(raw)) continue;
    if ([...capturedMethods].some((name) => name.includes(raw))) continue;
    const upperCount = (raw.match(/\p{Lu}/gu) || []).length;
    const hasLower = /\p{Ll}/u.test(raw);
    const hasUnderscore = raw.includes("_");
    if (/^\p{Lu}{2,}s$/u.test(raw)) continue; // XORs, XREFs: kısaltma çoğulu
    const looksLikeIdentifier = (upperCount >= 2 && hasLower) || (hasUnderscore && /[\p{L}]/u.test(raw));
    if (!looksLikeIdentifier) continue;
    capturedMethods.add(raw);
    all.push({
      kind: "method",
      raw,
      value: null,
      canonical: `fn:${turkishLower(raw)}`,
    });
  }

  // Düğme / sekme / ekran etiketi: yalnızca UI bağlamındaki tırnaklı adlar.
  const uiContext = /(düğme|buton|sekme|menü|ekran|tıkla|seç|alan|kutu|panel|seçenek|başlık|\b(?:button|tab|menu|screen|click|checkbox|panel|option)\b)/iu;
  const quoted = /["'“”‘’«»]([^"'“”‘’«»\n]{2,60})["'“”‘’«»]/gu;
  for (const match of source.matchAll(quoted)) {
    const raw = match[1].trim();
    if (!raw || !/[A-Za-zÇĞİÖŞÜçğıöşü]/.test(raw)) continue;
    const start = match.index;
    const end = start + match[0].length;
    const context = source.slice(Math.max(0, start - 80), Math.min(source.length, end + 80));
    if (!uiContext.test(context)) continue;
    all.push({
      kind: "label",
      raw,
      value: null,
      canonical: `ui:${turkishLower(raw)}`,
    });
  }

  const seen = new Set();
  const unique = [];
  for (const claim of all) {
    if (seen.has(claim.canonical)) continue;
    seen.add(claim.canonical);
    unique.push(claim);
    if (unique.length >= maxClaims) break;
  }
  return unique;
}

function normalizeCorpus(corpus) {
  return (Array.isArray(corpus) ? corpus : [])
    .filter((entry) => entry && (entry.content || entry.title || entry.code))
    .map((entry, index) => ({
      id: entry.id || `corpus_${index}`,
      title: String(entry.title || entry.name || `Kaynak ${index + 1}`),
      source: String(entry.source || ""),
      kind: String(entry.kind || "manual"),
      content: String(entry.content ?? entry.code ?? ""),
    }));
}

function entryNumbers(entry) {
  const text = `${entry.title}\n${entry.source}\n${entry.content}`;
  const values = [];
  const regex =
    /(?<![\p{L}\p{N}_])(\d{1,3}(?:[.,]\d{3})+(?:[.,]\d+)?|\d+(?:[.,]\d+)?)(?![\p{L}\p{N}_])/gu;
  for (const match of text.matchAll(regex)) {
    values.push(...numericVariants(match[0]));
  }
  return values;
}

function approximately(a, b) {
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  return Math.abs(a - b) <= Math.max(1e-6, Math.abs(b) * 1e-6);
}

function numberTargets(claim) {
  if (claim.kind === "percent") return [claim.value, claim.value / 100];
  if (claim.kind === "multiplier") return [claim.value, claim.value * 100, claim.value / 100];
  return [claim.value];
}

function findTextMatch(claim, entries) {
  const base = turkishLower(claim.canonical.replace(/^(fn|ui):/, ""));
  const needles = [base];
  if (claim.kind === "method") {
    const parts = base.split(/(?:::|\.)/).filter(Boolean);
    const last = parts[parts.length - 1];
    if (last && last !== base && last.length >= 3) needles.push(last);
  }
  for (const entry of entries) {
    const haystack = turkishLower(`${entry.title}\n${entry.source}\n${entry.content}`);
    if (needles.some((needle) => haystack.includes(needle))) {
      return { evidenceId: entry.id, title: entry.title, source: entry.source, snippet: claim.raw };
    }
  }
  return null;
}

function findNumberMatch(claim, entries) {
  const targets = numberTargets(claim).filter(Number.isFinite);
  for (const entry of entries) {
    const values = entryNumbers(entry);
    if (targets.some((target) => values.some((value) => approximately(value, target)))) {
      return { evidenceId: entry.id, title: entry.title, source: entry.source, snippet: claim.raw };
    }
  }
  return null;
}

/** Koddaki 0FFF1h veya 0xFFF1, yanıtta 65521 diye geçer. 256 altı onaltılıklar her kodda bulunduğundan kanıt sayılmaz. */
function findHexMatch(claim, entries) {
  if (claim.kind !== "number" || !Number.isSafeInteger(claim.value) || claim.value < 10) return null;
  const hex = claim.value.toString(16);
  const form = `(?:0x0*${hex}|0*${hex}h)\\b`;
  // Küçük değer yığın/kaydırma sabitleriyle kolay çakışır; yalnızca yazmaca yüklenen veya karşılaştırılan sabit sayılır.
  const re = new RegExp(claim.value < 256 ? `\\b(?:mov|cmp)\\s+\\w+,\\s*${form}` : `\\b${form}`, "i");
  for (const entry of entries) {
    const m = re.exec(entry.content);
    if (m) return { evidenceId: entry.id, title: entry.title, source: entry.source, snippet: m[0] };
  }
  return null;
}

export function auditTextClaims(text, corpus = [], { source = "", maxClaims = 40 } = {}) {
  const claims = extractClaims(text, { maxClaims });
  const entries = normalizeCorpus(corpus);
  const results = claims.map((claim) => {
    const match =
      claim.kind === "method" || claim.kind === "label"
        ? findTextMatch(claim, entries)
        : findNumberMatch(claim, entries) || findHexMatch(claim, entries);
    return {
      kind: claim.kind,
      raw: claim.raw,
      value: claim.value,
      status: match ? "verified" : "unverified",
      match,
    };
  });

  const byKind = {};
  for (const item of results) {
    byKind[item.kind] = byKind[item.kind] || { total: 0, verified: 0, unverified: 0 };
    byKind[item.kind].total += 1;
    byKind[item.kind][item.status] += 1;
  }
  const verified = results.filter((item) => item.status === "verified").length;

  return {
    source,
    claims: results,
    summary: {
      total: results.length,
      verified,
      unverified: results.length - verified,
      byKind,
    },
    corpusCount: entries.length,
    corpusAvailable: entries.some((entry) => entry.content.trim().length > 0),
  };
}

export function formatClaimAudit(audit) {
  if (!audit || !Array.isArray(audit.claims) || audit.claims.length === 0) return "";
  const unverified = audit.claims.filter((claim) => claim.status !== "verified");
  const lines = [
    "",
    "", // boş satır olmazsa Markdown "---" üstündeki cümleyi başlık yapar
    "---",
    tr("### Kanıt denetimi"),
    tr(`Toplam ${audit.summary.total} ifade: **${audit.summary.verified} doğrulandı**, **${audit.summary.unverified} doğrulanamadı**.`),
  ];
  if (unverified.length > 0) {
    lines.push("", tr("**Kaynakta bulunamadı — doğrulanamadı:**"));
    for (const claim of unverified.slice(0, 20)) {
      lines.push(`- \`${claim.raw}\` — ${tr(KIND_LABELS[claim.kind] || claim.kind)}`);
    }
    if (unverified.length > 20) {
      lines.push(tr(`- … ve ${unverified.length - 20} ifade daha.`));
    }
    lines.push("", tr("_Bu ifadeler kanıt defterindeki kaynaklarla eşleşmedi; kesin bilgi olarak kullanılmamalıdır._"));
  }
  return lines.join("\n");
}

export { KIND_LABELS };
