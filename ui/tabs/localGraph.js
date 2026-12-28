// Yerel grafik (G): seçili fonksiyonun 1–2 adımlık çevresi veya tek fonksiyonun akış grafiği. Canvas 2D.
import { tr } from "../lib/i18n.js";
import { api } from "../lib/ipc.js";
import { goTo, hex, shortcutsAllowed } from "../lib/navigation.js";
import { setState, state, subscribe } from "../store.js";
import { openXrefs } from "./xrefDrawer.js";

const $ = (id) => document.getElementById(id);
const panel = $("graphPanel");
const canvas = $("graphCanvas");
const status = $("graphStatus");
const buttons = { open: $("btnToggleGraph"), hops: $("btnGraphHops"), cfg: $("btnGraphCfg"), fit: $("btnGraphFit") };

const W = 168;
const H = 24;
const GAP_X = 56;
const GAP_Y = 10;

let mode = "calls";
let hops = 1;
let scene = null; // { nodes: [{x, y, …}], edges }
let view = { x: 0, y: 0, scale: 1 };
let hover = null;
let loadedFor = null;
let seq = 0;

const isOpen = () => !panel.classList.contains("hidden");
const color = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

/** Çağrı grafiği soldan sağa: çağıranlar solda, çağrılanlar sağda. Bir sütuna sığmayan düğümler yan sütuna taşar. */
function placeCalls({ nodes, edges }) {
  const levels = new Map();
  for (const n of nodes) levels.set(n.level, [...(levels.get(n.level) ?? []), n]);
  for (const [level, list] of levels) {
    list.sort((a, b) => (a.kind === "fold") - (b.kind === "fold") || Boolean(a.lib) - Boolean(b.lib));
    list.forEach((n, i) => {
      n.x = level * (W + GAP_X);
      n.y = (i - (list.length - 1) / 2) * (H + GAP_Y);
    });
  }
  return { nodes, edges };
}

/** Akış grafiği yukarıdan aşağı: satır, girişten uzaklıktır. */
function placeBlocks(blocks, rows) {
  const byStart = new Map(blocks.map((b) => [b.start, b]));
  const depth = new Map([[blocks[0].start, 0]]);
  const queue = [blocks[0]];
  while (queue.length) {
    const b = queue.shift();
    for (const next of b.next) {
      if (byStart.has(next) && !depth.has(next)) {
        depth.set(next, depth.get(b.start) + 1);
        queue.push(byStart.get(next));
      }
    }
  }
  const levels = new Map();
  const nodes = blocks.slice(0, 400).map((b) => {
    const level = depth.get(b.start) ?? 0;
    const count = rows.filter((r) => r.rva >= b.start && r.rva < b.end).length;
    const node = { id: b.start, rva: b.start, kind: b === blocks[0] ? "focus" : "function", name: `${hex(b.start)} · ${count}`, level };
    levels.set(level, [...(levels.get(level) ?? []), node]);
    return node;
  });
  for (const [level, list] of levels) {
    list.forEach((n, i) => {
      n.x = (i - (list.length - 1) / 2) * (W + 20);
      n.y = level * (H + 34);
    });
  }
  const ids = new Set(nodes.map((n) => n.id));
  return { vertical: true, nodes, edges: blocks.flatMap((b) => b.next.filter((n) => ids.has(n) && ids.has(b.start)).map((to) => ({ from: b.start, to }))) };
}

function fit() {
  if (!scene?.nodes.length) return;
  const xs = scene.nodes.map((n) => n.x);
  const ys = scene.nodes.map((n) => n.y);
  const [left, right, top, bottom] = [Math.min(...xs) - W / 2, Math.max(...xs) + W / 2, Math.min(...ys) - H / 2, Math.max(...ys) + H / 2];
  // Yazı okunamayacak kadar küçülmez; sığmayan kısım sürüklenerek gezilir.
  const scale = Math.min(1.1, Math.max(0.6, Math.min((canvas.clientWidth - 24) / (right - left), (canvas.clientHeight - 24) / (bottom - top))));
  const whole = (right - left) * scale <= canvas.clientWidth && (bottom - top) * scale <= canvas.clientHeight;
  const focus = scene.nodes.find((n) => n.kind === "focus");
  const cx = whole ? (left + right) / 2 : focus.x;
  const cy = whole ? (top + bottom) / 2 : scene.vertical ? top + canvas.clientHeight / scale / 2 - 12 : focus.y;
  view = { scale, x: canvas.clientWidth / 2 - cx * scale, y: canvas.clientHeight / 2 - cy * scale };
  draw();
}

