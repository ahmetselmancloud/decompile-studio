// Gözlem defteri: sütun şeması, satırlar ve bağlı kanıt.
import { escapeHtml } from "../lib/html.js";
import { api, attempt, revealExport } from "../lib/ipc.js";
import { applyObservationState, state, subscribe } from "../store.js";

const els = Object.fromEntries(
  [
    "observationRows",
    "observationCount",
    "observationRowCount",
    "observationSchemaInput",
    "observationValueInputs",
    "observationEvidenceSelect",
    "observationSchemaError",
    "btnSaveObservationSchema",
    "observationValuesForm",
    "btnExportObservationsCsv",
    "btnExportObservationsMd",
  ].map((id) => [id, document.getElementById(id)]),
);

function renderObservationPanel() {
  if (!els.observationRows) return;
  const schema = state.observationSchema;
  const rows = state.observationRows;
  if (els.observationCount) els.observationCount.textContent = String(rows.length);
  if (els.observationRowCount) els.observationRowCount.textContent = String(rows.length);

  if (els.observationSchemaInput && document.activeElement !== els.observationSchemaInput) {
    els.observationSchemaInput.value = schema.map((col) => col.label).join(", ");
  }

  // Yeni satır formu: sütun girdileri + bağlı kanıt seçimi.
  if (els.observationValueInputs) {
    els.observationValueInputs.innerHTML = schema.length
      ? schema
          .map(
            (col) => `<input class="text-input" type="text" data-obs-col="${escapeHtml(col.key)}" placeholder="${escapeHtml(
              col.label,
            )}" />`,
          )
          .join("")
      : `<div class="empty-note">Önce sütunları tanımla.</div>`;
  }
  if (els.observationEvidenceSelect) {
    const candidates = state.evidenceItems.filter((ev) => ["screenshot", "observation"].includes(ev.kind));
    const previous = els.observationEvidenceSelect.value;
    els.observationEvidenceSelect.innerHTML =
      `<option value="">Bağlı kanıt yok</option>` +
      candidates
        .map(
          (ev) =>
            `<option value="${escapeHtml(ev.id)}">${escapeHtml(
              `[${ev.kind === "screenshot" ? "Ekran" : "Gözlem"}] ${ev.title}`,
            )}</option>`,
        )
        .join("");
    if ([...els.observationEvidenceSelect.options].some((opt) => opt.value === previous)) {
      els.observationEvidenceSelect.value = previous;
    }
  }

  els.observationRows.innerHTML = rows.length
    ? rows
        .map((row) => {
          const linked = state.evidenceItems.find((ev) => ev.id === row.evidenceId);
          const cells = schema
            .map(
              (col) =>
                `<div class="observation-cell"><span class="observation-cell-key">${escapeHtml(col.label)}</span><span class="observation-cell-value">${escapeHtml(
                  row.values?.[col.key] || "—",
                )}</span></div>`,
            )
            .join("");
          const evidenceNote = linked
            ? `<div class="observation-evidence">Kanıt: ${escapeHtml(linked.title)}</div>`
            : "";
          return `
            <article class="observation-row">
              <div class="observation-row-head">
                <span class="observation-row-no">#${escapeHtml(String(row.rowIndex))}</span>
                <button class="btn btn-ghost btn-xs observation-delete" type="button" data-obs-delete="${escapeHtml(
                  row.id,
                )}" title="Satırı sil">Sil</button>
              </div>
              <div class="observation-cells">${cells}</div>
              ${evidenceNote}
            </article>`;
        })
        .join("")
    : `<div class="empty-note">Henüz gözlem yok. Sütunları tanımla, ekran görüntüsü kanıtını bağla ve satır ekle.</div>`;
}

function showObservationSchemaError(message) {
  if (!els.observationSchemaError) return;
  els.observationSchemaError.textContent = message || "";
  els.observationSchemaError.classList.toggle("hidden", !message);
}

const exportObservations = (format) => revealExport(() => api.exportObservations({ format }));

export function initObservationsTab() {
  subscribe("observationSchema", renderObservationPanel);
  subscribe("observationRows", renderObservationPanel);
  subscribe("evidenceItems", renderObservationPanel);

  if (els.btnSaveObservationSchema) {
    els.btnSaveObservationSchema.addEventListener("click", async () => {
      const labels = (els.observationSchemaInput?.value || "")
        .split(/[,;]/)
        .map((part) => part.trim())
        .filter(Boolean);
      if (labels.length === 0) {
        showObservationSchemaError("En az bir sütun adı yaz.");
        return;
      }
      try {
        const res = await api.setObservationSchema({ columns: labels.map((label) => ({ key: label, label })) });
        if (res?.ok) {
          showObservationSchemaError("");
          applyObservationState(res.observationState);
        } else {
          showObservationSchemaError(res?.error || "Sütunlar kaydedilemedi.");
        }
      } catch (err) {
        showObservationSchemaError(err?.message || String(err));
      }
    });
  }

  if (els.observationValuesForm) {
    els.observationValuesForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      const values = {};
      for (const input of els.observationValueInputs.querySelectorAll("[data-obs-col]")) {
        values[input.dataset.obsCol] = input.value;
      }
      const evidenceId = els.observationEvidenceSelect?.value || null;
      await attempt(async () => {
        const res = await api.addObservation({ values, evidenceId });
        if (res?.ok) {
          applyObservationState(res.observationState);
          els.observationValuesForm.querySelectorAll("[data-obs-col]").forEach((input) => {
            input.value = "";
          });
        } else {
          alert(res?.error || "Satır eklenemedi.");
        }
      });
    });
  }

  if (els.observationRows) {
    els.observationRows.addEventListener("click", async (event) => {
      const button = event.target.closest("[data-obs-delete]");
      if (!button) return;
      await attempt(async () => {
        const res = await api.deleteObservation({ id: button.dataset.obsDelete });
        if (res?.ok) applyObservationState(res.observationState);
        else alert(res?.error || "Satır silinemedi.");
      });
    });
  }

  if (els.btnExportObservationsCsv) {
    els.btnExportObservationsCsv.addEventListener("click", () => exportObservations("csv"));
  }

  if (els.btnExportObservationsMd) {
    els.btnExportObservationsMd.addEventListener("click", () => exportObservations("markdown"));
  }
}
