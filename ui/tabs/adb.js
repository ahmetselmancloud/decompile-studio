// Telefon (ADB) penceresi: cihaz, paket listesi, ön plandaki uygulama ve ekran görüntüsü.
import { escapeHtml } from "../lib/html.js";
import { api } from "../lib/ipc.js";
import { applyEvidenceState, setState, state, subscribe } from "../store.js";

// Bu pencerenin dışındaki arayüz; renderer.js verir.
let host;

const els = Object.fromEntries(
  [
    "adbDeviceSelect",
    "adbPackagesList",
    "adbScopeSelect",
    "adbFilterInput",
    "btnScanDevices",
    "btnLoadPackages",
    "btnForegroundApp",
    "btnAdbScreenshot",
  ].map((id) => [id, document.getElementById(id)]),
);

async function scanDevices() {
  els.adbDeviceSelect.innerHTML = `<option value="">Taranıyor...</option>`;
  try {
    const devices = await api.listAdbDevices();
    els.adbDeviceSelect.innerHTML = "";
    if (!devices.length) {
      els.adbDeviceSelect.innerHTML = `<option value="">Bağlı telefon bulunamadı (USB Hata Ayıklama açık mı?)</option>`;
      return;
    }
    for (const d of devices) {
      const opt = document.createElement("option");
      opt.value = d.serial;
      opt.textContent = `${d.model || d.product || d.serial} (${d.state})`;
      els.adbDeviceSelect.appendChild(opt);
    }
    if (devices[0]?.serial) {
      await loadPhonePackages();
    }
  } catch (err) {
    els.adbDeviceSelect.innerHTML = `<option value="">Hata: ${escapeHtml(err?.message || String(err))}</option>`;
  }
}

async function loadPhonePackages() {
  const serial = els.adbDeviceSelect.value;
  if (!serial) return;
  els.adbPackagesList.innerHTML = `<div class="empty-note">Paketler listeleniyor...</div>`;
  try {
    const pkgs = await api.listAdbPackages(serial, els.adbScopeSelect.value);
    setState({ adbPackages: pkgs });
  } catch (err) {
    els.adbPackagesList.innerHTML = `<div class="empty-note">Hata: ${escapeHtml(err?.message || String(err))}</div>`;
  }
}

function renderAdbPackages() {
  const q = els.adbFilterInput.value.trim().toLowerCase();
  const filtered = state.adbPackages.filter((p) => !q || p.package_name.toLowerCase().includes(q));
  els.adbPackagesList.innerHTML = "";
  if (!filtered.length) {
    els.adbPackagesList.innerHTML = `<div class="empty-note">Paket bulunamadı.</div>`;
    return;
  }
  const frag = document.createDocumentFragment();
  for (const p of filtered.slice(0, 150)) {
    const row = document.createElement("div");
    row.className = "list-row";
    row.innerHTML = `
      <div class="list-row-main">
        <div class="list-row-title">${escapeHtml(p.package_name)}</div>
        <div class="list-row-sub">${escapeHtml(p.base_apk_device_path)}</div>
      </div>
      <button class="btn btn-primary btn-xs">Aç</button>
    `;
    row.querySelector("button").addEventListener("click", (e) => {
      e.stopPropagation();
      openPhonePackage(p.package_name);
    });
    row.addEventListener("click", () => openPhonePackage(p.package_name));
    frag.appendChild(row);
  }
  els.adbPackagesList.appendChild(frag);
}

async function openPhonePackage(packageName) {
  const serial = els.adbDeviceSelect.value;
  if (!serial || !packageName) return;
  host.showTargetProgress(`Telefondan çekilip analiz ediliyor: ${packageName}...`);
  try {
    const target = await api.pullAndOpenAdbPackage(serial, packageName, false);
    host.renderActiveTarget(target);
    host.showTargetProgress("");
  } catch (err) {
    host.showTargetProgress(`Hata: ${err?.message || err}`);
  }
}

export function initAdbTab(callbacks) {
  host = callbacks;
  subscribe("adbPackages", renderAdbPackages);

  els.btnScanDevices.addEventListener("click", scanDevices);
  els.btnLoadPackages.addEventListener("click", loadPhonePackages);
  els.adbFilterInput.addEventListener("input", renderAdbPackages);

  els.btnForegroundApp.addEventListener("click", async () => {
    const serial = els.adbDeviceSelect.value;
    if (!serial) {
      await scanDevices();
    }
    const activeSerial = els.adbDeviceSelect.value;
    if (!activeSerial) return;
    host.showTargetProgress("Telefonda açık uygulama okunuyor...");
    try {
      const fg = await api.getForegroundApp(activeSerial);
      if (!fg.packageName) {
        host.showTargetProgress("Ön plandaki uygulama algılanamadı (ekran açık mı?).");
        setTimeout(() => host.showTargetProgress(""), 3500);
        return;
      }
      els.adbFilterInput.value = fg.packageName;
      renderAdbPackages();
      await openPhonePackage(fg.packageName);
    } catch (err) {
      host.showTargetProgress(`Hata: ${err?.message || err}`);
    }
  });

  els.btnAdbScreenshot.addEventListener("click", async () => {
    const serial = els.adbDeviceSelect.value;
    if (!serial) {
      host.showTargetProgress("Önce bir cihaz seç (Telefonları Tara).");
      setTimeout(() => host.showTargetProgress(""), 2500);
      return;
    }
    host.showTargetProgress("Ekran görüntüsü alınıyor…");
    try {
      const res = await api.adbScreenshot({ serial });
      if (!res?.ok) {
        host.showTargetProgress(`Ekran görüntüsü alınamadı: ${res?.error || "bilinmeyen hata"}`);
        return;
      }
      applyEvidenceState(res.evidenceState);
      host.showEvidenceTab();
      host.showTargetProgress(`Ekran görüntüsü kaydedildi: ${res.path}`);
      setTimeout(() => host.showTargetProgress(""), 4000);
    } catch (err) {
      host.showTargetProgress(`Hata: ${err?.message || err}`);
    }
  });
}
