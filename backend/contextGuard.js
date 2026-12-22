// backend/contextGuard.js
// Context rot önleme: gözlem maskeleme, sayfalı kapsam biçimlendirme, ajan bütçe/takılma ve reddedilen hipotez takibi.

const MASK_PREFIX = "[GÖZLEM MASKELENDİ";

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
  const first = lines.find((line) => /[\p{L}\p{N}]/u.test(line)) ?? "";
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
