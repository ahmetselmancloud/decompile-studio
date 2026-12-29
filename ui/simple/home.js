// Basit modun giriş ekranı: program seçme, sürükleyip bırakma, son bakılanlar.
import { escapeHtml } from "../lib/html.js";
import { api } from "../lib/ipc.js";
import { showLook } from "./look.js";
import { showScreen } from "./shell.js";

const $ = (id) => document.getElementById(id);
let openTarget = null;
let busy = false;

const setStatus = (text) => ($("simpleHomeStatus").textContent = text);

/** Dosya listesi satırları; tıklanınca o program açılır. */
function renderList(host, items, empty) {
  host.innerHTML = items.length
    ? items.map((x, i) => `<button type="button" class="simple-item" data-i="${i}"><strong data-raw-text>${escapeHtml(x.name)}</strong><span data-raw-text>${escapeHtml(x.path)}</span></button>`).join("")
    : `<p class="simple-muted">${empty}</p>`;
  for (const el of host.querySelectorAll("[data-i]")) el.addEventListener("click", () => open(items[Number(el.dataset.i)].path));
}

async function open(filePath) {
  if (!filePath || busy) return;
  busy = true;
  showScreen("opening");
  const res = await openTarget(filePath);
  busy = false;
  if (res.ok) return showLook();
  await showHome();
  setStatus("Bu dosyayı açamadık. Program dosyası olmayabilir veya bozuk olabilir.");
}

export async function showHome() {
  showScreen("home");
  setStatus("");
  $("simpleRunning").hidden = true;
  const recent = await api.listRecentTargets().catch(() => []);
  $("simpleRecentBox").hidden = recent.length === 0;
  renderList($("simpleRecent"), recent, "");
}

async function showRunning() {
  const box = $("simpleRunning");
  box.hidden = false;
  box.innerHTML = `<p class="simple-muted">Açık programlara bakıyoruz…</p>`;
  try {
    const apps = await api.listRunningApps();
    renderList(box, apps.filter((a) => a.hasWindow).map((a) => ({ name: a.title, path: a.path })), "Açık bir masaüstü programı bulamadık.");
  } catch {
    box.innerHTML = `<p class="simple-muted">Açık programların listesini alamadık.</p>`;
  }
}

export function initHome(deps) {
  openTarget = deps.openTarget;
  $("btnSimplePick").addEventListener("click", async () => open(await api.pickFile()));
  $("btnSimpleRunning").addEventListener("click", showRunning);
  api.onEvent("target:progress", (text) => ($("simpleOpeningText").textContent = text || ""));
  const zone = $("simpleDrop");
  // Bırakılan dosyayı pencerenin kendisi açmasın diye varsayılan davranış her yerde durdurulur.
  for (const type of ["dragover", "drop"]) window.addEventListener(type, (e) => e.preventDefault());
  zone.addEventListener("dragover", () => zone.classList.add("is-over"));
  zone.addEventListener("dragleave", () => zone.classList.remove("is-over"));
  zone.addEventListener("drop", (e) => {
    zone.classList.remove("is-over");
    const [file] = e.dataTransfer.files;
    if (file) open(api.pathForFile(file));
  });
}
