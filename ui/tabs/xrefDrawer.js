// XREF çekmecesi (X): seçili adresi çağıranlar, çağırdıkları, içe aktarma, metin ve modüller arası bağlar.
import { escapeHtml } from "../lib/html.js";
import { locale } from "../lib/i18n.js";
import { api } from "../lib/ipc.js";
import { canNavigate, hex, shortcutsAllowed } from "../lib/navigation.js";
import { state, subscribe } from "../store.js";

const drawer = document.getElementById("xrefDrawer");
const title = document.getElementById("xrefTitle");
const body = document.getElementById("xrefBody");

const KIND = { call_direct: "çağrı", tail_call: "kuyruk çağrısı", call_iat: "içe aktarma", string_xref: "metin", fn_pointer: "işaretçi", indirect_unknown: "dolaylı", leaf_candidate: "aday", pinvoke: "P/Invoke", jni_static: "JNI", cross_import: "modül arası", delay_import: "gecikmeli", api_set: "API Set", napi_addon: "N-API", il2cpp_method: "IL2CPP" };
let shownFor = null;
let seq = 0;

const isOpen = () => !drawer.classList.contains("hidden");

function rowHtml(x, arrow) {
  const sure = x.confidence < 1 ? `<span class="xref-tag" title="Güven">%${Math.round(x.confidence * 100)}</span>` : "";
  const lib = x.lib ? `<span class="xref-tag">${escapeHtml(x.lib)}</span>` : "";
  const dyn = x.state === "dynamic_confirmed"
    ? `<span class="xref-tag">dinamik (${x.observedCount || 1})</span>`
    : x.state === "dynamic_only"
      ? `<span class="xref-tag">yalnız dinamik</span>`
      : "";
  return `<button type="button" class="xref-row${x.lib ? " is-library" : ""}" data-addr="${Number(x.rva)}">
    <span class="xref-arrow" aria-hidden="true">${arrow}</span>
    <span class="xref-name" data-raw-text>${escapeHtml(x.name)}</span>
    <span class="xref-meta"><span data-raw-text>${hex(x.site || x.rva)}</span> <span>${escapeHtml(KIND[x.kind] || x.kind)}</span>${sure}${lib}${dyn}</span>
  </button>`;
}

function section(name, rows, arrow, total = rows.length) {
  if (!rows.length) return "";
  const n = total > rows.length ? `${rows.length.toLocaleString(locale())} / ${total.toLocaleString(locale())}` : rows.length.toLocaleString(locale());
  return `<section><h4><span>${name}</span> <span class="count">${n}</span></h4>${rows.map((r) => rowHtml(r, arrow)).join("")}</section>`;
}

function crossHtml(rows) {
  if (!rows.length) return "";
  const items = rows.map(
    (x) => {
      const sure = x.confidence != null && x.confidence < 1 ? `<span class="xref-tag" title="Güven">%${Math.round(x.confidence * 100)}</span>` : "";
      return `<div class="xref-row is-static"><span class="xref-arrow" aria-hidden="true">${x.direction === "from" ? "→" : "←"}</span>
      <span class="xref-name" data-raw-text>${escapeHtml(x.name || x.evidence?.symbol || x.address)}</span>
      <span class="xref-meta"><span data-raw-text>${escapeHtml(x.module || "")}</span> <span>${escapeHtml(KIND[x.kind] || x.kind)}</span>${sure}</span></div>`;
    },
  );
  return `<section><h4><span>Diğer modüller</span> <span class="count">${rows.length}</span></h4>${items.join("")}</section>`;
}

async function load(address) {
  const run = ++seq;
  shownFor = address;
  try {
    const x = await api.workbench("xrefs", { address });
    if (run !== seq) return;
    title.textContent = x.name;
    body.innerHTML =
      section("Çağıranlar", x.callers, "←", x.callerTotal) +
        section("Çağırdıkları", x.callees, "→") +
        section("İçe aktarılanlar", x.imports, "→") +
        section("Metinler", x.strings, "→") +
        crossHtml(x.cross) || `<div class="empty-note">Bu adres için kayıtlı bağ yok.</div>`;
    body.insertAdjacentHTML("beforeend", [...x.limitations, x.coverage].map((t) => `<p class="xref-foot">${escapeHtml(t)}</p>`).join(""));
    body.scrollTop = 0;
  } catch (err) {
    if (run === seq) body.innerHTML = `<div class="empty-note">${escapeHtml(err?.message || String(err))}</div>`;
  }
}

export function openXrefs(address = state.currentAddress) {
  if (address == null || !canNavigate()) return;
  window.openInspectorPanel?.();
  drawer.classList.remove("hidden");
  load(address);
}

export function initXrefDrawer() {
  document.getElementById("btnCloseXref").addEventListener("click", () => drawer.classList.add("hidden"));
  subscribe("currentAddress", () => {
    if (!isOpen()) return;
    if (state.currentAddress == null) drawer.classList.add("hidden");
    else if (state.currentAddress !== shownFor) load(state.currentAddress);
  });
  api.onEvent("annotations:changed", () => isOpen() && load(shownFor));
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && isOpen()) drawer.classList.add("hidden");
    if (e.key.toLowerCase() !== "x" || e.ctrlKey || e.altKey || e.metaKey || !shortcutsAllowed()) return;
    e.preventDefault();
    if (isOpen()) drawer.classList.add("hidden");
    else openXrefs();
  });
}
