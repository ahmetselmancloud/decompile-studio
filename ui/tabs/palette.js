// Ctrl+P: adres, fonksiyon, metin ve notlarda birlikte arar; Enter ile gider.
import { api } from "../lib/ipc.js";
import { goTo, hex } from "../lib/navigation.js";
import { state } from "../store.js";

const box = document.getElementById("palette");
const input = document.getElementById("paletteInput");
const results = document.getElementById("paletteResults");
const TYPES = { address: "Adres", function: "Fonksiyon", import: "İçe aktarma", string: "Metin", note: "Not", item: "Öğe" };

let items = [];
let active = 0;
let seq = 0;
let timer = null;
let inspect = () => {};
let returnTo = null;

function close() {
  box.classList.add("hidden");
  returnTo?.focus?.();
}

function mark() {
  [...results.children].forEach((el, i) => {
    el.setAttribute("aria-selected", String(i === active));
    if (i === active) {
      el.scrollIntoView({ block: "nearest" });
      input.setAttribute("aria-activedescendant", el.id);
    }
  });
}

function choose(item) {
  if (!item) return;
  close();
  window.openInspectorPanel?.();
  if (item.type === "item") inspect(item.label);
  else goTo(item.rva);
}

async function run() {
  const current = ++seq;
  const found = await api.workbench("palette", { query: input.value }).catch(() => []);
  if (current !== seq) return;
  items = found;
  active = 0;
  results.replaceChildren(
    ...items.map((item, i) => {
      const row = document.createElement("div");
      row.className = "palette-row";
      row.id = `palette-${i}`;
      row.setAttribute("role", "option");
      const type = document.createElement("span");
      type.className = "palette-type";
      type.textContent = TYPES[item.type];
      const label = document.createElement("span");
      label.className = "palette-label";
      label.dataset.rawText = "";
      label.textContent = item.label;
      const at = document.createElement("span");
      at.className = "palette-addr";
      at.textContent = item.rva != null ? hex(item.rva) : "";
      row.append(type, label, at);
      row.addEventListener("mousedown", (e) => {
        e.preventDefault();
        choose(item);
      });
      return row;
    }),
  );
  if (!items.length && input.value.trim()) {
    const none = document.createElement("div");
    none.className = "empty-note";
    none.textContent = "Eşleşme yok.";
    results.append(none);
  } else mark();
}

export function initPalette({ onInspect }) {
  inspect = onInspect;
  document.addEventListener("keydown", (e) => {
    if (!e.ctrlKey || e.altKey || e.shiftKey || e.key.toLowerCase() !== "p") return;
    e.preventDefault();
    if (!state.activeTarget || document.querySelector(".modal-backdrop:not(.hidden)")) return;
    returnTo = document.activeElement;
    box.classList.remove("hidden");
    input.select();
    input.focus();
    run();
  });
  input.addEventListener("input", () => {
    clearTimeout(timer);
    timer = setTimeout(run, 80);
  });
  input.addEventListener("blur", () => box.classList.add("hidden"));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") close();
    else if (e.key === "Enter") choose(items[active]);
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      active = (active + (e.key === "ArrowDown" ? 1 : -1) + items.length) % Math.max(1, items.length);
      mark();
    } else return;
    e.preventDefault();
    e.stopPropagation();
  });
}
