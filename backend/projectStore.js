// Decompile Studio — kalıcı proje deposu.
//
// Kanıt, iddia, kod artifact'i, sohbet ve aktivite kayıtlarını tek bir SQLite
// dosyasında (project.db) tutar. Kullanıcı verisidir: her yazma diske zorlanır, günde bir
// yedek alınır. `node:sqlite` ve FTS5 Electron 45'in gömülü Node 24 sürümünde hazır gelir.

import { AnnotationStore } from "./annotationStore.js";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { WORKSPACE_DIR } from "../config/defaults.js";
import { isCorruptError, isIntact, moveDb, vacuumInto, wasClosedUncleanly } from "./sqliteFiles.js";

const SCHEMA_VERSION = 4;
export const DEFAULT_DB_PATH = path.join(WORKSPACE_DIR, "project.db");
const LEGACY_DB_NAME = "studio.db"; // v1.6 öncesi
const BACKUP_COUNT = 5;
export const EVIDENCE_KINDS = Object.freeze([
  "code",
  "web",
  "screenshot",
  "observation",
  "manual",
]);
export const CLAIM_STATUSES = Object.freeze(["verified", "unverified", "conflict"]);
export const QUESTION_STATUSES = Object.freeze(["open", "answered", "blocked"]);
// Oyun-bağımsız tersine mühendislik araştırma şablonu. Hiçbir oyun adı geçmez.
export const DEFAULT_QUESTION_TEMPLATES = Object.freeze([
  "Hedefin dosya adı/sürümü ve platformu nedir?",
  "Uygulama hangi motorla derlenmiş (Unity IL2CPP, Mono, Mono AOT, Flutter, Hermes, web/Electron…)?",
  "Asıl oyun/iş mantığı hangi katmanda (Java, JS, C#, native)?",
  "İlgilendiğimiz özelliğin kullanıcı arayüzündeki hangi ekranı ve düğmesi?",
  "Özelliğin dış dünyayla konuştuğu ilk nokta ne (dosya, ağ, yerel depolama)?",
  "İlgili değerler veya sabitler kodda nerede tanımlı?",
  "Bu özellik yerelde mi hesaplanıyor, yoksa sunucuya mı bırakılmış?",
  "Kanıt defterindeki iddialar bu soruyu cevaplıyor mu?",
  "Hangi ekran görüntüsü/gözlem bu iddiayı doğruluyor?",
  "Cevaplanmayan nokta için bir sonraki somut adım ne?",
]);

const EVIDENCE_KIND_SET = new Set(EVIDENCE_KINDS);
const CLAIM_STATUS_SET = new Set(CLAIM_STATUSES);
const QUESTION_STATUS_SET = new Set(QUESTION_STATUSES);

function nowIso() {
  return new Date().toISOString();
}

function randomId(prefix) {
  return `${prefix}_${crypto.randomUUID()}`;
}

export function hashContent(value) {
  return crypto.createHash("sha256").update(String(value ?? ""), "utf8").digest("hex");
}

export function slugifyProject(name) {
  const normalized = String(name || "proje")
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .replace(/ş/g, "s")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return normalized || "proje";
}

function parseJson(value, fallback = {}) {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function toJson(value) {
  return JSON.stringify(value ?? {});
}

function projectRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    slug: row.slug,
    name: row.name,
    targetKind: row.target_kind || null,
    packageName: row.package_name || null,
    targetPath: row.target_path || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function evidenceRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    kind: row.kind,
    title: row.title,
    source: row.source || "",
    content: row.content || "",
    hash: row.hash || null,
    capturedAt: row.captured_at,
    meta: parseJson(row.meta_json, {}),
    createdAt: row.created_at,
  };
}

function claimRow(row, evidenceIds = []) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    statement: row.statement,
    value: row.value ?? null,
    unit: row.unit || null,
    status: row.status,
    evidenceIds,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function codeRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    language: row.language || "",
    source: row.source || "",
    code: row.code || "",
    meta: parseJson(row.meta_json, {}),
    createdAt: row.created_at,
  };
}

function chatRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    threadId: row.thread_id || null,
    role: row.role,
    content: row.content,
    createdAt: row.created_at,
  };
}

function activityRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    threadId: row.thread_id || null,
    type: row.type,
    label: row.label || "",
    detail: row.detail || "",
    status: row.status || "",
    durationMs: row.duration_ms == null ? null : Number(row.duration_ms),
    createdAt: row.created_at,
  };
}

function threadRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function observationRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    rowIndex: Number(row.row_index),
    values: parseJson(row.values_json, {}),
    evidenceId: row.evidence_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Aynı konudaki iddiaları gruplamak için konu anahtarı: sayılar, birimler ve
