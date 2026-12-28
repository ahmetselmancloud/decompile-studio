import { locale, tr } from "../ui/lib/i18n.js";
import fs from "node:fs";
import path from "node:path";
import { listPackage, extractFile } from "@electron/asar";
import { EXPORTS_DIR } from "../config/defaults.js";

export function detectLanguageFromPath(filePath = "") {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "typescript";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs") || lower.endsWith(".jsx")) return "javascript";
  if (lower.endsWith(".java")) return "java";
  if (lower.endsWith(".kt") || lower.endsWith(".kts")) return "kotlin";
  if (lower.endsWith(".smali")) return "smali";
  if (lower.endsWith(".cs")) return "csharp";
  if (lower.endsWith(".c") || lower.endsWith(".h")) return "c";
  if (lower.endsWith(".cpp") || lower.endsWith(".hpp")) return "cpp";
  if (lower.endsWith(".xml")) return "xml";
  if (lower.endsWith(".json")) return "json";
  if (lower.endsWith(".asm") || lower.endsWith(".s")) return "x86asm";
  return "plaintext";
}

export function listAsarEntries(asarPath) {
  const files = listPackage(asarPath, { isPack: false });
  return files
    .map((f) => f.replace(/^[/\\]+/, "").replaceAll("\\", "/"))
    .filter((f) => f && !f.startsWith("node_modules/"));
}

export function readAsarTextFile(asarPath, relativePath, maxChars = 48_000) {
  const normalized = relativePath.replace(/^[/\\]+/, "").replaceAll("\\", "/");
  const list = listPackage(asarPath, { isPack: false }).map((f) => f.replace(/^[/\\]+/, "").replaceAll("\\", "/"));
  const exact =
    list.find((f) => f === normalized) ||
    list.find((f) => f.toLowerCase() === normalized.toLowerCase()) ||
    list.find((f) => f.endsWith("/" + normalized) || f.endsWith(normalized));
  if (!exact) {
    throw new Error(`ASAR içinde dosya bulunamadı: ${relativePath}`);
  }
  const buf = extractFile(asarPath, exact);
  const fullText = buf.toString("utf8");
  const truncated = fullText.length > maxChars;
  return {
    resolvedPath: exact,
    text: truncated ? fullText.slice(0, maxChars) : fullText,
    totalChars: fullText.length,
    truncated,
  };
}

export function readDirectoryTextFile(rootDir, relativePath, maxChars = 48_000) {
  const cleanRel = relativePath.replace(/^[/\\]+/, "");
  const resolvedRoot = path.resolve(rootDir);
  const candidate = path.resolve(resolvedRoot, cleanRel);
  if (!candidate.startsWith(resolvedRoot + path.sep) && candidate !== resolvedRoot) {
    throw new Error("Kök klasör dışındaki dosyalar okunamaz.");
  }
  if (!fs.existsSync(candidate) || !fs.statSync(candidate).isFile()) {
    throw new Error(`Dosya bulunamadı: ${relativePath}`);
  }
  const fullText = fs.readFileSync(candidate, "utf8");
  const truncated = fullText.length > maxChars;
  return {
    resolvedPath: path.relative(resolvedRoot, candidate).replaceAll("\\", "/"),
    text: truncated ? fullText.slice(0, maxChars) : fullText,
    totalChars: fullText.length,
    truncated,
  };
}

/** Hedefin dosya listesindeki bir yolu, listeyi yeniden taramadan okur. */
export function readTargetFile(target, file) {
  const isAsar = target.format === "asar" || target.path.toLowerCase().endsWith(".asar");
  if (isAsar) return extractFile(target.path, path.normalize(file)).toString("utf8");
  return readDirectoryTextFile(target.path, file, Infinity).text;
}

export function listDirectorySourceFiles(rootDir, limit = 800) {
  const resolvedRoot = path.resolve(rootDir);
  const results = [];
  const skipDirs = new Set(["node_modules", ".git", "dist-cache", "__pycache__"]);

  function walk(dir) {
    if (results.length >= limit) return;
    let items = [];
    try {
      items = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (results.length >= limit) break;
      if (item.isDirectory()) {
        if (!skipDirs.has(item.name)) {
          walk(path.join(dir, item.name));
        }
      } else if (item.isFile()) {
        results.push(path.relative(resolvedRoot, path.join(dir, item.name)).replaceAll("\\", "/"));
      }
    }
  }

  walk(resolvedRoot);
  return results;
}

export class CodeEvidenceStore {
  constructor({ onChange = null } = {}) {
    this.items = [];
    this.basket = [];
    this.onChange = typeof onChange === "function" ? onChange : null;
    this._silent = 0;
  }

  _notify() {
    if (this._silent > 0 || !this.onChange) return;
    try {
      this.onChange(this.getState());
    } catch {
      // Kalıcılık hatası kullanıcı akışını kesmez; ana süreç loglar.
    }
  }

  setOnChange(handler) {
    this.onChange = typeof handler === "function" ? handler : null;
  }

  clear() {
    this.items = [];
    this.basket = [];
    this._notify();
  }

