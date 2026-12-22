// backend/evidenceGates.js — 5 deterministik (LLM'siz) kanıt kapısı.
import { auditTextClaims } from "./claimVerifier.js";

const FENCE_RE = /```(?:[\w+#.-]*[ \t]*\r?\n)?([\s\S]*?)```/g;
const ADDR_RE = /\b(?:0x|sub_)([0-9a-f]{4,16})\b/gi;
const NEGATION_RE =
  /(?:hiçbir yerde|bulunmuyor|mevcut değil|yoktur|kullanılmıyor|içermiyor|does not exist|not found anywhere|never called)/giu;
const LIMITS = [
  "packed_low_coverage",
  "strings_scan_capped",
  "l2_edges_capped",
  "l2_not_indexed",
  "discovery_capped",
  "quarantined",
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

export function checkExistenceGate({ text = "", corpus = [], indexStore = null, moduleId = null } = {}) {
  const known = new Set();
  for (const doc of toDocs(corpus)) {
    for (const m of doc.matchAll(ADDR_RE)) known.add(BigInt(`0x${m[1]}`));
  }
  const refs = new Map();
  for (const m of String(text).matchAll(ADDR_RE)) refs.set(m[0].toLowerCase(), BigInt(`0x${m[1]}`));
  const unverified = [...refs]
    .filter(([, value]) => {
      if (known.has(value)) return false;
      const rva = Number(value);
      return !(Number.isSafeInteger(rva) && askStore(indexStore, "hasFunctionRva", moduleId, rva));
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

function hasToken(block, token) {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`, /^0x/i.test(token) ? "i" : "").test(block);
}

const looksSymbol = (tick, id) => Boolean(tick) || /^0x|[_\d]|::|[a-z][A-Z]/.test(id);

export function checkEdgeGate({ text = "", corpus = [], indexStore = null, moduleId = null } = {}) {
  const blocks = toDocs(corpus).flatMap((doc) => {
    const fenced = [...doc.matchAll(FENCE_RE)].map((m) => m[1]);
    return fenced.length ? fenced : [doc];
  });
  const edges = new Map();
  for (const [, tickA, rawA, op, tickB, rawB] of stripFences(String(text)).matchAll(EDGE_RE)) {
    const [a, b] = [rawA, rawB].map((s) => s.replace(/[.:]+$/, ""));
    if (a.length < 4 || b.length < 4) continue;
    if (/çağırır|calls/.test(op) && !(looksSymbol(tickA, a) && looksSymbol(tickB, b))) continue;
    edges.set(`${a} -> ${b}`, [a, b]);
  }
  const unverified = [...edges]
    .filter(
      ([, [a, b]]) =>
        !askStore(indexStore, "hasEdgeBetween", moduleId, a, b) &&
        !blocks.some((block) => hasToken(block, a) && hasToken(block, b)),
    )
    .map(([key]) => key);
  return gate(edges.size, unverified);
}

export function checkNumberGate({ text = "", corpus = [] } = {}) {
  const normalizedCorpus = (Array.isArray(corpus) ? corpus : [corpus])
    .filter((entry) => entry != null)
    .map((entry, idx) =>
      typeof entry === "string"
        ? { id: `doc_${idx}`, title: `Kaynak ${idx + 1}`, content: entry }
        : entry,
    );
  const audit = auditTextClaims(text, normalizedCorpus) ?? {};
  const total = Number(audit.summary?.total ?? 0);
  const verified = Number(audit.summary?.verified ?? 0);
  const unverified = Number(audit.summary?.unverified ?? 0);
  const claims = Array.isArray(audit.claims) ? audit.claims : [];
  return { total, verified, unverified, claims, warnings: unverified, passed: unverified === 0 };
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
    return checked ? "✅ **5 Kanıt Kapısı:** denetlenen adres, alıntı, kenar, sayı ve kapsamda uyarı yok." : "";
  }
  const lines = [`⚠️ **${report.summary}**`];
  const add = (label, items) => {
    if (!items.length) return;
    const shown = items.slice(0, 5).map((s) => String(s).replaceAll("`", "'")).join(" | ");
    lines.push(`- **${label}:** ${shown}${items.length > 5 ? ` (+${items.length - 5})` : ""}`);
  };
  add("Doğrulanamayan adres", existence.unverified);
  add("Doğrulanamayan alıntı", quote.unverified);
  add("Doğrulanamayan çağrı kenarı", edge.unverified);
  if (number.warnings) lines.push(`- **Doğrulanamayan sayı/ifade:** ${number.warnings}`);
  if (coverage.blocked) lines.push(`- **Kapsam engeli:** ${coverage.message} (${coverage.reasons.join(", ")})`);
  return lines.join("\n");
}
