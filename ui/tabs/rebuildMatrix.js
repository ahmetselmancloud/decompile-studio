// Clean Room Rebuild Conformance Matrix (#rebuildModal > #rebuildMatrixBox)
import { escapeHtml } from "../lib/html.js";
import { tr, locale } from "../lib/i18n.js";

const SECTION_IDS = [
  "rebuildLegalNotice", "rebuildAuditBadge", "rebuildMatrixSummary",
  "rebuildSpecGaps", "rebuildMatrixRows",
];
const DIFF_LIMIT = 2000;

const STATUSES = {
  passed: ["pass", "Geçti"],
  pass: ["pass", "Geçti"],
  within_tolerance: ["tolerance", "Tolerans içinde"],
  failed: ["fail", "Kaldı"],
  fail: ["fail", "Kaldı"],
  unobserved: ["unobserved", "Gözlenemedi"],
};

const KINDS = {
  spec_gap: "Spec boşluğu",
  impl_bug: "Uygulama hatası",
  oracle_noise: "Oracle gürültüsü",
};

const byId = (id) => document.getElementById(id);
const esc = (value) => escapeHtml(String(value ?? ""));
const list = (value) => (Array.isArray(value) ? value : []);
const lower = (value) => String(value ?? "").toLowerCase();

function num(value) {
  return Number.isFinite(value) ? value.toLocaleString(locale()) : "—";
}

function percent(ratio) {
  if (!Number.isFinite(ratio)) return "—";
  return new Intl.NumberFormat(locale(), { style: "percent", maximumFractionDigits: 1 }).format(ratio);
}

function setHtml(id, html) {
  const el = byId(id);
  if (!el) return;
  el.innerHTML = html;
  el.hidden = !html;
}

function pill(tone, label, value) {
  return `<span class="rm-pill rm-${tone}">${esc(tr(label))}: <b>${esc(num(value))}</b></span>`;
}

function renderAudit(audit) {
  const badge = byId("rebuildAuditBadge");
  if (!badge) return;
  let tone = "unknown";
  let message = esc(tr("Denetim verisi yok"));
  if (audit) {
    const count = audit.targetAccessCount;
    const blocked = Array.isArray(audit.blockedAttempts) ? audit.blockedAttempts.length : audit.blockedAttempts;
    if (audit.clean === false || (typeof count === "number" && count > 0)) {
      tone = "violation";
      const shown = typeof count === "number" ? num(count) : tr("ölçülmedi");
      message = esc(tr(`Taint Bariyeri İhlali · Hedef erişimi: ${shown}`));
    } else if (audit.clean === true && (audit.accessMeasurement === "unmeasured_cli" || count == null)) {
      tone = "unknown";
      message = esc(tr("Ön-denetim temiz · CLI hedef erişimi ölçülmedi"));
    } else if (audit.clean === true && count === 0) {
      tone = "clean";
      message = esc(tr("Hedef erişimi: 0 · Taint Bariyeri Temiz"));
    } else {
      message = esc(tr("Taint Bariyeri doğrulanamadı"));
    }
    if (blocked > 0) message += ` · ${esc(tr(`Engellenen deneme: ${num(blocked)}`))}`;
  }
  badge.className = `rm-badge rm-${tone}`;
  badge.setAttribute("role", tone === "violation" ? "alert" : "status");
  badge.innerHTML = message;
  badge.hidden = false;
}

function renderSummary(matrix, coverage) {
  const summary = matrix.summary ?? {};
  const mismatches = matrix.mismatches ?? {};
  const totals = [
    pill("pass", "Geçti", summary.passed),
    pill("tolerance", "Tolerans içinde", summary.within_tolerance),
    pill("fail", "Kaldı", summary.failed),
    pill("unobserved", "Gözlenemedi", summary.unobserved),
  ].join("");
  const breakdown = Object.entries(KINDS)
    .map(([kind, label]) => pill(kind, label, mismatches[kind]))
    .join("");
  const meta = [
    esc(tr(`Toplam test: ${num(summary.total)}`)),
    esc(tr(`Başarı oranı: ${percent(summary.passRate)}`)),
  ];
  if (coverage) {
    meta.push(esc(tr(`Spec kapsamı: ${num(coverage.coveredSpecs)}/${num(coverage.totalSpecs)} (${percent(coverage.coverageRatio)})`)));
  }
  setHtml("rebuildMatrixSummary", `<div class="rm-pills">${totals}</div>
    <div class="rm-pills">${breakdown}</div>
    <p class="rm-meta">${meta.join(" · ")}</p>`);
}

