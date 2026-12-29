// Basit modun çatısı: hangi ekranın görüneceği ve Basit | Uzman geçişi.
import { api, attempt } from "../lib/ipc.js";
import { state } from "../store.js";
import { initHome, showHome } from "./home.js";
import { initLook, showLook } from "./look.js";

const root = document.getElementById("simpleRoot");
const toggle = document.getElementById("btnUiMode");

/** Ekranlar `data-simple-screen` ile ayrılır; aynı anda yalnızca biri görünür. */
export function showScreen(name) {
  for (const el of root.querySelectorAll("[data-simple-screen]")) el.hidden = el.dataset.simpleScreen !== name;
  root.querySelector(`[data-simple-screen="${name}"] h1`)?.focus();
}

export function applyUiMode(mode) {
  const simple = mode === "simple";
  document.body.dataset.uiMode = simple ? "simple" : "expert";
  root.hidden = !simple;
  toggle.setAttribute("aria-pressed", String(simple));
  for (const el of toggle.querySelectorAll("[data-ui-mode-opt]")) el.classList.toggle("active", el.dataset.uiModeOpt === document.body.dataset.uiMode);
  if (!simple) return;
  if (state.activeTarget) showLook();
  else showHome();
}

/** Kullanıcının seçimi saklanır; Uzman moddaki ekran, hedef ve adres olduğu gibi kalır. */
export async function setUiMode(mode) {
  applyUiMode(mode);
  await attempt(async () => {
    const res = await api.saveSettings({ uiMode: mode });
    if (res?.settings) state.settings = res.settings;
  });
}

export function initSimple({ openTarget }) {
  initHome({ openTarget });
  initLook();
  toggle.addEventListener("click", () => setUiMode(document.body.dataset.uiMode === "simple" ? "expert" : "simple"));
}
