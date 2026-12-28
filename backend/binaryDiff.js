// binaryDiff.js — iki ikili indeks arasında fonksiyon ve satır düzeyinde fark analizi
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { isReaCoreAvailable, diffIndexes } from "./reaCoreBridge.js";
import { BinaryIndexStore } from "./binaryIndexStore.js";

const REQUIRED_INDEX_TABLES = ["modules", "functions", "edges", "edges_in", "strings"];

export function validateIndexDbReadOnly(dbPath) {
  let db;
  let tables;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all();
    tables = new Set(rows.map((row) => row.name));
  } catch (cause) {
    throw new Error(`Geçerli bir SQLite indeks veritabanı değil: ${dbPath}`, { cause });
  } finally {
    try { db?.close(); } catch { /* ignore */ }
  }
  if (!REQUIRED_INDEX_TABLES.every((name) => tables.has(name))) {
    throw new Error(`Bu SQLite dosyası Decompile Studio indeksi değil (gerekli tablolar eksik): ${dbPath}`);
  }
}

const PAGE_SIZE = 1000;
const MIN_SCORE = 0.55;
const MAX_STRING_DF = 50;
const AUTO_NAME = /^(?:(?:sub|fun|func|fn|loc|nullsub|unknown|thunk)(?:_+(?:0x)?[0-9a-f]+)?|(?:0x)?[0-9a-f]+)$/i;
const ORDER = { changed: 0, added: 1, removed: 2, moved: 3, uncomparable: 4, exact: 5 };

const toLines = (text) => (text ? String(text).replace(/\r?\n$/, "").split(/\r?\n/) : []);

export function diffLineTexts(oldText = "", newText = "", { maxLines = 1500 } = {}) {
  let a = toLines(oldText);
  let b = toLines(newText);
  const truncated = a.length > maxLines || b.length > maxLines;
  if (truncated) [a, b] = [a.slice(0, maxLines), b.slice(0, maxLines)];

  const hunks = [];
  let added = 0;
  let removed = 0;
  const same = (i, j) => hunks.push({ type: "same", oldLine: i + 1, newLine: j + 1, text: a[i] });
  const del = (i) => { removed++; hunks.push({ type: "del", oldLine: i + 1, newLine: null, text: a[i] }); };
  const add = (j) => { added++; hunks.push({ type: "add", oldLine: null, newLine: j + 1, text: b[j] }); };

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) { endA--; endB--; }

  for (let i = 0; i < start; i++) same(i, i);
  const n = endA - start;
  const m = endB - start;
  const width = m + 1;
  const dp = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * width + j] = a[start + i] === b[start + j]
        ? dp[(i + 1) * width + j + 1] + 1
        : Math.max(dp[(i + 1) * width + j], dp[i * width + j + 1]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[start + i] === b[start + j]) same(start + i++, start + j++);
    else if (dp[(i + 1) * width + j] >= dp[i * width + j + 1]) del(start + i++);
    else add(start + j++);
  }
  while (i < n) del(start + i++);
  while (j < m) add(start + j++);
  for (let k = 0; endA + k < a.length; k++) same(endA + k, endB + k);

  return { hunks, added, removed, truncated };
}

async function loadSide(store, requestedId, signal) {
  const moduleId = requestedId ?? 1;
  const mod = await store.getModuleById(moduleId);
  if (!mod) throw new Error(`Modül bulunamadı: ${moduleId}`);

  const byRva = new Map();
  for (let offset = 0; ;) {
    signal?.throwIfAborted();
    const page = await store.queryExplorerItems({ moduleId, offset, limit: PAGE_SIZE });
    const rows = Array.isArray(page) ? page : page?.items ?? [];
    const before = byRva.size;
    for (const row of rows) {
      if (row.rva == null || row.isExternal) continue;
      if (!byRva.has(row.rva)) byRva.set(row.rva, row);
    }
    const fresh = byRva.size - before;
    offset += rows.length;
    const externalOnly = rows.length > 0 && rows.every((r) => r.isExternal || r.rva == null);
    if (!rows.length || (!fresh && !externalOnly) || (page?.total != null && offset >= page.total)) break;
  }
  return { moduleId, mod, functions: [...byRva.values()] };
}

const meaningfulName = (fn) => {
  const name = fn.name || fn.indexName;
  return name && !AUTO_NAME.test(name) ? name : null;
};

