// backend/hybridRetrieval.js
// Hibrit retrieval: sorgu genişletme → paralel kanallar → RRF → hub cezalı 2-hop graf genişletme.

import { crossBoundaryNeighbors } from "./crossBoundary.js";

const RRF_K = 60;
const MAX_TERMS = 16;
const SEED_COUNT = 15;
const CHANNEL_LIMIT = 100;
const STRING_LIMIT = 40;
const XREF_LIMIT = 5000;
// exactString diğer kanalların toplamını geçer: tam cümle eşleşmesi hep öndedir.
const WEIGHTS = Object.freeze({ exactString: 4, fnLexical: 1.0, stringXref: 1.35, linkMatch: 0.75, graphHop: 0.9, semantic: 1.0 });

const DICTIONARY = [
  [/\b(ag\b|agi|internet|senkron|esitle|sync|http|socket|soket|baglanti|sunucu|network)/, ["sync", "http", "socket", "connect", "request"]],
  [/\b(sifre|kripto|crypt|encrypt|decrypt|aes\b|hash|ozet)/, ["crypt", "encrypt", "decrypt", "aes", "hash"]],
  [/\b(lisans|license|licence|deneme|trial|anahtar|key|aktivasyon)/, ["license", "trial", "key", "activate", "serial"]],
  [/\b(odeme|satin|fatura|abonelik|payment|billing|purchase)/, ["payment", "billing", "purchase", "subscription"]],
  [/\b(dosya|kaydet|kayit|disa aktar|file|save|export)/, ["file", "save", "export", "write"]],
  [/\b(guncelle|indir|update|upgrade|download)/, ["update", "download", "version", "patch"]],
  [/\b(giris|oturum|kimlik|parola|auth|login|token)/, ["auth", "login", "token", "password", "session"]],
  [/\b(veritabani|veri tabani|sqlite|database|db\b)/, ["sqlite", "database", "query", "db"]],
  [/\b(onbellek|cache)/, ["cache", "evict", "flush"]],
  [/\b(hata|yeniden dene|tekrar dene|error|retry|exception)/, ["error", "retry", "fail", "exception"]],
];
const STOPWORDS = new Set([
  "bir", "icin", "ile", "olan", "nasil", "nerede", "hangi", "bul", "yapan", "eden",
  "fonksiyon", "fonksiyonu", "fonksiyonlari", "kod", "the", "and", "for", "with", "where", "find", "function",
]);
// Kütüphane fonksiyonu hiç silinmez; güveni 1 olan eşleşme puanının beşte birine iner.
export const libraryFactor = (match) => (match?.lib ? 1 - 0.8 * Math.min(1, Number(match.confidence) || 0) : 1);
const TR_ASCII = { ç: "c", ğ: "g", ı: "i", ö: "o", ş: "s", ü: "u" };

const fold = (text) =>
  String(text ?? "")
    .replace(/İ/g, "i")
    .toLowerCase()
    .replace(/[çğıöşü]/g, (c) => TR_ASCII[c]);
const toHex = (rva) => `0x${(Number(rva) >>> 0).toString(16)}`;
const validRva = (rva) => rva !== null && rva !== undefined && rva !== "" && Number.isFinite(Number(rva));

export function expandTechnicalTerms(query, extraTerms = []) {
  const folded = fold(query);
  const words = String(query ?? "").match(/[\p{L}\p{N}_]{3,}/gu) ?? [];
  const usable = words.filter((w) => !STOPWORDS.has(fold(w)));
  const ascii = usable.filter((w) => /^\w+$/.test(w)).slice(0, 6);
  const groups = DICTIONARY.filter(([re]) => re.test(folded)).map(([, terms]) => terms);
  const mapped = [];
  for (let i = 0; i < 5; i++) {
    for (const group of groups) {
      if (group[i]) mapped.push(group[i]);
    }
  }
  const all = [...extraTerms, ...ascii, ...mapped, ...usable].map((t) => fold(t).trim()).filter(Boolean);
  return [...new Set(all)].slice(0, MAX_TERMS);
}

export function computeRrfScore(ranksByChannel, weights = WEIGHTS) {
  return Object.entries(ranksByChannel ?? {}).reduce(
    (sum, [channel, rank]) => (rank >= 1 ? sum + (weights[channel] ?? 0) / (RRF_K + rank) : sum),
    0,
  );
}

export function hubPenalty(inDegree) {
  return 1 / Math.log2(2 + Math.max(0, Number(inDegree) || 0));
}

function fuseLists(lists, keyOf) {
  const merged = new Map();
  for (const list of lists) {
    list.forEach((item, index) => {
      const key = keyOf(item);
      const entry = merged.get(key) ?? { item, score: 0 };
      entry.score += 1 / (RRF_K + index + 1);
      merged.set(key, entry);
    });
  }
  return [...merged.values()].sort((a, b) => b.score - a.score).map((e) => e.item);
}

