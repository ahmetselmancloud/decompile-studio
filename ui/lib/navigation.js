// Adres gezintisi: tek doğruluk kaynağı `state.currentAddress`. Her görünüm goTo ile gider ve ona abone olur.
import { api } from "./ipc.js";
import { setState, state } from "../store.js";

const trail = [];
let at = -1;

export const hex = (n) => `0x${Number(n).toString(16)}`;
/** Adres bazlı görünümler yalnızca indekslenmiş native hedefte çalışır. */
export const canNavigate = () => state.activeTarget?.kind === "native" && Boolean(state.activeTarget.indexModuleId);

/** `address`: RVA sayısı, "0x…" veya fonksiyon adı. Bulunamazsa hata fırlatmaz, false döner. */
export async function goTo(address, { push = true } = {}) {
  if (!canNavigate()) return false;
  let info;
  try {
    info = await api.workbench("info", { address });
  } catch {
    return false;
  }
  if (info.address === state.currentAddress && !state.viewerItem) return true;
  if (push) {
    trail.splice(at + 1);
    if (trail.at(-1)?.address !== info.address) trail.push({ address: info.address, fnRva: info.fnRva, name: info.name });
    if (trail.length > 100) trail.shift();
    at = trail.length - 1;
  }
  setState({ currentInfo: info, viewerItem: null, currentAddress: info.address });
  return true;
}

export function step(delta) {
  if (!trail[at + delta]) return;
  at += delta;
  goTo(trail[at].address, { push: false });
}

export const canStep = (delta) => Boolean(trail[at + delta]);

/** Son gezilen fonksiyonlar, tekrarlar atılmış; sonuncusu şu anki. */
export function breadcrumb(limit = 4) {
  const out = [];
  for (let i = at; i >= 0 && out.length < limit; i--) {
    if (!out.some((t) => t.fnRva === trail[i].fnRva)) out.unshift(trail[i]);
  }
  return out;
}

export function resetTrail() {
  trail.length = 0;
  at = -1;
  setState({ currentInfo: null, viewerItem: null, currentAddress: null });
}

/** Ad veya not değişince şu anki fonksiyonun bilgisi yenilenir. */
export async function refreshInfo() {
  if (state.currentAddress == null || !canNavigate()) return;
  const info = await api.workbench("info", { address: state.currentAddress });
  for (const t of trail) if (t.fnRva === info.fnRva) t.name = info.name;
  setState({ currentInfo: info });
}

const TOKEN = /\b(?:0x[0-9a-f]{3,16}|sub_[0-9a-f]{3,16})\b|(?<![\w$])[A-Za-z_?@$][\w?@$~:]{3,}/gi;
const isAddress = (t) => /^(?:0x|sub_)/i.test(t);

/** Metindeki adresleri ve (kod içinde) fonksiyon adlarını bağlantıya çevirir; hedefte karşılığı olmayana dokunmaz. */
export async function linkify(root) {
  if (!root || !canNavigate()) return;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const found = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement.closest(".addr-link, a, button")) continue;
    const inCode = Boolean(node.parentElement.closest("code"));
    const matches = [...node.data.matchAll(TOKEN)].filter((m) => inCode || isAddress(m[0]));
    if (matches.length) found.push({ node, matches });
  }
  const tokens = [...new Set(found.flatMap((f) => f.matches.map((m) => m[0])))].slice(0, 400);
  if (!tokens.length) return;
  const known = await api.workbench("resolveMany", { tokens }).catch(() => ({}));
  for (const { node, matches } of found) {
    if (!node.isConnected) continue;
    const parts = document.createDocumentFragment();
    let from = 0;
    for (const m of matches) {
      if (!Object.hasOwn(known, m[0])) continue;
      const link = document.createElement("a");
      link.className = "addr-link";
      link.textContent = m[0];
      link.dataset.addr = known[m[0]];
      link.tabIndex = 0;
      link.setAttribute("role", "button");
      parts.append(node.data.slice(from, m.index), link);
      from = m.index + m[0].length;
    }
    if (!from) continue;
    parts.append(node.data.slice(from));
    node.replaceWith(parts);
  }
}

/** Tek harfli kısayollar yazı alanında veya açık pencerede çalışmaz. */
export function shortcutsAllowed() {
  const el = document.activeElement;
  return !el?.closest("input, textarea, select, [contenteditable]") && !document.querySelector(".modal-backdrop:not(.hidden)") && canNavigate();
}

export function initNavigation() {
  const follow = (e) => {
    const link = e.target.closest?.("[data-addr]");
    if (!link) return;
    e.preventDefault();
    e.stopPropagation();
    window.openInspectorPanel?.();
    goTo(Number(link.dataset.addr));
  };
  document.addEventListener("click", follow, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.matches?.(".addr-link")) follow(e);
    if (e.altKey && !e.ctrlKey && (e.key === "ArrowLeft" || e.key === "ArrowRight") && canNavigate()) {
      e.preventDefault();
      step(e.key === "ArrowLeft" ? -1 : 1);
    }
  });
}