function groupBy(list, keyOf) {
  const groups = new Map();
  for (const item of list) {
    const key = keyOf(item);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(item);
  }
  return groups;
}

async function stringSet(store, moduleId, rva) {
  const rows = (await store.getFunctionStrings(moduleId, rva, 64)) ?? [];
  return new Set(rows.map((s) => (typeof s === "string" ? s : s?.value ?? s?.text ?? s?.string)).filter(Boolean));
}

async function matchStructural(oldStore, newStore, oldSide, newSide, oldLeft, newLeft, pair, signal) {
  const newSets = new Map();
  const index = new Map();
  for (const fn of newLeft) {
    signal?.throwIfAborted();
    const set = await stringSet(newStore, newSide.moduleId, fn.rva);
    newSets.set(fn, set);
    for (const s of set) {
      if (!index.has(s)) index.set(s, []);
      index.get(s).push(fn);
    }
  }
  const candidates = [];
  for (const oldFn of oldLeft) {
    signal?.throwIfAborted();
    const set = await stringSet(oldStore, oldSide.moduleId, oldFn.rva);
    const shared = new Map();
    for (const s of set) {
      const hits = index.get(s);
      if (!hits || hits.length > MAX_STRING_DF) continue;
      for (const fn of hits) shared.set(fn, (shared.get(fn) ?? 0) + 1);
    }
    for (const [newFn, count] of shared) {
      const jaccard = count / (set.size + newSets.get(newFn).size - count);
      const sizes = [oldFn.size ?? 0, newFn.size ?? 0];
      const ratio = Math.max(...sizes) ? Math.min(...sizes) / Math.max(...sizes) : 0;
      const score = 0.7 * jaccard + 0.3 * ratio;
      if (score >= MIN_SCORE) candidates.push({ oldFn, newFn, score });
    }
  }
  candidates.sort((x, y) => y.score - x.score);
  for (const { oldFn, newFn, score } of candidates) pair(oldFn, newFn, "structural", score);
}