export async function hybridRetrieve({
  indexStore,
  moduleId,
  query,
  expandedTerms = [],
  limit = 25,
  maxHops = 2,
  maxGraphNodes = 500,
  semanticRank = null, // (sorgu) => rva[]; ölçülen kazanç yetmediği için uygulamada kapalıdır (npm run eval)
}) {
  const terms = expandTechnicalTerms(query, expandedTerms);
  const limitations = [];
  const candidates = new Map();

  const guard = async (channel, task, fallback) => {
    try {
      return await task();
    } catch (error) {
      limitations.push({
        code: `${channel}_failed`,
        severity: "warning",
        message: `${channel} kanalı çalışmadı: ${error.message}`,
      });
      return fallback;
    }
  };
  const perTerm = (search) => Promise.all(terms.map(async (term) => (await search(term)) ?? []));

  const addRank = (channel, rva, rank, extra = {}) => {
    const key = Number(rva);
    let c = candidates.get(key);
    if (!c) {
      c = { rva: key, rvaHex: toHex(key), name: null, ranks: {}, matchedStrings: [], hops: null, inDegree: null };
      candidates.set(key, c);
    }
    c.ranks[channel] = rank;
    c.name ||= extra.name || null;
    if (channel !== "graphHop") c.hops = 0;
    return c;
  };

  const coverage = await guard("coverage", () => indexStore.getModuleCoverage(moduleId), null);

  const searchFunctions = async () => {
    const lists = await perTerm(
      async (term) => (await indexStore.queryExplorerItems({ moduleId, query: term, offset: 0, limit: CHANNEL_LIMIT }))?.items,
    );
    return fuseLists(
      lists.map((l) => l.filter((i) => validRva(i.rva))),
      (i) => Number(i.rva),
    );
  };

  const searchStringXrefs = async () => {
    const lists = await perTerm(
      async (term) => (await indexStore.searchStrings({ moduleId, query: term, offset: 0, limit: STRING_LIMIT }))?.items,
    );
    // Mesajın tamamı sorulduysa onu birebir içeren dizge, tek tek geçen kelimelerden önce gelir.
    const phrase = String(query ?? "").trim();
    const exact = /\s/.test(phrase)
      ? ((await indexStore.searchStrings({ moduleId, query: phrase, offset: 0, limit: STRING_LIMIT }))?.items ?? [])
      : [];
    // Kelimeleri birlikte geçiren metin, yalnızca birini geçiren onlarca metnin arkasında kaybolmasın.
    const own = [...new Set((phrase.match(/[\p{L}\p{N}_]{3,}/gu) ?? []).filter((w) => !STOPWORDS.has(fold(w))))].slice(0, 5);
    const together = new Map();
    if (own.length >= 2 && indexStore.searchStringsAll) {
      const groups = [own, ...(own.length > 2 ? own.flatMap((a, i) => own.slice(i + 1).map((b) => [a, b])) : [])];
      for (const words of groups) {
        for (const s of await indexStore.searchStringsAll({ moduleId, words, limit: STRING_LIMIT })) {
          if (!together.has(Number(s.rva))) together.set(Number(s.rva), { ...s, words: words.length });
        }
      }
    }
    const exactRvas = new Set(exact.map((s) => Number(s.rva)));
    const strings = new Map([...exact, ...together.values(), ...lists.flat()].filter((s) => validRva(s.rva)).map((s) => [Number(s.rva), s.value]));
    if (!strings.size || typeof indexStore.getStringXrefCallers !== "function") return [];
    const rows = (await indexStore.getStringXrefCallers(moduleId, [...strings.keys()], XREF_LIMIT)) ?? [];
    if (rows.length >= XREF_LIMIT) {
      limitations.push({
        code: "xref_truncated",
        severity: "info",
        message: "String XREF sonucu sınıra takıldı; IDF değerleri yaklaşıktır.",
      });
    }
    const callersByString = new Map();
    for (const row of rows) {
      if (!validRva(row.srcRva)) continue;
      const strRva = Number(row.strRva);
      if (!callersByString.has(strRva)) callersByString.set(strRva, new Map());
      callersByString.get(strRva).set(Number(row.srcRva), row);
    }
    const total = Math.max(10, coverage?.functionCount ?? 0);
    const functions = new Map();
    for (const [strRva, callers] of callersByString) {
      const idf = Math.log(1 + total / (1 + callers.size));
      for (const [rva, row] of callers) {
        const fn = functions.get(rva) ?? { rva, name: row.fnName, score: 0, matched: [] };
        fn.score += idf * (together.get(strRva)?.words ?? 1) * (row.fnStringRefCount > 50 ? 0.35 : 1);
        fn.exact ||= exactRvas.has(strRva);
        fn.matched.push({ rva: strRva, value: strings.get(strRva), idf });
        functions.set(rva, fn);
      }
    }
    return [...functions.values()].sort((a, b) => b.score - a.score).slice(0, CHANNEL_LIMIT);
  };

  const searchLinkMatches = async () => {
    if (typeof indexStore.searchLinks !== "function") return [];
    const lists = await perTerm((term) => indexStore.searchLinks(moduleId, term, CHANNEL_LIMIT));
    return fuseLists(
      lists.map((l) => l.filter((i) => validRva(i.rva) && Number(i.rva) > 0)),
      (i) => Number(i.rva),
    );
  };

  const [lexical, xrefs, links] = await Promise.all([
    guard("fnLexical", searchFunctions, []),
    guard("stringXref", searchStringXrefs, []),
    guard("linkMatch", searchLinkMatches, []),
  ]);

  lexical.forEach((item, i) => addRank("fnLexical", item.rva, i + 1, item));
  xrefs.forEach((fn, i) => {
    const c = addRank("stringXref", fn.rva, i + 1, fn);
    if (fn.exact) c.ranks.exactString = 1;
    c.matchedStrings = fn.matched
      .sort((a, b) => b.idf - a.idf)
      .slice(0, 5)
      .map(({ rva, value }) => ({ rva, value }));
  });
  links.forEach((link, i) => addRank("linkMatch", link.rva, i + 1, { name: link.symbolName }));

  if (semanticRank) (await guard("semantic", () => semanticRank(query), [])).forEach((rva, i) => addRank("semantic", rva, i + 1));

  const libs = await guard("library", () => indexStore.getLibMatches?.(moduleId, [...candidates.keys()]) ?? new Map(), new Map());
  const seedScore = (c) => computeRrfScore(c.ranks) * libraryFactor(libs.get(c.rva));
  const seedRvas = [...candidates.values()]
    .sort((a, b) => seedScore(b) - seedScore(a))
    .slice(0, SEED_COUNT)
    .map((c) => c.rva);

  if (seedRvas.length && maxHops > 0 && typeof indexStore.getNeighbors2Hop === "function") {
    const neighbors = await guard(
      "graphHop",
      () => indexStore.getNeighbors2Hop(moduleId, seedRvas, { maxHops, maxNodes: maxGraphNodes }),
      [],
    );
    const best = new Map();
    for (const n of (neighbors ?? []).slice(0, maxGraphNodes)) {
      if (!validRva(n.rva) || !(n.hops >= 1 && n.hops <= maxHops)) continue;
      const score = (n.hops === 1 ? 1.0 : 0.5) * hubPenalty(n.inDegree);
      const previous = best.get(Number(n.rva));
      if (!previous || score > previous.score) best.set(Number(n.rva), { ...n, score });
    }
    [...best.values()]
      .sort((a, b) => b.score - a.score)
      .forEach((n, i) => {
        const c = addRank("graphHop", n.rva, i + 1, n);
        c.hops ??= n.hops;
        c.inDegree = n.inDegree ?? null;
      });
  }

  for (const [rva, match] of await guard("library", () => indexStore.getLibMatches?.(moduleId, [...candidates.keys()].filter((r) => !libs.has(r))) ?? [], [])) {
    libs.set(rva, match);
  }

  if (coverage?.stageL2 === 0) {
    limitations.push({
      code: "l2_not_indexed",
      severity: "info",
      message: "L2 çağrı/string XREF indeksi henüz tamamlanmadı; sonuçlar L1 sembol/string aramasına dayanır.",
    });
  }

  const crossNeighbors = typeof indexStore.listXEdges === "function" && seedRvas.length
    ? await guard("crossBoundary", () => crossBoundaryNeighbors(indexStore, moduleId, seedRvas, { limit: 30 }), [])
    : [];
  const crossBonus = new Map();
  for (const edge of crossNeighbors) {
    const rva = Number(edge.srcRva);
    if (!(rva > 0)) continue;
    const bonus = 0.004 * (Number(edge.confidence) || 0.7);
    crossBonus.set(rva, Math.max(crossBonus.get(rva) ?? 0, bonus));
  }

  const ranked = [...candidates.values()]
    .map(({ ranks, ...c }) => {
      const bonus = crossBonus.get(c.rva) ?? 0;
      const channels = Object.keys(ranks);
      if (bonus > 0 && !channels.includes("cross_boundary")) channels.push("cross_boundary");
      return {
        rva: c.rva,
        rvaHex: c.rvaHex,
        name: c.name ?? `sub_${c.rvaHex.slice(2)}`,
        score: computeRrfScore(ranks) * libraryFactor(libs.get(c.rva)) + bonus,
        ...(libs.has(c.rva) && { library: libs.get(c.rva).lib }),
        channels,
        matchedStrings: c.matchedStrings,
        hops: c.hops,
        inDegree: c.inDegree,
      };
    })
    .sort((a, b) => b.score - a.score || a.rva - b.rva);

  return {
    ok: true,
    query,
    terms,
    candidates: ranked.slice(0, Math.max(0, limit)),
    totalCandidates: ranked.length,
    ...(crossNeighbors.length ? { crossNeighbors } : {}),
    coverage,
    limitations,
  };
}
