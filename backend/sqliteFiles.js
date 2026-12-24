// Decompile Studio — SQLite dosyaları için ortak bütünlük ve taşıma yardımcıları.

import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

const PARTS = ["", "-wal", "-shm"];

/** SQLITE_CORRUPT (11) veya SQLITE_NOTADB (26). */
export const isCorruptError = (err) =>
  [11, 26].includes(Number(err?.errcode) & 0xff) || /malformed|not a database/i.test(err?.message || String(err ?? ""));

/** Temiz kapanışta SQLite `-wal` dosyasını siler; dolu kalması çökme demektir. */
export function wasClosedUncleanly(dbPath) {
  return (fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0;
}

/** Dosya hasarlıysa false; kilit gibi diğer hatalar yukarı fırlatılır. */
export function isIntact(dbPath) {
  let db;
  try {
    db = new DatabaseSync(dbPath);
    db.exec("PRAGMA busy_timeout = 5000");
    return db.prepare("PRAGMA quick_check(1)").get().quick_check === "ok";
  } catch (err) {
    if (isCorruptError(err)) return false;
    throw err;
  } finally {
    db?.close();
  }
}

export function removeDb(dbPath) {
  for (const part of PARTS) fs.rmSync(dbPath + part, { force: true });
}

export function moveDb(from, to) {
  for (const part of PARTS) if (fs.existsSync(from + part)) fs.renameSync(from + part, to + part);
}

/** Tutarlı kopya: yarım kalan kopya hedef adıyla asla görünmez. */
export function vacuumInto(sourcePath, targetPath) {
  const tmp = `${targetPath}.tmp`;
  fs.rmSync(tmp, { force: true });
  const db = new DatabaseSync(sourcePath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare("VACUUM INTO ?").run(tmp);
  } finally {
    db.close();
  }
  fs.renameSync(tmp, targetPath);
}
