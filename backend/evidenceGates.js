// backend/evidenceGates.js — 5 deterministik (LLM'siz) kanıt kapısı.
import { tr } from "../ui/lib/i18n.js";
import { auditTextClaims } from "./claimVerifier.js";

const FENCE_RE = /```(?:[\w+#.-]*[ \t]*\r?\n)?([\s\S]*?)```/g;
const ADDR_RE = /\b(?:0x|sub_)([0-9a-f]{4,16})\b/gi;
/** Türü yazılmış adres (`il_token:0x06000012`) yalnızca o türdeki modülde aranır. */
const TYPED_ADDR_RE = /\b(?:(rva|il_token|dex_method|hbc_fn|js_offset|snapshot):)?(?:0x|sub_)([0-9a-f]{4,16})\b/gi;
const NEGATION_RE =
  /(?:hiçbir yerde|bulunmuyor|mevcut değil|yoktur|kullanılmıyor|içermiyor|(?:does not|do not|doesn't|don't) (?:exist|contain)|not (?:found|present|used) anywhere|(?:is|are) (?:not present|never used|never called)|never called|has no callers|there (?:is|are) no (?!need|doubt|way|guarantee))/giu;
const LIMITS = [
  "packed_low_coverage",
  "strings_scan_capped",
  "l2_edges_capped",
  "l2_code_scan_capped",
  "l2_strings_capped",
  "l2_arch_unsupported",
  "l2_failed",
  "l2_not_indexed",
  "discovery_capped",
  "quarantined",
  "dynamic_not_exercised",
];
const ID = "(?:0x[0-9a-fA-F]{4,16}(?!\\w)|[A-Za-z_?@][\\w:.@?$~]{3,})";
const EDGE_RE = new RegExp(
  `(?<![\\w$@?~:.])(\`?)(${ID})(?:\\(\\))?\`?(\\s+->\\s+|\\s*→\\s*|\\s+(?:çağırır|calls)\\s+)(?=(\`?)(${ID}))`,
  "gu",
);

const toDocs = (corpus) =>
  (Array.isArray(corpus) ? corpus : [corpus])
    .filter((d) => d != null)
    .map((d) => (typeof d === "string" ? d : d.text ?? d.content ?? d.code ?? JSON.stringify(d)))
    .map(String);
const norm = (s) => s.replace(/\s+/g, " ").trim();
const stripFences = (s) => s.replace(FENCE_RE, " ");
const gate = (total, unverified) => ({
  total,
  verified: total - unverified.length,
  unverified,
  passed: unverified.length === 0,
});

function askStore(store, method, ...args) {
  try {
    const r = store?.[method]?.(...args);
    return Boolean(r) && typeof r.then !== "function";
  } catch {
    return false;
  }
}

/** Hedefin `(module_id, addr_kind)` çiftleri; kenarla bağlı modüller (JNI, P/Invoke) de sayılır. */
function scopesOf(store, moduleId) {
  try {
    const linked = store?.getLinkedModules?.(moduleId);
    if (linked?.length) return linked;
  } catch {
    // indeks kapalıysa yalnızca hedef modül kalır
  }
  return [{ moduleId, addrKind: "rva" }];
}

export function checkExistenceGate({ text = "", corpus = [], indexStore = null, moduleId = null } = {}) {
  const known = new Set();
  for (const doc of toDocs(corpus)) {
    for (const m of doc.matchAll(ADDR_RE)) known.add(BigInt(`0x${m[1]}`));
    // Disassembly sabitleri MASM biçiminde yazılır: 80078071h.
    for (const m of doc.matchAll(/\b([0-9][0-9a-f]{0,16})h\b/gi)) known.add(BigInt(`0x${m[1]}`));
  }
  const refs = new Map();
  for (const m of String(text).matchAll(TYPED_ADDR_RE)) refs.set(m[0].toLowerCase(), { value: BigInt(`0x${m[2]}`), kind: m[1]?.toLowerCase() });
  const scopes = refs.size ? scopesOf(indexStore, moduleId) : [];
  const unverified = [...refs]
    .filter(([, { value, kind }]) => {
      if (known.has(value)) return false;
      const rva = Number(value);
      return !(
        Number.isSafeInteger(rva) &&
        scopes.some((s) => (!kind || s.addrKind === kind) && askStore(indexStore, "hasFunctionRva", s.moduleId, rva))
      );
    })
    .map(([ref]) => ref);
  return gate(refs.size, unverified);
}

