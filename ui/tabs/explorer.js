// Hedef gezgini: sabit satır yükseklikli sanal liste. Yalnızca görünen satırlar DOM'dadır; sayfalar gerektikçe istenir.
import { locale, tr } from "../lib/i18n.js";
import { api } from "../lib/ipc.js";
import { goTo } from "../lib/navigation.js";
import { state, subscribe } from "../store.js";

const ROW = 28;
const PAGE = 200;
// shortcut: Chromium ~33 milyon pikselden uzun öğe çizemez; 1,1 milyondan fazla satırda son satırlara arama ile gidilir.
const MAX_ROWS = 1_100_000;

const list = document.getElementById("explorerList");
const search = document.getElementById("explorerSearch");
const count = document.getElementById("explorerCount");

let pages = new Map();
let total = 0;
let seq = 0;
let timer = null;
let inspect = () => {};

const query = () => search.value.trim();
const paginated = () => Boolean(state.activeTarget?.paginated);

function localItems() {
  const q = query().toLowerCase();
  return (state.activeTarget?.items || []).filter((i) => !q || String(i).toLowerCase().includes(q)).map((label) => ({ displayLabel: String(label) }));
}

async function loadPage(index, run) {
  pages.set(index, null);
  try {
    const res = await api.queryTargetItems({ query: query(), offset: index * PAGE, limit: PAGE });
    if (run !== seq) return;
    pages.set(index, res.items);
    total = res.total;
  } catch {
    if (run === seq) pages.delete(index);
    return;
  }
  draw();
}

function rowFor(index) {
  const item = pages.get(Math.floor(index / PAGE))?.[index % PAGE];
  const row = document.createElement("div");
  row.className = "explorer-item";
  row.style.top = `${index * ROW}px`;
  if (!item) return row;
  const label = item.displayLabel;
  const tag = /^\[([^\]]+)\]\s*(.*)$/.exec(label);
  const name = document.createElement("span");
  name.className = "explorer-item-name";
  name.textContent = item.rva != null && !item.isExternal ? item.name : tag ? tag[2] : label;
  row.append(name);
  const badge = item.rva != null && !item.isExternal ? item.rvaHex : tr(tag?.[1]);
  if (badge) {
    const el = document.createElement("span");
    el.className = "explorer-badge";
    el.textContent = badge;
    row.append(el);
  }
  row.classList.toggle("is-library", Boolean(item.lib));
  row.classList.toggle("active", item.rva != null && item.rva === state.currentInfo?.fnRva);
  row.title = item.lib ? `${label} · ${item.lib.lib}` : label;
  row.tabIndex = 0;
  row.setAttribute("role", "button");
  row.addEventListener("click", () => (item.rva != null && !item.isExternal ? goTo(item.rva) : inspect(label)));
  row.addEventListener("keydown", (e) => {
    if (e.key === "Enter") row.click();
  });
  return row;
}

function draw() {
  const rows = Math.min(total, MAX_ROWS);
  count.textContent = total ? total.toLocaleString(locale()) : "";
  if (!rows) {
    list.replaceChildren();
    if (state.activeTarget && !pages.has(0)) return;
    const empty = document.createElement("div");
    empty.className = "empty-note";
    empty.textContent = state.activeTarget && pages.get(0) ? "Eşleşen öğe bulunamadı." : "";
    list.append(empty);
    return;
  }
  const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 8);
  const last = Math.min(rows, Math.ceil((list.scrollTop + list.clientHeight) / ROW) + 8);
  const spacer = document.createElement("div");
  spacer.className = "explorer-spacer";
  spacer.style.height = `${rows * ROW}px`;
  for (let i = first; i < last; i++) spacer.append(rowFor(i));
  const top = list.scrollTop;
  list.replaceChildren(spacer);
  list.scrollTop = top;
  if (paginated()) {
    for (let p = Math.floor(first / PAGE); p <= Math.floor(Math.max(first, last - 1) / PAGE); p++) if (!pages.has(p)) loadPage(p, seq);
  }
}

/** Hedef veya arama değişince listeyi baştan kurar. */
export function resetExplorer({ keepScroll = false } = {}) {
  seq += 1;
  pages = new Map();
  if (!keepScroll) list.scrollTop = 0;
  if (paginated()) return loadPage(keepScroll ? Math.floor(list.scrollTop / ROW / PAGE) : 0, seq);
  const items = localItems();
  total = items.length;
  for (let i = 0; i === 0 || i < items.length; i += PAGE) pages.set(i / PAGE, items.slice(i, i + PAGE));
  draw();
}

export function initExplorer({ onInspect }) {
  inspect = onInspect;
  let queued = false;
  list.addEventListener("scroll", () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      draw();
    });
  });
  new ResizeObserver(() => total && draw()).observe(list);
  search.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(resetExplorer, paginated() ? 120 : 0);
  });
  subscribe("currentInfo", () => total && draw());
  api.onEvent("annotations:changed", () => paginated() && resetExplorer({ keepScroll: true }));
}
