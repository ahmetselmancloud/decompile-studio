import { escapeHtml } from "../lib/html.js";
import { CLAIM_STATUS_LABELS, EVIDENCE_KIND_LABELS, formatEvidenceDate } from "../lib/labels.js";
import { state, subscribe } from "../store.js";

const els = Object.fromEntries(
  [
    "timelineList",
    "timelineCount",
  ].map((id) => [id, document.getElementById(id)]),
);

// Kanıt yakalama anından iddia zincirine kadar kronolojik görünüm.
function renderTimeline() {
  if (!els.timelineList) return;
  const items = [...state.evidenceItems].sort((a, b) =>
    String(a.capturedAt || a.createdAt || "").localeCompare(String(b.capturedAt || b.createdAt || "")),
  );
  if (els.timelineCount) els.timelineCount.textContent = String(items.length);
  if (items.length === 0) {
    els.timelineList.innerHTML = `<div class="empty-note">Kayıtlar yakalandıkları sırayla burada listelenir; iddialarla birlikte okunur.</div>`;
    return;
  }
  const claimByEvidence = new Map();
  for (const claim of state.claims) {
    for (const evidenceId of claim.evidenceIds || []) {
      if (!claimByEvidence.has(evidenceId)) claimByEvidence.set(evidenceId, []);
      claimByEvidence.get(evidenceId).push(claim);
    }
  }
  els.timelineList.innerHTML = items
    .map((ev) => {
      const linked = claimByEvidence.get(ev.id) || [];
      const claimsHtml = linked.length
        ? linked
            .map(
              (claim) => `<span class="timeline-claim status-${escapeHtml(claim.status || "unverified")}">${escapeHtml(
                claim.statement.slice(0, 80),
              )} · ${escapeHtml(CLAIM_STATUS_LABELS[claim.status] || claim.status || "Doğrulanamadı")}</span>`,
            )
            .join(" ")
        : `<span class="timeline-claim status-none">İddia bağlı değil</span>`;
      const when = formatEvidenceDate(ev.capturedAt || ev.createdAt);
      const kindLabel = EVIDENCE_KIND_LABELS[ev.kind] || ev.kind || "Kanıt";
      return `
        <div class="timeline-item">
          <div class="timeline-time">${escapeHtml(when)}</div>
          <div class="timeline-dot kind-${escapeHtml(ev.kind || "manual")}" title="${escapeHtml(kindLabel)}"></div>
          <div class="timeline-body">
            <div class="timeline-title">${escapeHtml(kindLabel)} — ${escapeHtml(ev.title || "Başlıksız kanıt")}</div>
            <div class="timeline-claims">${claimsHtml}</div>
          </div>
        </div>`;
    })
    .join("");
}

export function initTimelineTab() {
  subscribe("evidenceItems", renderTimeline);
  subscribe("claims", renderTimeline);
}