export function checkQuoteGate({ text = "", corpus = [] } = {}) {
  const docs = toDocs(corpus).map(norm);
  const found = (s) => docs.some((d) => d.includes(s));
  const quotes = [];
  const source = String(text);
  for (const [, body] of source.matchAll(FENCE_RE)) {
    const lines = body
      .split(/\r?\n/)
      .map(norm)
      .filter((l) => l.length >= 4);
    if (!lines.length) continue;
    const ok = found(norm(body)) || lines.filter(found).length / lines.length >= 0.6;
    quotes.push({ quote: norm(body), ok });
  }
  for (const [, body] of stripFences(source).matchAll(/`([^`\n]+)`/g)) {
    const quote = norm(body);
    if (quote.length >= 18 && /[(;=]|->/.test(quote)) quotes.push({ quote, ok: found(quote) });
  }
  return gate(
    quotes.length,
    quotes.filter((q) => !q.ok).map((q) => q.quote.slice(0, 120)),
  );
}

const tokenPattern = (token) => `(?<![\\w$])${token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w$])`;

/** Aynı satırda açık yönlü çağrı: `a -> b`, `a calls b` veya tek satırlık `a(...) { … b(…) }`. */
function hasCallLine(lines, a, b) {
  const [from, to] = [tokenPattern(a), tokenPattern(b)];
  const re = new RegExp(
    `${from}[\`'"()\\s]*(?:\\s->\\s|→|\\s(?:calls|çağırır)\\s)[\`'"\\s]*${to}|${from}\\s*\\([^)]*\\)\\s*\\{[^}]*${to}\\s*\\(`,
    /^0x/i.test(a) || /^0x/i.test(b) ? "iu" : "u",
  );
  return lines.some((line) => re.test(line));
}

const looksSymbol = (tick, id) => Boolean(tick) || /^0x|[_\d]|::|[a-z][A-Z]/.test(id);

export function checkEdgeGate({ text = "", corpus = [], indexStore = null, moduleId = null } = {}) {
  // Araç çıktıları JSON olduğundan kaçışlı satır sonları da satır ayırır.
  const lines = toDocs(corpus).flatMap((doc) => doc.split(/\r?\n|\\n/));
  const edges = new Map();
  for (const [, tickA, rawA, op, tickB, rawB] of stripFences(String(text)).matchAll(EDGE_RE)) {
    const [a, b] = [rawA, rawB].map((s) => s.replace(/[.:]+$/, ""));
    if (a.length < 4 || b.length < 4) continue;
    if (/çağırır|calls/.test(op) && !(looksSymbol(tickA, a) && looksSymbol(tickB, b))) continue;
    edges.set(`${a} -> ${b}`, [a, b]);
  }
  const moduleIds = edges.size ? scopesOf(indexStore, moduleId).map((s) => s.moduleId) : [];
  const unverified = [...edges]
    .filter(
      ([, [a, b]]) =>
        !moduleIds.some((id) => askStore(indexStore, "hasEdgeBetween", id, a, b)) &&
        !askStore(indexStore, "hasCrossEdge", moduleIds, a, b) &&
        !hasCallLine(lines, a, b),
    )
    .map(([key]) => key);
  return gate(edges.size, unverified);
}

