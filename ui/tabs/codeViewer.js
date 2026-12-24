// Eşzamanlı kod görünümü: sözde kod, assembly ve hex aynı `currentAddress` değerini gösterir.
import { escapeHtml } from "../lib/html.js";
import { tr } from "../lib/i18n.js";
import { api, attempt, revealExport } from "../lib/ipc.js";
import { breadcrumb, canStep, goTo, hex, linkify, refreshInfo, shortcutsAllowed, step } from "../lib/navigation.js";
import { setState, state, subscribe } from "../store.js";

const $ = (id) => document.getElementById(id);
const els = {
  title: $("viewerTitle"), source: $("viewerSource"), code: $("viewerCode"), codePane: $("viewerCodePane"), nav: $("viewerNav"), crumbs: $("viewerCrumbs"),
  back: $("btnNavBack"), forward: $("btnNavForward"), strip: $("viewerStrip"), notice: $("viewerNotice"), asm: $("viewerAsm"), hex: $("viewerHex"),
  toggleAsm: $("btnToggleAsm"), toggleHex: $("btnToggleHex"), rename: $("btnRename"), note: $("btnNote"), exportJson: $("btnExportNotes"), exportGhidra: $("btnExportGhidra"), importNotes: $("btnImportNotes"),
};

const REASONS = {
  no_ghidra: "Ghidra ayarlı değil; yalnızca assembly gösteriliyor. Ayarlar > Araçlar bölümünden Ghidra klasörünü seç.",
  large: "Bu dosya veya fonksiyon büyük; ilk sözde kod birkaç dakika sürebilir.",
  data: "Bu adres kod değil, veri.",
  il: ".NET metodunun sözde kodu burada üretilmez.",
};

let asmOpen = false;
let hexOpen = false;
let shownFn = null; // ekrandaki kodun ait olduğu fonksiyon
let code = null; // { lineMap, referenced }
let asm = null; // { rows }
let run = 0;

/** Kodu renklendirip yazar. */
export async function paintCode(text, language) {
  const html = await api.highlightCode(text, language);
  els.code.innerHTML = html;
}

function layout() {
  const codeless = Boolean(state.currentInfo && !state.viewerItem && !code);
  const showAsm = Boolean(state.currentInfo) && (asmOpen || codeless);
  els.codePane.classList.toggle("hidden", codeless);
  els.asm.classList.toggle("hidden", !showAsm);
  els.hex.classList.toggle("hidden", !hexOpen || !state.currentInfo);
  els.toggleAsm.setAttribute("aria-pressed", String(showAsm));
  els.toggleHex.setAttribute("aria-pressed", String(hexOpen));
  for (const b of [els.toggleAsm, els.toggleHex, els.rename, els.note]) b.disabled = !state.currentInfo;
}

function notice(text, action = null) {
  els.notice.classList.toggle("hidden", !text);
  els.notice.textContent = text;
  if (!action) return;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn btn-outline btn-xs";
  button.textContent = action.label;
  button.addEventListener("click", action.run);
  els.notice.append(" ", button);
}

function renderHeader() {
  const info = state.currentInfo;
  els.nav.classList.toggle("hidden", !info);
  if (!info) {
    els.strip.classList.add("hidden");
    return;
  }
  els.back.disabled = !canStep(-1);
  els.forward.disabled = !canStep(1);
  els.crumbs.replaceChildren(
    ...breadcrumb().map((t) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "crumb";
      b.textContent = t.name;
      b.dataset.addr = t.address;
      return b;
    }),
  );
  if (!state.viewerItem) {
    els.title.textContent = info.name;
    els.source.textContent = [info.module, hex(state.currentAddress), info.size ? `${info.size} B` : "", info.lib?.lib].filter(Boolean).join(" · ");
  }
  const proposals = info.proposals.map(
    (p) => `<div class="strip-row is-proposal"><span>Ajan önerisi:</span> <code>${escapeHtml(p.value)}</code>
      <button type="button" class="btn btn-primary btn-xs" data-confirm="${p.id}" title="Onayla (Enter)">Onayla</button>
      <button type="button" class="btn btn-outline btn-xs" data-reject="${p.id}">Reddet</button></div>`,
  );
  const notes = info.notes.map(
    (n) => `<div class="strip-row"><button type="button" class="crumb" data-addr="${n.rva}">${hex(n.rva)}</button> <span class="strip-note" data-raw-text>${escapeHtml(n.value)}</span></div>`,
  );
  els.strip.innerHTML = [...proposals, ...notes].join("");
  els.strip.classList.toggle("hidden", !proposals.length && !notes.length);
}

const within = ([, min, max]) => state.currentAddress >= min && state.currentAddress <= max;