export async function diffStores({ oldStore, newStore, oldModuleId = null, newModuleId = null, limit = 500, signal = null } = {}) {
  const oldSide = await loadSide(oldStore, oldModuleId, signal);
  const newSide = await loadSide(newStore, newModuleId, signal);
  const usedOld = new Set();
  const usedNew = new Set();
  const all = [];
  const item = (status, method, confidence, o, n, ambiguous = false) => ({
    status, method, confidence, ambiguous: Boolean(ambiguous),
    oldRva: o?.rva ?? null, newRva: n?.rva ?? null,
    oldName: o ? o.name || o.indexName || null : null,
    newName: n ? n.name || n.indexName || null : null,
    oldSize: o?.size ?? null, newSize: n?.size ?? null,
    bodyHash: n?.bodyHash ?? o?.bodyHash ?? null,
    lib: n?.lib ?? o?.lib ?? null,
  });
  const pair = (o, n, method, confidence, ambiguous = false) => {
    if (usedOld.has(o) || usedNew.has(n)) return;
    usedOld.add(o);
    usedNew.add(n);
    const bothEmpty = !o.bodyHash && !n.bodyHash;
    const identical = o.bodyHash && o.bodyHash === n.bodyHash;
    const status = method === "symbol_name" && bothEmpty
      ? "uncomparable"
      : identical
        ? (o.rva === n.rva ? "exact" : "moved")
        : "changed";
    all.push(item(status, method, Math.round(confidence * 1000) / 1000, o, n, ambiguous));
  };
  const oldLeft = () => oldSide.functions.filter((f) => !usedOld.has(f));
  const newLeft = () => newSide.functions.filter((f) => !usedNew.has(f));
  const matchUnique = (keyOf, method, confidence) => {
    const newGroups = groupBy(newLeft(), keyOf);
    for (const [key, olds] of groupBy(oldLeft(), keyOf)) {
      const news = newGroups.get(key);
      if (olds.length === 1 && news?.length === 1) pair(olds[0], news[0], method, confidence, false);
    }
  };

  const oldHashes = groupBy(oldSide.functions, (f) => f.bodyHash);
  const newHashes = groupBy(newSide.functions, (f) => f.bodyHash);
  const ambiguousHashSet = new Set(
    [...new Set([...oldHashes.keys(), ...newHashes.keys()])]
      .filter((h) => oldHashes.get(h)?.length > 1 || newHashes.get(h)?.length > 1),
  );
  const ambiguousHashes = ambiguousHashSet.size;

  // Aşama 1: global tekil bodyHash.
  matchUnique((f) => f.bodyHash, "body_hash", 1);

  // Aşama 2: tekil anlamlı sembol adı (yinelenen gövdeli adlandırılmış fonksiyonları RVA sırasından önce eşler).
  matchUnique(meaningfulName, "symbol_name", 0.95);

  // Aşama 0a: kalan yinelenen bodyHash'lerde aynı RVA eşlemesi (ambiguous: true → not taşımasına girmez).
  const exactKey = (f) => `${f.bodyHash}\0${f.rva}`;
  const exactNew = new Map();
  for (const fn of newLeft()) {
    if (fn.bodyHash && !exactNew.has(exactKey(fn))) exactNew.set(exactKey(fn), fn);
  }
  for (const o of oldLeft()) {
    if (!o.bodyHash) continue;
    const n = exactNew.get(exactKey(o));
    if (n && !usedNew.has(n)) {
      const isAmb = ambiguousHashSet.has(o.bodyHash);
      pair(o, n, isAmb ? "body_hash_rva" : "body_hash", isAmb ? 0.85 : 1, isAmb);
    }
  }

  // Aşama 0b: kalan eşit adetli yinelenen bodyHash grupları (RVA sırasıyla, belirsiz etiketli).
  const oldBuckets = groupBy(oldLeft(), (f) => f.bodyHash);
  const newBuckets = groupBy(newLeft(), (f) => f.bodyHash);
  const byRva = (a, b) => a.rva - b.rva;
  for (const [hash, olds] of oldBuckets) {
    const news = newBuckets.get(hash);
    if (!hash || !news || olds.length !== news.length) continue;
    const isAmb = olds.length > 1 || ambiguousHashSet.has(hash);
    const sortedOld = [...olds].sort(byRva);
    const sortedNew = [...news].sort(byRva);
    for (let k = 0; k < sortedOld.length; k++) {
      pair(sortedOld[k], sortedNew[k], isAmb ? "body_hash_bucket" : "body_hash", isAmb ? 0.65 : 1, isAmb);
    }
  }
  await matchStructural(oldStore, newStore, oldSide, newSide, oldLeft(), newLeft(), pair, signal);
  for (const fn of oldLeft()) all.push(item("removed", null, 0, fn, null));
  for (const fn of newLeft()) all.push(item("added", null, 0, null, fn));

  const summary = { exact: 0, moved: 0, changed: 0, added: 0, removed: 0, uncomparable: 0, ambiguousHashes };
  for (const entry of all) summary[entry.status]++;
  const items = all.sort((x, y) => ORDER[x.status] - ORDER[y.status]).slice(0, Math.max(0, limit));
  for (const entry of items) {
    signal?.throwIfAborted();
    const before = entry.oldRva == null ? null : Number(await oldStore.countCallers(oldSide.moduleId, entry.oldRva)) || 0;
    const after = entry.newRva == null ? null : Number(await newStore.countCallers(newSide.moduleId, entry.newRva)) || 0;
    entry.oldCallers = before;
    entry.newCallers = after;
    entry.callerDelta = before != null && after != null ? after - before : null;
  }

  const describe = ({ moduleId, mod, functions }) => ({
    moduleId,
    name: mod.displayName ?? mod.name ?? mod.moduleName ?? null,
    fingerprint: mod.quickFingerprint ?? mod.fingerprint ?? mod.sha256 ?? null,
    functionCount: functions.length,
  });
  return { ok: true, engine: "js", old: describe(oldSide), new: describe(newSide), summary, items };
}

