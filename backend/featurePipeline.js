// Görev Modu — deterministik özellik çıkarma hattının planlama katmanı.
//
// Model burada karar vermez: Türkçe isteği İngilizce kod kavramlarına çevirir,
// aday tipleri puanlar ve decompile edilecek metotları seçeriz. Böylece küçük
// modellerin "şimdi şunu arayayım" diye dolaşmasına gerek kalmaz.

import { wrapUntrustedData } from "./contextGuard.js";

const DEFAULT_SEARCH_TERMS = [
  "Offer",
  "Trade",
  "Market",
  "Price",
  "Balance",
  "Property",
  "Rent",
  "Auction",
  "Shop",
];

const DEFAULT_ACTION_HINTS = [
  "MakeOffer",
  "CreateOffer",
  "SendOffer",
  "SubmitOffer",
  "Counter",
  "Accept",
  "Reject",
  "Decline",
  "Confirm",
  "Buy",
  "Sell",
  "Purchase",
  "Calculate",
  "Compute",
  "UpdateBalance",
  "GetPrice",
  "SetPrice",
  "Update",
  "MoveNext",
];

export const FEATURE_CONCEPTS = [
  {
    key: "offer",
    label: "Pazarlık / teklif",
    triggers: [
      "pazarlık",
      "pazarlik",
      "teklif",
      "müzakere",
      "muzakere",
      "karşı teklif",
      "karsi teklif",
      "offer",
      "counter",
      "bargain",
      "negotiat",
      "deal",
    ],
    terms: ["Offer", "Counter", "Bargain", "Negotiat", "Deal"],
    actionHints: [
      "MakeOffer",
      "CreateOffer",
      "SendOffer",
      "SubmitOffer",
      "Counter",
      "Accept",
      "Reject",
      "Decline",
      "Cancel",
      "Confirm",
      "Submit",
      "Bargain",
      "Negotiate",
    ],
  },
  {
    key: "trade",
    label: "Alım-satım / ticaret",
    triggers: [
      "alım",
      "alim",
      "satım",
      "satim",
      "ticaret",
      "trade",
      "buy",
      "sell",
      "market",
      "pazar",
      "auction",
      "müzayede",
      "muzayede",
      "purchase",
      "satın",
      "satin",
      "shop",
    ],
    terms: ["Trade", "Buy", "Sell", "Market", "Auction", "Purchase", "Shop", "Commerce"],
    actionHints: [
      "Buy",
      "Sell",
      "Purchase",
      "Trade",
      "PlaceBid",
      "Bid",
      "Auction",
      "Checkout",
      "Confirm",
      "Complete",
      "PurchaseItem",
    ],
  },
  {
    key: "price",
    label: "Fiyat / kira",
    triggers: [
      "fiyat",
      "ücret",
      "ucret",
      "kira",
      "price",
      "rent",
      "cost",
      "fee",
      "tutar",
      "maliyet",
    ],
    terms: ["Price", "Rent", "Cost", "Fee", "Amount", "Currency"],
    actionHints: [
      "GetPrice",
      "SetPrice",
      "CalculatePrice",
      "Calculate",
      "Compute",
      "Evaluate",
      "UpdatePrice",
      "GetRent",
      "SetRent",
      "CalculateRent",
    ],
  },
  {
    key: "balance",
    label: "Bakiye / cüzdan",
    triggers: [
      "bakiye",
      "denge",
      "cüzdan",
      "cuzdan",
      "para",
      "wallet",
      "balance",
      "currency",
      "coin",
      "credit",
    ],
    terms: ["Balance", "Wallet", "Currency", "Coin", "Credit", "Money"],
    actionHints: [
      "GetBalance",
      "SetBalance",
      "UpdateBalance",
      "AddBalance",
      "Spend",
      "Deposit",
      "Withdraw",
      "Calculate",
    ],
  },
  {
    key: "property",
    label: "Mülk / emlak",
    triggers: [
      "mülk",
      "mulk",
      "emlak",
      "arsa",
      "property",
      "real estate",
      "estate",
      "house",
      "building",
      "rent",
    ],
    terms: ["Property", "Estate", "House", "Building", "Home", "Rent"],
    actionHints: ["Buy", "Sell", "Rent", "Purchase", "Upgrade", "Own", "Assign", "Calculate"],
  },
  {
    key: "auth",
    label: "Giriş / oturum",
    triggers: [
      "giriş",
      "giris",
      "oturum",
      "login",
      "signin",
      "auth",
      "token",
      "şifre",
      "sifre",
      "parola",
      "session",
    ],
    terms: ["Login", "Auth", "Session", "Account", "User", "Token"],
    actionHints: ["Login", "SignIn", "Authenticate", "Validate", "RefreshToken", "Logout", "Register"],
  },
  {
    key: "network",
    label: "Ağ / API",
    triggers: ["ağ", "ag", "istek", "api", "sunucu", "server", "http", "request", "websocket", "rest"],
    terms: ["Api", "Request", "Http", "Network", "Server", "Client", "Web"],
    actionHints: ["SendRequest", "Request", "Post", "Get", "Fetch", "Connect", "Upload", "Download"],
  },
  {
    key: "storage",
    label: "Veri / kayıt",
    triggers: [
      "kaydet",
      "kayıt",
      "kayit",
      "veri",
      "depolama",
      "storage",
      "save",
      "load",
      "database",
      "dosya",
      "file",
      "prefs",
    ],
    terms: ["Save", "Load", "Storage", "Database", "Data", "File", "Prefs", "Settings"],
    actionHints: ["Save", "Load", "Read", "Write", "Persist", "Serialize", "Deserialize", "Store"],
  },
];

