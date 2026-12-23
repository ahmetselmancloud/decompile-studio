import { escapeHtml } from "../lib/html.js";
import { api, attempt } from "../lib/ipc.js";
import { CLAIM_STATUS_LABELS, formatEvidenceDate } from "../lib/labels.js";
import { applyEvidenceState, state, subscribe } from "../store.js";

const els = Object.fromEntries(
  [
    "conflictsList",
    "conflictsWrap",
    "conflictCount",
  ].map((id) => [id, document.getElementById(id)]),
);

// Aynı konuya sahip iddialar (örn. SSS %10 + ekran %12) yan yana gösterilir;
// kullanıcı isterse grubu çelişki olarak işaretler.
function renderConflicts() {
  if (!els.conflictsList) return;
  const conflicts = state.conflicts;
  if (els.conflictsWrap) els.conflictsWrap.classList.toggle("hidden", conflicts.length === 0);
  if (els.conflictCount) els.conflictCount.textContent = String(conflicts.length);

  els.conflictsList.innerHTML = conflicts
    .map((group) => {
      const cards = group.claims
        .map((claim) => {
          const claimEvidence = group.evidence.filter((ev) => (claim.evidenceIds || []).includes(ev.id));
          const sources = claimEvidence.length
            ? claimEvidence
                .map((ev) => `<div class="conflict-source">${escapeHtml(ev.title)} · ${escapeHtml(formatEvidenceDate(ev.capturedAt))}</div>`)
                .join("")
            : `<div class="conflict-source muted">Kaynak yok</div>`;
          const value = claim.value ? `${claim.value}${claim.unit ? ` ${claim.unit}` : ""}` : "—";
          return `
            <div class="conflict-claim status-${escapeHtml(claim.status || "unverified")}">
              <div class="conflict-value">Değer: ${escapeHtml(value)}</div>
              <div class="conflict-statement">${escapeHtml(claim.statement)}</div>
              ${sources}
              <span class="claim-status status-${escapeHtml(claim.status || "unverified")}">${escapeHtml(
                CLAIM_STATUS_LABELS[claim.status] || claim.status || "Doğrulanamadı",
              )}</span>
            </div>`;
        })
        .join("");
      const claimIds = group.claims.map((claim) => claim.id).join(",");
      return `
        <article class="conflict-group">
          <div class="conflict-head">
            <span class="conflict-title">Çelişkili grup — aynı konu, farklı değerler</span>
            <button class="btn btn-outline btn-xs" type="button" data-conflict-mark="${escapeHtml(
              claimIds,
            )}">Çelişki olarak işaretle</button>
          </div>
          <div class="conflict-claims">${cards}</div>
        </article>`;
    })
    .join("");
}

export function initConflictsTab() {
  subscribe("conflicts", renderConflicts);

  if (els.conflictsList) {
    els.conflictsList.addEventListener("click", async (event) => {
      const button = event.target.closest("[data-conflict-mark]");
      if (!button) return;
      const claimIds = button.dataset.conflictMark.split(",").map((s) => s.trim()).filter(Boolean);
      await attempt(async () => {
        const res = await api.markConflicts({ claimIds });
        if (res?.ok) applyEvidenceState(res.evidenceState);
        else alert(res?.error || "İşaretlenemedi.");
      });
    });
  }
}
