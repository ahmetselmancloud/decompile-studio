// Kullanıcı adları ve notları: yeniden indekslemeden etkilenmez.
export const ANNOTATIONS_SQL = `
CREATE TABLE IF NOT EXISTS annotations(
  id INTEGER PRIMARY KEY, module_fingerprint TEXT NOT NULL, rva INTEGER NOT NULL, body_hash TEXT,
  kind TEXT NOT NULL, value TEXT NOT NULL, author TEXT NOT NULL, status TEXT NOT NULL,
  created_at TEXT NOT NULL, superseded_by INTEGER);
CREATE INDEX IF NOT EXISTS annotations_address ON annotations(module_fingerprint, rva, status);
`;

const KINDS = ["name", "note"];
const AUTHORS = ["user", "agent", "import"];
const SYMBOL_SOURCES = new Set(["export", "entry", "pdb", "symtab", "rtti", "import"]);
const NAME_RE = /^[\p{L}_?@$~][\p{L}\p{N}_?@$~:.<>]*$/u;
const ACTIVE = "status <> 'superseded'";

const hex = (n) => n.toString(16);

// onaylı kullanıcı > onaylı ajan > onaylı içe aktarma > ajan önerisi
function rank({ author, status }) {
  if (status === "confirmed") return author === "user" ? 4 : author === "agent" ? 3 : 2;
  return 1;
}
const best = (rows) => rows.reduce((a, b) => (!a || rank(b) > rank(a) || (rank(b) === rank(a) && b.id > a.id) ? b : a), null);

const toRow = (r) => r && {
  id: r.id, moduleFingerprint: r.module_fingerprint, rva: r.rva, bodyHash: r.body_hash, kind: r.kind,
  value: r.value, author: r.author, status: r.status, createdAt: r.created_at, supersededBy: r.superseded_by,
};

function checkFingerprint(fp) {
  if (typeof fp !== "string" || !fp) throw new Error("Geçersiz modül parmak izi.");
}

function clean({ fingerprint, rva, bodyHash = null, kind, value, author = "user" }) {
  checkFingerprint(fingerprint);
  if (!Number.isSafeInteger(rva) || rva < 0) throw new Error("Geçersiz adres (RVA).");
  if (bodyHash !== null && typeof bodyHash !== "string") throw new Error("Geçersiz gövde özeti.");
  if (!KINDS.includes(kind)) throw new Error("Geçersiz açıklama türü.");
  if (!AUTHORS.includes(author)) throw new Error("Geçersiz yazar.");
  if (typeof value !== "string") throw new Error("Değer metin olmalı.");
  if (kind === "name") {
    value = value.trim();
    if (value.length > 200 || !NAME_RE.test(value) || value.startsWith("sub_"))
      throw new Error("Geçersiz ad: 1-200 karakter olmalı, izinli karakterleri içermeli ve \"sub_\" ile başlamamalı.");
  } else {
    value = value.replace(/[^\P{Cc}\n\t]/gu, "");
    if (!value.trim() || value.length > 4000) throw new Error("Geçersiz not: 1-4000 karakter olmalı.");
  }
  return { fingerprint, rva, bodyHash, kind, value, author };
}

export class AnnotationStore {
  constructor(db) {
    this.db = db;
    db.exec(ANNOTATIONS_SQL);
  }

