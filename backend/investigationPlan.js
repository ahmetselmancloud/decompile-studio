import fs from "node:fs";
import path from "node:path";
import { WORKSPACE_DIR } from "../config/defaults.js";

const EXCLUDE_RE = /fatura|ödeme|lisans|billing/i;

function safeId(projectId) {
  return String(projectId ?? "default").replace(/[^a-zA-Z0-9._-]/g, "_") || "default";
}

function isExcludedGoal(userGoal = "") {
  return /hariç|\b(?:except|exclud\w*|without)\b/i.test(String(userGoal));
}

export function buildPlanPrompt({ targetSummary = "", userGoal = "", targetKind = "native" } = {}) {
  const systemPrompt = [
    "Sen bir tersine mühendislik analiz planlayıcısısın.",
    "Verilen hedef ve kullanıcı isteğini 5 ila 7 odaklı, birbirinden bağımsız modüle böl.",
    "Yanıtın YALNIZCA geçerli bir JSON dizisi olsun; açıklama, markdown veya başka metin ekleme.",
    'Format: [{"title":"...","focus":"...","prompt":"...","skipped":false}]',
    "Kurallar:",
    "- title: kısa Türkçe başlık.",
    "- focus: modülün kapsamını anlatan tek cümle.",
    "- prompt: yalnızca bu modüle odaklanan, hedefe özel, somut Türkçe bir araştırma talimatı. İlgili string ve fonksiyonları ara, XREF'leri kontrol et ve gerçek kodu incele.",
    '- Kullanıcı bir konuyu hariç tutmuşsa (ör. "faturalandırma hariç") o modülü "skipped": true olarak işaretle; yine de listede tut.',
    "- Diğer modüllerde skipped değeri false olmalı.",
  ].join("\n") + replyLanguageRule();

  const userPrompt = [
    `Hedef türü: ${targetKind}`,
    `Hedef özeti:\n${targetSummary || "(belirtilmedi)"}`,
    `Kullanıcı hedefi:\n${userGoal || "(belirtilmedi)"}`,
    "Yukarıdaki kurallara göre 5-7 modülden oluşan JSON dizisini üret.",
  ].join("\n\n");

  return { systemPrompt, userPrompt };
}

export function buildDefaultPlan(targetKind = "native", userGoal = "") {
  const excluded = isExcludedGoal(userGoal);
  const items = [
    {
      title: "Çekirdek akış ve başlatma",
      focus: `Giriş noktası ve ${targetKind} hedefin ana motor akışı`,
      prompt:
        "Giriş noktasını (entry point, main, init) ve çekirdek motor yapısını bul; ilgili string ve XREF adreslerinden gerçek kodu incele.",
    },
    {
      title: "Ağ iletişimi ve protokoller",
      focus: "HTTP/HTTPS, soket, proxy ve uç noktalar",
      prompt:
        "URL, HTTP, proxy ve soket API çağrılarına ait metin ve import'ları ara; XREF adreslerinden ilgili ağ fonksiyonlarını açıp incele.",
    },
    {
      title: "Kuyruk, görev ve akış yönetimi",
      focus: "İş parçacığı, kuyruk, duraklat/devam et ve zamanlayıcı mantığı",
      prompt:
        "Queue, pause, resume, transfer, worker ve scheduler metinlerini ara; XREF adreslerindeki fonksiyonları inceleyip akışı açıkla.",
    },
    {
      title: "Veri, ayar ve depolama",
      focus: "Ayar kayıtları, veritabanı, dosya formatı ve yapılandırma",
      prompt:
        "Config, registry, database, settings ve dosya kaydetme metinlerini ara; ilgili fonksiyonları XREF'ten açıp veri yapısını çıkar.",
    },
    {
      title: "Entegrasyon ve eklentiler",
      focus: "Tarayıcı eklentileri, dış modüller ve kullanıcı arayüzü akışı",
      prompt:
        "Extension, plugin, browser, manifest ve UI akışı metinlerini ara; dış entegrasyon mekanizmasını kanıtlarıyla anlat.",
    },
    {
      title: "Faturalandırma ve lisans",
      focus: "Ödeme, abonelik, fiyatlandırma ve lisans kontrolü",
      prompt:
        "License, billing, payment, serial ve trial metinlerini ara; doğrulama mantığını incele.",
    },
  ];

  return items.map((item, index) => {
    const skipped = excluded && EXCLUDE_RE.test(`${item.title} ${item.focus}`);
    return {
      id: `mod_${index + 1}`,
      ...item,
      skipped,
      status: skipped ? "skipped" : "pending",
      threadId: null,
      summary: "",
    };
  });
}

