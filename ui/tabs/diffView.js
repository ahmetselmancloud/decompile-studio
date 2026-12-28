// Binary Diff Workbench tab: old/new function diff, inline line diff, note relocation.
import { escapeHtml } from "../lib/html.js";
import { tr, locale } from "../lib/i18n.js";
import { api } from "../lib/ipc.js";
import { goTo, hex } from "../lib/navigation.js";
import { state, subscribe } from "../store.js";

const PAGE_SIZE = 100;
const LIMIT = 2000;
const STATUSES = ["changed", "added", "removed", "moved", "uncomparable", "exact"];
const FILTERS = ["all", ...STATUSES];

const view = {
  report: null,
  filter: "all",
  query: "",
  page: 0,
  rows: [],
  selected: null,
  targetKey: "",
  diffSeq: 0,
  codeSeq: 0,
  busy: false,
  relocating: false,
};
let initialized = false;

const $ = (id) => document.getElementById(id);
const esc = (value) => escapeHtml(String(value ?? ""));
const num = (value) => Number(value || 0).toLocaleString(locale());
const rvaText = (rva) => (rva == null ? "—" : String(hex(rva)));
const baseName = (path) => String(path || "").split(/[\\/]/).pop();
const errorText = (err) => String(err?.message || err || tr("Bilinmeyen hata"));

function targetKeyOf(target) {
  if (!target) return "";
  return typeof target === "string" ? target : String(target.path || target.filePath || "");
}

function filterLabel(key) {
  switch (key) {
    case "changed": return tr("Değişen");
    case "added": return tr("Eklenen");
    case "removed": return tr("Silinen");
    case "moved": return tr("Taşınan");
    case "uncomparable": return tr("Karşılaştırılamadı");
    case "exact": return tr("Aynı");
    default: return tr("Tümü");
  }
}

function setStatus(text, isError = false) {
  const el = $("diffStatus");
  if (!el) return;
  el.textContent = text;
  el.classList.toggle("is-error", isError);
}

function syncButtons() {
  const pick = $("btnDiffPickOld");
  const relocate = $("btnDiffRelocate");
  if (pick) pick.disabled = view.busy;
  if (relocate) relocate.disabled = view.busy || view.relocating || !view.report;
}

function renderCount() {
  const el = $("diffCount");
  if (!el) return;
  const s = view.report?.summary;
  const total = s ? Number(s.changed || 0) + Number(s.added || 0) + Number(s.removed || 0) : 0;
  el.textContent = s ? num(total) : "0";
}

function renderFilters() {
  const el = $("diffFilters");
  if (!el) return;
  const s = view.report?.summary;
  if (!s) {
    el.innerHTML = "";
    return;
  }
  const all = STATUSES.reduce((sum, key) => sum + Number(s[key] || 0), 0);
  el.innerHTML = FILTERS.map((key) => {
    const active = view.filter === key;
    return `<button type="button" class="diff-pill is-${key}${active ? " is-active" : ""}"
      data-filter="${key}" aria-pressed="${active}">
      ${esc(filterLabel(key))} <span>${esc(num(key === "all" ? all : s[key]))}</span></button>`;
  }).join("");
}

function matches(item, query) {
  if (view.filter !== "all" && item.status !== view.filter) return false;
  if (!query) return true;
  const fields = [item.oldName, item.newName];
  for (const rva of [item.oldRva, item.newRva]) {
    if (rva != null) fields.push(rvaText(rva));
  }
  return fields.some((field) => String(field || "").toLowerCase().includes(query));
}

function rowHtml(item, index) {
  const status = STATUSES.includes(item.status) ? item.status : "exact";
  const name = item.newName || item.oldName || rvaText(item.newRva ?? item.oldRva);
  const renamed = item.oldName && item.newName && item.oldName !== item.newName;
  const delta = Number(item.callerDelta || 0);
  const active = view.selected === item;
  const hint = [item.method, item.confidence].filter((v) => v != null && v !== "").join(" · ");
  const ambigBadge = item.ambiguous === true ? ` <span class="diff-ambig">${esc(tr("Belirsiz"))}</span>` : "";
  return `<button type="button" class="diff-row is-${status}${active ? " is-active" : ""}"
    data-index="${index}" title="${esc(hint)}">
    <span class="diff-tag">${esc(filterLabel(status))}</span>
    <span class="diff-name" data-raw-text>${esc(name)}${ambigBadge}${renamed ? ` <small>← ${esc(item.oldName)}</small>` : ""}</span>
    <span class="diff-rva" data-raw-text>${esc(rvaText(item.oldRva))} → ${esc(rvaText(item.newRva))}</span>
    <span class="diff-size" data-raw-text>${esc(item.oldSize ?? "—")} → ${esc(item.newSize ?? "—")} B</span>
    <span class="diff-callers">${delta ? esc(`${delta > 0 ? "+" : ""}${delta} ${tr("çağıran")}`) : ""}</span>
  </button>`;
}

