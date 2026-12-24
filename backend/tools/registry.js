import { wrapUntrustedData } from "../contextGuard.js";
import { isToolBlockedInCleanRoom, CLEAN_ROOM_ALLOWED_TOOLS } from "../rebuildEngine.js";
import { unsupportedTool } from "./unsupported.js";
import * as android from "./android.js";
import * as il2cpp from "./il2cpp.js";
import * as managed from "./managed.js";
import * as native from "./native.js";
import * as web from "./web.js";

/** Ajan araçlarının tek kaydı: şema, hedef türü, Clean Room izni ve çıktı zarfı burada belirlenir. */
const MODULES = [
  { module: il2cpp, targets: null, available: (target) => Boolean(target.il2cppIndex?.ok) },
  { module: android, targets: ["android"] },
  { module: web, targets: ["electron"] },
  { module: managed, targets: ["managed"] },
  { module: native, targets: ["native"] },
];

export const TOOLS = MODULES.flatMap(({ module, targets, available = () => true }) =>
  Object.entries(module.handlers).map(([name, handler]) => ({
    name,
    targets,
    available,
    schema: (target) => module.definitions(target).find((d) => d.function.name === name) ?? null,
    cleanRoom: CLEAN_ROOM_ALLOWED_TOOLS.has(name),
    // Hedeften okunan her şey veridir; talimat sayılmasın diye <untrusted_data> zarfına girer.
    untrustedOutput: true,
    handler,
  })),
);

const serves = (entry, target) => (entry.targets === null || entry.targets.includes(target.kind)) && entry.available(target);

/** Modele sunulan şemalar; Clean Room'da yasak araçlar listeye hiç girmez. */
export function getToolsForTarget(target, analysisMode = "deep") {
  if (!target) return [];
  const { module } = MODULES.find((m) => m.targets?.includes(target.kind)) ?? MODULES.at(-1);
  return module.definitions(target).filter((d) => !isToolBlockedInCleanRoom(d.function.name, analysisMode));
}

export const wrapToolOutput = (toolName, output) =>
  TOOLS.some((t) => t.name === toolName && !t.untrustedOutput) ? output : wrapUntrustedData(output, toolName);

/** Kod araması yapanlar (`|` JavaScript'te işleçtir) ve sorguyu zaten kelimelere bölenler. */
const LITERAL_QUERY = new Set(["hybrid_search", "search_files", "search_rn_bundle"]);
const MAX_ALTERNATIVES = 12;

/** Aracın bildirdiği eşleşme sayısı; arama yapılamadıysa (ör. çok kısa sorgu) null. */
function matchCount(found) {
  if (!found || found.error) return null;
  // Ada uymayan "en büyük fonksiyonlar" listesi eşleşme değildir.
  if (found.fallback) return 0;
  const lists = [found.matches, found.matching_functions, found.matching_strings].filter(Array.isArray);
  const total = found.total ?? found.match_count ?? (lists.length ? lists.reduce((n, l) => n + l.length, 0) : null);
  return total == null ? null : Number(total) + (Number(found.unresolved_total) || 0);
}

/**
 * Modeller aramaya `a|b|c` veya `a b c` yazar; araçlar düz metin aradığı için bu, var olan metinlere "yok" dedirtir.
 * `|` her zaman ayırır; boşluk ve virgül yalnızca ifade bütün olarak bulunamazsa. Her terim kendi sayısıyla döner.
 */
export async function searchAlternatives(toolName, args, run) {
  const key = ["pattern", "query"].find((k) => typeof args?.[k] === "string");
  if (!key || LITERAL_QUERY.has(toolName) || !/^(?:search_|trace_feature$)/.test(toolName)) return run(args);
  const split = (re, min) => [...new Set(args[key].split(re).map((t) => t.trim()).filter((t) => t.length >= min))];
  const each = async (terms) => {
    const used = terms.slice(0, MAX_ALTERNATIVES);
    const cap = Math.ceil(60 / used.length);
    const results = [];
    for (const term of used) {
      const found = (await searchAlternatives(toolName, { ...args, [key]: term }, run)) ?? {};
      const trimmed = Object.entries(found).map(([k, v]) => [k, Array.isArray(v) ? v.slice(0, cap) : v]);
      results.push({ term, count: matchCount(found), ...Object.fromEntries(trimmed) });
    }
    return {
      total: results.reduce((n, r) => n + (r.count ?? 0), 0),
      counts: Object.fromEntries(results.map((r) => [r.term, r.count])),
      ...(terms.length > used.length ? { not_searched: terms.slice(MAX_ALTERNATIVES) } : {}),
      results,
    };
  };

  if (args[key].includes("|")) {
    const terms = split("|", 1);
    return terms.length > 1 ? each(terms) : run({ ...args, [key]: terms[0] ?? args[key] });
  }
  const whole = await run(args);
  const words = matchCount(whole) === 0 ? split(/[\s,;]+/, 3) : [];
  if (words.length < 2) return whole;
  const separate = await each(words);
  return separate.total ? { note: "İfade bütün olarak bulunamadı; kelimeler ayrı ayrı arandı.", ...separate } : whole;
}

export async function executeTool(o, settings, toolName, args, emit = () => {}, signal = null, options = {}) {
  if (isToolBlockedInCleanRoom(toolName, settings?.analysisMode)) {
    throw new Error(
      `Clean Room modu aktif: '${toolName}' (kaynak kod / binary inceleme aracı) engellendi. Yalnızca ekran görüntüleri, gözlem defteri ve web kanıtları kullanılabilir. Deep moda geçmek için üst çubuktaki anahtarı kullanın.`,
    );
  }
  const target = o.targetSession.activeTarget;
  if (!target) throw new Error("Aktif hedef yok.");

  // Ajanın çıkardığı kodlar kullanıcının manuel açtıklarıyla karışmasın diye
  // doğrudan "Kod Sepeti"ne eklenir. Arayüzden yapılan incelemeler varsayılan
  // olarak "Çıkarılanlar" listesinde kalır.
  const recordArtifact = (payload) => {
    const withOrigin = options?.basket
      ? { ...payload, meta: { ...(payload.meta || {}), origin: "agent" } }
      : payload;
    const entry = o.codeStore.addArtifact(withOrigin);
    if (entry && options?.basket) {
      o.codeStore.addToBasket(entry.id);
    }
    return entry;
  };

  const tool = TOOLS.find((t) => t.name === toolName && serves(t, target));
  if (!tool) throw unsupportedTool(toolName);
  return await searchAlternatives(toolName, args, (a) => tool.handler({ o, settings, target, args: a, emit, signal, recordArtifact }));
}
