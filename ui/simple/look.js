// Basit modun "ilk bakış" ekranı ve kanıt paneli. Model kullanılmaz.
import { escapeHtml } from "../lib/html.js";
import { api } from "../lib/ipc.js";
import { goTo } from "../lib/navigation.js";
import { state } from "../store.js";
import { showHome } from "./home.js";
import { setUiMode, showScreen } from "./shell.js";
import { evidenceSentence, lookView } from "./texts.js";

const $ = (id) => document.getElementById(id);
const CONTEXT_LINES = 4;
let seq = 0;
let look = null;
let shown = null; // { evidence, index } — paneldeki kanıt

/** Çağrının yapıldığı satır ve çevresi. */
function renderCode(host, rows, siteRva) {
  const at = Math.max(0, rows.findIndex((r) => r.rva === siteRva));
  const shownRows = rows.slice(Math.max(0, at - CONTEXT_LINES), at + CONTEXT_LINES + 1);
  host.innerHTML = shownRows.map((r) => `<div class="simple-code-line${r.rva === siteRva ? " is-hit" : ""}" data-raw-text>${escapeHtml(r.text)}</div>`).join("");
}

async function renderEvidence() {
  const { evidence, index } = shown;
  const item = evidence[index];
  const mine = ++seq;
  $("simpleEvidence").hidden = false;
  $("simpleEvidenceText").textContent = evidenceSentence(item);
  $("simpleEvidenceLabel").textContent = item.module ? "Kullandığı işlev:" : "Kodda geçen kayıt adı:";
  $("simpleEvidenceSymbol").textContent = item.symbol.startsWith("#") ? `${item.module} ${item.symbol}` : item.symbol;
  $("simpleEvidenceCount").textContent = evidence.length > 1 ? `${index + 1} / ${evidence.length}` : "";
  $("btnSimpleNextEvidence").hidden = evidence.length < 2;
  const code = $("simpleEvidenceCode");
  code.textContent = "";
  const asm = await api.workbench("disasm", { address: item.fnRva }).catch(() => null);
  if (mine !== seq) return;
  if (asm?.ok) renderCode(code, asm.rows, item.siteRva);
  $("simpleEvidence").scrollIntoView({ block: "nearest" }); // dar pencerede panel listenin altındadır
}

function openEvidence(id) {
  const row = look.rows.find((r) => r.id === id);
  shown = { evidence: row.evidence, index: 0 };
  renderEvidence();
}

function render() {
  const view = lookView(look);
  $("simpleTargetName").textContent = state.activeTarget?.displayName ?? "";
  $("simpleLookTitle").textContent = view.title;
  $("simpleLookNote").textContent = view.note;
  $("simpleLookBox").hidden = !view.box;
  $("simpleLookBoxTitle").textContent = view.box?.title ?? "";
  $("simpleLookBoxText").textContent = view.box?.text ?? "";
  $("simpleLookRows").innerHTML = view.rows
    .map((r) => {
      const body = `<span class="simple-row-main"><strong>${r.title}</strong><span>${r.sub}</span></span>`;
      return r.canOpen
        ? `<button type="button" class="simple-row tone-${r.tone}" data-row="${r.id}">${body}<span class="simple-link">Kanıtı gör</span></button>`
        : `<div class="simple-row tone-${r.tone}">${body}</div>`;
    })
    .join("");
  for (const el of $("simpleLookRows").querySelectorAll("[data-row]")) el.addEventListener("click", () => openEvidence(el.dataset.row));
}

/** Tarama bitmediyse "bakıyoruz" gösterir; `target:coverage` gelince yeniden çağrılır. */
export async function showLook() {
  const mine = ++seq;
  showScreen("look");
  $("simpleEvidence").hidden = true;
  const next = await api.workbench("firstLook", {}).catch(() => ({ state: "unsupported", rows: [], companions: [], closed: null }));
  if (mine !== seq) return;
  look = next;
  render();
}

export function initLook() {
  $("btnSimpleOther").addEventListener("click", showHome);
  $("btnSimpleCloseEvidence").addEventListener("click", () => ($("simpleEvidence").hidden = true));
  $("btnSimpleNextEvidence").addEventListener("click", () => {
    shown.index = (shown.index + 1) % shown.evidence.length;
    renderEvidence();
  });
  $("btnSimpleToExpert").addEventListener("click", async () => {
    const item = shown.evidence[shown.index];
    await setUiMode("expert");
    await goTo(item.siteRva ?? item.fnRva);
  });
  api.onEvent("target:coverage", ({ path }) => {
    if (document.body.dataset.uiMode === "simple" && state.activeTarget?.path === path && look?.state !== "ready") showLook();
  });
}