function renderList() {
  const list = $("diffList");
  if (!list) return;
  const query = view.query.trim().toLowerCase();
  view.rows = (view.report?.items || []).filter((item) => matches(item, query));
  const pages = Math.max(1, Math.ceil(view.rows.length / PAGE_SIZE));
  view.page = Math.min(Math.max(view.page, 0), pages - 1);
  const start = view.page * PAGE_SIZE;
  const slice = view.rows.slice(start, start + PAGE_SIZE);

  if (slice.length) {
    list.innerHTML = slice.map((item, i) => rowHtml(item, start + i)).join("");
  } else {
    const empty = view.report ? tr("Eşleşen fonksiyon yok.") : tr("Karşılaştırma için eski sürümü seçin.");
    list.innerHTML = `<div class="diff-empty">${esc(empty)}</div>`;
  }
  list.scrollTop = 0;

  const info = $("diffPageInfo");
  if (info) info.textContent = view.rows.length ? `${num(view.page + 1)} / ${num(pages)}` : "";
  const prev = $("btnDiffPrev");
  const next = $("btnDiffNext");
  if (prev) prev.disabled = view.page === 0;
  if (next) next.disabled = view.page >= pages - 1;
}

function renderCode(title = "", bodyHtml = "", stats = null) {
  const head = $("diffCodeHead");
  const body = $("diffCodeBody");
  if (head) {
    const counts = stats
      ? ` <span class="diff-stat is-add">+${esc(num(stats.added))}</span>` +
        ` <span class="diff-stat is-del">−${esc(num(stats.removed))}</span>`
      : "";
    head.innerHTML = title ? `<span class="diff-code-name" data-raw-text>${esc(title)}</span>${counts}` : "";
  }
  if (body) {
    body.innerHTML = bodyHtml;
    body.scrollTop = 0;
  }
}

const note = (text) => `<div class="diff-empty">${esc(text)}</div>`;

function hunkHtml(line) {
  const type = line.type === "add" || line.type === "del" ? line.type : "same";
  const sign = type === "add" ? "+" : type === "del" ? "-" : " ";
  return `<div class="diff-line is-${type}"><span class="diff-ln">${esc(line.oldLine)}</span>` +
    `<span class="diff-ln">${esc(line.newLine)}</span><span class="diff-sign">${sign}</span>` +
    `<code data-raw-text>${esc(line.text)}</code></div>`;
}

async function selectItem(item) {
  const report = view.report;
  if (!report) return;
  const seq = ++view.codeSeq;
  view.selected = item;
  for (const row of $("diffList")?.querySelectorAll(".diff-row") || []) {
    row.classList.toggle("is-active", view.rows[Number(row.dataset.index)] === item);
  }
  const title = item.newName || item.oldName || rvaText(item.newRva ?? item.oldRva);
  renderCode(title, note(tr("Yükleniyor…")));

  try {
    if (item.newRva != null) goTo(item.newRva);
    const res = await api.workbench("diffCode", {
      oldPath: report.oldPath,
      oldRva: item.oldRva,
      newRva: item.newRva,
    });
    if (seq !== view.codeSeq) return;
    if (!res?.ok) throw new Error(res?.reason || res?.error || tr("Kod farkı alınamadı."));
    const hunks = res.hunks || [];
    let html = hunks.length ? hunks.map(hunkHtml).join("") : note(res.reason || tr("Satır farkı yok."));
    if (res.truncated) html += note(tr("Çıktı kısaltıldı."));
    renderCode(title, html, res);
  } catch (err) {
    if (seq === view.codeSeq) renderCode(title, note(errorText(err)));
  }
}

function clearReport() {
  view.diffSeq += 1;
  view.codeSeq += 1;
  Object.assign(view, {
    report: null, filter: "all", query: "", page: 0,
    selected: null, busy: false, relocating: false,
  });
  const search = $("diffSearch");
  if (search) search.value = "";
  const label = $("diffTargetLabel");
  if (label) label.textContent = tr("Eski sürüm seçilmedi");
  setStatus("");
  renderCode();
  renderCount();
  renderFilters();
  renderList();
  syncButtons();
}