const CONCEPTS = [
  [/zaman ?aşımı|süre aşımı|timeout/iu, /time_?out/i, true],
  [/yeniden dene|tekrar dene|deneme|retr(?:y|ies)|attempt/iu, /retr(?:y|ies)|attempt/i, false],
  [/gecikme|bekleme|aralı[kğ]|delay|interval/iu, /delay|wait|sleep|interval/i, true],
  [/\bport/iu, /port(?![a-z])/i, false],
  [/boyut|uzunlu[kğ]|\bsize\b|length/iu, /size|len(?:gth)?(?![a-z])/i, false],
  [/seviye|level/iu, /level|lvl/i, false],
  [/fiyat|ücret|price|cost/iu, /price|cost|fee/i, false],
];
const ASSIGN_RE =
  /(?:#define\s+([A-Za-z_]\w*)\s+|([A-Za-z_$][\w$]*)[\\"'`]*\s*(?:=(?!=)|:)\s*[\\"']*)(-?\d+(?:\.\d+)?)(?![\w.])/g;

/**
 * Sayı kaynakta geçse bile başka bir değişkene ait olabilir. Cümledeki ad veya kavram kaynakta
 * atanmışsa değer o atamalardan biriyle eşleşmelidir.
 */
function contradictsAssignment(text, claim, assignments) {
  const numberRe = /\d+(?:[.,]\d+)*/g;
  const spots = [...text.matchAll(numberRe)];
  return spots.some((m, i) => {
    if (m[0] !== claim.raw) return false;
    const prev = spots[i - 1];
    const start = Math.max(prev ? prev.index + prev[0].length : 0, m.index - 60);
    const before = text.slice(start, m.index).split(/[.!?;\n]/).at(-1);
    const after = text.slice(m.index + m[0].length, m.index + m[0].length + 30).split(/[.,!?;\n\d]/)[0];
    for (const context of [before, after]) {
      const words = new Set(context.toLowerCase().match(/[a-z_$][\w$]{2,}/g) || []);
      let related = assignments.filter((a) => words.has(a.name.toLowerCase()));
      let isTime = related.some((a) => CONCEPTS.some(([, name, time]) => time && name.test(a.name)));
      if (!related.length) {
        const concept = CONCEPTS.find(([phrase]) => phrase.test(context));
        if (!concept) continue;
        related = assignments.filter((a) => concept[1].test(a.name));
        isTime = concept[2];
      }
      if (!related.length) continue;
      const scales = isTime ? [1, 1000, 1 / 1000, 60, 60_000] : [1];
      return !related.some((a) => scales.some((k) => Math.abs(a.value - claim.value * k) < 1e-9));
    }
    return false;
  });
}

const SIZE_LEAD = /[`*]*\s*(?:\((?:[^()\n]*[,;:]\s*)?(?:(?:boyut\w*|size)\s*[:=]?\s*)?|(?:['’]\p{L}+\s+)?(?:fonksiyonunun\s+)?boyutu\s*[:=]?\s*|\s(?:is|has a size of)\s+)/u;
const SIZE_VALUE =
  /(~|≈|yaklaşık\s+|about\s+)?(\d{1,3}(?:[.,]\d{3})+|\d+)\s*(?:B|bayt|bytes?)(?=\s*(?:[,;.)]|$|(?:long|uzunluğunda|dır|dir|tır|tir)(?!\p{L})))/u;
const SIZE_RE = new RegExp(`(?<![\\w$])(${ID})(?:\\(\\))?${SIZE_LEAD.source}${SIZE_VALUE.source}`, "gmu");

/** Kanıtta geçen bir boyut başka fonksiyona ait olabilir; adı yazılan fonksiyonun indeksteki boyutuyla karşılaştırılır. */
function wrongSizes(text, indexStore, moduleId) {
  if (!indexStore?.getFunction || !indexStore.resolveRva || moduleId == null) return [];
  const out = new Map();
  for (const [, id, approx, raw] of stripFences(text).matchAll(SIZE_RE)) {
    const claimed = Number(raw.replace(/[.,]/g, ""));
    const rva = indexStore.resolveRva(moduleId, id);
    const size = rva == null ? 0 : Number(indexStore.getFunction(moduleId, rva)?.size) || 0;
    if (size > 0 && Math.abs(claimed - size) > (approx ? size * 0.05 : 0)) out.set(`${id}:${claimed}`, { id, claimed, size });
  }
  return [...out.values()];
}

export function checkNumberGate({ text = "", corpus = [], indexStore = null, moduleId = null } = {}) {
  const normalizedCorpus = (Array.isArray(corpus) ? corpus : [corpus])
    .filter((entry) => entry != null)
    .map((entry, idx) =>
      typeof entry === "string"
        ? { id: `doc_${idx}`, title: `Kaynak ${idx + 1}`, content: entry }
        : entry,
    );
  const audit = auditTextClaims(text, normalizedCorpus) ?? {};
  const assignments = toDocs(corpus).flatMap((doc) =>
    [...doc.matchAll(ASSIGN_RE)].map((m) => ({ name: m[1] ?? m[2], value: Number(m[3]) })),
  );
  const sizes = wrongSizes(String(text), indexStore, moduleId);
  const claims = (audit.claims ?? []).map((claim) => {
    if (claim.kind !== "number" || claim.status !== "verified") return claim;
    const reason = sizes.some((s) => s.claimed === claim.value)
      ? "başka fonksiyonun boyutu"
      : contradictsAssignment(String(text), claim, assignments) && "başka değişkenin değeri";
    return reason ? { ...claim, status: "unverified", match: null, reason } : claim;
  });
  const total = claims.length;
  const verified = claims.filter((claim) => claim.status === "verified").length;
  const unverified = total - verified;
  const warnings = unverified + sizes.filter((s) => !claims.some((c) => c.kind === "number" && c.value === s.claimed)).length;
  return { total, verified, unverified, claims, sizes, warnings, passed: warnings === 0 };
}

export function checkCoverageGate({ text = "", coverage = null, limitations = [] } = {}) {
  const claims = [...stripFences(String(text)).matchAll(NEGATION_RE)].map((m) => m[0]);
  const serialized = JSON.stringify(limitations ?? []);
  const reasons = LIMITS.filter((code) => serialized.includes(code));
  if (coverage?.stageL2 === 0) reasons.push("stageL2=0");
  const blocked = claims.length > 0 && reasons.length > 0;
  return {
    total: claims.length,
    claims,
    reasons,
    blocked,
    passed: !blocked,
    message: blocked ? "Eksik indekste kesin 'yok' hükmü verilemez" : "",
  };
}

export function runFiveEvidenceGates({
  text = "",
  corpus = [],
  indexStore = null,
  moduleId = null,
  coverage = null,
  limitations = [],
} = {}) {
  const input = { text: String(text ?? ""), corpus, indexStore, moduleId, coverage, limitations };
  const gates = {
    existence: checkExistenceGate(input),
    quote: checkQuoteGate(input),
    edge: checkEdgeGate(input),
    number: checkNumberGate(input),
    coverage: checkCoverageGate(input),
  };
  const totalWarnings =
    gates.existence.unverified.length +
    gates.quote.unverified.length +
    gates.edge.unverified.length +
    gates.number.warnings +
    (gates.coverage.blocked ? gates.coverage.claims.length : 0);
  const passed = totalWarnings === 0;
  const summary = passed ? "Kanıt kapıları: uyarı yok." : `Kanıt kapıları: ${totalWarnings} uyarı.`;
  return { ok: passed, passed, gates, totalWarnings, summary };
}

export function formatFiveGateReport(report) {
  if (!report?.gates) return "";
  const { existence, quote, edge, number, coverage } = report.gates;
  if (report.passed) {
    const checked = [existence, quote, edge, number, coverage].reduce((sum, g) => sum + (g.total || 0), 0);
    return checked ? tr("✅ **5 Kanıt Kapısı:** denetlenen adres, alıntı, kenar, sayı ve kapsamda uyarı yok.") : "";
  }
  const lines = [`⚠️ **${tr(report.summary)}**`];
  const add = (label, items) => {
    if (!items.length) return;
    const shown = items.slice(0, 5).map((s) => String(s).replaceAll("`", "'")).join(" | ");
    lines.push(`- **${tr(label)}:** ${shown}${items.length > 5 ? ` (+${items.length - 5})` : ""}`);
  };
  add("Doğrulanamayan adres", existence.unverified);
  add("Doğrulanamayan alıntı", quote.unverified);
  add("Doğrulanamayan çağrı kenarı", edge.unverified);
  if (number.warnings) lines.push(`- **${tr("Doğrulanamayan sayı/ifade")}:** ${number.warnings}`);
  add("Yanlış fonksiyon boyutu", number.sizes.map((s) => `${s.id}: ${s.claimed} → ${s.size}`));
  if (coverage.blocked) lines.push(`- **${tr("Kapsam engeli")}:** ${tr(coverage.message)} (${coverage.reasons.join(", ")})`);
  return lines.join("\n");
}

/** Yalnızca modelin düzeltebileceği hatalar onarım turu başlatır; ad/etiket uyarıları raporda kalır. */
export function rejectedClaims(report) {
  if (!report?.gates || report.passed) return [];
  const { existence, quote, edge, number, coverage } = report.gates;
  return [
    ...edge.unverified.map((e) => `çağrı yönü kanıtta yok: ${e}`),
    ...number.sizes.map((s) => `${s.id} boyutu ${s.claimed} değil ${s.size} bayt`),
    ...number.claims
      .filter((claim) => claim.kind === "number" && claim.status !== "verified" && !number.sizes.some((s) => s.claimed === claim.value))
      .map((claim) => `sayı bu bağlamda kanıtta yok: ${claim.raw}`),
    ...existence.unverified.map((a) => `adres kanıtta yok: ${a}`),
    ...quote.unverified.map((q) => `alıntı kanıtta yok: ${q}`),
    ...(coverage.blocked ? coverage.claims.map((t) => `indeks eksikken kesin yokluk hükmü: ${t}`) : []),
  ];
}
