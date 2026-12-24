// Decompile Studio — yerel RAG (FTS5/BM25 ile seçicilik).
//
// Uzun kanıt ve kod artifact'lerinden yalnızca ilgili kırıkları modele verecek
// kadarını seçer. Tahmini token = karakter / 4; bütçe dahildir.

function trFold(value) {
  return String(value ?? "")
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function queryTokens(query) {
  const seen = new Set();
  const tokens = [];
  for (const token of trFold(query).split(/\s+/)) {
    if (token.length < 3 || seen.has(token)) continue;
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

function tokenHits(text, tokens) {
  const haystack = trFold(text);
  let hits = 0;
  for (const token of tokens) {
    if (haystack.includes(token)) hits += 1;
  }
  return hits;
}

// İçerikte ilk eşleşmenin etrafından en fazla sliceChars'lık parça döndürür.
// Konumlar özgün metinde hesaplanır; yalnızca küçük harf dönüşümü yapılır.
export function bestSlice(content, query, { sliceChars = 900 } = {}) {
  const text = String(content ?? "");
  if (text.length <= sliceChars) {
    return { text, start: 0, end: text.length };
  }
  const tokens = queryTokens(query);
  const haystack = text.toLocaleLowerCase("tr").replace(/ı/g, "i");
  let firstIndex = -1;
  for (const token of tokens) {
    const folded = token.replace(/ı/g, "i");
    const index = haystack.indexOf(folded);
    if (index >= 0 && (firstIndex < 0 || index < firstIndex)) firstIndex = index;
  }
  if (firstIndex < 0) {
    return { text: text.slice(0, sliceChars), start: 0, end: sliceChars };
  }
  const start = Math.max(0, firstIndex - Math.floor(sliceChars / 3));
  const end = Math.min(text.length, start + sliceChars);
  return { text: text.slice(start, end), start, end };
}

export function estimateTokens(text) {
  return Math.ceil(String(text ?? "").length / 4);
}

export function buildRagContext({
  query = "",
  entries = [],
  budgetChars = 8000,
  sliceChars = 900,
  maxSnippets = 8,
} = {}) {
  const tokens = queryTokens(query);
  const candidates = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && String(entry.content || "").trim())
    .map((entry, index) => ({
      entry,
      index,
      hits: tokenHits(entry.content, tokens),
      contentLength: String(entry.content).length,
    }))
    .sort((a, b) => b.hits - a.hits || a.contentLength - b.contentLength);

  const snippets = [];
  let usedChars = 0;
  let matched = 0;
  for (const candidate of candidates) {
    if (snippets.length >= maxSnippets) break;
    const slice = bestSlice(candidate.entry.content, query, { sliceChars });
    const blockChars = slice.text.length + 120; // başlık/kaynak satırı payı
    if (usedChars + blockChars > budgetChars && snippets.length > 0) break;
    if (usedChars + blockChars > budgetChars) continue;
    snippets.push({
      id: candidate.entry.id,
      title: candidate.entry.title || "Kanıt",
      source: candidate.entry.source || "",
      kind: candidate.entry.kind || "manual",
      text: slice.text,
      truncated: slice.start > 0 || slice.end < String(candidate.entry.content).length,
      matched: candidate.hits > 0,
    });
    usedChars += blockChars;
    if (candidate.hits > 0) matched += 1;
  }

  return {
    query,
    snippets,
    matchedCount: matched,
    totalChars: usedChars,
    estimatedTokens: estimateTokens(snippets.map((snippet) => snippet.text).join("\n")),
    budgetChars,
  };
}
