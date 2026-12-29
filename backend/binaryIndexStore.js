// Decompile Studio — index.db: hedefe özel, silinince yeniden üretilen binary indeksi.
// SQLite WAL + dış içerikli FTS5 trigram (detail=none). Decompile sonuçları ayrı cache.db dosyasındadır.

import { locale } from "../ui/lib/i18n.js";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WORKSPACE_DIR } from "../config/defaults.js";
import { DecompileCache } from "./decompileCache.js";
import { isCorruptError, isIntact, removeDb, wasClosedUncleanly } from "./sqliteFiles.js";

export const DEFAULT_INDEX_DIR = path.join(WORKSPACE_DIR, "index");
// native/rea-core/src/index.rs aynı sürümü bekler; ikisi birlikte değişir.
const SCHEMA_VERSION = 7;
/** Modülün `functions.rva` sütunundaki adresin anlamı. */
export const ADDR_KINDS = Object.freeze(["rva", "il_token", "dex_method", "hbc_fn", "js_offset", "snapshot"]);

const FTS_FULL_LIMIT = 50_000;
const LIKE_CAP = 10_000;
const FUNCTION_FILTERS = {
  all: "",
  named: "substr(f.name,1,4) <> 'sub_'",
  unnamed: "substr(f.name,1,4) = 'sub_'",
  external: "f.is_external = 1",
  internal: "f.is_external = 0",
};

const now = () => new Date().toISOString();
function isInsideDir(file, dir) {
  if (!file || !dir || file === ":memory:") return false;
  const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(dir), norm(file));
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}
const num = (v, d = 0) => (v != null && Number.isFinite(Number(v)) ? Number(v) : d);
const text = (v, d = "") => (v == null ? d : String(v));
const flag = (v) => (v ? 1 : 0);
const hex = (v) => `0x${(Number(v) >>> 0).toString(16)}`;
const cleanQuery = (q) => String(q ?? "").replaceAll("\0", "").trim();
const likePattern = (q) => `%${q.replace(/[\\%_]/g, "\\$&")}%`;
const clampPage = (offset, limit, fallback = 150) => ({
  offset: Math.max(0, Math.trunc(num(offset, 0))),
  limit: Math.min(1000, Math.max(1, Math.trunc(num(limit, fallback)))),
});

function parseJson(value, fallback) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * `detail=none` FTS5 modunda >3 karakter phrase sorguları desteklenmediği için
 * sorguyu tekil 3 karakterlik trigram token'larının AND birleşimine çevirir.
 */
function trigramMatch(query) {
  const chars = Array.from(query);
  const grams = new Set();
  for (let i = 0; i + 3 <= chars.length && grams.size < 64; i++) {
    grams.add(`"${chars.slice(i, i + 3).join("").replaceAll('"', '""')}"`);
  }
  return [...grams].join(" AND ");
}

function toExplorerItem(row) {
  const isExternal = row.is_external === 1;
  const rvaHex = hex(row.rva);
  return {
    id: row.id,
    rva: row.rva,
    rvaHex,
    endRva: row.end_rva,
    size: row.size,
    name: row.name,
    nameSource: row.name_source,
    ...(row.lib_match && { lib: parseJson(row.lib_match, null) }),
    ...(row.body_hash && { bodyHash: row.body_hash }),
    isExternal,
    displayLabel: isExternal
      ? `[Harici DLL] ${row.name} (EXTERNAL:${row.name.replace("::", "!")})`
      : `${row.name} (${rvaHex})`,
  };
}

export class BinaryIndexStore {
  #db;
  #statements = new Map();
  #hasFunctionsFts = false;
  #hasStringsFts = false;

  #dir = null;
  #cache = null;
  #cacheOptions;
  #readOnly = false;
  #allowCorruptReset = false;