const labelOf = (n) =>
  n.kind === "fold" ? tr(n.direction === "to" ? `+${n.count} çağıran` : `+${n.count} çağrılan`) : n.name;

function draw() {
  if (!isOpen() || !canvas.clientWidth) return;
  const ratio = window.devicePixelRatio || 1;
  canvas.width = canvas.clientWidth * ratio;
  canvas.height = canvas.clientHeight * ratio;
  const g = canvas.getContext("2d");
  g.scale(ratio, ratio);
  g.clearRect(0, 0, canvas.clientWidth, canvas.clientHeight);
  if (!scene) return;
  g.translate(view.x, view.y);
  g.scale(view.scale, view.scale);
  const c = Object.fromEntries(["--text", "--text-2", "--text-3", "--bg-elevated", "--accent-ink", "--accent-ink-text", "--border-strong"].map((k) => [k, color(k)]));
  const byId = new Map(scene.nodes.map((n) => [n.id, n]));
  g.lineWidth = 1;
  for (const e of scene.edges) {
    const a = byId.get(e.from);
    const b = byId.get(e.to);
    if (!a || !b) continue;
    const near = hover && (hover === a || hover === b);
    g.strokeStyle = g.fillStyle = near ? c["--text"] : c["--text-3"];
    g.lineWidth = e.state === "dynamic_confirmed" ? 2.2 : 1;
    g.setLineDash(e.state === "dynamic_only" ? [5, 3] : e.state === "not_exercised" ? [2, 3] : []);
    g.globalAlpha = near ? 1 : e.state === "not_exercised" ? 0.32 : e.state === "dynamic_confirmed" ? 0.9 : 0.55;
    const [x1, y1, x2, y2] = scene.vertical ? [a.x, a.y + H / 2, b.x, b.y - H / 2] : [a.x + W / 2, a.y, b.x - W / 2, b.y];
    g.beginPath();
    g.moveTo(x1, y1);
    if (scene.vertical) g.bezierCurveTo(x1, y1 + 18, x2, y2 - 18, x2, y2);
    else g.bezierCurveTo(x1 + GAP_X / 2, y1, x2 - GAP_X / 2, y2, x2, y2);
    g.stroke();
    g.setLineDash([]);
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(x2, y2);
    if (scene.vertical) g.lineTo(x2 - 4, y2 - 6), g.lineTo(x2 + 4, y2 - 6);
    else g.lineTo(x2 - 6, y2 - 4), g.lineTo(x2 - 6, y2 + 4);
    g.fill();
  }
  g.globalAlpha = 1;
  g.font = `11px ${color("--font-mono")}`;
  g.textBaseline = "middle";
  for (const n of scene.nodes) {
    const focus = n.kind === "focus" || (scene.vertical && n.rva === current()?.rva);
    const dim = Boolean(n.lib) || n.kind === "import" || n.kind === "cross";
    g.beginPath();
    g.roundRect(n.x - W / 2, n.y - H / 2, W, H, n.kind === "fold" ? H / 2 : 5);
    g.fillStyle = focus ? c["--accent-ink"] : c["--bg-elevated"];
    g.fill();
    g.setLineDash(n.kind === "cross" ? [5, 3] : dim ? [3, 3] : []);
    g.strokeStyle = n === hover ? c["--text"] : c["--border-strong"];
    g.stroke();
    g.setLineDash([]);
    g.fillStyle = focus ? c["--accent-ink-text"] : dim ? c["--text-2"] : c["--text"];
    let text = labelOf(n);
    while (text.length > 4 && g.measureText(text).width > W - 16) text = `${text.slice(0, -2)}…`;
    g.fillText(text, n.x - W / 2 + 8, n.y);
  }
}

/** Akış grafiğinde seçili adresi içeren blok. */
const current = () => scene.nodes.filter((n) => n.rva <= state.currentAddress).sort((a, b) => b.rva - a.rva)[0];