export async function compareBinaryIndexes({ oldDb, newDb, oldModuleId = null, newModuleId = null, limit = 500, signal = null } = {}) {
  signal?.throwIfAborted();
  for (const db of [oldDb, newDb]) {
    if (!db || (typeof db === "string" && db !== ":memory:" && !existsSync(db))) {
      throw new Error(`İndeks veritabanı bulunamadı: ${db}`);
    }
  }
  const onDisk = [oldDb, newDb].every((db) => typeof db === "string" && db !== ":memory:");
  for (const db of [oldDb, newDb]) {
    if (typeof db === "string" && db !== ":memory:") validateIndexDbReadOnly(db);
  }
  if (onDisk && (await isReaCoreAvailable())) {
    const result = await diffIndexes({ oldDb, newDb, oldModule: oldModuleId, newModule: newModuleId, limit, signal });
    if (result?.ok === true) return result;
    throw new Error(result?.reason || result?.error || "rea-core diff başarısız.");
  }
  let oldStore;
  let newStore;
  try {
    oldStore = new BinaryIndexStore({ dbPath: oldDb, readOnly: oldDb !== ":memory:" });
    newStore = new BinaryIndexStore({ dbPath: newDb, readOnly: newDb !== ":memory:" });
    return await diffStores({ oldStore, newStore, oldModuleId, newModuleId, limit, signal });
  } finally {
    try { await oldStore?.close?.(); } finally { await newStore?.close?.(); }
  }
}

export async function relocateDiffAnnotations({
  annotations, oldFingerprint, newFingerprint, diffReport, newStore = null, newModuleId = null,
}) {
  const ambiguous = diffReport?.summary?.ambiguousHashes ?? 0;
  const records = await annotations.list(oldFingerprint);
  let byHash;
  if (typeof newStore?.rvasByBodyHash === "function" && newModuleId != null) {
    const hashes = (Array.isArray(records) ? records : [...(records ?? [])])
      .map((r) => String(r?.bodyHash ?? r?.body_hash ?? "").split("+")[0])
      .filter(Boolean);
    byHash = hashes.length ? newStore.rvasByBodyHash(newModuleId, hashes) : new Map();
  } else {
    byHash = new Map();
    const duplicates = new Set();
    for (const { method, ambiguous: isAmbiguous, oldRva, newRva, bodyHash } of diffReport?.items ?? []) {
      if (method !== "body_hash" || isAmbiguous || oldRva == null || newRva == null || !bodyHash) continue;
      if (byHash.has(bodyHash)) duplicates.add(bodyHash);
      byHash.set(bodyHash, [newRva]);
    }
    for (const hash of duplicates) byHash.delete(hash);
  }
  if (!(records?.length ?? records?.size) || !byHash.size) return { moved: 0, conflicts: 0, ambiguous };

  const result = await annotations.relocate(newFingerprint, oldFingerprint, byHash);
  const count = (value) => (Array.isArray(value) ? value.length : Number(value) || 0);
  return typeof result === "number"
    ? { moved: result, conflicts: 0, ambiguous }
    : { moved: count(result?.moved), conflicts: count(result?.conflicts), ambiguous };
}

export function renderBinaryDiffMarkdown(report) {
  if (!report?.ok) return `# İkili Fark Raporu\n\nRapor üretilemedi: ${report?.error ?? "bilinmeyen hata"}`;
  const s = report.summary ?? {};
  const cell = (value) => String(value ?? "-").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
  const hex = (rva) => (rva == null ? "-" : typeof rva === "string" ? rva : `0x${rva.toString(16)}`);
  const lines = [
    "# İkili Fark Raporu", "",
    `- Eski: ${cell(report.old?.name)} (${report.old?.functionCount ?? "-"} fonksiyon)`,
    `- Yeni: ${cell(report.new?.name)} (${report.new?.functionCount ?? "-"} fonksiyon)`,
    `- Motor: ${report.engine ?? "-"}`, "",
    "## Özet", "",
    "| Aynı | Taşınan | Değişen | Eklenen | Silinen | Belirsiz hash |",
    "|---:|---:|---:|---:|---:|---:|",
    `| ${[s.exact, s.moved, s.changed, s.added, s.removed, s.ambiguousHashes].map((v) => v ?? 0).join(" | ")} |`,
  ];
  for (const [status, title] of [["changed", "Değişen"], ["added", "Eklenen"], ["removed", "Silinen"]]) {
    const rows = (report.items ?? []).filter((i) => i.status === status).slice(0, 40);
    if (!rows.length) continue;
    lines.push("", `## ${title} fonksiyonlar`, "", "| Ad | Eski RVA | Yeni RVA | callerDelta |", "|---|---|---|---:|");
    for (const i of rows) {
      const delta = i.callerDelta > 0 ? `+${i.callerDelta}` : i.callerDelta ?? 0;
      lines.push(`| ${cell(i.newName ?? i.oldName)} | ${hex(i.oldRva)} | ${hex(i.newRva)} | ${delta} |`);
    }
  }
  return lines.join("\n");
}
