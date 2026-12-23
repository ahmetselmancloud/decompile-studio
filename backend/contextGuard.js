// backend/contextGuard.js
// Context rot önleme: gözlem maskeleme, sayfalı kapsam biçimlendirme, ajan bütçe/takılma ve reddedilen hipotez takibi.

const MASK_PREFIX = "[GÖZLEM MASKELENDİ";

// Sıfır genişlikli, çift yönlü (BiDi), etiket ve kontrol karakterleri talimat gizlemek için kullanılabilir.
const INVISIBLE_RE =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u2028-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0\uFFF9-\uFFFB]|[\u{E0000}-\u{E0FFF}]/gu;

export const revealInvisible = (text) =>
  String(text ?? "").replace(
    INVISIBLE_RE,
    (ch) => `⟦U+${ch.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}⟧`,
  );

/** Hedeften gelen metni (string, sembol, kod, source map) talimat sayılmayacak bir zarfa koyar. */
export function wrapUntrustedData(text, source = "hedef") {
  const clean = revealInvisible(text)
    .replace(/<(\/?)\s*untrusted_data/gi, "&lt;$1untrusted_data")
    // CLI isteminde rol başlığı taklidini önler.
    .replace(/^\[(SYSTEM|USER|ASSISTANT|TOOL|INSTRUCTIONS)\]/gm, "($1)");
  const label = revealInvisible(source).replace(/[^\p{L}\p{N}_ .:-]/gu, "_").slice(0, 80);
  return `<untrusted_data source="${label}">\n${clean}\n</untrusted_data>`;
}

const oneLine = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

const clip = (text, max) => {
  if (text.length <= max) return text;
  if (max <= 0) return "";
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
};

const textOf = (content) => {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (!content.every((part) => part?.type === "text")) return "";
  return content.map((part) => part.text ?? "").join("\n");
};

function buildMarker(toolName, content, maxChars) {
  const lines = content.split(/\r?\n/);
  const first = lines.find((line) => !line.startsWith("<untrusted_data") && /[\p{L}\p{N}]/u.test(line)) ?? "";
  const head =
    `${MASK_PREFIX} | araç=${clip(oneLine(toolName), 60)} | boyut=${content.length} karakter` +
    ` | satır=${lines.length} | özet: `;
  const summary = clip(oneLine(first), maxChars - head.length - 1);
  const marker = `${head}${summary}]`;
  return marker.length <= maxChars
    ? marker
    : `${clip(head, Math.max(maxChars - 1, MASK_PREFIX.length))}]`;
}

export function maskOldObservations(
  messages,
  { keepRecentTurns = 3, maxMaskedChars = 240, minLengthToMask = 600 } = {},
) {
  if (!Array.isArray(messages)) return [];
  const callNames = new Map();
  for (const message of messages) {
    for (const call of message?.tool_calls ?? []) {
      if (call?.id) callNames.set(call.id, call.function?.name ?? call.name);
    }
  }
  const result = messages.map((message) => ({ ...message }));
  let seen = 0;
  for (let i = result.length - 1; i >= 0; i--) {
    const message = result[i];
    if (message.role !== "tool" || ++seen <= keepRecentTurns) continue;
    const content = textOf(message.content);
    if (content.length < minLengthToMask || content.startsWith(MASK_PREFIX)) continue;
    const toolName = message.name || message.tool_name || callNames.get(message.tool_call_id) || "bilinmiyor";
    const marker = buildMarker(toolName, content, maxMaskedChars);
    if (marker.length < content.length) message.content = marker;
  }
  return result;
}

const formatCount = (n) => Number(n).toLocaleString("tr-TR");

function formatCoverage(coverage) {
  if (!coverage) return "";
  if (typeof coverage === "string") return ` · Kapsam: ${oneLine(coverage)}`;
  if (coverage.summaryText) return ` · Kapsam: ${oneLine(coverage.summaryText)}`;
  const { level, status, ready, functionCount, pdataPercent } = coverage;
  const state = status ?? (ready === true ? "hazır" : ready === false ? "hazır değil" : "");
  const parts = [
    [level, state].filter(Boolean).join(" "),
    functionCount != null ? `${formatCount(functionCount)} fn` : "",
    pdataPercent != null ? `%${formatCount(pdataPercent)} .pdata` : "",
  ].filter(Boolean);
  return parts.length ? ` · Kapsam: ${parts.join(" · ")}` : "";
}

const formatLimitation = (item) =>
  typeof item === "string" ? item : [item?.code, item?.message].filter(Boolean).join(": ");

