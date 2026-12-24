import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";
import { isLocalBaseUrl } from "../llamaManager.js";

// Sabit görev → model tablosu; öğrenme yok. null: deterministik, model kullanılmaz.
const TABLE = {
  expand: ({ schemaFailures }) => schemaFailures >= 2
    ? ["cloud", "Yerel model şemaya art arda uyamadı"]
    : ["local", "Genişletme görevi yerelde yapılır"],
  card: ({ codeLines, gateFailed }) => gateFailed
    ? ["cloud", "Kart doğrulama kapısından geçemedi"]
    : codeLines > 300
      ? ["cloud", "Kod 300 satırdan uzun"]
      : ["local", "Kart görevi yerelde yapılır"],
  gate: () => null,
  plan: () => ["cloud", "Planlama bulut modeli ister"],
  synthesize: () => ["cloud", "Sentez bulut modeli ister"],
  verify: () => ["cloud", "Doğrulama bulut modeliyle yapılır"],
};

export function routeTask({ task, localAvailable, cloudAvailable, localOnly = false, schemaFailures = 0, codeLines = 0, gateFailed = false }) {
  if (!Object.hasOwn(TABLE, task)) throw new Error(`Bilinmeyen görev: ${task}`);
  const rule = TABLE[task]({ schemaFailures, codeLines, gateFailed });
  if (!rule) return { target: "none", reason: "Kapı denetimi deterministiktir; model gerekmez." };

  const [wanted, why] = rule;
  const usable = { local: Boolean(localAvailable), cloud: Boolean(cloudAvailable) && !localOnly };
  const first = localOnly ? "local" : wanted;
  const other = first === "local" ? "cloud" : "local";
  const target = usable[first] ? first : usable[other] ? other : "none";

  let reason = `${why}.`;
  if (target === "none") {
    reason = localOnly
      ? "Yalnızca yerel mod açık ve yerel model kullanılamıyor."
      : "Ne yerel ne de bulut modeli kullanılabiliyor.";
  } else if (localOnly && wanted === "cloud") {
    reason = `${why}; yalnızca yerel mod açık olduğu için yerel model kullanılıyor.`;
  } else if (target !== wanted) {
    reason = `${why}; ancak ${wanted === "local" ? "yerel" : "bulut"} model kullanılamadığı için diğeri seçildi.`;
  }
  const shortPlan = target === "local" && (task === "plan" || task === "synthesize");
  return { target, reason, ...(shortPlan && { shortPlan: true }) };
}

/** Kod parçalarının bilgisayardan çıkıp çıkmayacağı. CLI araçları yerel model kullansa da ağa açık sayılır. */
export function isCloudSettings(settings = {}, baseUrl = "") {
  if (settings.engineMode === "cli") return true;
  return settings.engineMode === "external" && !isLocalBaseUrl(baseUrl || settings.externalBaseUrl || "");
}

/** Görevi bağlı motora veya denetleyici CLI'sine yönlendirir; uygun motor yoksa null. */
export function pickEngine(settings, task, { localOnly = false, ...facts } = {}) {
  const engines = [settings, ...(settings.reviewer === "cli" ? [{ ...settings, engineMode: "cli" }] : [])];
  const local = engines.find((e) => !isCloudSettings(e));
  const cloud = engines.find((e) => isCloudSettings(e));
  const { target } = routeTask({ task, localAvailable: local, cloudAvailable: cloud, localOnly, ...facts });
  return target === "local" ? local : target === "cloud" ? cloud : null;
}

const CLAIM_FIELDS = ["id", "type", "subject", "object", "value", "statement"];
const isPrimitive = (v) => ["string", "number", "boolean"].includes(typeof v);

// Buluta yalnızca izinli, ilkel alanlar gider; iç içe nesneler atılır.
export function buildEscalation({ claims = [], evidenceIds = [] } = {}) {
  return {
    claims: (Array.isArray(claims) ? claims : [])
      .filter((c) => c && typeof c === "object")
      .map((c) => Object.fromEntries(CLAIM_FIELDS.filter((k) => isPrimitive(c[k])).map((k) => [k, c[k]]))),
    evidenceIds: (Array.isArray(evidenceIds) ? evidenceIds : []).filter((id) => typeof id === "string"),
  };
}

export class LocalOnlyError extends Error {
  constructor() {
    super("Bu proje yalnızca yerel modda; bulut modeline istek gönderilmedi.");
    this.name = "LocalOnlyError";
  }
}

const text = (v) => (typeof v === "string" || typeof v === "number" ? String(v) : "");

function origin(endpoint) {
  try {
    const { origin: o } = new URL(endpoint);
    return o === "null" ? "" : o;
  } catch {
    return "";
  }
}

// Yarım kalmış bir satır yeni kaydı bozmasın.
function endsMidLine(path, size) {
  if (!size) return false;
  const fd = openSync(path, "r");
  try {
    const last = Buffer.alloc(1);
    readSync(fd, last, 0, 1, size - 1);
    return last[0] !== 10;
  } finally {
    closeSync(fd);
  }
}

export class CloudAudit {
  constructor(filePath, { maxBytes = 5 * 1024 * 1024 } = {}) {
    this.filePath = filePath;
    this.maxBytes = maxBytes;
  }

  record({ projectId, task, provider, model, endpoint, chars, blocked = false }) {
    try {
      const line = JSON.stringify({
        time: new Date().toISOString(),
        projectId: text(projectId), task: text(task), provider: text(provider), model: text(model),
        endpoint: origin(endpoint), chars: Number.isFinite(chars) ? chars : 0, blocked: Boolean(blocked),
      });
      mkdirSync(dirname(this.filePath), { recursive: true });
      let size = statSync(this.filePath, { throwIfNoEntry: false })?.size ?? 0;
      if (size > this.maxBytes) {
        renameSync(this.filePath, `${this.filePath}.1`);
        size = 0;
      }
      appendFileSync(this.filePath, `${endsMidLine(this.filePath, size) ? "\n" : ""}${line}\n`);
      return true;
    } catch {
      return false;
    }
  }

  list(limit = 100) {
    const out = [];
    for (const path of [this.filePath, `${this.filePath}.1`]) {
      let lines;
      try { lines = readFileSync(path, "utf8").split("\n"); } catch { continue; }
      for (let i = lines.length - 1; i >= 0 && out.length < limit; i--) {
        try {
          const entry = JSON.parse(lines[i]);
          if (entry && typeof entry === "object") out.push(entry);
        } catch { /* bozuk satır atlanır */ }
      }
    }
    return out;
  }
}

export function guardCloudCall({ localOnly, isCloud, audit = null, projectId = "", task = "chat", provider, model, endpoint, chars }) {
  if (!isCloud) return;
  const blocked = localOnly === true;
  audit?.record({ projectId, task, provider, model, endpoint, chars, blocked });
  if (blocked) throw new LocalOnlyError();
}