  /**
   * `dbPath` (veya düz metin) tek sabit dosya açar. Verilmezse her hedef `dir` altında kendi dosyasını
   * alır ve kullanmadan önce `openTarget` çağrılmalıdır.
   */
  constructor(options = {}) {
    const { dbPath, dir = DEFAULT_INDEX_DIR, cachePath, cacheMaxBytes, readOnly = false, allowCorruptReset } =
      typeof options === "string" ? { dbPath: options } : options;
    this.#readOnly = Boolean(readOnly);
    this.#allowCorruptReset = Boolean(
      !this.#readOnly && (allowCorruptReset ?? (!dbPath || isInsideDir(dbPath, DEFAULT_INDEX_DIR))),
    );
    const base = dbPath ? path.dirname(dbPath) : path.dirname(dir);
    this.#cacheOptions = {
      dbPath: cachePath ?? (dbPath === ":memory:" ? ":memory:" : path.join(base, "cache.db")),
      maxBytes: cacheMaxBytes,
      legacyPath: dbPath ? null : path.join(base, "binary-index.db"),
    };
    this.dbPath = null;
    if (dbPath) this.#openFile(dbPath);
    else this.#dir = dir;
  }

  /**
   * Hedefin dosyasını açar. Temiz kapanmamış veya hata vermiş dosya önce denetlenir; hasarlıysa silinir,
   * çünkü indeks ikili dosyadan yeniden kurulur. `check` büyük dosyayı ana iş parçacığı dışında denetler.
   */
  async openTarget(key, { check = async (file) => isIntact(file) } = {}) {
    if (!this.#dir) return;
    const file = path.join(this.#dir, `${key}.db`);
    const marker = `${file}.check`;
    if (this.dbPath === file && !fs.existsSync(marker)) return;
    this.#closeIndex();
    if (fs.existsSync(marker) || wasClosedUncleanly(file)) {
      if (!(await check(file))) removeDb(file);
      fs.rmSync(marker, { force: true });
    }
    this.#openFile(file);
  }

  /** Kullanıcının onayladığı adlar sonuçlarda görünür; ajan önerileri kanıt sayılmasın diye burada yer almaz. */
  annotations = null;

  #confirmedNames(moduleId, rvas) {
    const fingerprint = this.annotations && rvas.length ? this.getModuleById(moduleId)?.quickFingerprint : null;
    if (!fingerprint) return null;
    const names = this.annotations.names(fingerprint, rvas);
    return names.size ? names : null;
  }

  /** `rows` içindeki adların yerine onaylı adları koyar. */
  #applyNames(moduleId, rows, rvaKey, nameKey = "name") {
    const names = this.#confirmedNames(moduleId, rows.map((r) => r[rvaKey]));
    if (names) {
      for (const row of rows) {
        const a = names.get(row[rvaKey]);
        // İçe aktarılan ad gerçek sembolün önüne geçmez.
        if (a?.status === "confirmed" && (a.author !== "import" || !row[nameKey] || row[nameKey].startsWith("sub_"))) row[nameKey] = a.name;
      }
    }
    return rows;
  }

  /** Bozulma hatasından sonra dosya bir sonraki açılışta denetlenir. */
  noteError(err) {
    if (this.#dir && this.dbPath && isCorruptError(err)) fs.writeFileSync(`${this.dbPath}.check`, "");
  }

  #openFile(file) {
    this.dbPath = file;
    if (!this.#readOnly && file !== ":memory:") fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      this.#connect();
    } catch (err) {
      if (!this.#allowCorruptReset || !isCorruptError(err) || file === ":memory:") throw err;
      this.#closeIndex();
      removeDb(file);
      this.dbPath = file;
      this.#connect();
    }
  }

  #connect() {
    if (this.#readOnly) {
      this.#db = new DatabaseSync(this.dbPath, { readOnly: true });
      this.#db.exec("PRAGMA busy_timeout = 5000;");
      const fts = new Set(
        this.#db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('functions_fts', 'strings_fts')").all().map((r) => r.name),
      );
      this.#hasFunctionsFts = fts.has("functions_fts");
      this.#hasStringsFts = fts.has("strings_fts");
      return;
    }
    this.#db = new DatabaseSync(this.dbPath);
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      PRAGMA cache_size = -32000;
      PRAGMA foreign_keys = ON;
    `);
    this._migrate();
  }

  #closeIndex() {
    this.#statements.clear();
    try {
      this.#db?.close();
    } catch {
      // zaten kapalı
    }
    this.#db = null;
    this.dbPath = null;
  }

  get cache() {
    if (!this.#cache) {
      const { dbPath, maxBytes, legacyPath } = this.#cacheOptions;
      const importLegacy = legacyPath && !fs.existsSync(dbPath) && fs.existsSync(legacyPath);
      this.#cache = new DecompileCache({ dbPath, maxBytes });
      if (importLegacy) {
        try {
          this.#cache.importFrom(legacyPath);
        } catch (err) {
          if (!isCorruptError(err)) throw err;
        }
      }
    }
    return this.#cache;
  }

  _migrate() {
    const { user_version: version } = this.#db.prepare("PRAGMA user_version").get();
    if (version < 1) {
      this.#tx(() => {
        this.#db.exec(`
          CREATE TABLE IF NOT EXISTS modules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            path TEXT NOT NULL UNIQUE,
            display_name TEXT NOT NULL,
            format TEXT NOT NULL DEFAULT 'pe',
            arch TEXT,
            is64 INTEGER DEFAULT 1,
            image_base TEXT,
            file_size INTEGER DEFAULT 0,
            mtime_ms REAL DEFAULT 0,
            quick_fingerprint TEXT,
            content_sha256 TEXT,
            packed_likely INTEGER DEFAULT 0,
            stage_l0 INTEGER DEFAULT 0,
            stage_l1 INTEGER DEFAULT 0,
            stage_l2 INTEGER DEFAULT 0,
            function_count INTEGER DEFAULT 0,
            named_count INTEGER DEFAULT 0,
            external_count INTEGER DEFAULT 0,
            link_count INTEGER DEFAULT 0,
            string_count INTEGER DEFAULT 0,
            pdata_coverage REAL DEFAULT 0,
            limitations_json TEXT NOT NULL DEFAULT '[]',
            updated_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS functions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            rva INTEGER NOT NULL,
            end_rva INTEGER DEFAULT 0,
            size INTEGER DEFAULT 0,
            name TEXT NOT NULL,
            name_source TEXT NOT NULL DEFAULT 'pdata',
            is_external INTEGER NOT NULL DEFAULT 0,
            sort_rank INTEGER NOT NULL DEFAULT 2,
            lib_match TEXT
          );
          CREATE INDEX IF NOT EXISTS idx_fn_mod_rank ON functions (module_id, sort_rank, rva);
          CREATE INDEX IF NOT EXISTS idx_fn_mod_rva ON functions (module_id, rva);

          CREATE TABLE IF NOT EXISTS edges (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            src_rva INTEGER NOT NULL,
            dst_rva INTEGER NOT NULL,
            kind TEXT NOT NULL,
            confidence REAL NOT NULL DEFAULT 1.0,
            site_rva INTEGER DEFAULT 0
          );
          CREATE INDEX IF NOT EXISTS idx_edge_src ON edges (module_id, src_rva, kind);
          CREATE INDEX IF NOT EXISTS idx_edge_dst ON edges (module_id, dst_rva, kind);

          CREATE TABLE IF NOT EXISTS links (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            direction TEXT NOT NULL,
            target_module TEXT,
            symbol_name TEXT NOT NULL,
            ordinal INTEGER,
            rva INTEGER DEFAULT 0,
            kind TEXT NOT NULL DEFAULT 'import',
            confidence REAL NOT NULL DEFAULT 1.0
          );
          CREATE INDEX IF NOT EXISTS idx_links_mod_dir ON links (module_id, direction, symbol_name);

          CREATE TABLE IF NOT EXISTS strings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            file_offset INTEGER DEFAULT 0,
            rva INTEGER DEFAULT 0,
            encoding TEXT DEFAULT 'ascii',
            value TEXT NOT NULL
          );
          CREATE INDEX IF NOT EXISTS idx_strings_mod ON strings (module_id, id);

          CREATE TABLE IF NOT EXISTS stage_progress (
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            stage TEXT NOT NULL,
            status TEXT NOT NULL,
            progress REAL DEFAULT 0,
            detail TEXT DEFAULT '',
            updated_at TEXT NOT NULL,
            PRIMARY KEY(module_id, stage)
          );
        `);
        this.#db.exec("PRAGMA user_version = 1");
      });
    }
    if (version < 2) {
      // Eski satırlarda fragment, IAT adresi ve gerçek L2 oranı yok; indeks dosyadan yeniden kurulur.
      this.#tx(() => {
        this.#db.exec(`
          ALTER TABLE modules ADD COLUMN l2_code_ratio REAL DEFAULT 0;
          ALTER TABLE modules ADD COLUMN l2_string_ratio REAL DEFAULT 0;
          ALTER TABLE functions ADD COLUMN body_hash TEXT;
          ALTER TABLE links ADD COLUMN iat_rva INTEGER DEFAULT 0;
          CREATE TABLE fragments (
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            begin_rva INTEGER NOT NULL,
            end_rva INTEGER NOT NULL,
            parent_rva INTEGER NOT NULL,
            PRIMARY KEY (module_id, begin_rva)
          ) WITHOUT ROWID;
          CREATE TABLE scan_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            stage TEXT NOT NULL,
            chunk INTEGER NOT NULL DEFAULT 0,
            status TEXT NOT NULL,
            capped_flags TEXT NOT NULL DEFAULT ''
          );
          -- edges'in hedefe göre sıralı kopyası. Aynı işi gören indeks milyonlarca kenarda rastgele
          -- sayfalara yazıp L2'yi yaklaşık 100 saniye uzatıyordu.
          CREATE TABLE edges_in (
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            dst_rva INTEGER NOT NULL,
            kind TEXT NOT NULL,
            src_rva INTEGER NOT NULL,
            site_rva INTEGER NOT NULL DEFAULT 0,
            confidence REAL NOT NULL DEFAULT 1.0,
            PRIMARY KEY (module_id, dst_rva, kind, src_rva, site_rva)
          ) WITHOUT ROWID;
          DROP INDEX IF EXISTS idx_edge_dst;
          CREATE INDEX idx_scan_runs_mod ON scan_runs (module_id, stage, chunk);
          UPDATE modules SET stage_l1 = 0, stage_l2 = 0;
          PRAGMA user_version = 2;
        `);
      });
    }
    if (version < 3) {
      // Eski FTS tabloları her metnin ikinci kopyasını tutuyordu. İndeks dosyadan yeniden kurulur.
      const hadCache = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'decompile_cache'").get();
      if (hadCache) this.cache.importFrom(this.dbPath);
      this.#tx(() => {
        this.#db.exec(`
          DROP TABLE IF EXISTS decompile_cache;
          DROP TABLE IF EXISTS strings_fts;
          DROP TABLE IF EXISTS functions_fts;
          ALTER TABLE scan_runs ADD COLUMN data BLOB;
          UPDATE modules SET stage_l1 = 0, stage_l2 = 0;
        `);
        this.#createFts("strings", "value");
        this.#createFts("functions", "name");
        this.#db.exec("PRAGMA user_version = 3");
      });
    }
    if (version < 4) {
      // L1 korunur; L2, kütüphane etiketleri için arka planda bir kez yeniden taranır.
      this.#tx(() => {
        this.#db.exec(`
          ALTER TABLE modules ADD COLUMN addr_kind TEXT NOT NULL DEFAULT 'rva';
          CREATE TABLE xedges (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            src_module INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            src_addr INTEGER NOT NULL,
            dst_module INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            dst_addr INTEGER NOT NULL,
            kind TEXT NOT NULL,
            confidence REAL NOT NULL DEFAULT 1.0,
            evidence_json TEXT NOT NULL DEFAULT '{}'
          );
          CREATE INDEX IF NOT EXISTS idx_strings_rva ON strings (module_id, rva);
          UPDATE modules SET stage_l2 = 0;
          CREATE INDEX idx_xedge_src ON xedges (src_module, src_addr);
          CREATE INDEX idx_xedge_dst ON xedges (dst_module, dst_addr);
          PRAGMA user_version = 4;
        `);
      });
    }
    if (version < 7) {
      // edges anahtarına göre dizilir; ayrı id ve idx_edge_src aynı bilgiyi ikinci kez tutuyordu.
      // L1 korunur; scan_runs temizlenerek L2'nin eski işaret noktasından devam edip satır atlaması önlenir.
      this.#tx(() => {
        this.#db.exec(`
          DROP TABLE edges;
          CREATE TABLE edges (
            module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
            src_rva INTEGER NOT NULL,
            dst_rva INTEGER NOT NULL,
            kind TEXT NOT NULL,
            confidence REAL NOT NULL DEFAULT 1.0,
            site_rva INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (module_id, src_rva, kind, dst_rva, site_rva)
          ) WITHOUT ROWID;
          CREATE INDEX IF NOT EXISTS idx_fn_name ON functions (module_id, name COLLATE NOCASE);
          DELETE FROM scan_runs;
          UPDATE modules SET stage_l2 = 0;
          PRAGMA user_version = ${SCHEMA_VERSION};
        `);
      });
    }
    const exists = this.#db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?");
    this.#hasFunctionsFts = Boolean(exists.get("functions_fts"));
    this.#hasStringsFts = Boolean(exists.get("strings_fts"));
  }

  #createFts(table, column) {
    for (const options of ["tokenize='trigram', detail=none", "tokenize='trigram'"]) {
      try {
        this.#db.exec(
          `CREATE VIRTUAL TABLE ${table}_fts USING fts5(${column}, content='${table}', content_rowid='id', ${options})`,
        );
        return;
      } catch {
        // Fallback to standard trigram or LIKE if FTS5 unavailable.
      }
    }
  }

  /** Dış içerikli FTS'te yalnızca gerçekten indekslenmiş satır silinebilir, aksi halde indeks bozulur. */
  #clearFts(table, column, moduleId) {
    this.#stmt(
      `INSERT INTO ${table}_fts (${table}_fts, rowid, ${column}) SELECT 'delete', id, ${column} FROM ${table}
       WHERE module_id = ? AND id IN (SELECT id FROM ${table}_fts_docsize)`,
    ).run(moduleId);
  }

  #stmt(sql) {
    let statement = this.#statements.get(sql);
    if (!statement) {
      statement = this.#db.prepare(sql);
      this.#statements.set(sql, statement);
    }
    return statement;
  }

  #tx(work) {
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.#db.exec("COMMIT");
      return result;
    } catch (err) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw err;
    }
  }

  #batch(rows, batchSize, insert) {
    const step = Math.max(1, Math.trunc(batchSize) || 50_000);
    for (let i = 0; i < rows.length; i += step) {
      const end = Math.min(rows.length, i + step);
      this.#tx(() => {
        for (let j = i; j < end; j++) insert(rows[j]);
      });
    }
  }

  #mapModule(row) {
    if (!row) return null;
    const out = {};
    for (const [k, v] of Object.entries(row)) {
      if (k === "limitations_json") continue;
      out[k.replace(/_(\w)/g, (_, c) => c.toUpperCase())] = v;
    }
    out.limitations = parseJson(row.limitations_json, []);
    return out;
  }

  getModuleByPath(filePath) {
    return this.#mapModule(this.#stmt("SELECT * FROM modules WHERE path = ?").get(text(filePath)));
  }

  getModuleById(moduleId) {
    return this.#mapModule(this.#stmt("SELECT * FROM modules WHERE id = ?").get(moduleId));
  }

  upsertModule(meta) {
    const addrKind = meta.addrKind ?? "rva";
    if (!ADDR_KINDS.includes(addrKind)) throw new Error(`geçersiz adres türü: ${addrKind}`);
    const fp = text(meta.quickFingerprint);
    const old = this.getModuleByPath(meta.path);
    if (old && fp && old.quickFingerprint === fp && old.stageL1 === 1) {
      return { ...old, reused: true };
    }
    this.#tx(() => {
      this.#stmt(
        `INSERT INTO modules (
           path, display_name, format, arch, is64, image_base, file_size, mtime_ms,
           quick_fingerprint, packed_likely, stage_l0, pdata_coverage, limitations_json, updated_at, addr_kind
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(path) DO UPDATE SET
           display_name=excluded.display_name, format=excluded.format, arch=excluded.arch,
           is64=excluded.is64, image_base=excluded.image_base, file_size=excluded.file_size,
           mtime_ms=excluded.mtime_ms, quick_fingerprint=excluded.quick_fingerprint,
           packed_likely=excluded.packed_likely, stage_l0=excluded.stage_l0,
           pdata_coverage=excluded.pdata_coverage, limitations_json=excluded.limitations_json,
           updated_at=excluded.updated_at, addr_kind=excluded.addr_kind, stage_l1=0, stage_l2=0,
           l2_code_ratio=0, l2_string_ratio=0,
           function_count=0, named_count=0, external_count=0`,
      ).run(
        text(meta.path),
        text(meta.displayName || path.basename(text(meta.path))),
        text(meta.format || "pe"),
        text(meta.arch),
        flag(meta.is64 ?? true),
        text(meta.imageBase),
        num(meta.fileSize),
        num(meta.mtimeMs),
        fp,
        flag(meta.packedLikely),
        flag(meta.stageL0 ?? true),
        num(meta.pdataCoverage),
        JSON.stringify(Array.isArray(meta.limitations) ? meta.limitations : []),
        now(),
        addrKind,
      );
    });
    const mod = this.getModuleByPath(meta.path);
    this.setStageProgress(mod.id, "L0", "done", 1, `${mod.arch || "pe"} başlık okundu`);
    return { ...mod, reused: false };
  }

  setStageProgress(moduleId, stage, status, progress = 0, detail = "") {
    this.#stmt(
      `INSERT INTO stage_progress (module_id, stage, status, progress, detail, updated_at)
       VALUES (?,?,?,?,?,?)
       ON CONFLICT(module_id, stage) DO UPDATE SET
         status=excluded.status, progress=excluded.progress,
         detail=excluded.detail, updated_at=excluded.updated_at`,
    ).run(moduleId, text(stage), text(status), num(progress), text(detail), now());
  }

  replaceFunctionsBatch(moduleId, funcs, { batchSize = 50_000 } = {}) {
    this.#tx(() => {
      this.#stmt("UPDATE modules SET stage_l1 = 0 WHERE id = ?").run(moduleId);
      if (this.#hasFunctionsFts) this.#clearFts("functions", "name", moduleId);
      this.#stmt("DELETE FROM functions WHERE module_id = ?").run(moduleId);
    });

    const fullFts = funcs.length <= FTS_FULL_LIMIT;
    const insFn = this.#stmt(
      "INSERT INTO functions (module_id, rva, end_rva, size, name, name_source, is_external, sort_rank, lib_match) VALUES (?,?,?,?,?,?,?,?,?)",
    );
    const insFts = this.#hasFunctionsFts
      ? this.#stmt("INSERT INTO functions_fts (rowid, name) VALUES (?,?)")
      : null;

    let namedCount = 0;
    let externalCount = 0;

    this.#batch(funcs, batchSize, (f) => {
      const name = text(f.name);
      const isExt = flag(f.isExternal ?? f.external);
      if (isExt) externalCount++;
      const isNamed = name.length > 0 && !name.startsWith("sub_");
      if (isNamed) namedCount++;
      const nameSource = text(f.nameSource || (isExt ? "import" : "pdata"));
      const sortRank = isExt ? 3 : nameSource === "export" || nameSource === "entry" ? 0 : isNamed ? 1 : 2;
      const rvaVal = typeof f.rva === "string" ? Number.parseInt(f.rva.replace(/^0x/i, ""), 16) || 0 : num(f.rva);
      const endVal = typeof f.endRva === "string" ? Number.parseInt(f.endRva.replace(/^0x/i, ""), 16) || 0 : num(f.endRva);
      const { lastInsertRowid } = insFn.run(
        moduleId,
        rvaVal,
        endVal,
        num(f.size),
        name,
        nameSource,
        isExt,
        sortRank,
        f.libMatch ? text(f.libMatch) : null,
      );
      if (insFts && (fullFts || isNamed)) {
        insFts.run(lastInsertRowid, name);
      }
    });

    this.#tx(() => {
      this.#stmt(
        "UPDATE modules SET function_count=?, named_count=?, external_count=?, stage_l1=1, updated_at=? WHERE id=?",
      ).run(funcs.length, namedCount, externalCount, now(), moduleId);
      this.setStageProgress(moduleId, "L1", "done", 1, `${funcs.length} fonksiyon`);
    });
  }

  replaceLinksBatch(moduleId, links, { batchSize = 50_000 } = {}) {
    this.#tx(() => this.#stmt("DELETE FROM links WHERE module_id = ?").run(moduleId));
    const ins = this.#stmt(
      "INSERT INTO links (module_id, direction, target_module, symbol_name, ordinal, rva, iat_rva, kind, confidence) VALUES (?,?,?,?,?,?,?,?,?)",
    );
    this.#batch(links, batchSize, (l) => {
      ins.run(
        moduleId,
        text(l.direction || "import"),
        l.targetModule ? text(l.targetModule) : null,
        text(l.symbolName || l.name),
        l.ordinal != null ? num(l.ordinal) : null,
        num(l.rva),
        num(l.iatRva),
        text(l.kind || "import"),
        num(l.confidence, 1.0),
      );
    });
    this.#stmt("UPDATE modules SET link_count=?, updated_at=? WHERE id=?").run(links.length, now(), moduleId);
  }

  replaceStringsBatch(moduleId, strings, { batchSize = 50_000 } = {}) {
    this.#tx(() => {
      if (this.#hasStringsFts) this.#clearFts("strings", "value", moduleId);
      this.#stmt("DELETE FROM strings WHERE module_id = ?").run(moduleId);
    });
    const ins = this.#stmt(
      "INSERT INTO strings (module_id, file_offset, rva, encoding, value) VALUES (?,?,?,?,?)",
    );
    const insFts = this.#hasStringsFts
      ? this.#stmt("INSERT INTO strings_fts (rowid, value) VALUES (?,?)")
      : null;

    this.#batch(strings, batchSize, (s) => {
      const value = typeof s === "string" ? s : text(s.value);
      const { lastInsertRowid } = ins.run(
        moduleId,
        typeof s === "object" ? num(s.fileOffset ?? s.offset) : 0,
        typeof s === "object" ? num(s.rva) : 0,
        typeof s === "object" ? text(s.encoding || "ascii") : "ascii",
        value,
      );
      if (insFts && value.length >= 3) {
        insFts.run(lastInsertRowid, value);
      }
    });
    this.#stmt("UPDATE modules SET string_count=?, updated_at=? WHERE id=?").run(strings.length, now(), moduleId);
  }

  replaceEdgesBatch(moduleId, edges, { batchSize = 50_000 } = {}) {
    this.#tx(() => {
      this.#stmt("DELETE FROM edges WHERE module_id = ?").run(moduleId);
      this.#stmt("DELETE FROM edges_in WHERE module_id = ?").run(moduleId);
    });
    const ins = this.#stmt(
      "INSERT OR IGNORE INTO edges (module_id, src_rva, dst_rva, kind, confidence, site_rva) VALUES (?,?,?,?,?,?)",
    );
    this.#batch(edges, batchSize, (e) => {
      ins.run(
        moduleId,
        num(e.srcRva ?? e.fromRva),
        num(e.dstRva ?? e.toRva),
        text(e.kind || "call_direct"),
        num(e.confidence, 1.0),
        num(e.siteRva),
      );
    });
    this.#tx(() =>
      this.#stmt(
        `INSERT OR IGNORE INTO edges_in (module_id, dst_rva, kind, src_rva, site_rva, confidence)
         SELECT module_id, dst_rva, kind, src_rva, site_rva, confidence FROM edges WHERE module_id = ?`,
      ).run(moduleId),
    );
  }

  queryExplorerItems({ moduleId, query = "", offset = 0, limit = 150, filter = "all" } = {}) {
    // Kullanıcının verdiği adla eşleşenler indekste eski adıyla durur; listenin başına eklenir.
    const renamed = this.#renamedMatches(moduleId, query);
    if (renamed.length) {
      const start = Math.max(0, num(offset));
      const head = renamed.slice(start, start + limit);
      const rest = this.#queryItems({ moduleId, query, filter, offset: Math.max(0, start - renamed.length), limit: Math.max(1, limit - head.length) });
      const items = [...head, ...(head.length < limit ? rest.items : [])];
      const total = rest.total + renamed.length;
      return { ...rest, items, total, offset: start, limit, hasMore: start + items.length < total };
    }
    return this.#queryItems({ moduleId, query, offset, limit, filter });
  }

  #renamedMatches(moduleId, query) {
    const q = cleanQuery(query);
    const fingerprint = q && this.annotations ? this.getModuleById(moduleId)?.quickFingerprint : null;
    if (!fingerprint) return [];
    const hits = this.annotations.search(fingerprint, q, 50).filter((a) => a.kind === "name" && a.status === "confirmed");
    return hits.flatMap((a) => {
      const row = this.#stmt("SELECT * FROM functions WHERE module_id = ? AND rva = ? LIMIT 1").get(moduleId, a.rva);
      return row && !row.name.toLowerCase().includes(q.toLowerCase()) ? this.#applyNames(moduleId, [row], "rva").map(toExplorerItem) : [];
    });
  }

  #queryItems({ moduleId, query, offset, limit, filter }) {
    const page = clampPage(offset, limit, 150);
    const q = cleanQuery(query);
    const mod = this.getModuleById(moduleId);
    const filterSql = FUNCTION_FILTERS[filter] || "";
    const base = `FROM functions f WHERE f.module_id = ?${filterSql ? ` AND (${filterSql})` : ""}`;
    const order = "ORDER BY f.sort_rank ASC, f.rva ASC";

    const run = (where = "", args = [], cap = 0, knownTotal = null) => {
      const sql = `${base} ${where}`;
      const total =
        knownTotal != null
          ? knownTotal
          : cap
            ? this.#stmt(`SELECT COUNT(*) AS n FROM (SELECT 1 ${sql} LIMIT ?)`).get(moduleId, ...args, cap).n
            : this.#stmt(`SELECT COUNT(*) AS n ${sql}`).get(moduleId, ...args).n;
      const take = cap ? Math.max(0, Math.min(page.limit, total - page.offset)) : page.limit;
      const rows =
        take > 0
          ? this.#stmt(`SELECT f.* ${sql} ${order} LIMIT ? OFFSET ?`).all(moduleId, ...args, take, page.offset)
          : [];
      return { total, rows };
    };

    let result = null;
    if (!q) {
      const knownTotal =
        filter === "all" && mod
          ? mod.functionCount
          : filter === "named" && mod
            ? mod.namedCount
            : filter === "external" && mod
              ? mod.externalCount
              : null;
      result = run("", [], 0, knownTotal);
    } else {
      const hexMatch = /^(?:sub_|0x)?([0-9a-f]{3,16})$/i.exec(q);
      const rva = hexMatch ? Number.parseInt(hexMatch[1], 16) : NaN;
      if (Number.isSafeInteger(rva)) {
        const exactRows = this.#stmt(
          `SELECT f.* ${base} AND f.rva = ? ORDER BY f.rva ASC LIMIT ? OFFSET ?`,
        ).all(moduleId, rva, page.limit, page.offset);
        if (exactRows.length > 0) {
          result = { total: exactRows.length, rows: exactRows };
        } else {
          const rangeRows = this.#stmt(
            `SELECT f.* ${base} AND f.rva BETWEEN ? AND ? ORDER BY f.rva ASC LIMIT ? OFFSET ?`,
          ).all(moduleId, rva, rva + 0xff, page.limit, page.offset);
          if (rangeRows.length > 0) result = { total: rangeRows.length, rows: rangeRows };
        }
      }
      const likeClause = "LOWER(f.name) LIKE LOWER(?) ESCAPE '\\'";
      let ftsExecuted = false;
      if (!result?.total && q.length >= 3 && this.#hasFunctionsFts) {
        const matchExpr = trigramMatch(q);
        if (matchExpr) {
          try {
            const ftsSql = `FROM functions_fts ft JOIN functions f ON f.id = ft.rowid WHERE ft.functions_fts MATCH ? AND f.module_id = ?${filterSql ? ` AND (${filterSql})` : ""} AND ${likeClause}`;
            const total = this.#stmt(`SELECT COUNT(*) AS n FROM (SELECT 1 ${ftsSql} LIMIT ?)`).get(
              matchExpr,
              moduleId,
              likePattern(q),
              LIKE_CAP,
            ).n;
            ftsExecuted = true;
            const rows =
              total > 0
                ? this.#stmt(`SELECT f.* ${ftsSql} ${order} LIMIT ? OFFSET ?`).all(
                    matchExpr,
                    moduleId,
                    likePattern(q),
                    page.limit,
                    page.offset,
                  )
                : [];
            result = { total, rows };
          } catch {
            result = null;
          }
        }
      }
      if (!result && (!ftsExecuted || q.toLowerCase().startsWith("sub_"))) {
        result = run(`AND ${likeClause}`, [likePattern(q)], LIKE_CAP);
      }
      if (!result) result = { total: 0, rows: [] };
    }

    return {
      items: this.#applyNames(moduleId, result.rows, "rva").map(toExplorerItem),
      total: result.total,
      offset: page.offset,
      limit: page.limit,
      hasMore: page.offset + result.rows.length < result.total,
      coverage: this.getModuleCoverage(moduleId),
      limitations: mod?.limitations ?? [],
    };
  }

  searchStrings({ moduleId, query = "", offset = 0, limit = 100 } = {}) {
    const page = clampPage(offset, limit, 100);
    const q = cleanQuery(query);
    const run = (where, args, cap = 0) => {
      const sql = `FROM strings s WHERE s.module_id = ? ${where}`;
      const total = cap
        ? this.#stmt(`SELECT COUNT(*) AS n FROM (SELECT 1 ${sql} LIMIT ?)`).get(moduleId, ...args, cap).n
        : this.#stmt(`SELECT COUNT(*) AS n ${sql}`).get(moduleId, ...args).n;
      const take = cap ? Math.max(0, Math.min(page.limit, total - page.offset)) : page.limit;
      const items =
        take > 0
          ? this.#stmt(`SELECT s.* ${sql} ORDER BY s.id ASC LIMIT ? OFFSET ?`).all(
              moduleId,
              ...args,
              take,
              page.offset,
            )
          : [];
      return { total, items };
    };

    const likeClause = "AND LOWER(s.value) LIKE LOWER(?) ESCAPE '\\'";
    let result = null;
    // Biten indekste FTS'nin "yok" yanıtı kesindir; yazım sürerken metinler FTS'den önce gelir.
    const complete = this.getModuleById(moduleId)?.stageL2 === 1;
    if (q.length >= 3 && this.#hasStringsFts) {
      const matchExpr = trigramMatch(q);
      if (matchExpr) {
        try {
          const ftsSql = `FROM strings_fts ft JOIN strings s ON s.id = ft.rowid WHERE ft.strings_fts MATCH ? AND s.module_id = ? ${likeClause}`;
          const total = this.#stmt(`SELECT COUNT(*) AS n FROM (SELECT 1 ${ftsSql} LIMIT ?)`).get(
            matchExpr,
            moduleId,
            likePattern(q),
            LIKE_CAP,
          ).n;
          if (total > 0) {
            const items = this.#stmt(`SELECT s.* ${ftsSql} ORDER BY s.id ASC LIMIT ? OFFSET ?`).all(
              matchExpr,
              moduleId,
              likePattern(q),
              page.limit,
              page.offset,
            );
            result = { total, items };
          } else if (complete) result = { total, items: [] };
        } catch {
          result = null;
        }
      }
    }
    if (!result) {
      result = q ? run(likeClause, [likePattern(q)], LIKE_CAP) : run("", [], 0);
    }
    return {
      items: result.items,
      total: result.total,
      offset: page.offset,
      limit: page.limit,
      hasMore: page.offset + result.items.length < result.total,
    };
  }

  /** Kelimelerin hepsini birden içeren metinler (sıra önemsiz). */
  searchStringsAll({ moduleId, words, limit = 40 }) {
    const list = words.map(cleanQuery).filter((w) => w.length >= 3);
    if (!list.length || !this.#hasStringsFts) return [];
    return this.#db
      .prepare(
        `SELECT s.* FROM strings_fts ft JOIN strings s ON s.id = ft.rowid
          WHERE ft.strings_fts MATCH ? AND s.module_id = ? ${list.map(() => "AND LOWER(s.value) LIKE LOWER(?) ESCAPE '\\'").join(" ")} ORDER BY s.id LIMIT ?`,
      )
      .all(list.map(trigramMatch).join(" AND "), moduleId, ...list.map(likePattern), limit);
  }

  getModuleCoverage(moduleId) {
    const m = this.getModuleById(moduleId);
    if (!m) return null;
    const pctVal = m.pdataCoverage > 0 ? Math.round(m.pdataCoverage * (m.pdataCoverage <= 1 ? 100 : 1)) : 0;
    const pctPart = pctVal > 0 ? ` · %${pctVal} ${m.format === "elf" ? ".eh_frame" : ".pdata"}` : "";
    const packPart = m.packedLikely ? " (paketli)" : "";
    const stages = this.#stmt(
      "SELECT stage, status, progress, detail FROM stage_progress WHERE module_id = ? ORDER BY stage",
    ).all(moduleId);
    const l2 = stages.find((s) => s.stage === "L2");
    const has = (code) => m.limitations.some((l) => l.code === code);
    const l2Stats = {
      codeRatio: m.l2CodeRatio ?? 0,
      stringRatio: m.l2StringRatio ?? 0,
      codeCapped: has("l2_code_scan_capped"),
      stringsCapped: has("l2_strings_capped"),
      graphPartial: m.stageL2 !== 1 || (m.l2CodeRatio ?? 0) < 1,
    };
    const pct = (ratio, capped) => `%${Math.floor(ratio * 100)}${capped ? " (sınırda)" : ""}`;
    const stageLabel =
      m.stageL2 === 1
        ? `Kod ${pct(l2Stats.codeRatio, l2Stats.codeCapped)} · String ${pct(l2Stats.stringRatio, l2Stats.stringsCapped)} · Graf ${l2Stats.graphPartial ? "kısmi" : "tam"}`
        : m.stageL1 !== 1
          ? "L0 katalog"
          : l2?.status === "running"
            ? "L1 hazır · L2 sürüyor"
            : l2?.status === "failed"
              ? "L1 hazır · L2 başarısız"
              : "L1 hazır";
    return {
      moduleId,
      displayName: m.displayName,
      arch: m.arch,
      fileSize: m.fileSize,
      stageL0: m.stageL0,
      stageL1: m.stageL1,
      stageL2: m.stageL2,
      functionCount: m.functionCount,
      namedCount: m.namedCount,
      externalCount: m.externalCount,
      linkCount: m.linkCount,
      stringCount: m.stringCount,
      pdataCoverage: m.pdataCoverage,
      packedLikely: Boolean(m.packedLikely),
      limitations: m.limitations,
      stages,
      l2Stats,
      summaryText: `${stageLabel}${packPart} · ${num(m.functionCount).toLocaleString(locale())} fn${pctPart}`,
    };
  }

  setCacheMaxBytes(maxBytes) {
    this.#cacheOptions.maxBytes = maxBytes;
    this.#cache?.setMaxBytes(maxBytes);
  }

  getDecompileCache(cacheKey) {
    return this.cache.get(cacheKey);
  }

  putDecompileSuccess(entry) {
    this.cache.putSuccess(entry);
  }

  recordDecompileFailure(entry) {
    return this.cache.recordFailure(entry);
  }

  markStageL2(moduleId) {
    this.#stmt("UPDATE modules SET stage_l2 = 1, updated_at = ? WHERE id = ?").run(now(), moduleId);
  }

  hasFunctionRva(moduleId, rva) {
    if (moduleId == null || !Number.isFinite(Number(rva))) return false;
    return Boolean(
      this.#stmt("SELECT 1 AS ok FROM functions WHERE module_id = ? AND rva = ? LIMIT 1").get(
        moduleId,
        Number(rva),
      ),
    );
  }

  getFunction(moduleId, rva) {
    const row = this.#stmt("SELECT * FROM functions WHERE module_id = ? AND rva = ? LIMIT 1").get(moduleId, Number(rva));
    if (!row) return null;
    const indexName = row.name;
    this.#applyNames(moduleId, [row], "rva");
    return { ...toExplorerItem(row), indexName, bodyHash: row.body_hash };
  }

  queryAllFunctionRvas(moduleId) {
    return this.#stmt("SELECT rva FROM functions WHERE module_id = ? AND is_external = 0 ORDER BY rva").all(moduleId).map((r) => r.rva);
  }

  /** RVA → `{ lib, layer, confidence }`; yalnızca tek kütüphaneye bağlanan fonksiyonlar döner. */
  getLibMatches(moduleId, rvas) {
    const list = [...new Set(rvas.map(Number))];
    const out = new Map();
    for (let i = 0; i < list.length; i += 500) {
      const part = list.slice(i, i + 500);
      const rows = this.#db
        .prepare(`SELECT rva, lib_match FROM functions WHERE module_id = ? AND lib_match IS NOT NULL AND rva IN (${part.map(() => "?").join(",")})`)
        .all(moduleId, ...part);
      for (const row of rows) {
        const match = parseJson(row.lib_match, null);
        if (match?.lib) out.set(row.rva, match);
      }
    }
    return out;
  }

  /** Fonksiyonun kullandığı metinler; kart ve XREF çekmecesi için. */
  getFunctionStrings(moduleId, rva, limit = 20) {
    const refs = this.listEdges(moduleId, rva, { direction: "from", limit: 1000 }).filter((e) => e.kind === "string_xref");
    const rvas = [...new Set(refs.map((e) => e.dstRva))].slice(0, limit);
    if (!rvas.length) return [];
    return this.#db
      .prepare(`SELECT DISTINCT rva, value FROM strings WHERE module_id = ? AND rva IN (${rvas.map(() => "?").join(",")}) ORDER BY rva`)
      .all(moduleId, ...rvas);
  }

  /** Kodun okuduğu veya içe aktarma yuvası olan bir adres mi? */
  isKnownData(moduleId, rva) {
    return Boolean(
      this.#stmt(
        `SELECT 1 AS ok WHERE EXISTS (SELECT 1 FROM edges_in WHERE module_id = ?1 AND dst_rva = ?2)
            OR EXISTS (SELECT 1 FROM links WHERE module_id = ?1 AND iat_rva = ?2 AND iat_rva > 0)`,
      ).get(moduleId, Number(rva)),
    );
  }

  /** Tam adla fonksiyon; büyük/küçük harf yalnızca ASCII'de eşitlenir. Yoksa null. */
  findByName(moduleId, name) {
    return (
      this.#stmt("SELECT rva FROM functions WHERE module_id = ? AND name = ? COLLATE NOCASE AND is_external = 0 LIMIT 1").get(moduleId, name)?.rva ?? null
    );
  }

  /** "0x…", "sub_…", fonksiyon adı veya "dll::api" → RVA (içe aktarmalarda IAT yuvası). Sanal adresler RVA'ya çevrilir. */
  resolveRva(moduleId, token) {
    const s = String(token ?? "").trim().replace(/^EXTERNAL:([^!]+)!/i, "$1::");
    const hexM = /^(?:0x|sub_)([0-9a-f]{3,16})$/i.exec(s);
    if (hexM) {
      const value = Number.parseInt(hexM[1], 16);
      const base = Number(this.getModuleById(moduleId)?.imageBase) || 0;
      const isVa = base > 0 && value >= base && (value > 0xffffffff || !this.hasFunctionRva(moduleId, value));
      return isVa ? value - base : value;
    }
    const row = this.findByName(moduleId, s);
    if (row != null) return row;
    const fingerprint = this.annotations && s ? this.getModuleById(moduleId)?.quickFingerprint : null;
    const given = fingerprint && this.annotations.search(fingerprint, s, 20).find((a) => a.kind === "name" && a.status === "confirmed" && a.value.toLowerCase() === s.toLowerCase());
    if (given) return given.rva;
    // İçe aktarılan API adı: çağrı kenarları IAT yuvasını hedefler.
    const [symbol, dll = null] = s.split("::").reverse();
    return (
      this.#stmt(
        `SELECT iat_rva FROM links WHERE module_id = ?1 AND direction = 'import' AND iat_rva > 0
           AND symbol_name = ?2 COLLATE NOCASE AND (?3 IS NULL OR target_module = ?3 COLLATE NOCASE) LIMIT 1`,
      ).get(moduleId, symbol, dll)?.iat_rva ?? null
    );
  }

  /** Yalnızca a → b yönündeki çağrı kenarı; ters yön ve kardeş fonksiyon kanıt sayılmaz. */
  hasEdgeBetween(moduleId, a, b) {
    if (moduleId == null || !a || !b) return false;
    const resolveRva = (token) => this.resolveRva(moduleId, token);
    const rvaA = resolveRva(a);
    const rvaB = resolveRva(b);
    if (rvaA == null || rvaB == null) return false;
    return Boolean(
      this.#stmt(
        `SELECT 1 AS ok FROM edges WHERE module_id = ? AND src_rva = ? AND dst_rva = ?
           AND kind NOT IN ('indirect_unknown', 'string_xref') LIMIT 1`,
      ).get(moduleId, rvaA, rvaB),
    );
  }

  /** Adresi içeren fonksiyonun RVA'sı; soğuk parçalar (fragments) ana fonksiyona bağlanır. */
  findContainingFunctionRva(moduleId, address) {
    const rva = Number(address);
    const fragment = this.#stmt(
      "SELECT end_rva, parent_rva AS owner FROM fragments WHERE module_id = ? AND begin_rva <= ? ORDER BY begin_rva DESC LIMIT 1",
    ).get(moduleId, rva);
    if (fragment && rva < fragment.end_rva) return fragment.owner;
    const fn = this.#stmt(
      "SELECT end_rva, rva AS owner FROM functions WHERE module_id = ? AND rva <= ? AND is_external = 0 ORDER BY rva DESC LIMIT 1",
    ).get(moduleId, rva);
    return fn && (rva < fn.end_rva || rva === fn.owner) ? fn.owner : null;
  }

  /** Bir adrese gelen (to) veya fonksiyondan çıkan (from) kenarlar, adlarıyla. */
  listEdges(moduleId, rva, { direction = "to", limit = 200 } = {}) {
    const [table, key, other, order] =
      direction === "from" ? ["edges", "src_rva", "dst_rva", "e.site_rva, e.dst_rva"] : ["edges_in", "dst_rva", "src_rva", "e.kind, e.src_rva"];
    const rows = this.#stmt(
      `SELECT e.src_rva AS srcRva, e.dst_rva AS dstRva, e.kind, e.confidence, e.site_rva AS siteRva,
              COALESCE(
                (SELECT name FROM functions f WHERE f.module_id = e.module_id AND f.rva = e.${other} AND f.is_external = 0 LIMIT 1),
                (SELECT target_module || '::' || symbol_name FROM links l
                  WHERE l.module_id = e.module_id AND l.iat_rva = e.${other} AND l.iat_rva > 0 LIMIT 1)
              ) AS name
         FROM ${table} e WHERE e.module_id = ? AND e.${key} = ? ORDER BY ${order} LIMIT ?`,
    ).all(moduleId, rva, Math.min(1000, Math.max(1, num(limit, 200))));
    return this.#applyNames(moduleId, rows, direction === "from" ? "dstRva" : "srcRva");
  }

  /** Farklı çağıran fonksiyon sayısı; `listEdges` sınırına takılan merkez fonksiyonlar için. */
  countCallers(moduleId, rva) {
    return this.#stmt("SELECT COUNT(DISTINCT src_rva) AS n FROM edges_in WHERE module_id = ? AND dst_rva = ?").get(moduleId, Number(rva)).n;
  }

  /** Verilen gövde özetlerini taşıyan fonksiyonlar: sürüm değişince notları yeni adrese taşımak için. */
  rvasByBodyHash(moduleId, hashes) {
    const out = new Map();
    const list = [...new Set(hashes.filter(Boolean))];
    for (let i = 0; i < list.length; i += 500) {
      const part = list.slice(i, i + 500);
      const rows = this.#db
        .prepare(`SELECT rva, body_hash AS hash FROM functions WHERE module_id = ? AND body_hash IN (${part.map(() => "?").join(",")})`)
        .all(moduleId, ...part);
      for (const { rva, hash } of rows) out.set(hash, [...(out.get(hash) ?? []), rva]);
    }
    return out;
  }

  /**
   * Adresin sürümler arası kimliği: "<gövde özeti>[+<fonksiyon içi konum>]". Gövde bu modülde tek değilse null.
   * Kayıt yazılırken saptanır; böylece taşıma eski indeks dosyasına ihtiyaç duymaz.
   */
  bodyAnchor(moduleId, rva) {
    const fn = this.getFunction(moduleId, this.findContainingFunctionRva(moduleId, rva) ?? rva);
    if (!fn?.bodyHash || (rva !== fn.rva && rva >= fn.endRva)) return null;
    const same = this.#stmt("SELECT rva FROM functions WHERE module_id = ? AND body_hash = ? LIMIT 2").all(moduleId, fn.bodyHash);
    return same.length === 1 ? fn.bodyHash + (rva === fn.rva ? "" : `+${(rva - fn.rva).toString(16)}`) : null;
  }

  /** ELF ve .NET gövde özetleri; PE özetlerini rea-core yazar. */
  setBodyHashes(moduleId, hashes) {
    const update = this.#stmt("UPDATE functions SET body_hash = ? WHERE module_id = ? AND rva = ?");
    this.#batch(hashes, 50_000, ({ rva, hash }) => update.run(hash, moduleId, rva));
    this.ensureBodyIndex();
  }

  /** Eski sürümlerin indeks dosyalarında yoktur; yoksa her teklik sorgusu bütün tabloyu tarar. */
  ensureBodyIndex() {
    this.#db.exec("CREATE INDEX IF NOT EXISTS idx_fn_hash ON functions (module_id, body_hash)");
  }

  /** Ghidra FID/PDB adları: yalnızca adı bilinmeyen (sub_…) fonksiyonlara yazılır; kaç ad eklendiği döner. */
  applySymbolNames(moduleId, symbols) {
    const find = this.#stmt("SELECT id, name FROM functions WHERE module_id = ? AND rva = ? AND is_external = 0 AND name LIKE 'sub\\_%' ESCAPE '\\'");
    const update = this.#stmt("UPDATE functions SET name = ?, name_source = 'ghidra', sort_rank = 1 WHERE id = ?");
    const fts = this.#hasFunctionsFts && {
      indexed: this.#stmt("SELECT 1 FROM functions_fts_docsize WHERE id = ?"),
      remove: this.#stmt("INSERT INTO functions_fts (functions_fts, rowid, name) VALUES ('delete', ?, ?)"),
      add: this.#stmt("INSERT INTO functions_fts (rowid, name) VALUES (?, ?)"),
    };
    let count = 0;
    this.#batch(symbols, 50_000, ({ address, name }) => {
      if (!name || /^(?:FUN_|sub_|fcn[._]|thunk_FUN_|LAB_|entry$)/i.test(name)) return;
      const row = find.get(moduleId, this.resolveRva(moduleId, address));
      if (!row) return;
      if (fts && fts.indexed.get(row.id)) fts.remove.run(row.id, row.name);
      update.run(name, row.id);
      fts?.add?.run(row.id, name);
      count++;
    });
    if (count) this.#stmt("UPDATE modules SET named_count = named_count + ? WHERE id = ?").run(count, moduleId);
    return count;
  }

  replaceFragmentsBatch(moduleId, fragments) {
    this.#tx(() => this.#stmt("DELETE FROM fragments WHERE module_id = ?").run(moduleId));
    const ins = this.#stmt("INSERT OR REPLACE INTO fragments (module_id, begin_rva, end_rva, parent_rva) VALUES (?,?,?,?)");
    this.#batch(fragments, 50_000, (f) => ins.run(moduleId, f.beginRva, f.endRva, f.parentRva));
  }

  /** Node tarafında taranan (ELF, .NET, DEX) modülün L2 sonucunu kapatır. */
  finishL2(moduleId, { codeRatio, stringRatio, limitations = [] }) {
    this.#stmt("UPDATE modules SET stage_l2 = 1, l2_code_ratio = ?, l2_string_ratio = ?, limitations_json = ?, updated_at = ? WHERE id = ?").run(
      codeRatio, stringRatio, JSON.stringify(limitations), now(), moduleId,
    );
    this.setStageProgress(moduleId, "L2", "done", 1, "");
    this.#optimize();
  }

  /** Sorgu istatistikleri ve parçalı FTS segmentleri. Kısa adımlar: ana süreç aynı dosyaya yazarken beklemesin. */
  #optimize() {
    this.#db.exec("PRAGMA optimize");
    const changes = () => this.#db.prepare("SELECT total_changes() AS n").get().n;
    for (const [has, table] of [[this.#hasStringsFts, "strings_fts"], [this.#hasFunctionsFts, "functions_fts"]]) {
      if (!has) continue;
      const merge = this.#db.prepare(`INSERT INTO ${table}(${table}, rank) VALUES('merge', ?)`);
      let before;
      let pages = -500; // eksi değer: 'optimize' gibi bütün segmentleri tek segmente toplar
      do {
        before = changes();
        merge.run(pages);
        pages = 500;
      } while (changes() - before >= 2);
    }
  }

  /** Modüller arası kenarlar (JNI, P/Invoke). `src` modülünün eski kenarlarının yerine geçer. */
  replaceXEdgesBatch(srcModuleId, edges, { batchSize = 50_000 } = {}) {
    this.#tx(() => this.#stmt("DELETE FROM xedges WHERE src_module = ?").run(srcModuleId));
    const ins = this.#stmt(
      "INSERT INTO xedges (src_module, src_addr, dst_module, dst_addr, kind, confidence, evidence_json) VALUES (?,?,?,?,?,?,?)",
    );
    this.#batch(edges, batchSize, (e) =>
      ins.run(srcModuleId, num(e.srcAddr), e.dstModule, num(e.dstAddr), text(e.kind), num(e.confidence, 1), JSON.stringify(e.evidence ?? {})),
    );
  }

  listXEdges(moduleId, { addr = null, direction = "from", limit = 200 } = {}) {
    const [mod, at] = direction === "from" ? ["src_module", "src_addr"] : ["dst_module", "dst_addr"];
    return this.#stmt(
      `SELECT src_module AS srcModule, src_addr AS srcAddr, dst_module AS dstModule, dst_addr AS dstAddr, kind, confidence, evidence_json
         FROM xedges WHERE ${mod} = ?1 AND (?2 IS NULL OR ${at} = ?2) ORDER BY id LIMIT ?3`,
    )
      .all(moduleId, addr, Math.min(1000, Math.max(1, num(limit, 200))))
      .map(({ evidence_json, ...edge }) => ({ ...edge, evidence: parseJson(evidence_json, {}) }));
  }

  /** Kanıt kapılarının arayacağı modüller: hedefin kendisi ve kenarla bağlı olduğu modüller. */
  getLinkedModules(moduleId) {
    return this.#stmt(
      `SELECT id AS moduleId, addr_kind AS addrKind FROM modules WHERE id = ?1
         OR id IN (SELECT dst_module FROM xedges WHERE src_module = ?1)
         OR id IN (SELECT src_module FROM xedges WHERE dst_module = ?1)`,
    ).all(moduleId);
  }

  /** `a` → `b` modüller arası kenarı var mı? Adlar iki uçta kendi modülünde çözülür. */
  hasCrossEdge(moduleIds, a, b) {
    return moduleIds.some((src) => {
      const srcAddr = this.resolveRva(src, a);
      return (
        srcAddr != null &&
        this.listXEdges(src, { addr: srcAddr, limit: 1000 }).some(
          (e) => e.evidence.symbol === b || (e.dstAddr > 0 && this.resolveRva(e.dstModule, b) === e.dstAddr),
        )
      );
    });
  }

  countRows(moduleId, table) {
    if (!["edges", "fragments", "scan_runs"].includes(table)) throw new Error(`geçersiz tablo: ${table}`);
    return this.#stmt(`SELECT COUNT(*) AS n FROM ${table} WHERE module_id = ?`).get(moduleId).n;
  }

  searchLinks(moduleId, query = "", limit = 100) {
    const q = cleanQuery(query);
    const safeLimit = Math.min(500, Math.max(1, num(limit, 100)));
    if (!q) {
      return this.#stmt(
        "SELECT direction, target_module AS targetModule, symbol_name AS symbolName, ordinal, rva, kind, confidence FROM links WHERE module_id = ? LIMIT ?",
      ).all(moduleId, safeLimit);
    }
    const pat = likePattern(q);
    return this.#stmt(
      `SELECT direction, target_module AS targetModule, symbol_name AS symbolName, ordinal, rva, kind, confidence
         FROM links
        WHERE module_id = ? AND (LOWER(symbol_name) LIKE LOWER(?) ESCAPE '\\' OR LOWER(COALESCE(target_module,'')) LIKE LOWER(?) ESCAPE '\\')
        LIMIT ?`,
    ).all(moduleId, pat, pat, safeLimit);
  }

  /** Dosyanın dışarıdan kullandığı bütün işlevler; `iatRva` çağıranları bulmak içindir. */
  listImports(moduleId) {
    return this.#stmt(
      "SELECT target_module AS targetModule, symbol_name AS symbolName, iat_rva AS iatRva FROM links WHERE module_id = ? AND direction = 'import' ORDER BY id",
    ).all(moduleId);
  }

  getStringXrefCallers(moduleId, stringRvas = [], limit = 5000) {
    const rvas = [...new Set((stringRvas || []).map((v) => Number(v)).filter(Number.isFinite))].slice(0, 400);
    if (rvas.length === 0) return [];
    const safeLimit = Math.min(10_000, Math.max(1, num(limit, 5000)));
    const placeholders = rvas.map(() => "?").join(",");
    const rows = this.#db
      .prepare(
        `SELECT e.src_rva AS srcRva, e.dst_rva AS strRva,
                COALESCE(f.name, '') AS fnName,
                (SELECT COUNT(*) FROM edges e2 WHERE e2.module_id = e.module_id AND e2.src_rva = e.src_rva AND e2.kind = 'string_xref') AS fnStringRefCount
           FROM edges_in e
           LEFT JOIN functions f ON f.module_id = e.module_id AND f.rva = e.src_rva
          WHERE e.module_id = ? AND e.kind = 'string_xref' AND e.dst_rva IN (${placeholders})
          LIMIT ?`,
      )
      .all(moduleId, ...rvas, safeLimit);
    return this.#applyNames(moduleId, rows, "srcRva", "fnName");
  }

  getNeighbors2Hop(moduleId, seedRvas = [], { maxHops = 2, maxNodes = 500 } = {}) {
    const seeds = [...new Set((seedRvas || []).map((v) => Number(v)).filter(Number.isFinite))];
    if (seeds.length === 0) return [];
    const visited = new Set(seeds);
    let frontier = seeds;
    const results = [];
    const outStmt = this.#stmt(
      "SELECT dst_rva AS neighbor, kind FROM edges WHERE module_id = ? AND src_rva = ? AND kind IN ('call_direct','tail_call') ORDER BY kind, site_rva LIMIT 40",
    );
    const inStmt = this.#stmt(
      "SELECT src_rva AS neighbor, kind FROM edges_in WHERE module_id = ? AND dst_rva = ? AND kind IN ('call_direct','tail_call') LIMIT 40",
    );
    const inDegStmt = this.#stmt(
      "SELECT COUNT(*) AS n FROM edges_in WHERE module_id = ? AND dst_rva = ? AND kind IN ('call_direct','tail_call')",
    );
    const fnNameStmt = this.#stmt("SELECT name, lib_match FROM functions WHERE module_id = ? AND rva = ? LIMIT 1");

    for (let hop = 1; hop <= Math.min(3, maxHops) && frontier.length > 0 && results.length < maxNodes; hop++) {
      const nextFrontier = [];
      for (const cur of frontier) {
        if (results.length >= maxNodes) break;
        const adj = [...outStmt.all(moduleId, cur), ...inStmt.all(moduleId, cur)];
        for (const row of adj) {
          const nb = row.neighbor;
          if (visited.has(nb)) continue;
          visited.add(nb);
          const inDegree = inDegStmt.get(moduleId, nb)?.n ?? 0;
          const fnRow = fnNameStmt.get(moduleId, nb);
          results.push({
            rva: nb,
            name: fnRow?.name || `sub_${(nb >>> 0).toString(16)}`,
            hops: hop,
            viaRva: cur,
            inDegree,
            kind: row.kind,
          });
          // Kütüphane içine doğru genişlemek uygulama koduna yer bırakmaz; düğüm kalır, komşuları açılmaz.
          if (!parseJson(fnRow?.lib_match, null)?.lib) nextFrontier.push(nb);
          if (results.length >= maxNodes) break;
        }
      }
      frontier = nextFrontier;
    }
    return this.#applyNames(moduleId, results, "rva");
  }

  close() {
    this.#closeIndex();
    this.#cache?.close();
    this.#cache = null;
  }
}