// dolgu kelimeler atılır; geri kalan harfler normalize edilip birleştirilir.
function claimTopicKey(statement) {
  const text = String(statement ?? "");
  const folded = text
    .toLocaleLowerCase("tr")
    .replace(/ı/g, "i")
    .replace(/ş/g, "s")
    .replace(/ğ/g, "g")
    .replace(/ü/g, "u")
    .replace(/ö/g, "o")
    .replace(/ç/g, "c")
    .replace(/[\d.,x×*%/+\-()=₺$€!?"'`]/g, "")
    .replace(/\b(the|ve|ile|icin|olarak|bir|bu|su|o|de|da|mi|mu)\b/g, " ");
  const key = folded.replace(/[^a-z]+/g, "");
  return key.length >= 6 ? key : "";
}

function claimNumericValue(claim) {
  const value = String(claim?.value ?? "").replace(",", ".").trim();
  const parsed = Number(value);
  if (Number.isFinite(parsed) && value !== "") return parsed;
  const match = String(claim?.statement ?? "").match(/\d+(?:[.,]\d+)?/);
  if (!match) return null;
  const fromText = Number(match[0].replace(",", "."));
  return Number.isFinite(fromText) ? fromText : null;
}

function questionRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    position: Number(row.position),
    text: row.text,
    status: row.status,
    claimId: row.claim_id || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

// Oyun-bağımsız gözlem şeması: kolon adları kullanıcı tarafından tanımlanır;
// oyun adı hiçbir yerde geçmez.
function sanitizeObservationColumns(columns) {
  if (!Array.isArray(columns)) throw new Error("Sütun listesi bir dizi olmalı.");
  const clean = [];
  const seen = new Set();
  for (const raw of columns) {
    const rawLabel = typeof raw === "object" && raw !== null ? raw.label ?? raw.key : raw;
    const label = String(rawLabel ?? "").trim();
    if (!label) continue;
    const rawKey = typeof raw === "object" && raw !== null ? raw.key ?? label : label;
    let key = String(rawKey ?? "")
      .toLocaleLowerCase("tr")
      .replace(/ı/g, "i")
      .replace(/ş/g, "s")
      .replace(/ğ/g, "g")
      .replace(/ü/g, "u")
      .replace(/ö/g, "o")
      .replace(/ç/g, "c")
      .replace(/[^a-z0-9_]+/g, "_")
      .replace(/^_+|_+$/g, "")
      .slice(0, 60);
    if (!key) key = `sutun_${clean.length + 1}`;
    if (seen.has(key)) throw new Error(`Sütun yineleniyor: ${label}`);
    seen.add(key);
    clean.push({ key, label: label.slice(0, 80) });
  }
  if (clean.length === 0) throw new Error("En az bir sütun tanımlamalısın.");
  return clean.slice(0, 30);
}

function sanitizeObservationValues(values, columns) {
  const raw = values && typeof values === "object" ? values : {};
  const allowed = new Set(columns.map((column) => column.key));
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.has(key)) throw new Error(`Bilinmeyen sütun: ${key}`);
    out[key] = String(value ?? "").slice(0, 2000);
  }
  return out;
}

function toFtsQuery(query) {
  const tokens = String(query || "")
    .toLocaleLowerCase("tr")
    .match(/[\p{L}\p{N}_]+/gu);
  if (!tokens || tokens.length === 0) return null;
  return tokens.map((token) => `"${token.replace(/"/g, "")}"*`).join(" AND ");
}

export class ProjectStore {
  /** `recovery`: hasarlı dosya bulunduysa ne yapıldığı; arayüz bunu kullanıcıya gösterir. */
  recovery = null;

  constructor({ dbPath = DEFAULT_DB_PATH, managed = dbPath === DEFAULT_DB_PATH } = {}) {
    this.dbPath = dbPath;
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    if (managed) this._prepareFile();
    this.db = new DatabaseSync(dbPath);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA synchronous = FULL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec("PRAGMA busy_timeout = 5000");
    this._migrate();
    /** Kullanıcı adları ve notları; ikili dosyanın yeniden kurulan indeksinden ayrı durur. */
    this.annotations = new AnnotationStore(this.db);
  }

  /** Eski studio.db'yi kopyalar, çökme sonrası bütünlüğü denetler ve günlük yedeği alır. */
  _prepareFile() {
    const dir = path.dirname(this.dbPath);
    const legacy = path.join(dir, LEGACY_DB_NAME);
    if (!fs.existsSync(this.dbPath)) {
      if (!fs.existsSync(legacy)) return;
      vacuumInto(legacy, this.dbPath); // eski dosya olduğu gibi kalır
    }
    const backupDir = path.join(dir, "backups");
    fs.mkdirSync(backupDir, { recursive: true });
    if (wasClosedUncleanly(this.dbPath) && !isIntact(this.dbPath)) return this._recover(backupDir);
    const today = path.join(backupDir, `project-${nowIso().slice(0, 10)}.db`);
    if (fs.existsSync(today)) return;
    try {
      vacuumInto(this.dbPath, today);
    } catch (err) {
      if (isCorruptError(err)) return this._recover(backupDir);
      console.error("[KALICILIK] Günlük yedek alınamadı:", err);
      return;
    }
    for (const name of this._backups(backupDir).slice(BACKUP_COUNT)) fs.rmSync(path.join(backupDir, name));
  }

  _backups(backupDir) {
    return fs.readdirSync(backupDir).filter((n) => /^project-\d{4}-\d\d-\d\d\.db$/.test(n)).sort().reverse();
  }

  /** Hasarlı dosya silinmez, kenara taşınır; son sağlam yedek yerine konur. */
  _recover(backupDir) {
    const damagedPath = `${this.dbPath}.damaged-${Date.now()}`;
    moveDb(this.dbPath, damagedPath);
    const backup = this._backups(backupDir).find((name) => isIntact(path.join(backupDir, name)));
    if (backup) fs.copyFileSync(path.join(backupDir, backup), this.dbPath);
    this.recovery = { damagedPath, restoredFrom: backup ? path.join(backupDir, backup) : null };
  }