async function load() {
  const info = state.currentInfo;
  if (!isOpen() || !info) return;
  const key = `${mode}:${hops}:${info.fnRva}`;
  if (key === loadedFor) return draw();
  loadedFor = key;
  const mine = ++seq;
  try {
    const res = mode === "cfg" ? await api.workbench("disasm", { address: info.fnRva }) : await api.workbench("graph", { address: info.fnRva, hops });
    if (mine !== seq) return;
    if (mode === "cfg" && !res.ok) throw new Error(res.reason);
    scene = mode === "cfg" ? placeBlocks(res.blocks, res.rows) : placeCalls(res);
    status.textContent = mode === "cfg" ? `${res.blocks.length} blok` : `${scene.nodes.length} düğüm · ${scene.edges.length} bağ`;
    canvas.setAttribute("aria-label", tr("Yerel grafik; aynı bilgiler XREF çekmecesinde liste olarak bulunur"));
  } catch (err) {
    if (mine !== seq) return;
    scene = null;
    status.textContent = err?.message || String(err);
  }
  hover = null;
  fit();
  draw();
}

function toggle() {
  panel.classList.toggle("hidden");
  buttons.open.setAttribute("aria-pressed", String(isOpen()));
  loadedFor = null;
  load();
}

function nodeAt(e) {
  const box = canvas.getBoundingClientRect();
  const x = (e.clientX - box.left - view.x) / view.scale;
  const y = (e.clientY - box.top - view.y) / view.scale;
  return scene?.nodes.find((n) => Math.abs(x - n.x) <= W / 2 && Math.abs(y - n.y) <= H / 2) ?? null;
}

export function initLocalGraph() {
  buttons.open.addEventListener("click", toggle);
  buttons.fit.addEventListener("click", fit);
  buttons.hops.addEventListener("click", () => {
    hops = hops === 1 ? 2 : 1;
    mode = "calls";
    buttons.hops.textContent = `${hops} adım`;
    buttons.cfg.setAttribute("aria-pressed", "false");
    load();
  });
  buttons.cfg.addEventListener("click", () => {
    mode = mode === "cfg" ? "calls" : "cfg";
    buttons.cfg.setAttribute("aria-pressed", String(mode === "cfg"));
    load();
  });
  let drag = null;
  canvas.addEventListener("pointerdown", (e) => {
    drag = { x: e.clientX, y: e.clientY, view: { ...view }, moved: false };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (drag) {
      const [dx, dy] = [e.clientX - drag.x, e.clientY - drag.y];
      drag.moved ||= Math.hypot(dx, dy) > 4;
      if (drag.moved) view = { ...view, x: drag.view.x + dx, y: drag.view.y + dy };
    } else {
      const next = nodeAt(e);
      if (next === hover) return;
      hover = next;
      canvas.style.cursor = hover ? "pointer" : "grab";
      canvas.title = hover && hover.kind !== "fold" ? [hover.name, hover.lib].filter(Boolean).join(" · ") : "";
    }
    draw();
  });
  canvas.addEventListener("pointerup", (e) => {
    const node = drag && !drag.moved ? nodeAt(e) : null;
    drag = null;
    if (!node) return;
    if (node.kind === "fold") openXrefs(node.rva);
    else if (node.kind === "cross") openXrefs(state.currentInfo?.fnRva);
    else if (scene.vertical) setState({ currentAddress: node.rva });
    else goTo(node.rva);
  });
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const box = canvas.getBoundingClientRect();
    const [mx, my] = [e.clientX - box.left, e.clientY - box.top];
    const scale = Math.min(2, Math.max(0.25, view.scale * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    view = { scale, x: mx - ((mx - view.x) / view.scale) * scale, y: my - ((my - view.y) / view.scale) * scale };
    draw();
  }, { passive: false });
  new ResizeObserver(fit).observe(canvas);
  new MutationObserver(draw).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  subscribe("currentAddress", () => {
    buttons.open.disabled = !state.currentInfo;
    if (!state.currentInfo && isOpen()) toggle();
    else load();
  });
  api.onEvent("annotations:changed", () => {
    loadedFor = null;
    load();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key.toLowerCase() !== "g" || e.ctrlKey || e.altKey || e.metaKey || !state.currentInfo || !shortcutsAllowed()) return;
    e.preventDefault();
    toggle();
  });
}