export function parsePlanJson(rawText = "", targetKind = "native", userGoal = "") {
  const fallback = () => buildDefaultPlan(targetKind, userGoal);
  const text = String(rawText ?? "");
  const excluded = isExcludedGoal(userGoal);

  const normalizeItems = (arr) =>
    arr
      .filter((item) => item && typeof item === "object")
      .filter(
        (item) =>
          typeof item.title === "string" &&
          item.title.trim() &&
          typeof item.prompt === "string" &&
          item.prompt.trim(),
      )
      .slice(0, 7)
      .map((item, index) => {
        const skipped =
          item.skipped === true || (excluded && EXCLUDE_RE.test(`${item.title} ${item.focus ?? ""}`));
        return {
          id: `mod_${index + 1}`,
          title: item.title.trim(),
          focus: typeof item.focus === "string" ? item.focus.trim() : "",
          prompt: item.prompt.trim(),
          skipped,
          status: skipped ? "skipped" : "pending",
          threadId: null,
          summary: "",
        };
      });

  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start !== -1 && end > start) {
    try {
      const parsed = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(parsed)) {
        const items = normalizeItems(parsed);
        if (items.length > 0) return items;
      }
    } catch {
      // fall through to numbered list parser
    }
  }

  // Küçük yerel modeller bazen JSON yerine numaralı liste döner ("1. Başlık: açıklama"); onu da kurtar.
  const bulletItems = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*(?:\d+[.)]|[-*])\s*\*{0,2}([^:*—–-]{3,60})\*{0,2}\s*[:—–-]\s*(.{8,240})$/.exec(line.trim());
    if (!m) continue;
    const title = m[1].trim();
    const focus = m[2].trim();
    bulletItems.push({
      title,
      focus,
      prompt: `${title} modülünü incele (${focus}). İlgili metinleri, fonksiyonları ve XREF adreslerini bulup gerçek kodu açıkla.`,
      skipped: false,
    });
  }
  if (bulletItems.length >= 2) {
    return normalizeItems(bulletItems);
  }

  return fallback();
}

export class PlanStore {
  constructor({ plansDir = path.join(WORKSPACE_DIR, "plans") } = {}) {
    this.plansDir = plansDir;
  }

  filePath(projectId) {
    return path.join(this.plansDir, `${safeId(projectId)}.json`);
  }

  getPlan(projectId) {
    try {
      return JSON.parse(fs.readFileSync(this.filePath(projectId), "utf8"));
    } catch {
      return null;
    }
  }

  savePlan(projectId, plan) {
    fs.mkdirSync(this.plansDir, { recursive: true });
    const saved = { ...plan, updatedAt: new Date().toISOString() };
    fs.writeFileSync(this.filePath(projectId), JSON.stringify(saved, null, 2), "utf8");
    return saved;
  }

  updateItem(projectId, itemId, patch = {}) {
    const plan = this.getPlan(projectId);
    if (!plan || !Array.isArray(plan.items)) return null;

    const item = plan.items.find((entry) => entry.id === itemId);
    if (!item) return null;

    for (const key of ["status", "threadId", "summary", "prompt", "title", "skipped"]) {
      if (patch[key] !== undefined) item[key] = patch[key];
    }
    return this.savePlan(projectId, plan);
  }

  clearPlan(projectId) {
    const file = this.filePath(projectId);
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return { ok: true };
  }
}