export function formatPaginatedToolResult({
  toolName = "search",
  items = [],
  total = null,
  offset = 0,
  limit = 25,
  coverage = null,
  limitations = [],
} = {}) {
  const list = Array.isArray(items) ? items : [];
  const page = list.slice(0, limit);
  const shown = page.length;
  const totalCount = total ?? offset + list.length;
  const notes = [limitations ?? []].flat().map(formatLimitation).filter(Boolean);
  let header = `${toolName}: ${shown} / ${totalCount} kayıt (offset=${offset})${formatCoverage(coverage)}`;
  if (notes.length) header += `\nSınırlamalar:\n${notes.map((note) => `- ${note}`).join("\n")}`;
  return {
    header,
    items: page,
    shown,
    total: totalCount,
    offset,
    limit,
    hasMore: offset + shown < totalCount,
    coverage,
    limitations,
  };
}

export class AgentBudgetTracker {
  #startedAt = performance.now();
  #rejectedKeys = new Map();

  constructor({ maxSteps = 14, maxDurationMs = 180_000, maxConsecutiveEmpty = 2, maxRejected = 30 } = {}) {
    Object.assign(this, { maxSteps, maxDurationMs, maxConsecutiveEmpty, maxRejected });
    this.steps = 0;
    this.totalTokens = 0;
    this.consecutiveEmpty = 0;
    this.rejectedHypotheses = [];
  }

  recordStep({ toolName = "", newEvidenceCount = 0, tokensUsed = 0 } = {}) {
    this.steps++;
    this.lastToolName = toolName;
    this.totalTokens += Number(tokensUsed) || 0;
    this.consecutiveEmpty = newEvidenceCount > 0 ? 0 : this.consecutiveEmpty + 1;
    const { ok, stopReason } = this.check();
    return { ok, stopReason };
  }

  check() {
    const elapsedMs = Math.round(performance.now() - this.#startedAt);
    let stopReason = null;
    if (this.steps >= this.maxSteps) stopReason = "max_steps";
    else if (elapsedMs >= this.maxDurationMs) stopReason = "timeout";
    else if (this.consecutiveEmpty >= this.maxConsecutiveEmpty) stopReason = "stall_no_new_evidence";
    return {
      ok: stopReason === null,
      stopReason,
      steps: this.steps,
      elapsedMs,
      consecutiveEmpty: this.consecutiveEmpty,
      totalTokens: this.totalTokens,
    };
  }

  recordRejected(hypothesis, reason = "") {
    const text = oneLine(hypothesis);
    const key = text.toLocaleLowerCase("tr-TR");
    if (!text || this.#rejectedKeys.has(key)) return false;
    const why = oneLine(reason);
    this.#rejectedKeys.set(key, why ? `${text} (gerekçe: ${why})` : text);
    while (this.#rejectedKeys.size > this.maxRejected) {
      this.#rejectedKeys.delete(this.#rejectedKeys.keys().next().value);
    }
    this.rejectedHypotheses = [...this.#rejectedKeys.values()];
    return true;
  }

  formatRejectedPrompt() {
    if (!this.rejectedHypotheses.length) return "";
    const rows = this.rejectedHypotheses.map((row) => `- ${row}`).join("\n");
    return `ÇÜRÜTÜLEN HİPOTEZLER (tekrar araştırma):\n${rows}`;
  }
}

/** Araç çağrısı geçmişi olmadan, yalnızca soru ve son araç çıktılarıyla kurulan özet istemi. */
export function buildFindingsPrompt(question, messages, languageRule = "") {
  // Yeniden eskiye doğru toplam 18.000 karakter: derin incelemede kısa bulgular da sığar.
  const picked = [];
  let room = 18_000;
  for (const m of messages.filter((x) => x.role === "tool").reverse()) {
    if (room <= 0) break;
    const text = String(m.content || "").slice(0, Math.min(6000, room));
    room -= text.length;
    picked.unshift(text);
  }
  const findings = picked.join("\n\n");
  return [
    {
      role: "system",
      content: `Tersine mühendislik bulgularını açıklayan bir asistansın. Araç kullanamazsın ve plan yazmazsın. Yalnızca verilen bulgulara dayan; bulgularda olmayanı uydurma, eksikse eksik olduğunu söyle. Uzun kod yapıştırma; yalnızca gerekli satırları an.${languageRule}`,
    },
    {
      role: "user",
      content: `${wrapUntrustedData(findings, "araç çıktıları")}\n\nBu bulgulara göre soruyu doğrudan yanıtla: ${question}`,
    },
  ];
}