export function normalizeTurkish(text) {
  return String(text || "").toLocaleLowerCase("tr");
}

function dedupe(values) {
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (!value) continue;
    const key = String(value).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(value);
  }
  return out;
}

/**
 * Kullanıcının Türkçe isteğini arama terimlerine ve aksiyon ipuçlarına çevirir.
 */
export function resolveFeaturePlan(userMessage) {
  const text = normalizeTurkish(userMessage);
  const matchedConcepts = FEATURE_CONCEPTS.filter((concept) =>
    concept.triggers.some((trigger) => text.includes(trigger)),
  );

  const concepts = matchedConcepts.length ? matchedConcepts : [];
  const searchTerms = dedupe([
    ...concepts.flatMap((c) => c.terms),
    ...(concepts.length ? [] : DEFAULT_SEARCH_TERMS),
  ]).slice(0, 8);

  const actionHints = dedupe([
    ...concepts.flatMap((c) => c.actionHints),
    ...(concepts.length ? [] : DEFAULT_ACTION_HINTS),
  ]).slice(0, 28);

  return {
    matched: concepts.length > 0,
    label: concepts.length ? concepts.map((c) => c.label).join(" + ") : "Genel özellik",
    conceptKeys: concepts.map((c) => c.key),
    searchTerms,
    actionHints,
  };
}

const GENERIC_METHOD_RE = /^(start|awake|update|lateupdate|onenable|ondisable|ongui)$/i;
const LIFECYCLE_RE = /^(\.ctor|\.cctor)$/i;

/**
 * Aday tipi isim/derleme/rol açısından puanlar. Yüksek puan = iş mantığına yakın.
 */
export function scoreTypeCandidate(candidate, plan) {
  const name = String(candidate.full_name || candidate.name || "").toLowerCase();
  const assembly = String(candidate.assembly || "").toLowerCase();
  const methodCount = Number(candidate.methods || 0);
  const reasons = [];
  let score = 0;

  for (const term of plan.searchTerms || []) {
    const t = String(term).toLowerCase();
    if (t && name.includes(t)) {
      score += 9;
      reasons.push(`ad:${term}`);
    }
  }
  for (const hint of plan.actionHints || []) {
    const h = String(hint).toLowerCase();
    if (h && name.includes(h)) {
      score += 5;
      reasons.push(`eylem:${hint}`);
    }
  }

  if (/(controller|manager|service|system|logic|handler|processor|repository|store|model|provider)/i.test(name)) {
    score += 4;
    reasons.push("iş-mantığı-sınıfı");
  }
  if (/(screen|panel|popup|view|widget|page|ui)/i.test(name)) {
    score += 2;
    reasons.push("arayüz-katmanı");
  }
  if (/(test|editor|debug|sample|mock|dummy)/i.test(name)) {
    score -= 6;
    reasons.push("test/örnek");
  }
  if (/^</.test(name) || /c__displayclass|d__\d+/.test(name)) {
    score -= 12;
    reasons.push("üretilmiş-tip");
  }
  if (methodCount > 0) score += 2;
  if (methodCount >= 8) score += 3;
  if (assembly && !/^unityengine|^system|^mscorlib/.test(assembly)) {
    score += 1;
    reasons.push("oyun-derlemesi");
  }

  return { score, reasons };
}

export function rankTypeCandidates(candidates, plan, limit = 3) {
  return [...candidates]
    .map((candidate) => {
      const { score, reasons } = scoreTypeCandidate(candidate, plan);
      return { ...candidate, score, reasons };
    })
    .sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return String(a.full_name).localeCompare(String(b.full_name));
    })
    .slice(0, limit);
}

