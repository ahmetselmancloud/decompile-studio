// Decompile Studio — cache.db: sıkıştırılmış decompile önbelleği + karantina.
// Tümüyle türetilmiş veridir; en uzun süredir kullanılmayan kayıtlar tavan aşılınca silinir.

import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";
import { isCorruptError, isIntact, removeDb, wasClosedUncleanly } from "./sqliteFiles.js";

export const DEFAULT_CACHE_MAX_BYTES = 2 * 1024 ** 3;

const text = (v) => (v == null ? "" : String(v));

export class DecompileCache {
  #db;
  #total = 0;

  constructor({ dbPath = ":memory:", maxBytes = DEFAULT_CACHE_MAX_BYTES } = {}) {
    this.dbPath = dbPath;
    this.maxBytes = maxBytes;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
      if (wasClosedUncleanly(dbPath) && !isIntact(dbPath)) removeDb(dbPath);
    }
    try {
      this.#open();
    } catch (err) {
      if (!isCorruptError(err)) throw err;
      this.close();
      removeDb(dbPath);
      this.#open();
    }
  }

  #open() {
    this.#db = new DatabaseSync(this.dbPath);
    this.#db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA auto_vacuum = INCREMENTAL;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS decompile_cache (
        cache_key TEXT PRIMARY KEY,
        module_fingerprint TEXT,
        rva TEXT,
        analyzer TEXT,
        analyzer_version TEXT,
        code_zlib BLOB,
        meta_json TEXT NOT NULL DEFAULT '{}',
        error_code TEXT,
        fail_count INTEGER NOT NULL DEFAULT 0,
        quarantined INTEGER NOT NULL DEFAULT 0,
        size_bytes INTEGER NOT NULL DEFAULT 0,
        hit_count INTEGER NOT NULL DEFAULT 0,
        last_used_at INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_cache_lru ON decompile_cache (last_used_at);
    `);
    this.#total = this.#db.prepare("SELECT COALESCE(SUM(size_bytes),0) AS n FROM decompile_cache").get().n;
  }

  get(cacheKey) {
    const row = this.#db
      .prepare("UPDATE decompile_cache SET last_used_at = ?, hit_count = hit_count + 1 WHERE cache_key = ? RETURNING *")
      .get(Date.now(), text(cacheKey));
    if (!row) return { hit: false, quarantined: false, failCount: 0, errorCode: null, code: "", meta: {} };
    return {
      hit: Boolean(row.code_zlib),
      quarantined: row.quarantined === 1,
      failCount: row.fail_count,
      errorCode: row.error_code,
      code: row.code_zlib ? zlib.inflateRawSync(row.code_zlib).toString("utf8") : "",
      meta: JSON.parse(row.meta_json),
    };
  }

  putSuccess({ cacheKey, moduleFingerprint, rva, analyzer = "ghidra", analyzerVersion, code, meta = {} }) {
    const blob = zlib.deflateRawSync(Buffer.from(text(code), "utf8"));
    const metaJson = JSON.stringify(meta ?? {});
    const size = blob.length + Buffer.byteLength(metaJson);
    const old = this.#db.prepare("SELECT size_bytes FROM decompile_cache WHERE cache_key = ?").get(text(cacheKey));
    this.#db
      .prepare(
        `INSERT INTO decompile_cache
           (cache_key, module_fingerprint, rva, analyzer, analyzer_version, code_zlib, meta_json, size_bytes, last_used_at)
         VALUES (?,?,?,?,?,?,?,?,?)
         ON CONFLICT(cache_key) DO UPDATE SET
           code_zlib=excluded.code_zlib, meta_json=excluded.meta_json, size_bytes=excluded.size_bytes,
           last_used_at=excluded.last_used_at, quarantined=0, fail_count=0, error_code=NULL`,
      )
      .run(...[cacheKey, moduleFingerprint, rva, analyzer, analyzerVersion].map(text), blob, metaJson, size, Date.now());
    this.#total += size - (old?.size_bytes ?? 0);
    if (this.#total > this.maxBytes) this.#evict();
  }

  recordFailure({
    cacheKey,
    moduleFingerprint,
    rva,
    analyzer = "ghidra",
    analyzerVersion,
    errorCode = "error",
    meta = {},
    quarantineThreshold = 2,
  }) {
    const row = this.#db
      .prepare(
        `INSERT INTO decompile_cache
           (cache_key, module_fingerprint, rva, analyzer, analyzer_version, error_code, meta_json, quarantined, fail_count, last_used_at)
         VALUES (?,?,?,?,?,?,?,?,1,?)
         ON CONFLICT(cache_key) DO UPDATE SET
           fail_count=decompile_cache.fail_count + 1,
           quarantined=(decompile_cache.fail_count + 1 >= ?),
           error_code=excluded.error_code, meta_json=excluded.meta_json, last_used_at=excluded.last_used_at
         RETURNING fail_count, quarantined`,
      )
      .get(
        ...[cacheKey, moduleFingerprint, rva, analyzer, analyzerVersion, errorCode].map(text),
        JSON.stringify(meta ?? {}),
        Number(1 >= quarantineThreshold),
        Date.now(),
        quarantineThreshold,
      );
    return { failCount: row.fail_count, quarantined: row.quarantined === 1, errorCode: text(errorCode) };
  }

  /** Tavanın %90'ına inene kadar en eski kullanılanları siler; her yazışta yeniden silmeyi önler. */
  #evict() {
    const target = this.maxBytes * 0.9;
    const oldest = this.#db
      .prepare("SELECT rowid, size_bytes FROM decompile_cache WHERE size_bytes > 0 ORDER BY last_used_at, rowid")
      .all();
    const drop = this.#db.prepare("DELETE FROM decompile_cache WHERE rowid = ?");
    this.#db.exec("BEGIN IMMEDIATE");
    for (const row of oldest) {
      if (this.#total <= target) break;
      drop.run(row.rowid);
      this.#total -= row.size_bytes;
    }
    this.#db.exec("COMMIT; PRAGMA incremental_vacuum;");
  }

  setMaxBytes(maxBytes) {
    this.maxBytes = maxBytes;
    if (this.#total > maxBytes) this.#evict();
  }

  stats() {
    const { entries, hits } = this.#db
      .prepare("SELECT COUNT(*) AS entries, COALESCE(SUM(hit_count),0) AS hits FROM decompile_cache")
      .get();
    return { entries, hits, bytes: this.#total, maxBytes: this.maxBytes };
  }

  clear() {
    this.#db.exec("DELETE FROM decompile_cache; PRAGMA incremental_vacuum;");
    this.#total = 0;
  }

  /** v1.5 / v1.6-ön tek dosyalı indeksteki sonuçları bir kez kopyalar. */
  importFrom(oldDbPath) {
    this.#db.prepare("ATTACH DATABASE ? AS old").run(oldDbPath);
    try {
      if (!this.#db.prepare("SELECT 1 FROM old.sqlite_master WHERE name = 'decompile_cache'").get()) return;
      this.#db.exec(`
        INSERT OR IGNORE INTO decompile_cache
          (cache_key, module_fingerprint, rva, analyzer, analyzer_version, code_zlib, meta_json,
           error_code, fail_count, quarantined, size_bytes, last_used_at)
        SELECT cache_key, module_fingerprint, rva, analyzer, analyzer_version, code_zlib, meta_json,
               error_code, fail_count, quarantined,
               CASE WHEN code_zlib IS NULL THEN 0 ELSE length(code_zlib) + length(meta_json) END,
               CAST(strftime('%s', updated_at) AS INTEGER) * 1000
          FROM old.decompile_cache
      `);
    } finally {
      this.#db.exec("DETACH DATABASE old");
    }
    this.#total = this.#db.prepare("SELECT COALESCE(SUM(size_bytes),0) AS n FROM decompile_cache").get().n;
    if (this.#total > this.maxBytes) this.#evict();
  }

  close() {
    try {
      this.#db?.close();
    } catch {
      // zaten kapalı
    }
  }
}