function renderGaps(gaps) {
  const items = gaps
    .map((gap) => `<li><code data-raw-text>${esc(gap?.specId || "SPEC")}</code> <span data-raw-text>${esc(gap?.description)}</span></li>`)
    .join("");
  setHtml("rebuildSpecGaps", items
    ? `<h4>${esc(tr("Spec boşlukları"))} (${esc(num(gaps.length))})</h4><ul>${items}</ul>`
    : "");
}

function renderDiff(diff) {
  if (diff === null || diff === undefined || diff === "") return "";
  let raw = typeof diff === "string" ? diff : JSON.stringify(diff, null, 2);
  if (raw.length > DIFF_LIMIT) raw = `${raw.slice(0, DIFF_LIMIT)}…`;
  return `<details><summary>${esc(tr("Fark"))}</summary><pre data-raw-text>${esc(raw)}</pre></details>`;
}

function renderRow(result) {
  const status = lower(result?.status);
  const [tone, label] = STATUSES[status] ?? ["unknown", null];
  const kind = lower(result?.mismatchKind);
  const kindText = KINDS[kind] ? esc(tr(KINDS[kind])) : esc(result?.mismatchKind || "—");
  const duration = Number.isFinite(result?.durationMs)
    ? `<small>${esc(num(Math.round(result.durationMs)))} ms</small>`
    : "";
  return `<tr class="rm-row rm-${tone}" data-test-id="${esc(result?.testId)}">
    <td><code data-raw-text>${esc(result?.specId)}</code></td>
    <td><span data-raw-text>${esc(result?.name)}</span> ${duration}${renderDiff(result?.diff)}</td>
    <td>${label ? esc(tr(label)) : esc(result?.status)}</td>
    <td>${kindText}</td>
  </tr>`;
}

function renderRows(results, goldenCount = 0) {
  const head = ["Spec", "Test", "Durum", "Uyuşmazlık"]
    .map((label) => `<th scope="col">${esc(tr(label))}</th>`)
    .join("");
  const emptyText = goldenCount > 0
    ? tr(`${num(goldenCount)} golden vektör bulundu, ancak aday çalıştırıcı bağlı olmadığı için uygunluk testi çalıştırılmadı`)
    : tr("Golden vektör tanımlanmadı — uygunluk testi çalıştırılmadı");
  setHtml("rebuildMatrixRows", results.length
    ? `<table class="rm-table"><thead><tr>${head}</tr></thead>
       <tbody>${results.map(renderRow).join("")}</tbody></table>`
    : `<p class="rm-empty">${esc(emptyText)}</p>`);
}

export function renderRebuildMatrix(report) {
  const box = byId("rebuildMatrixBox");
  if (!box) return;
  if (!report) {
    resetRebuildMatrix();
    return;
  }
  const matrix = report.matrix ?? {};
  const goldenCount = Number(report.audit?.sanitizedInputCount || 0);
  setHtml("rebuildLegalNotice", esc(tr(report.legalNotice || "")));
  renderAudit(report.audit);
  renderSummary(matrix, report.specCoverage ?? matrix.specCoverage);
  renderGaps(list(report.specGaps));
  renderRows(list(matrix.results), goldenCount);
  box.classList.remove("hidden");
}

export function resetRebuildMatrix() {
  const box = byId("rebuildMatrixBox");
  if (box) box.classList.add("hidden");
  SECTION_IDS.forEach((id) => setHtml(id, ""));
}