function methodScore(methodName, plan, typeScore = 0) {
  const lower = String(methodName || "").toLowerCase();
  let score = typeScore * 0.2;
  const reasons = [];

  for (const hint of plan.actionHints || []) {
    const h = String(hint).toLowerCase();
    if (!h) continue;
    if (lower === h) {
      score += 16;
      reasons.push(`tam:${hint}`);
    } else if (lower.includes(h)) {
      score += 10;
      reasons.push(`iç:${hint}`);
    }
  }
  for (const term of plan.searchTerms || []) {
    const t = String(term).toLowerCase();
    if (t && lower.includes(t)) {
      score += 4;
      reasons.push(`kavram:${term}`);
    }
  }
  if (/movenext/i.test(lower)) {
    score += 9;
    reasons.push("async-gövde");
  }
  if (/^(get_|set_)/.test(lower)) score += 1;
  if (/(calculate|compute|validate|check|can|is|has|try|apply)/.test(lower)) {
    score += 3;
    reasons.push("hesap/kontrol");
  }
  if (GENERIC_METHOD_RE.test(lower) || LIFECYCLE_RE.test(lower)) {
    score -= 5;
    reasons.push("genel-yaşam-döngüsü");
  }
  return { score, reasons };
}

/**
 * İncelemesi yapılmış tiplerden decompile edilecek metotları seçer.
 * Dönüş: [{ label, rva, typeName, methodName, score, reason }]
 */
export function selectActionMethods(inspectedTypes, plan, { limit = 4 } = {}) {
  const picked = [];
  const seenRvas = new Set();

  const push = (entry) => {
    const rva = String(entry.rva || "").toLowerCase();
    if (!rva || seenRvas.has(rva)) return;
    seenRvas.add(rva);
    picked.push(entry);
  };

  for (const typeInfo of inspectedTypes || []) {
    const typeName = typeInfo.full_name || typeInfo.name || "";
    const typeScore = Number(typeInfo.score || 0);

    for (const method of typeInfo.methods || []) {
      if (!method.rva) continue;
      const { score, reasons } = methodScore(method.name, plan, typeScore);
      push({
        label: `${typeName}::${method.name}`,
        rva: method.rva,
        typeName,
        methodName: method.name,
        score,
        reason: reasons.join(", "),
      });
    }

    for (const nested of typeInfo.nested || typeInfo.nested_async_and_inner || []) {
      const nestedName = String(nested.full_name || nested.short_name || "");
      const moveNext = (nested.methods || []).find((m) => m.name === "MoveNext" && m.rva);
      if (!moveNext) continue;
      let score = 9 + typeScore * 0.2;
      const reasons = ["async-gövde"];
      for (const hint of plan.actionHints || []) {
        if (nestedName.toLowerCase().includes(String(hint).toLowerCase())) {
          score += 6;
          reasons.push(`async:${hint}`);
          break;
        }
      }
      push({
        label: `${nestedName}::MoveNext`,
        rva: moveNext.rva,
        typeName: nestedName,
        methodName: "MoveNext",
        score,
        reason: reasons.join(", "),
      });
    }
  }

  picked.sort((a, b) => b.score - a.score);

  const strong = picked.filter((item) => item.score >= 6);
  if (strong.length > 0) return strong.slice(0, limit);
  if (picked.length > 0) return picked.slice(0, limit);
  return [];
}

/**
 * Kullanıcı gerçekten kod mu istiyor? Kanıt kapısını buna göre kapatırız.
 */
export function wantsCodeEvidence(userMessage) {
  return /(kod|kaynak|decompile|çıkar|cikar|method|metot|source|nasıl çalış|nasil calis)/i.test(
    String(userMessage || ""),
  );
}

/**
 * Modelin açıklama turuna verilecek kanıt metnini üretir.
 * Kodlar uzun olabileceği için her parça ve toplam sınırlandırılır.
 */
export function buildEvidencePrompt({ userMessage, plan, methods, perMethodChars = 6000, totalChars = 16_000 }) {
  const sections = [];
  let used = 0;
  for (const item of methods || []) {
    const header = `### ${item.label} (RVA ${item.rva})`;
    const body = String(item.code || "").slice(0, perMethodChars);
    const section = `${header}\n\`\`\`c\n${body}\n\`\`\``;
    if (used + section.length > totalChars) break;
    sections.push(section);
    used += section.length;
  }
  return `Kullanıcı sorusu: ${userMessage}

Özellik: ${plan?.label || "Genel özellik"}
Eşlenen kavramlar: ${(plan?.searchTerms || []).join(", ")}

Aşağıda uygulamanın Ghidra/IL2CPP hattıyla çıkardığı GERÇEK kod parçaları var. Yalnızca bunları kullan:

${wrapUntrustedData(sections.join("\n\n"), "decompile")}`;
}