  _migrate() {
    const row = this.db.prepare("PRAGMA user_version").get();
    const version = Number(row?.user_version || 0);
    if (version >= SCHEMA_VERSION) return;

    this.db.exec("BEGIN");
    try {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id TEXT PRIMARY KEY,
          slug TEXT NOT NULL UNIQUE,
          name TEXT NOT NULL,
          target_kind TEXT,
          package_name TEXT,
          target_path TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS evidence (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          kind TEXT NOT NULL,
          title TEXT NOT NULL,
          source TEXT,
          content TEXT NOT NULL DEFAULT '',
          hash TEXT,
          captured_at TEXT NOT NULL,
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_evidence_project
          ON evidence(project_id, kind, created_at DESC);

        CREATE TABLE IF NOT EXISTS claims (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          statement TEXT NOT NULL,
          value TEXT,
          unit TEXT,
          status TEXT NOT NULL DEFAULT 'unverified',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_claims_project
          ON claims(project_id, status, updated_at DESC);

        CREATE TABLE IF NOT EXISTS claim_evidence (
          claim_id TEXT NOT NULL REFERENCES claims(id) ON DELETE CASCADE,
          evidence_id TEXT NOT NULL REFERENCES evidence(id) ON DELETE CASCADE,
          PRIMARY KEY (claim_id, evidence_id)
        );

        CREATE TABLE IF NOT EXISTS code_artifacts (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          language TEXT,
          source TEXT,
          code TEXT NOT NULL DEFAULT '',
          meta_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_code_project
          ON code_artifacts(project_id, created_at DESC);

        CREATE TABLE IF NOT EXISTS chat_messages (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_chat_project
          ON chat_messages(project_id, created_at);

        CREATE TABLE IF NOT EXISTS activity_events (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          type TEXT NOT NULL,
          label TEXT,
          detail TEXT,
          status TEXT,
          duration_ms INTEGER,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_activity_project
          ON activity_events(project_id, created_at DESC);

        CREATE VIRTUAL TABLE IF NOT EXISTS evidence_fts USING fts5(
          evidence_id UNINDEXED,
          title,
          content,
          tokenize = 'unicode61'
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS code_fts USING fts5(
          artifact_id UNINDEXED,
          title,
          code,
          tokenize = 'unicode61'
        );
      `);

      // v2: gözlem defteri — oyun-bağımsız şema + satır tablosu.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS observation_schemas (
          project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
          columns_json TEXT NOT NULL DEFAULT '[]',
          updated_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS observations (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          row_index INTEGER NOT NULL,
          values_json TEXT NOT NULL DEFAULT '{}',
          evidence_id TEXT REFERENCES evidence(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_observations_project
          ON observations(project_id, row_index);
      `);

      // v3: soru listesi — şablon kopyalanabilir, soru → iddia → kanıt zinciri.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS questions (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          position INTEGER NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'blocked')),
          claim_id TEXT REFERENCES claims(id) ON DELETE SET NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_questions_project
          ON questions(project_id, position);
      `);

      // v4: sohbet sekmeleri — mesajlar/aktivite sekmeye bağlanır; app_state ile
      // proje başına aktif sekme hatırlanır.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS conversation_threads (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          title TEXT NOT NULL,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_threads_project
          ON conversation_threads(project_id, updated_at DESC);

        CREATE TABLE IF NOT EXISTS app_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      this._ensureColumn("chat_messages", "thread_id", "ALTER TABLE chat_messages ADD COLUMN thread_id TEXT");
      this._ensureColumn("activity_events", "thread_id", "ALTER TABLE activity_events ADD COLUMN thread_id TEXT");
      // Eski kayıtları proje başına bir varsayılan sekmeye bağla.
      this.db.exec(`
        INSERT INTO conversation_threads (id, project_id, title, created_at, updated_at)
        SELECT 'thr_' || lower(hex(randomblob(8))), id, 'Genel Sohbet', created_at, updated_at
          FROM projects
         WHERE NOT EXISTS (
           SELECT 1 FROM conversation_threads t WHERE t.project_id = projects.id
         );

        UPDATE chat_messages
           SET thread_id = (SELECT id FROM conversation_threads WHERE project_id = chat_messages.project_id LIMIT 1)
         WHERE thread_id IS NULL;

        UPDATE activity_events
           SET thread_id = (SELECT id FROM conversation_threads WHERE project_id = activity_events.project_id LIMIT 1)
         WHERE thread_id IS NULL;

        CREATE INDEX IF NOT EXISTS idx_chat_thread
          ON chat_messages(thread_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_activity_thread
          ON activity_events(thread_id, created_at);
      `);
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  _ensureColumn(table, column, alterSql) {
    // PRAGMA table_info parametre almaz; çağırıcı yalnızca göç sabitlerini verir.
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((col) => col.name === column)) {
      this.db.exec(alterSql);
    }
  }

  close() {
    try {
      this.db.close();
    } catch {
      // zaten kapalı
    }
  }

  // ---------------------------------------------------------------- projects

  _uniqueSlug(base) {
    let slug = base;
    let suffix = 2;
    while (this.db.prepare("SELECT 1 AS x FROM projects WHERE slug = ?").get(slug)) {
      slug = `${base}-${suffix}`;
      suffix += 1;
    }
    return slug;
  }

  createProject({ name, slug = null, targetKind = null, packageName = null, targetPath = null }) {
    const cleanName = String(name || "").trim();
    if (!cleanName) throw new Error("Proje adı boş olamaz.");
    const id = randomId("prj");
    const finalSlug = this._uniqueSlug(slugifyProject(slug || cleanName));
    const at = nowIso();
    this.db
      .prepare(
        `INSERT INTO projects (id, slug, name, target_kind, package_name, target_path, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, finalSlug, cleanName, targetKind, packageName, targetPath, at, at);
    return this.getProject(id);
  }

  upsertProject({ name, slug = null, targetKind = null, packageName = null, targetPath = null }) {
    const cleanName = String(name || "").trim();
    if (!cleanName) throw new Error("Proje adı boş olamaz.");
    const baseSlug = slugifyProject(slug || cleanName);
    const existing = this.db.prepare("SELECT * FROM projects WHERE slug = ?").get(baseSlug);
    if (!existing) return this.createProject({ name: cleanName, slug: baseSlug, targetKind, packageName, targetPath });
    const at = nowIso();
    this.db
      .prepare(
        `UPDATE projects
            SET name = ?, target_kind = ?, package_name = ?, target_path = ?, updated_at = ?
          WHERE id = ?`,
      )
      .run(cleanName, targetKind ?? existing.target_kind, packageName ?? existing.package_name, targetPath ?? existing.target_path, at, existing.id);
    return this.getProject(existing.id);
  }

  getProject(id) {
    return projectRow(this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id));
  }

  getProjectBySlug(slug) {
    return projectRow(this.db.prepare("SELECT * FROM projects WHERE slug = ?").get(slug));
  }

  listProjects() {
    return this.db
      .prepare("SELECT * FROM projects ORDER BY updated_at DESC")
      .all()
      .map(projectRow);
  }

  touchProject(id) {
    this.db.prepare("UPDATE projects SET updated_at = ? WHERE id = ?").run(nowIso(), id);
  }

  deleteProject(id) {
    this.db
      .prepare("DELETE FROM evidence_fts WHERE evidence_id IN (SELECT id FROM evidence WHERE project_id = ?)")
      .run(id);
    this.db
      .prepare("DELETE FROM code_fts WHERE artifact_id IN (SELECT id FROM code_artifacts WHERE project_id = ?)")
      .run(id);
    return this.db.prepare("DELETE FROM projects WHERE id = ?").run(id).changes > 0;
  }

  // ---------------------------------------------------------------- evidence

  addEvidence({
    projectId,
    kind,
    title,
    source = "",
    content = "",
    hash = null,
    capturedAt = null,
    meta = {},
  }) {
    if (!EVIDENCE_KIND_SET.has(kind)) {
      throw new Error(`Geçersiz kanıt türü: ${kind}`);
    }
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const cleanTitle = String(title || "").trim();
    if (!cleanTitle) throw new Error("Kanıt başlığı boş olamaz.");
    const id = randomId("ev");
    const at = nowIso();
    const body = String(content ?? "");
    const digest = hash || hashContent(`${cleanTitle}\n${body}`);
    this.db
      .prepare(
        `INSERT INTO evidence
           (id, project_id, kind, title, source, content, hash, captured_at, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, kind, cleanTitle, source, body, digest, capturedAt || at, toJson(meta), at);
    this.db
      .prepare("INSERT INTO evidence_fts (evidence_id, title, content) VALUES (?, ?, ?)")
      .run(id, cleanTitle, body);
    this.touchProject(projectId);
    return this.getEvidence(id);
  }

  getEvidence(id) {
    return evidenceRow(this.db.prepare("SELECT * FROM evidence WHERE id = ?").get(id));
  }

  // İçerik/meta güncellemesi; başlık ve tür değişmez. FTS de yenilenir.
  updateEvidence(id, { content = undefined, meta = undefined } = {}) {
    const existing = this.getEvidence(id);
    if (!existing) return null;
    const nextContent = content === undefined ? existing.content : String(content ?? "");
    const nextMeta = meta === undefined ? existing.meta : { ...(meta || {}) };
    this.db
      .prepare("UPDATE evidence SET content = ?, meta_json = ? WHERE id = ?")
      .run(nextContent, toJson(nextMeta), id);
    this.db.prepare("DELETE FROM evidence_fts WHERE evidence_id = ?").run(id);
    this.db
      .prepare("INSERT INTO evidence_fts (evidence_id, title, content) VALUES (?, ?, ?)")
      .run(id, existing.title, nextContent);
    this.touchProject(existing.projectId);
    return this.getEvidence(id);
  }

  listEvidence(projectId, { kind = null, limit = 200, offset = 0 } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    const safeOffset = Math.max(0, Number(offset) || 0);
    if (kind) {
      return this.db
        .prepare(
          `SELECT * FROM evidence
            WHERE project_id = ? AND kind = ?
            ORDER BY created_at DESC
            LIMIT ? OFFSET ?`,
        )
        .all(projectId, kind, safeLimit, safeOffset)
        .map(evidenceRow);
    }
    return this.db
      .prepare(
        `SELECT * FROM evidence
          WHERE project_id = ?
          ORDER BY created_at DESC
          LIMIT ? OFFSET ?`,
      )
      .all(projectId, safeLimit, safeOffset)
      .map(evidenceRow);
  }

  searchCodeArtifacts(projectId, query, { limit = 20 } = {}) {
    const safeLimit = Math.max(1, Math.min(100, Number(limit) || 20));
    const ftsQuery = toFtsQuery(query);
    if (!ftsQuery) {
      return this.db
        .prepare("SELECT * FROM code_artifacts WHERE project_id = ? ORDER BY created_at DESC LIMIT ?")
        .all(projectId, safeLimit)
        .map(codeRow);
    }
    try {
      return this.db
        .prepare(
          `SELECT c.*
             FROM code_fts f
             JOIN code_artifacts c ON c.id = f.artifact_id
            WHERE code_fts MATCH ? AND c.project_id = ?
            ORDER BY rank
            LIMIT ?`,
        )
        .all(ftsQuery, projectId, safeLimit)
        .map(codeRow);
    } catch {
      const like = `%${String(query || "").trim()}%`;
      return this.db
        .prepare(
          `SELECT * FROM code_artifacts
            WHERE project_id = ? AND (title LIKE ? OR code LIKE ?)
            ORDER BY created_at DESC LIMIT ?`,
        )
        .all(projectId, like, like, safeLimit)
        .map(codeRow);
    }
  }

  searchEvidence(projectId, query, { limit = 30 } = {}) {
    const safeLimit = Math.max(1, Math.min(200, Number(limit) || 30));
    const ftsQuery = toFtsQuery(query);
    if (!ftsQuery) return this.listEvidence(projectId, { limit: safeLimit });
    try {
      return this.db
        .prepare(
          `SELECT e.*
             FROM evidence_fts f
             JOIN evidence e ON e.id = f.evidence_id
            WHERE evidence_fts MATCH ? AND e.project_id = ?
            ORDER BY rank
            LIMIT ?`,
        )
        .all(ftsQuery, projectId, safeLimit)
        .map(evidenceRow);
    } catch {
      const like = `%${String(query || "").trim()}%`;
      return this.db
        .prepare(
          `SELECT * FROM evidence
            WHERE project_id = ? AND (title LIKE ? OR content LIKE ?)
            ORDER BY created_at DESC
            LIMIT ?`,
        )
        .all(projectId, like, like, safeLimit)
        .map(evidenceRow);
    }
  }

  deleteEvidence(id) {
    this.db.prepare("DELETE FROM evidence_fts WHERE evidence_id = ?").run(id);
    return this.db.prepare("DELETE FROM evidence WHERE id = ?").run(id).changes > 0;
  }

  // ------------------------------------------------------------------ claims

  _evidenceIdsForClaim(claimId) {
    return this.db
      .prepare("SELECT evidence_id FROM claim_evidence WHERE claim_id = ?")
      .all(claimId)
      .map((row) => row.evidence_id);
  }

  addClaim({
    projectId,
    statement,
    value = null,
    unit = null,
    status = "unverified",
    evidenceIds = [],
  }) {
    if (!CLAIM_STATUS_SET.has(status)) throw new Error(`Geçersiz iddia durumu: ${status}`);
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const cleanStatement = String(statement || "").trim();
    if (!cleanStatement) throw new Error("İddia metni boş olamaz.");
    // Kanıtsız bir iddia "doğrulandı" olamaz; en fazla "doğrulanamadı" kalır.
    const cleanEvidenceIds = [...new Set((Array.isArray(evidenceIds) ? evidenceIds : []).filter(Boolean))];
    const finalStatus = cleanEvidenceIds.length === 0 && status === "verified" ? "unverified" : status;
    const id = randomId("clm");
    const at = nowIso();
    this.db.exec("BEGIN");
    try {
      this.db
        .prepare(
          `INSERT INTO claims (id, project_id, statement, value, unit, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(id, projectId, cleanStatement, value, unit, finalStatus, at, at);
      for (const evidenceId of cleanEvidenceIds) {
        this._linkClaimEvidence(id, evidenceId, projectId);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    this.touchProject(projectId);
    return this.getClaim(id);
  }

  _linkClaimEvidence(claimId, evidenceId, projectId) {
    const evidence = this.getEvidence(evidenceId);
    if (!evidence) throw new Error(`Kanıt bulunamadı: ${evidenceId}`);
    if (projectId && evidence.projectId !== projectId) {
      throw new Error("Kanıt başka bir projeye ait.");
    }
    this.db
      .prepare("INSERT OR IGNORE INTO claim_evidence (claim_id, evidence_id) VALUES (?, ?)")
      .run(claimId, evidenceId);
  }

  linkClaimEvidence(claimId, evidenceId) {
    const claim = this.getClaim(claimId);
    if (!claim) throw new Error("İddia bulunamadı.");
    this._linkClaimEvidence(claimId, evidenceId, claim.projectId);
    this.db.prepare("UPDATE claims SET updated_at = ? WHERE id = ?").run(nowIso(), claimId);
    return this.getClaim(claimId);
  }

  setClaimStatus(claimId, status, { allowUnverified = false } = {}) {
    if (!CLAIM_STATUS_SET.has(status)) throw new Error(`Geçersiz iddia durumu: ${status}`);
    if (status === "verified" && !allowUnverified && this._evidenceIdsForClaim(claimId).length === 0) {
      status = "unverified";
    }
    this.db.prepare("UPDATE claims SET status = ?, updated_at = ? WHERE id = ?").run(status, nowIso(), claimId);
    return this.getClaim(claimId);
  }

  getClaim(id) {
    const row = this.db.prepare("SELECT * FROM claims WHERE id = ?").get(id);
    return claimRow(row, row ? this._evidenceIdsForClaim(id) : []);
  }

  listClaims(projectId, { status = null, limit = 200 } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    const rows = status
      ? this.db
          .prepare(
            `SELECT * FROM claims
              WHERE project_id = ? AND status = ?
              ORDER BY updated_at DESC LIMIT ?`,
          )
          .all(projectId, status, safeLimit)
      : this.db
          .prepare(
            `SELECT * FROM claims
              WHERE project_id = ?
              ORDER BY updated_at DESC LIMIT ?`,
          )
          .all(projectId, safeLimit);
    return rows.map((row) => claimRow(row, this._evidenceIdsForClaim(row.id)));
  }

  // ----------------------------------------------------------- code artifacts

  addCodeArtifact({ id = null, projectId, title, language = "", source = "", code = "", meta = {} }) {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const cleanTitle = String(title || "").trim();
    if (!cleanTitle) throw new Error("Kod başlığı boş olamaz.");
    const artifactId = id || randomId("code");
    const at = nowIso();
    const body = String(code ?? "");
    // Aynı kimlikle tekrar yazıldığında kayıt güncellenir; böylece sepetteki
    // değişiklikler ve yeniden decompile edilen kod tek satırda kalır.
    this.db
      .prepare(
        `INSERT INTO code_artifacts
           (id, project_id, title, language, source, code, meta_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           title = excluded.title,
           language = excluded.language,
           source = excluded.source,
           code = excluded.code,
           meta_json = excluded.meta_json`,
      )
      .run(artifactId, projectId, cleanTitle, language, source, body, toJson(meta), at);
    this.db.prepare("DELETE FROM code_fts WHERE artifact_id = ?").run(artifactId);
    this.db
      .prepare("INSERT INTO code_fts (artifact_id, title, code) VALUES (?, ?, ?)")
      .run(artifactId, cleanTitle, body);
    this.touchProject(projectId);
    return this.getCodeArtifact(artifactId);
  }

  getCodeArtifact(id) {
    return codeRow(this.db.prepare("SELECT * FROM code_artifacts WHERE id = ?").get(id));
  }

  // Çıkarılan koddan tekil kaldırır; projeye ait değilse dokunmaz.
  deleteCodeArtifact(id) {
    const existing = this.getCodeArtifact(id);
    if (!existing) return false;
    this.db.prepare("DELETE FROM code_fts WHERE artifact_id = ?").run(id);
    const changes = this.db.prepare("DELETE FROM code_artifacts WHERE id = ?").run(id).changes;
    if (changes > 0) this.touchProject(existing.projectId);
    return changes > 0;
  }

  listCodeArtifacts(projectId, { limit = 200 } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    return this.db
      .prepare(
        `SELECT * FROM code_artifacts
          WHERE project_id = ?
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(projectId, safeLimit)
      .map(codeRow);
  }

  // --------------------------------------------------------------- threads

  listThreads(projectId) {
    return this.db
      .prepare(
        `SELECT * FROM conversation_threads
          WHERE project_id = ?
          ORDER BY updated_at DESC, created_at DESC`,
      )
      .all(projectId)
      .map(threadRow);
  }

  getThread(threadId) {
    return threadRow(this.db.prepare("SELECT * FROM conversation_threads WHERE id = ?").get(threadId));
  }

  createThread(projectId, title = "Yeni Sohbet") {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const clean = String(title || "Yeni Sohbet").trim().slice(0, 80) || "Yeni Sohbet";
    const id = randomId("thr");
    const at = nowIso();
    this.db
      .prepare("INSERT INTO conversation_threads (id, project_id, title, created_at, updated_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, projectId, clean, at, at);
    this.touchProject(projectId);
    return this.getThread(id);
  }

  renameThread(threadId, title) {
    const clean = String(title || "").trim().slice(0, 80);
    if (!clean) throw new Error("Sekme adı boş olamaz.");
    const thread = this.getThread(threadId);
    if (!thread) throw new Error("Sekme bulunamadı.");
    this.db
      .prepare("UPDATE conversation_threads SET title = ?, updated_at = ? WHERE id = ?")
      .run(clean, nowIso(), threadId);
    return this.getThread(threadId);
  }

  touchThread(threadId) {
    if (!threadId) return;
    this.db
      .prepare("UPDATE conversation_threads SET updated_at = ? WHERE id = ?")
      .run(nowIso(), threadId);
  }

  deleteThread(threadId) {
    this.db.prepare("DELETE FROM chat_messages WHERE thread_id = ?").run(threadId);
    this.db.prepare("DELETE FROM activity_events WHERE thread_id = ?").run(threadId);
    return this.db.prepare("DELETE FROM conversation_threads WHERE id = ?").run(threadId).changes > 0;
  }

  defaultThreadId(projectId) {
    const row = this.db
      .prepare(
        "SELECT id FROM conversation_threads WHERE project_id = ? ORDER BY updated_at DESC, created_at DESC LIMIT 1",
      )
      .get(projectId);
    if (row) return row.id;
    return this.createThread(projectId, "Genel Sohbet").id;
  }

  _resolveThreadId(projectId, threadId) {
    return threadId || this.defaultThreadId(projectId);
  }

  getAppState(key) {
    const row = this.db.prepare("SELECT value FROM app_state WHERE key = ?").get(key);
    return row ? row.value : null;
  }

  setAppState(key, value) {
    this.db
      .prepare(
        `INSERT INTO app_state (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run(String(key), String(value));
  }

  // ------------------------------------------------------------- chat/activity

  addChatMessage({ projectId, role, content, threadId = null }) {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const resolvedThreadId = this._resolveThreadId(projectId, threadId);
    const id = randomId("msg");
    this.db
      .prepare("INSERT INTO chat_messages (id, project_id, thread_id, role, content, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, projectId, resolvedThreadId, role, String(content ?? ""), nowIso());
    this.touchThread(resolvedThreadId);
    return chatRow(this.db.prepare("SELECT * FROM chat_messages WHERE id = ?").get(id));
  }

  listChatMessages(projectId, { limit = 500, threadId = null } = {}) {
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 500));
    if (threadId) {
      return this.db
        .prepare(
          `SELECT * FROM (
             SELECT * FROM chat_messages
              WHERE project_id = ? AND thread_id = ?
              ORDER BY created_at DESC
              LIMIT ?
           ) ORDER BY created_at ASC`,
        )
        .all(projectId, threadId, safeLimit)
        .map(chatRow);
    }
    return this.db
      .prepare(
        `SELECT * FROM (
           SELECT * FROM chat_messages
            WHERE project_id = ?
            ORDER BY created_at DESC
            LIMIT ?
         ) ORDER BY created_at ASC`,
      )
      .all(projectId, safeLimit)
      .map(chatRow);
  }

  addActivityEvent({ projectId, type, label = "", detail = "", status = "", durationMs = null, threadId = null }) {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const resolvedThreadId = this._resolveThreadId(projectId, threadId);
    const id = randomId("act");
    this.db
      .prepare(
        `INSERT INTO activity_events
           (id, project_id, thread_id, type, label, detail, status, duration_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, resolvedThreadId, type, label, detail, status, durationMs == null ? null : Number(durationMs), nowIso());
    this.touchThread(resolvedThreadId);
    return activityRow(this.db.prepare("SELECT * FROM activity_events WHERE id = ?").get(id));
  }

  listActivityEvents(projectId, { limit = 200, threadId = null } = {}) {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 200));
    if (threadId) {
      return this.db
        .prepare(
          `SELECT * FROM activity_events
            WHERE project_id = ? AND thread_id = ?
            ORDER BY created_at DESC LIMIT ?`,
        )
        .all(projectId, threadId, safeLimit)
        .map(activityRow);
    }
    return this.db
      .prepare(
        `SELECT * FROM activity_events
          WHERE project_id = ?
          ORDER BY created_at DESC LIMIT ?`,
      )
      .all(projectId, safeLimit)
      .map(activityRow);
  }

  clearChatMessages(projectId, threadId = null) {
    if (threadId) {
      return this.db.prepare("DELETE FROM chat_messages WHERE project_id = ? AND thread_id = ?").run(projectId, threadId).changes;
    }
    return this.db.prepare("DELETE FROM chat_messages WHERE project_id = ?").run(projectId).changes;
  }

  clearActivityEvents(projectId, threadId = null) {
    if (threadId) {
      return this.db.prepare("DELETE FROM activity_events WHERE project_id = ? AND thread_id = ?").run(projectId, threadId).changes;
    }
    return this.db.prepare("DELETE FROM activity_events WHERE project_id = ?").run(projectId).changes;
  }

  // ----------------------------------------------------------- observations

  setObservationSchema(projectId, columns) {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const clean = sanitizeObservationColumns(columns);
    this.db
      .prepare(
        `INSERT INTO observation_schemas (project_id, columns_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(project_id) DO UPDATE SET
           columns_json = excluded.columns_json,
           updated_at = excluded.updated_at`,
      )
      .run(projectId, JSON.stringify(clean), nowIso());
    this.touchProject(projectId);
    return this.getObservationSchema(projectId);
  }

  getObservationSchema(projectId) {
    const row = this.db
      .prepare("SELECT columns_json, updated_at FROM observation_schemas WHERE project_id = ?")
      .get(projectId);
    return {
      columns: row ? parseJson(row.columns_json, []) : [],
      updatedAt: row?.updated_at || null,
    };
  }

  addObservation({ projectId, values = {}, evidenceId = null }) {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const { columns } = this.getObservationSchema(projectId);
    if (!columns.length) throw new Error("Önce gözlem sütunlarını tanımla.");
    const cleanValues = sanitizeObservationValues(values, columns);
    if (evidenceId) {
      const evidence = this.getEvidence(evidenceId);
      if (!evidence) throw new Error(`Kanıt bulunamadı: ${evidenceId}`);
      if (evidence.projectId !== projectId) throw new Error("Kanıt başka bir projeye ait.");
    }
    const id = randomId("obs");
    const at = nowIso();
    const nextRow =
      Number(
        this.db
          .prepare("SELECT COALESCE(MAX(row_index), 0) + 1 AS next FROM observations WHERE project_id = ?")
          .get(projectId)?.next,
      ) || 1;
    this.db
      .prepare(
        `INSERT INTO observations (id, project_id, row_index, values_json, evidence_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(id, projectId, nextRow, JSON.stringify(cleanValues), evidenceId, at, at);
    this.touchProject(projectId);
    return this.getObservation(id);
  }

  updateObservation(id, { values = null, evidenceId = undefined } = {}) {
    const existing = this.getObservation(id);
    if (!existing) throw new Error("Gözlem bulunamadı.");
    const { columns } = this.getObservationSchema(existing.projectId);
    const nextValues =
      values == null ? existing.values : sanitizeObservationValues(values, columns);
    let nextEvidenceId = existing.evidenceId;
    if (evidenceId !== undefined) {
      if (evidenceId) {
        const evidence = this.getEvidence(evidenceId);
        if (!evidence) throw new Error(`Kanıt bulunamadı: ${evidenceId}`);
        if (evidence.projectId !== existing.projectId) throw new Error("Kanıt başka bir projeye ait.");
        nextEvidenceId = evidence.id;
      } else {
        nextEvidenceId = null;
      }
    }
    this.db
      .prepare("UPDATE observations SET values_json = ?, evidence_id = ?, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(nextValues), nextEvidenceId, nowIso(), id);
    return this.getObservation(id);
  }

  getObservation(id) {
    return observationRow(this.db.prepare("SELECT * FROM observations WHERE id = ?").get(id));
  }

  listObservations(projectId, { limit = 500 } = {}) {
    const safeLimit = Math.max(1, Math.min(2000, Number(limit) || 500));
    return this.db
      .prepare(
        `SELECT * FROM observations
          WHERE project_id = ?
          ORDER BY row_index ASC LIMIT ?`,
      )
      .all(projectId, safeLimit)
      .map(observationRow);
  }

  deleteObservation(id) {
    return this.db.prepare("DELETE FROM observations WHERE id = ?").run(id).changes > 0;
  }

  serializeObservations(projectId, { format = "csv" } = {}) {
    const { columns } = this.getObservationSchema(projectId);
    if (!columns.length) throw new Error("Önce gözlem sütunlarını tanımla.");
    const observations = this.listObservations(projectId, { limit: 2000 });
    if (format === "json") {
      return JSON.stringify(
        {
          columns,
          rows: observations.map((observation) => ({
            row: observation.rowIndex,
            values: observation.values,
            evidenceId: observation.evidenceId,
            updatedAt: observation.updatedAt,
          })),
        },
        null,
        2,
      );
    }
    if (format === "markdown") {
      const header = ["#", ...columns.map((column) => column.label)];
      const lines = [
        `| ${header.join(" | ")} |`,
        `| ${header.map(() => "---").join(" | ")} |`,
      ];
      for (const observation of observations) {
        const cells = [
          String(observation.rowIndex),
          ...columns.map((column) =>
            String(observation.values[column.key] ?? "").replaceAll("|", "\\|").replaceAll("\n", " "),
          ),
        ];
        lines.push(`| ${cells.join(" | ")} |`);
      }
      return lines.join("\n");
    }
    const escapeCsv = (value) => {
      const text = String(value ?? "");
      return /[",\n\r]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
    };
    const lines = [["No", ...columns.map((column) => column.label)].map(escapeCsv).join(",")];
    for (const observation of observations) {
      const cells = [
        String(observation.rowIndex),
        ...columns.map((column) => escapeCsv(observation.values[column.key])),
      ];
      lines.push(cells.join(","));
    }
    return lines.join("\n");
  }

  // ------------------------------------------------------------------ questions

  seedQuestionTemplate(projectId) {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    this.db.prepare("DELETE FROM questions WHERE project_id = ?").run(projectId);
    const insert = this.db.prepare(
      `INSERT INTO questions (id, project_id, position, text, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'open', ?, ?)`,
    );
    const at = nowIso();
    DEFAULT_QUESTION_TEMPLATES.forEach((text, index) => {
      insert.run(randomId("qst"), projectId, index + 1, text, at, at);
    });
    this.touchProject(projectId);
    return this.listQuestions(projectId);
  }

  addQuestion({ projectId, text }) {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const cleanText = String(text || "").trim();
    if (!cleanText) throw new Error("Soru metni boş olamaz.");
    const at = nowIso();
    const nextPosition =
      Number(
        this.db
          .prepare("SELECT COALESCE(MAX(position), 0) + 1 AS next FROM questions WHERE project_id = ?")
          .get(projectId)?.next,
      ) || 1;
    const id = randomId("qst");
    this.db
      .prepare(
        `INSERT INTO questions (id, project_id, position, text, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(id, projectId, nextPosition, cleanText.slice(0, 500), at, at);
    this.touchProject(projectId);
    return this.getQuestion(id);
  }

  getQuestion(id) {
    return questionRow(this.db.prepare("SELECT * FROM questions WHERE id = ?").get(id));
  }

  listQuestions(projectId) {
    return this.db
      .prepare("SELECT * FROM questions WHERE project_id = ? ORDER BY position ASC")
      .all(projectId)
      .map(questionRow);
  }

  setQuestionStatus(id, status, { claimId = undefined } = {}) {
    if (!QUESTION_STATUS_SET.has(status)) throw new Error(`Geçersiz soru durumu: ${status}`);
    const question = this.getQuestion(id);
    if (!question) throw new Error("Soru bulunamadı.");
    let nextClaimId = question.claimId;
    if (claimId !== undefined) {
      if (claimId) {
        const claim = this.getClaim(claimId);
        if (!claim) throw new Error(`İddia bulunamadı: ${claimId}`);
        if (claim.projectId !== question.projectId) throw new Error("İddia başka bir projeye ait.");
        nextClaimId = claim.id;
        // Kanıta bağlanan soru cevaplanmış sayılır.
        status = "answered";
      } else {
        nextClaimId = null;
      }
    }
    this.db
      .prepare("UPDATE questions SET status = ?, claim_id = ?, updated_at = ? WHERE id = ?")
      .run(status, nextClaimId, nowIso(), id);
    this.touchProject(question.projectId);
    return this.getQuestion(id);
  }

  deleteQuestion(id) {
    return this.db.prepare("DELETE FROM questions WHERE id = ?").run(id).changes > 0;
  }

  // ------------------------------------------------------------- conflicts

  // Aynı konuya (sayısız normalize metin) sahip iddialardan sayısal değerleri
  // farklı olanları yan yana döndürür.
  findClaimConflicts(projectId) {
    const claims = this.listClaims(projectId, { limit: 1000 });
    const groups = new Map();
    for (const claim of claims) {
      const key = claimTopicKey(claim.statement);
      if (!key) continue;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(claim);
    }
    const conflicts = [];
    for (const [topic, group] of groups) {
      if (group.length < 2) continue;
      const values = group.map(claimNumericValue).filter((n) => n != null);
      const distinct = new Set(values.map((n) => Math.round(n * 1e6))).size;
      if (values.length >= 2 && distinct >= 2) {
        const evidenceIds = [...new Set(group.flatMap((claim) => claim.evidenceIds || []))];
        const evidence = evidenceIds.map((id) => this.getEvidence(id)).filter(Boolean);
        conflicts.push({
          topic,
          claims: group,
          evidence: evidence.map((ev) => ({
            id: ev.id,
            title: ev.title,
            source: ev.source,
            kind: ev.kind,
            capturedAt: ev.capturedAt,
          })),
        });
      }
    }
    return conflicts;
  }

  // Verilen iddiaları çelişki olarak işaretler; değerler/kaynaklar değişmez.
  markClaimConflicts(projectId, claimIds = []) {
    if (!this.getProject(projectId)) throw new Error("Proje bulunamadı.");
    const ids = [...new Set((Array.isArray(claimIds) ? claimIds : []).filter(Boolean))];
    let count = 0;
    for (const id of ids) {
      const claim = this.getClaim(id);
      if (!claim || claim.projectId !== projectId) continue;
      this.setClaimStatus(id, "conflict");
      count += 1;
    }
    return count;
  }

  // -------------------------------------------------------------------- stats

  stats(projectId) {
    const count = (table) =>
      Number(this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`).get(projectId)?.n || 0);
    return {
      evidence: count("evidence"),
      claims: count("claims"),
      codeArtifacts: count("code_artifacts"),
      chatMessages: count("chat_messages"),
      activityEvents: count("activity_events"),
    };
  }
}
