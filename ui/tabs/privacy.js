// Projeye özel "yalnızca yerel" anahtarı ve buluta çıkan isteklerin kaydı.
import { escapeHtml } from "../lib/html.js";
import { locale } from "../lib/i18n.js";
import { api, attempt } from "../lib/ipc.js";

const toggle = document.getElementById("setLocalOnly");
const log = document.getElementById("cloudAuditList");

function render({ localOnly, requests }) {
  toggle.checked = localOnly;
  if (!requests) return;
  log.innerHTML = requests.length
    ? requests
        .map(
          (r) => `<div class="audit-row"><span data-raw-text>${escapeHtml(new Date(r.time).toLocaleString(locale()))}</span>
            <span data-raw-text>${escapeHtml([r.provider, r.model].filter(Boolean).join(" · "))}</span>
            <span>${r.blocked ? "Engellendi" : `${Number(r.chars).toLocaleString(locale())} karakter`}</span></div>`,
        )
        .join("")
    : `<div class="empty-note">Bu bilgisayardan buluta istek gönderilmedi.</div>`;
}

export function initPrivacy() {
  document.getElementById("btnSettings").addEventListener("click", () => attempt(async () => render(await api.getPrivacy())));
  toggle.addEventListener("change", () => attempt(async () => render(await api.setLocalOnly(toggle.checked))));
}
