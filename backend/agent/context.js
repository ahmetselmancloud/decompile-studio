import { revealInvisible, wrapUntrustedData } from "../contextGuard.js";
import { searchBinaryStrings } from "../peInspector.js";

export function stripAuditBlocks(text) {
  return String(text || "")
    .replace(/\n*(?:---\s*\n*)?(?:#{1,4}\s*)?(?:Kanıt denetimi|Evidence audit)[\s\S]*$/gi, "")
    .replace(/\n*⚠️ \*\*(?:Kanıt kapıları|Evidence gates)[\s\S]*$/g, "")
    .replace(/\n*---\s*\n### (?:Denetleyici|Reviewer)\n[\s\S]*$/g, "")
    .replace(/\n*⚠️ _[^\n]*_\s*$/g, "")
    .trim();
}

export function looksLikeFakeToolTranscript(text) {
  const s = String(text || "");
  return /(?:search_strings|search_functions|trace_feature|decompile_function|search_classes)\s*\([^)]*\)\s*(?:→|->|:)\s*/i.test(
    s,
  );
}

export const TR_EN_NATIVE_HINTS = [
  [/indir|download/i, "download"],
  [/kuyruk|queue|sıra/i, "queue"],
  [/hız|transfer|aktarım/i, "transfer"],
  [/duraklat|pause/i, "pause"],
  [/devam|resume/i, "resume"],
  [/lisans|fatura|abonelik|serial|trial|license/i, "license"],
  [/ağ|sunucu|http|api|soket|socket/i, "http"],
  [/eklenti|tarayıcı|browser|chrome|extension/i, "browser"],
];

export async function autoPrefetchNativeContext(target, userMessage) {
  if (!target || target.kind !== "native" || !target.path) return null;
  const msg = String(userMessage || "");
  const keywords = new Set();
  for (const [rx, kw] of TR_EN_NATIVE_HINTS) {
    if (rx.test(msg)) keywords.add(kw);
  }
  const rawEnglish = msg.match(/[a-zA-Z]{4,}/g) || [];
  for (const w of rawEnglish.slice(0, 4)) {
    const low = w.toLowerCase();
    if (!QUERY_STOPWORDS.has(low)) keywords.add(low);
  }
  const query = [...keywords].slice(0, 5).join(" ");
  if (!query) return null;

  const scanned = await searchBinaryStrings(target.path, query, {
    limit: 25,
    peInfo: target.peInfo,
    procedures: target.procedures || [],
  });
  const topFns = (target.procedures || [])
    .filter((p) => typeof p === "object" && !p.external)
    .sort((a, b) => (b.size || 0) - (a.size || 0))
    .slice(0, 12)
    .map((p) => `${p.name} (${p.address}, ${p.size || 0}B)`);

  if ((!scanned.matches || scanned.matches.length === 0) && topFns.length === 0) return null;
  const lines = [
    `\n\nOTOMATİK ÖN-ARAMA KANITLARI (${revealInvisible(target.displayName)}, sorgu: "${query}"):`,
    "DİKKAT: Aşağıdakiler diskten doğrulanmış GERÇEK bulgulardır. Liste dışından fonksiyon/dosya adı UYDURMA.",
    "ÖNCELİK: Aşağıda XREF (kod adresi) bulunan satırlar doğrudan ilgili özelliğin fonksiyonudur — önce o XREF adresleriyle decompile_function çağır.",
  ];
  if (scanned.matches?.length) {
    const withXref = scanned.matches.filter((m) => m.code_xrefs?.length);
    const withoutXref = scanned.matches.filter((m) => !m.code_xrefs?.length);
    const ordered = [...withXref, ...withoutXref].slice(0, 20);
    lines.push("Bulunan gerçek metinler (ve kullanan kod adresleri):");
    for (const m of ordered) {
      const xrefTag = m.code_xrefs?.length ? ` -> XREF: ${m.code_xrefs.join(", ")}` : "";
      lines.push(`- [${m.va || m.offset}/${m.encoding}] ${m.value}${xrefTag}`);
    }
  }
  if (topFns.length) {
    lines.push(`En büyük iç fonksiyon adresleri: ${topFns.join(", ")}`);
  }
  const block = lines.join("\n");
  const prompt = `${lines.slice(0, 3).join("\n")}\n${wrapUntrustedData(lines.slice(3).join("\n"), "ön-arama")}`;
  return { block, prompt, query, matches: scanned.matches || [], topFns };
}

export function truncateText(text, maxChars = 12_000) {
  if (typeof text !== "string") return "";
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n... [kısaltıldı: toplam ${text.length} karakter]`;
}

export function formatJsonCompact(obj, maxChars = 10_000) {
  const s = JSON.stringify(obj, null, 2);
  return truncateText(s, maxChars);
}

export function isStdioBudgetError(err) {
  return /stdio response budget|response exceeds|MCP response/i.test(err?.message || "");
}

export function canonicalizeArgs(value, normalizeCase = false) {
  if (Array.isArray(value)) {
    return value.map((v) => canonicalizeArgs(v, normalizeCase));
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      const lowerKey = key === "query" || key === "pattern" || key === "assembly";
      out[key] = canonicalizeArgs(value[key], normalizeCase || lowerKey);
    }
    return out;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return normalizeCase ? trimmed.toLowerCase() : trimmed;
  }
  return value;
}

export function canonicalToolKey(toolName, args) {
  return `${toolName}::${JSON.stringify(canonicalizeArgs(args || {}))}`;
}

export const ANDROID_SDK_PREFIX_RE =
  /^(?:android\.|androidx\.|dalvik\.|java\.|javax\.|kotlin\.|kotlinx\.|org\.jetbrains\.|org\.apache\.|org\.json\.|org\.intellij\.|com\.google\.|com\.android\.|com\.facebook\.|com\.unity|com\.applovin\.|com\.ironsource\.|com\.adjust\.|com\.appsflyer\.|com\.bytedance\.|com\.vungle\.|com\.mintegral\.|com\.chartboost\.|com\.adcolony\.|com\.supersonic\.|com\.segment\.|com\.crashlytics\.|com\.sentry\.|io\.sentry\.|com\.huawei\.|com\.samsung\.|com\.tik\.tok\.|com\.pangle\.|io\.reactivex\.|okhttp3\.|okio\.|retrofit2\.|com\.squareup\.|com\.bumptech\.)/;

export const QUERY_STOPWORDS = new Set([
  "the",
  "and",
  "or",
  "of",
  "for",
  "with",
  "class",
  "classes",
  "type",
  "types",
  "manager",
  "system",
  "data",
  "core",
  "game",
  "app",
]);

export function normalizeQuery(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
}

export function queryTokens(query) {
  return normalizeQuery(query)
    .split(/[^a-z0-9ğüşıöç_]+/i)
    .filter((t) => t.length > 2 && !QUERY_STOPWORDS.has(t));
}

export function summarizeToolOutcome(toolName, args, resultObj) {
  if (!resultObj || typeof resultObj !== "object") return null;

  if (toolName === "search_classes") {
    const query = normalizeQuery(args.query);
    const appCount = Number(resultObj.app_or_custom_count ?? 0);
    const sdkCount = Number(resultObj.sdk_match_count ?? 0);
    const names = (resultObj.matches || []).slice(0, 4).join(", ");
    return `search_classes("${query}") → uygulama ${appCount}, SDK ${sdkCount}. İlk: ${names || "eşleşme yok"}`;
  }

  if (toolName === "search_il2cpp_types" || toolName === "search_mono_types" || toolName === "search_types") {
    const query = normalizeQuery(args.query);
    const total = Number(resultObj.match_count ?? resultObj.total ?? resultObj.matches?.length ?? 0);
    const rawItems = resultObj.matches || resultObj.types || [];
    const names = rawItems
      .slice(0, 4)
      .map((item) => (typeof item === "string" ? item : item?.full_name || item?.name || String(item)))
      .join(", ");
    return `${toolName}("${query}") → ${total} eşleşme. İlk: ${names || "eşleşme yok"}`;
  }

  if (toolName === "search_strings" || toolName === "search_user_strings" || toolName === "search_il2cpp_strings") {
    const query = normalizeQuery(args.query || args.pattern);
    const total = Number(
      resultObj.match_count ?? resultObj.total ?? resultObj.strings?.length ?? resultObj.matches?.length ?? 0,
    );
    return `${toolName}("${query}") → ${total} metin eşleşmesi`;
  }

  if (toolName === "inspect_class" || toolName === "inspect_types" || toolName === "inspect_il2cpp_type") {
    const label = args.class_name || args.type_names?.join(", ") || args.type_name || "?";
    return `${toolName}(${String(label).slice(0, 80)}) → incelendi`;
  }

  if (toolName === "decompile_method" || toolName === "decompile_il2cpp_method" || toolName === "decompile_function") {
    const label = args.method_name || args.procedure || args.address || "?";
    return `${toolName}(${String(label).slice(0, 80)}) → kod çıkarıldı`;
  }

  return null;
}

export function isSearchLikeTool(name) {
  return /^search_|^list_|^get_xrefs$|^trace_/.test(String(name || ""));
}

export function isEmptySearchPayload(obj) {
  if (!obj || typeof obj !== "object") return false;
  if (Array.isArray(obj.matches)) return obj.matches.length === 0;
  if (Array.isArray(obj.files)) return obj.files.length === 0;
  if (Array.isArray(obj.references)) return obj.references.length === 0;
  if (Array.isArray(obj.strings)) return obj.strings.length === 0;
  if (obj.match_count === 0) return true;
  if (obj.total === 0) return true;
  return false;
}

export function looksLikeStallingPlan(text) {
  const clean = String(text || "").trim();
  if (!clean) return true;
  // Çalıştırılamamış JSON araç çağrısı yanıt değildir.
  if (/"name"\s*:\s*"\w+"\s*,\s*"(?:arguments|parameters)"/.test(clean)) return true;
  if (clean.includes("```")) return false;
  if (clean.length > 520) return false;
  return /(yapalım|arayalım|inceleyelim|kontrol edelim|bakalım|deneyelim|başlayalım|tarayalım|devam edelim|bulalım|görelim|başlayıp|edelim|izleyelim|[ea]ceğiz|[ea]cağız|[ea]ceğim|[ea]cağım|geçiyorum|başlıyorum|devam ediyorum|\blet's\b|\blet me\b(?! know)|\bi(?:'ll| will)\b|\bwe(?:'ll| will| can now)\b)/i.test(
    clean,
  );
}

// Küçük modeller bazen araç çağrısını düz metin olarak yazar:
// "inspect_il2cpp_type Foo.Bar" veya "search_il2cpp_types Offer Trade".
// Bu satır gerçek bir tool call olmadığı için hiçbir şey çalışmaz; yakalayıp modeli düzeltiriz.
export function findTextToolCall(text) {
  for (const rawLine of String(text || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-z][a-z0-9_]{2,})(?:\s+(.+))?$/);
    if (!match) continue;
    const name = match[1];
    if (!/^(?:search|inspect|decompile|trace|read|list|get|analyze)_[a-z0-9_]+$/.test(name)) continue;
    return { name, args: (match[2] || "").trim() };
  }
  return null;
}

export function compactMessagesForPrompt(o, messages) {
  // Son 2 araç turundaki tool çıktılarını tam tut, daha eskileri bağlam şişmemesi için kısalt.
  const toolIndices = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === "tool") toolIndices.push(i);
  }
  const keepThresholdIdx =
    toolIndices.length > 6 ? toolIndices[toolIndices.length - 6] : 0;

  return messages.map((m, idx) => {
    if (m.role === "tool" && idx < keepThresholdIdx && typeof m.content === "string" && m.content.length > 750) {
      return {
        ...m,
        content:
          `${m.content.slice(0, 650)}\n... [önceki araç sonucu bağlam için kısaltıldı]` +
          (m.content.startsWith("<untrusted_data") ? "\n</untrusted_data>" : ""),
      };
    }
    return m;
  });
}