  #tx(fn) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* işlem zaten kapanmış */ }
      throw error;
    }
  }

  #all(where, ...params) {
    return this.db.prepare(`SELECT * FROM annotations WHERE ${where}`).all(...params).map(toRow);
  }

  #byId(id) {
    return toRow(this.db.prepare("SELECT * FROM annotations WHERE id = ?").get(id)) ?? null;
  }

  #at(fp, rva) {
    return this.#all(`module_fingerprint = ? AND rva = ? AND ${ACTIVE} ORDER BY id`, fp, rva);
  }

  #insert(e, status, createdAt = new Date().toISOString()) {
    const info = this.db.prepare(`INSERT INTO annotations
      (module_fingerprint, rva, body_hash, kind, value, author, status, created_at) VALUES (?,?,?,?,?,?,?,?)`)
      .run(e.fingerprint, e.rva, e.bodyHash, e.kind, e.value, e.author, status, createdAt);
    return Number(info.lastInsertRowid);
  }

  #supersede(ids, by) {
    const stmt = this.db.prepare("UPDATE annotations SET status = 'superseded', superseded_by = ? WHERE id = ?");
    for (const id of ids) stmt.run(by, id);
  }

  #put(e) {
    const rows = this.#at(e.fingerprint, e.rva).filter((r) => r.kind === e.kind);
    const same = rows.find((r) => r.author === e.author && r.value === e.value);
    if (same) return { row: same, written: false };
    const status = e.author === "agent" ? "proposed" : "confirmed";
    const old = rows.filter((r) => r.status === status && (e.author === "user" || r.author === e.author));
    const id = this.#insert(e, status);
    this.#supersede(old.map((r) => r.id), id);
    return { row: this.#byId(id), written: true };
  }

  set(input) {
    const entry = clean(input);
    return this.#tx(() => this.#put(entry).row);
  }

  confirm(id) {
    return this.#tx(() => {
      const row = this.#byId(id);
      if (!row || row.status === "superseded") throw new Error("Onaylanacak etkin kayıt bulunamadı.");
      if (row.status === "confirmed") return row;
      const old = this.#at(row.moduleFingerprint, row.rva)
        .filter((r) => r.kind === row.kind && r.status === "confirmed");
      this.#supersede(old.map((r) => r.id), id);
      this.db.prepare("UPDATE annotations SET status = 'confirmed' WHERE id = ?").run(id);
      return this.#byId(id);
    });
  }

  remove(id) {
    return this.#tx(() => Number(this.db.prepare("DELETE FROM annotations WHERE id = ?").run(id).changes) > 0);
  }

  get(fingerprint, rva) {
    const rows = this.#at(fingerprint, rva);
    const pick = (kind) => best(rows.filter((r) => r.kind === kind && r.status === "confirmed"));
    return { name: pick("name"), note: pick("note"), proposals: rows.filter((r) => r.status === "proposed") };
  }

  list(fingerprint) {
    return this.#all(`module_fingerprint = ? AND ${ACTIVE} ORDER BY rva, id`, fingerprint);
  }

  search(fingerprint, text, limit = 50) {
    const pattern = `%${String(text).replace(/[\\%_]/g, "\\$&")}%`;
    const max = Number.isSafeInteger(limit) && limit >= 0 ? limit : 50;
    return this.#all(`module_fingerprint = ? AND ${ACTIVE} AND value LIKE ? ESCAPE '\\' ORDER BY rva, id LIMIT ?`,
      fingerprint, pattern, max);
  }

  names(fingerprint, rvas) {
    const unique = [...new Set(rvas)];
    const found = new Map();
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500);
      const rows = this.#all(`module_fingerprint = ? AND kind = 'name' AND ${ACTIVE}
        AND rva IN (${chunk.map(() => "?").join(",")})`, fingerprint, ...chunk);
      for (const r of rows) found.set(r.rva, best([found.get(r.rva), r].filter(Boolean)));
    }
    return new Map([...found].map(([rva, r]) => [rva, { name: r.value, author: r.author, status: r.status }]));
  }

  /** Gövde bağlarını yeniler: indeks bitmeden veya dosyadan alınan kayıtlar da sonraki sürüme taşınabilsin. */
  refreshAnchors(fingerprint, anchorOf) {
    this.#tx(() => {
      const update = this.db.prepare("UPDATE annotations SET body_hash = ? WHERE id = ?");
      for (const r of this.list(fingerprint)) update.run(anchorOf(r.rva), r.id);
    });
  }

  /**
   * Eski sürümün kayıtlarını aynı gövdeli fonksiyona taşır. Gövde iki sürümde de tek olmalı: eski taraftaki
   * teklik `bodyHash` yazılırken saptanır (bkz. BinaryIndexStore.bodyAnchor). Taşınmayan kayıt eski parmak iziyle durur.
   */
  relocate(fingerprint, oldFingerprint, functionsByHash) {
    checkFingerprint(fingerprint);
    if (fingerprint === oldFingerprint) return { moved: 0, conflicts: 0 };
    return this.#tx(() => {
      let moved = 0;
      const rows = this.list(oldFingerprint).sort((a, b) => rank(b) - rank(a) || b.id - a.id);
      for (const r of rows) {
        const [hash, offset = "0"] = (r.bodyHash ?? "").split("+");
        const targets = functionsByHash.get(hash) ?? [];
        if (targets.length !== 1) continue;
        const rva = targets[0] + Number.parseInt(offset, 16);
        if (this.#at(fingerprint, rva).some((x) => x.kind === r.kind && x.author === r.author)) continue;
        this.#insert({ ...r, fingerprint, rva }, r.status, r.createdAt);
        moved++;
      }
      return { moved, conflicts: rows.length - moved };
    });
  }

  exportJson(fingerprint) {
    // Onaysız öneri dışarı çıkmaz. İçe alma aynı adreste ilk kaydı alır; bu yüzden en güvenilir kayıt başa yazılır.
    const annotations = this.list(fingerprint).filter((r) => r.status === "confirmed").sort((a, b) => a.rva - b.rva || rank(b) - rank(a) || b.id - a.id).map((r) => ({
      rva: `0x${hex(r.rva)}`, kind: r.kind, value: r.value,
      author: r.author, status: r.status, createdAt: r.createdAt,
    }));
    return JSON.stringify({ version: 1, fingerprint, annotations }, null, 2);
  }

  importJson(fingerprint, text) {
    checkFingerprint(fingerprint);
    let data;
    try { data = JSON.parse(text); } catch { throw new Error("Geçersiz JSON dosyası."); }
    if (data?.version !== 1 || !Array.isArray(data.annotations))
      throw new Error("Desteklenmeyen açıklama dosyası sürümü veya biçimi.");
    // Dosyadaki yazar ve durum alanlarına güvenilmez: aynı adres+tür için dosyadaki ilk geçerli kayıt alınır.
    const chosen = new Map();
    let skipped = 0;
    for (const item of data.annotations) {
      try {
        if (typeof item?.rva !== "string" || !/^0x[0-9a-f]+$/i.test(item.rva)) throw new Error("Geçersiz adres.");
        // Onaysız öneri onaylı ada dönüşmesin; bu alan yalnızca eleyebilir, öncelik kazandıramaz.
        if (item.status === "proposed") throw new Error("Geçersiz kayıt.");
        const entry = clean({
          fingerprint, rva: Number(item.rva),
          kind: item.kind, value: item.value, author: "import",
        });
        const key = `${entry.rva}:${entry.kind}`;
        if (chosen.has(key)) skipped++;
        else chosen.set(key, entry);
      } catch {
        skipped++;
      }
    }
    return this.#tx(() => {
      let imported = 0;
      for (const entry of chosen.values()) {
        const userOwned = this.#at(fingerprint, entry.rva).some((r) => r.kind === entry.kind && r.author === "user");
        if (!userOwned && this.#put(entry).written) imported++;
        else skipped++;
      }
      return { imported, skipped };
    });
  }

  exportGhidraScript(fingerprint) {
    const literal = (s) => "u" + JSON.stringify(s)
      .replace(/[\u0080-\uffff]/g, (c) => `\\u${hex(c.charCodeAt(0)).padStart(4, "0")}`);
    const chosen = new Map();
    for (const r of this.list(fingerprint)) {
      if (r.status !== "confirmed") continue;
      const key = `${r.rva}:${r.kind}`;
      chosen.set(key, best([chosen.get(key), r].filter(Boolean)));
    }
    const rows = [...chosen.values()].map((r) => `    (0x${hex(r.rva)}, "${r.kind}", ${literal(r.value)}),`);
    return [
      "# Onayli ad ve notlari Ghidra programina uygular (Jython / PyGhidra).",
      "import sys",
      "from ghidra.program.model.symbol import SourceType",
      "",
      "ROWS = [",
      ...rows,
      "]",
      "",
      "def fix(value):",
      "    # Python 3: vekil (surrogate) ciftlerini birlestir",
      "    if sys.version_info[0] >= 3:",
      '        return value.encode("utf-16", "surrogatepass").decode("utf-16", "surrogatepass")',
      "    return value",
      "",
      "base = currentProgram.getImageBase()",
      "for rva, kind, raw in ROWS:",
      "    try:",
      "        addr = base.add(rva)",
      "        value = fix(raw)",
      '        if kind == "name":',
      "            function = getFunctionAt(addr)",
      "            if function is not None:",
      "                function.setName(value, SourceType.USER_DEFINED)",
      "            else:",
      "                createLabel(addr, value, True)",
      "        else:",
      "            setPlateComment(addr, value)",
      "    except Exception as error:",
      '        print("Uygulanamadi: 0x%x %s" % (rva, repr(error)))',
      "",
    ].join("\n");
  }
}

export function displayName({ rva, indexName = "", nameSource = "", annotation = null }) {
  const result = (name, origin, proposed = false) => ({ name, origin, proposed });
  const confirmed = annotation?.status === "confirmed";
  if (confirmed && annotation.author !== "import") return result(annotation.name, "user");
  if (SYMBOL_SOURCES.has(nameSource) && indexName && !indexName.startsWith("sub_")) return result(indexName, "symbol");
  if (confirmed) return result(annotation.name, "import");
  if (annotation) return result(annotation.name, "agent", true);
  return result(indexName || `sub_${hex(rva)}`, "auto");
}