async function pickAndDiff() {
  if (view.busy) return;
  view.busy = true;
  syncButtons();
  let seq = view.diffSeq;
  try {
    const otherPath = await api.pickFile();
    if (!otherPath || seq !== view.diffSeq) return;
    if (!state.activeTarget) {
      setStatus(tr("Önce hedef bir dosya açın."), true);
      return;
    }
    clearReport();
    seq = view.diffSeq;
    view.busy = true;
    syncButtons();
    const label = $("diffTargetLabel");
    if (label) label.textContent = baseName(otherPath);
    setStatus(tr("Karşılaştırılıyor…"));

    const res = await api.workbench("diff", { otherPath, limit: LIMIT });
    if (seq !== view.diffSeq) return;
    if (!res?.ok) throw new Error(res?.reason || res?.error || tr("Karşılaştırma başarısız."));
    view.report = res;

    const parts = [`${tr("Motor")}: ${res.engine || "—"}`];
    const ambiguous = Number(res.summary?.ambiguousHashes || 0);
    if (ambiguous) parts.push(`${tr("Belirsiz özet")}: ${num(ambiguous)}`);
    if ((res.items?.length || 0) >= LIMIT) parts.push(`${tr("Liste sınırı")}: ${num(LIMIT)}`);
    if (res.limitations?.length) parts.push(tr(res.limitations[0].message));
    setStatus(parts.join(" · "));
    renderCount();
    renderFilters();
    renderList();
  } catch (err) {
    if (seq === view.diffSeq) setStatus(errorText(err), true);
  } finally {
    if (seq === view.diffSeq) {
      view.busy = false;
      syncButtons();
    }
  }
}

async function relocateNotes() {
  const report = view.report;
  if (!report || view.relocating) return;
  const seq = view.diffSeq;
  view.relocating = true;
  syncButtons();
  setStatus(tr("Notlar taşınıyor…"));
  try {
    const res = await api.workbench("relocateDiff", {
      oldFingerprint: report.old?.fingerprint,
      newFingerprint: report.new?.fingerprint,
      diffReport: report,
    });
    if (seq !== view.diffSeq) return;
    if (!res || res.ok === false) throw new Error(res?.reason || res?.error || tr("Notlar taşınamadı."));
    const count = (v) => num(Array.isArray(v) ? v.length : v);
    setStatus([
      `${tr("Taşınan not")}: ${count(res.moved)}`,
      `${tr("Çakışma")}: ${count(res.conflicts)}`,
      `${tr("Belirsiz")}: ${count(res.ambiguous)}`,
    ].join(" · "));
  } catch (err) {
    if (seq === view.diffSeq) setStatus(errorText(err), true);
  } finally {
    if (seq === view.diffSeq) {
      view.relocating = false;
      syncButtons();
    }
  }
}

function turnPage(step) {
  view.page += step;
  renderList();
}

function onTargetChange() {
  const key = targetKeyOf(state.activeTarget);
  if (key === view.targetKey) return;
  view.targetKey = key;
  clearReport();
}

export function resetDiffView() {
  view.targetKey = targetKeyOf(state.activeTarget);
  clearReport();
}

export function initDiffView() {
  if (initialized || !$("diffPanel")) return;
  initialized = true;
  $("btnDiffPickOld")?.addEventListener("click", pickAndDiff);
  $("btnDiffRelocate")?.addEventListener("click", relocateNotes);
  $("btnDiffPrev")?.addEventListener("click", () => turnPage(-1));
  $("btnDiffNext")?.addEventListener("click", () => turnPage(1));
  $("diffSearch")?.addEventListener("input", (event) => {
    view.query = event.target.value;
    view.page = 0;
    renderList();
  });
  $("diffFilters")?.addEventListener("click", (event) => {
    const key = event.target.closest("[data-filter]")?.dataset.filter;
    if (!FILTERS.includes(key)) return;
    view.filter = key;
    view.page = 0;
    renderFilters();
    renderList();
  });
  $("diffList")?.addEventListener("click", (event) => {
    const row = event.target.closest("[data-index]");
    const item = row && view.rows[Number(row.dataset.index)];
    if (item) selectItem(item);
  });
  subscribe("activeTarget", onTargetChange);
  resetDiffView();
}