  // Diskten gelen kayıtları belleğe alır; yeni kayıt gibi bildirim üretmez.
  hydrate({ items = [], basketIds = [] } = {}) {
    const valid = (Array.isArray(items) ? items : []).filter(
      (item) => item && item.id && item.title && typeof item.code === "string",
    );
    this.items = valid.slice(0, 60);
    const ids = new Set(this.items.map((item) => item.id));
    this.basket = (Array.isArray(basketIds) ? basketIds : []).filter((id) => ids.has(id));
    this._notify();
  }

  // Çıkarılan koddan tekil kaldırma (bellekteki liste + sepet + bildirim).
  removeArtifact(itemId) {
    const idx = this.items.findIndex((item) => item.id === itemId);
    if (idx < 0) return false;
    this.items.splice(idx, 1);
    this.basket = this.basket.filter((id) => id !== itemId);
    this._notify();
    return true;
  }

  addArtifact({ title, source, language, code, meta = {} }) {
    if (!code || !code.trim()) return null;
    const key = `${source}::${title}`;
    const existingIdx = this.items.findIndex((i) => i.key === key);
    const entry = {
      id: existingIdx >= 0 ? this.items[existingIdx].id : `code_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      key,
      title,
      source,
      language: language || detectLanguageFromPath(source),
      code,
      // Aynı kod tekrar eklendiğinde önceki köken bilgisini (örn. "agent") koru.
      meta: { ...(existingIdx >= 0 ? this.items[existingIdx].meta || {} : {}), ...meta },
      updatedAt: new Date().toISOString(),
    };
    if (existingIdx >= 0) {
      this.items[existingIdx] = entry;
    } else {
      this.items.unshift(entry);
      if (this.items.length > 60) {
        const removed = this.items.pop();
        if (removed) {
          this.basket = this.basket.filter((id) => id !== removed.id);
        }
      }
    }
    this._notify();
    return entry;
  }

  /** Kaydı yerinde değiştirir (fonksiyon yeniden adlandırıldığında başlık ve kod birlikte yenilenir). */
  updateArtifact(itemId, { title, source, code, language, meta = {} }) {
    const item = this.items.find((i) => i.id === itemId);
    if (!item) return null;
    Object.assign(item, { title, source, code, language, key: `${source}::${title}`, meta: { ...item.meta, ...meta }, updatedAt: new Date().toISOString() });
    this._notify();
    return item;
  }

  toggleBasket(itemId) {
    const idx = this.basket.indexOf(itemId);
    if (idx >= 0) {
      this.basket.splice(idx, 1);
      this._notify();
      return false;
    }
    if (this.items.some((i) => i.id === itemId)) {
      this.basket.push(itemId);
      this._notify();
      return true;
    }
    return false;
  }

  addToBasket(itemId) {
    if (this.basket.includes(itemId)) return false;
    if (!this.items.some((i) => i.id === itemId)) return false;
    this.basket.push(itemId);
    this._notify();
    return true;
  }

  addRawSnippetToBasket({ title, language, code, source = "sohbet" }) {
    this._silent += 1;
    let entry = null;
    try {
      entry = this.addArtifact({ title, source, language, code });
      if (entry && !this.basket.includes(entry.id)) {
        this.basket.push(entry.id);
      }
    } finally {
      this._silent -= 1;
    }
    if (entry) this._notify();
    return entry;
  }

  getState() {
    return {
      items: this.items,
      basketIds: this.basket,
    };
  }

  /** Arayüz listesine giden hafif kopya: kod gövdesi yok, seçilince `getArtifact` ile okunur. */
  getSummary() {
    return {
      items: this.items.map(({ id, title, source, language, code, meta, updatedAt }) => ({
        id, title, source, language, meta, updatedAt, codeLength: code.length,
      })),
      basketIds: this.basket,
    };
  }

  getArtifact(itemId) {
    return this.items.find((item) => item.id === itemId) ?? null;
  }

  exportBundle({ targetName = "hedef", featureTitle = "ozellik-kodlari", exportsDir = EXPORTS_DIR, itemIds = null }) {
    const selectedIds = itemIds && itemIds.length > 0 ? itemIds : this.basket.length > 0 ? this.basket : this.items.map((i) => i.id);
    const selected = this.items.filter((i) => selectedIds.includes(i.id));
    if (selected.length === 0) {
      throw new Error("Dışa aktarılacak kod bloğu yok.");
    }
    fs.mkdirSync(exportsDir, { recursive: true });
    const safeName = `${targetName}-${featureTitle}`.replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 80);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const outPath = path.join(exportsDir, `${safeName}_${stamp}.md`);

    const lines = [
      tr(`# ${targetName} — Çıkarılan Özellik Kodları`),
      `${tr("Tarih")}: ${new Date().toLocaleString(locale())}`,
      tr(`Toplam Kod Parçası: ${selected.length}`),
      "",
    ];
    for (const item of selected) {
      lines.push(`## ${item.title}`);
      lines.push(`- ${tr("Kaynak")}: \`${item.source}\``);
      lines.push(`- ${tr("Dil")}: \`${item.language}\``);
      lines.push("");
      lines.push("```" + item.language);
      lines.push(item.code.trimEnd());
      lines.push("```");
      lines.push("");
    }
    fs.writeFileSync(outPath, lines.join("\n"), "utf8");
    return { path: outPath, count: selected.length };
  }
}