/** Kod satırlarının bölme içindeki başlangıcı ve yüksekliği. */
function lineBox() {
  const style = getComputedStyle(els.code);
  return { top: els.code.offsetTop + Number.parseFloat(style.paddingTop), height: Number.parseFloat(style.lineHeight) };
}

/** Seçili adresi üç görünümde birden işaretler. */
function highlight({ scroll = true } = {}) {
  els.codePane.querySelectorAll(".line-mark").forEach((m) => m.remove());
  const entry = state.currentAddress === shownFn;
  const line = entry ? null : code?.lineMap.filter(within).sort((a, b) => a[2] - a[1] - (b[2] - b[1]))[0];
  if (line) {
    const { top, height } = lineBox();
    const mark = document.createElement("div");
    mark.className = "line-mark";
    mark.style.top = `${top + line[0] * height}px`;
    mark.style.height = `${height}px`;
    els.codePane.prepend(mark);
    if (scroll) mark.scrollIntoView({ block: "nearest" });
  }
  els.asm.querySelectorAll(".is-current, .is-related").forEach((r) => r.classList.remove("is-current", "is-related"));
  if (asm) {
    let current = null;
    asm.rows.forEach((r, i) => {
      const here = state.currentAddress >= r.rva && state.currentAddress < r.rva + r.size;
      if (here) current = els.asm.children[i];
      if (here || (line && r.rva >= line[1] && r.rva <= line[2])) els.asm.children[i].classList.add(here ? "is-current" : "is-related");
    });
    current?.scrollIntoView({ block: "nearest" });
  }
}

async function loadHex() {
  if (!hexOpen || state.currentAddress == null) return;
  const address = state.currentAddress;
  const h = await api.workbench("hex", { address }).catch((err) => ({ ok: false, reason: err.message }));
  if (address !== state.currentAddress) return;
  if (!h.ok) {
    els.hex.innerHTML = `<div class="empty-note">${escapeHtml(h.reason)}</div>`;
    return;
  }
  const size = asm?.rows.find((r) => r.rva === address)?.size ?? 1;
  const bytes = h.bytes.match(/../g) ?? [];
  const rows = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const cells = bytes.slice(i, i + 16);
    const at = h.start + i;
    const mark = (j, text) => (at + j >= address && at + j < address + size ? `<mark>${text}</mark>` : text);
    const ascii = cells.map((b, j) => mark(j, escapeHtml(/^[2-7][0-9a-f]$/.test(b) && b !== "7f" ? String.fromCharCode(Number.parseInt(b, 16)) : ".")));
    rows.push(`<span class="hex-at">${hex(at)}</span>  ${cells.map((b, j) => mark(j, b)).join(" ")}${"   ".repeat(16 - cells.length)}  ${ascii.join("")}`);
  }
  els.hex.innerHTML = `<div class="hex-head"><span data-raw-text>${escapeHtml(h.section)}</span> · <span>Dosya konumu</span> <span data-raw-text>${hex(h.fileOffset + address - h.start)}</span></div><pre class="hex-body" data-raw-text>${rows.join("\n")}</pre>`;
}

function renderAsm(res) {
  asm = res.ok ? res : null;
  if (!res.ok) {
    els.asm.innerHTML = `<div class="empty-note">${escapeHtml(res.reason)}</div>`;
    return;
  }
  els.asm.innerHTML = res.rows
    .map((r) => {
      const target = r.to == null ? "" : `<a class="addr-link" role="button" tabindex="0" data-addr="${r.to}">${escapeHtml(r.name || hex(r.to))}</a>`;
      return `<div class="asm-row" data-rva="${r.rva}"><span class="asm-at">${hex(r.rva)}</span><span class="asm-text">${escapeHtml(r.text)}</span>${target}</div>`;
    })
    .join("");
}

async function loadCode({ force = false } = {}) {
  const mine = ++run;
  const fn = shownFn;
  notice("Sözde kod hazırlanıyor…");
  const res = await api.workbench("code", { address: fn, force }).catch((err) => ({ ok: false, reason: "error", message: err.message }));
  if (mine !== run || res.reason === "cancelled") return;
  if (!res.ok) {
    notice(REASONS[res.reason] || res.message || "Sözde kod üretilemedi.", res.reason === "large" ? { label: "Sözde kod üret", run: () => loadCode({ force: true }) } : null);
    if (res.reason === "data" && !hexOpen) toggleHex();
    return;
  }
  code = res;
  notice("");
  await paintCode(res.code, res.language);
  if (mine !== run) return;
  layout();
  highlight();
  linkify(els.code);
}

async function show() {
  renderHeader();
  const info = state.currentInfo;
  if (!info || state.viewerItem) {
    run += 1;
    shownFn = null;
    code = null;
    asm = null;
    els.asm.replaceChildren();
    notice("");
    return layout();
  }
  if (info.fnRva !== shownFn) {
    shownFn = info.fnRva;
    code = null;
    asm = null;
    els.asm.replaceChildren();
    layout();
    loadCode();
    const res = await api.workbench("disasm", { address: info.fnRva }).catch((err) => ({ ok: false, reason: err.message }));
    if (shownFn !== info.fnRva) return;
    renderAsm(res);
  }
  layout();
  highlight();
  loadHex();
}

function toggleAsm() {
  asmOpen = !asmOpen;
  layout();
  highlight();
}

function toggleHex() {
  hexOpen = !hexOpen;
  layout();
  loadHex();
}

const focusLine = (rva) => setState({ currentAddress: rva });

async function rename() {
  const info = state.currentInfo;
  if (!info?.isFunction || info.isExternal) return;
  const value = await window.appDialogPrompt("Fonksiyonu adlandır", tr("Boş bırakırsan verdiğin ad kaldırılır."), info.origin === "auto" ? "" : info.name);
  if (value != null) await attempt(() => api.workbench("annotate", { address: info.fnRva, kind: "name", value }));
}

async function addNote() {
  const info = state.currentInfo;
  if (!info) return;
  const address = state.currentAddress;
  const old = info.notes.find((n) => n.rva === address)?.value ?? "";
  const value = await window.appDialogPrompt("Not ekle", tr(`${hex(address)} adresine not. Boş bırakırsan not silinir.`), old);
  if (value != null) await attempt(() => api.workbench("annotate", { address, kind: "note", value }));
}

export function initCodeViewer() {
  subscribe("currentAddress", show);
  subscribe("currentInfo", renderHeader);
  els.back.addEventListener("click", () => step(-1));
  els.forward.addEventListener("click", () => step(1));
  els.toggleAsm.addEventListener("click", toggleAsm);
  els.toggleHex.addEventListener("click", toggleHex);
  els.rename.addEventListener("click", rename);
  els.note.addEventListener("click", addNote);
  els.exportJson.addEventListener("click", () => revealExport(() => api.exportNotes("json")));
  els.exportGhidra.addEventListener("click", () => revealExport(() => api.exportNotes("ghidra")));
  els.importNotes.addEventListener("click", () =>
    attempt(async () => {
      const res = await api.importNotes();
      if (res) alert(tr(`${res.imported} kayıt alındı, ${res.skipped} kayıt atlandı.`));
    }),
  );
  els.strip.addEventListener("click", (e) => {
    const { confirm: ok, reject } = e.target.dataset;
    if (ok) attempt(() => api.workbench("confirm", { id: Number(ok) }));
    if (reject) attempt(() => api.workbench("reject", { id: Number(reject) }));
  });
  els.codePane.addEventListener("click", (e) => {
    if (!code || String(getSelection())) return; // metin seçimi adres değiştirmez
    const { top, height } = lineBox();
    const line = Math.floor((e.clientY - els.codePane.getBoundingClientRect().top - els.codePane.clientTop + els.codePane.scrollTop - top) / height);
    const row = code.lineMap.find((r) => r[0] === line);
    if (row) focusLine(row[1]);
  });
  els.asm.addEventListener("click", (e) => {
    const row = e.target.closest(".asm-row");
    if (row) focusLine(Number(row.dataset.rva));
  });
  // Çift tık: imlecin altındaki ad veya adrese git.
  for (const pane of [els.codePane, els.asm]) {
    pane.addEventListener("dblclick", async () => {
      const token = String(getSelection()).trim();
      const known = token && token.length < 200 ? await api.workbench("resolveMany", { tokens: [token] }).catch(() => ({})) : {};
      if (Object.hasOwn(known, token)) goTo(known[token]);
    });
  }
  api.onEvent("annotations:changed", async () => {
    await refreshInfo().catch(() => {});
    if (shownFn != null && !state.viewerItem) {
      if (code) loadCode();
      renderAsm(await api.workbench("disasm", { address: shownFn }));
      highlight({ scroll: false });
    }
  });
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || !state.currentInfo || !shortcutsAllowed()) return;
    const proposal = state.currentInfo.proposals[0];
    const free = document.activeElement === document.body || document.activeElement.matches(".viewer-pane");
    if (e.key === "Tab" && !e.shiftKey && document.activeElement.matches(".viewer-pane")) toggleAsm();
    else if (e.key === "Enter" && proposal && free) {
      attempt(() => api.workbench("confirm", { id: proposal.id }));
    } else if (e.key === "F2" || e.key.toLowerCase() === "n") rename();
    else if (e.key === ";") addNote();
    else if (e.key.toLowerCase() === "h") toggleHex();
    else return;
    e.preventDefault();
  });
  layout();
}
