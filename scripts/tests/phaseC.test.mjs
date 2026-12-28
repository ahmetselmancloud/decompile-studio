import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { compareVersions } from "../../backend/versionCompare.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { CodeEvidenceStore } from "../../backend/codeExtractor.js";

const stream = () => import("../../ui/lib/stream.js");
const fold = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase());

async function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "phasec-"));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
}

const withStore = (fn) => withTemp(async (dir) => {
  const dbPath = join(dir, "index.db");
  const store = new BinaryIndexStore({ dbPath });
  try {
    const id = store.upsertModule({ path: join(dir, "a.dll"), quickFingerprint: "f1" }).id;
    await fn(store, id, dbPath);
  } finally { store.close(); }
});

function withRaw(dbPath, fn) {
  const db = new DatabaseSync(dbPath);
  try { db.exec("PRAGMA busy_timeout = 5000"); return fn(db); } finally { db.close(); }
}

const finish = (store, id) => store.finishL2(id, { codeRatio: 1, stringRatio: 1 });
const addStrings = (store, id, values) =>
  store.replaceStringsBatch(id, values.map((value, i) => ({ rva: 0x1000 + i * 32, value })));

function assertSearch(store, id, values, query) {
  const res = store.searchStrings({ moduleId: id, query, limit: 100 });
  const expected = values.filter((v) => fold(v).includes(fold(query))).sort();
  assert.deepEqual(res.items.map((x) => x.value).sort(), expected, `sorgu: ${query}`);
  assert.equal(res.total, expected.length, `toplam: ${query}`);
}

async function compareFiles(dir, pairs) {
  const oldDir = join(dir, "old");
  const newDir = join(dir, "new");
  mkdirSync(oldDir);
  mkdirSync(newDir);
  for (const [name, before, after] of pairs) {
    writeFileSync(join(oldDir, name), before);
    writeFileSync(join(newDir, name), after);
  }
  return compareVersions({ oldDir, newDir });
}

test("sürüm farkı saf referansla aynı", () => withTemp(async (dir) => {
  let seed = 12345;
  const rand = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const words = ['"__proto__"', '"constructor"', '"merhaba"', '"dünya nasıl"', "1,5", "1.5", "-7", "7", "-2,25"];
  const make = () => Array.from({ length: 200 }, () => {
    const r = rand(4);
    if (r === 0) return words[rand(words.length)];
    if (r === 1) return `"metin ${rand(80)}"`;
    return String(rand(300) - 100);
  }).join(" ");
  const pairs = Array.from({ length: 5 }, (_, i) => [`f${i}.txt`, make(), `${make()} ${9000 + i}`]);
  pairs.push(["ozel.txt", '1,5 -3 "eski metin"', '1.5 3 3 -4 -4 "__proto__" "constructor" "__proto__"']);
  const result = await compareFiles(dir, pairs);
  const nums = (s) => (s.match(/-?\d+(?:[.,]\d+)?/g) ?? []).map((x) => x.replace(",", "."));
  const strs = (s) => (s.match(/"[^"\n]{4,}"/g) ?? []).map((x) => x.slice(1, -1));
  const minus = (a, b, max) => a.filter((x) => !b.includes(x)).slice(0, max);
  assert.equal(result.changed.length, pairs.length);
  for (const [name, before, after] of pairs) {
    const hit = result.changed.find((c) => basename(c.path) === name);
    assert.ok(hit, name);
    assert.deepEqual(hit.numberDiffs, minus(nums(after), nums(before), 30), name);
    assert.deepEqual(hit.removedNumbers, minus(nums(before), nums(after), 30), name);
    assert.deepEqual(hit.stringDiffs, minus(strs(after), strs(before), 20), name);
  }
}));

test("40 bin satırlık karşılaştırma 3 sn altında", () => withTemp(async (dir) => {
  const make = (base) => Array.from({ length: 40_000 }, (_, i) => `key${i} = ${base + i} "string value ${i}"`).join("\n");
  const before = make(1_000_000);
  const after = make(2_000_000);
  const start = performance.now();
  const result = await compareFiles(dir, [["buyuk.txt", before, after]]);
  const elapsed = performance.now() - start;
  assert.ok(elapsed < 3000, `süre: ${elapsed} ms`);
  assert.equal(result.changed.length, 1);
  const [hit] = result.changed;
  assert.deepEqual(hit.numberDiffs, Array.from({ length: 30 }, (_, i) => String(2_000_000 + i)));
  assert.deepEqual(hit.removedNumbers, Array.from({ length: 30 }, (_, i) => String(1_000_000 + i)));
  assert.deepEqual(hit.stringDiffs, []);
}));

test("0 sonuçta tam tablo taraması yok", () => withStore((store, id, dbPath) => {
  const values = ["gizli_deger", "baska_kayit"];
  addStrings(store, id, values);
  withRaw(dbPath, (db) => {
    const row = db.prepare("SELECT id FROM strings WHERE value = ?").get(values[0]);
    db.prepare("INSERT INTO strings_fts(strings_fts, rowid, value) VALUES('delete', ?, ?)").run(row.id, values[0]);
  });
  assertSearch(store, id, values, values[0]);
  finish(store, id);
  assert.equal(store.searchStrings({ moduleId: id, query: values[0], limit: 10 }).total, 0);
  assertSearch(store, id, values, values[1]);
}));

test("kısa sorgular ve joker karakterler", () => withStore((store, id) => {
  const values = ["ok tamam", "abc", "🔑anahtar", "%50 indirim", "50 indirim", "a_b", "axb"];
  addStrings(store, id, values);
  finish(store, id);
  for (const q of ["a", "ok", "OK", "🔑a", "%", "_", "%5", "a_", "a_b"]) assertSearch(store, id, values, q);
}));

test("Türkçe harflerde yalnız ASCII katlama", () => withStore((store, id) => {
  const values = ["İSTANBUL Şubesi", "istanbul şubesi", "ISPARTA", "ısparta", "Isparta", "isparta",
    "Çıkış yapılıyor", "ÇIKIŞ", "çıkış", "Iğdır", "iğdir", "İğdir", "ığdır"];
  addStrings(store, id, values);
  finish(store, id);
  const queries = ["İSTANBUL", "istanbul", "ISTANBUL", "ısparta", "ISPARTA", "isparta",
    "çıkış", "ÇIKIŞ", "Çıkış", "ığdır", "İğdir", "şube"];
  for (const q of queries) assertSearch(store, id, values, q);
}));

test("ad çözümleme ve ad dizini", () => withStore((store, id, dbPath) => {
  const names = ["InitDevice", "İşlemBaşlat", "ışıkAç", "IŞIKAÇ", ...Array.from({ length: 200 }, (_, i) => `Fonk_${i}`)];
  const funcs = names.map((name, i) => ({ rva: 0x1000 + i * 16, endRva: 0x1008 + i * 16, name }));
  store.replaceFunctionsBatch(id, funcs);
  finish(store, id);
  const queries = ["initdevice", "INITDEVICE", "İşlembaşlat", "işlembaşlat", "ışıkaç", "ışıkAÇ", "IŞIKAÇ", "fonk_199"];
  for (const q of queries) {
    const expected = funcs.find((f) => fold(f.name) === fold(q))?.rva ?? null;
    assert.equal(store.resolveRva(id, q), expected, `ad: ${q}`);
  }
  assert.equal(store.resolveRva(id, "işlembaşlat"), null);
  const plan = withRaw(dbPath, (db) => db.prepare(
    "EXPLAIN QUERY PLAN SELECT rva FROM functions WHERE module_id = 1 AND name = 'x' COLLATE NOCASE AND is_external = 0 LIMIT 1",
  ).all());
  assert.ok(plan.some((r) => r.detail.includes("idx_fn_name")), JSON.stringify(plan));
}));

test("kenar tablosu: şema, tekillik, sıra", () => withStore((store, id, dbPath) => {
  const edge = (siteRva, dstRva) => ({ srcRva: 0x100, dstRva, kind: "call", siteRva });
  const sorted = [edge(0x101, 0x900), edge(0x105, 0x500), edge(0x109, 0x800), edge(0x10d, 0x200), edge(0x111, 0x700)];
  const batch = [3, 0, 4, 2, 1, 3].map((i) => sorted[i]);
  store.replaceEdgesBatch(id, batch);
  store.replaceEdgesBatch(id, batch);
  finish(store, id);
  assert.equal(store.countRows(id, "edges"), sorted.length);
  const got = store.listEdges(id, 0x100, { direction: "from" })
    .map(({ srcRva, dstRva, kind, siteRva }) => ({ srcRva, dstRva, kind, siteRva }));
  assert.deepEqual(got, sorted);
  withRaw(dbPath, (db) => {
    const master = db.prepare("SELECT sql FROM sqlite_master WHERE type = ? AND name = ?");
    assert.match(master.get("table", "edges").sql, /WITHOUT ROWID/i);
    assert.equal(master.get("index", "idx_edge_src"), undefined);
    assert.equal(db.prepare("PRAGMA user_version").get().user_version, 7);
  });
}));

test("kod listesi özeti gövde taşımaz, tam kayıt ayrı okunur", () => {
  const store = new CodeEvidenceStore();
  const codes = new Map();
  for (let i = 0; i < 60; i++) {
    const code = `// ${i}\n`.padEnd(10_000, "x");
    codes.set(store.addArtifact({ title: `Kanıt ${i}`, source: "test", language: "js", code, meta: { origin: "agent" } }).id, code);
  }
  const [first] = codes.keys();
  store.toggleBasket(first);
  const summary = store.getSummary();
  assert.ok(JSON.stringify(summary).length < 30_000);
  assert.deepEqual(summary.basketIds, [first]);
  assert.deepEqual(summary.items.map((i) => i.id), store.getState().items.map((i) => i.id));
  for (const item of summary.items) {
    assert.equal("code" in item, false);
    assert.equal(item.meta.origin, "agent");
    assert.ok(item.title && item.source && item.language && item.updatedAt);
    assert.equal(store.getArtifact(item.id).code, codes.get(item.id));
  }
  assert.equal(store.getArtifact("yok"), null);
});

test("akış çizimi en çok 100 ms'de bir çalışır ve son metni kaçırmaz", async (t) => {
  const { throttle } = await stream();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  let text = 0;
  const drawn = [];
  const draw = throttle(() => drawn.push(text), 100);
  for (let i = 1; i <= 100; i++) {
    text = i;
    draw();
    t.mock.timers.tick(10);
  }
  t.mock.timers.tick(200);
  assert.ok(drawn.length >= 9 && drawn.length <= 12, `${drawn.length} çizim`);
  assert.equal(drawn[0], 1);
  assert.equal(drawn.at(-1), 100);
});

test("günlük tavanı eski satırları tam satır olarak budar", async () => {
  const { capLog } = await stream();
  assert.equal(capLog("a\nb"), "a\nb");
  let log = "";
  for (let i = 0; i < 5000; i++) {
    log = capLog(`${log}\nsatir ${i} dolgu dolgu`);
    assert.ok(log.length <= 40_000);
  }
  assert.ok(log.endsWith("satir 4999 dolgu dolgu"));
  assert.match(log.split("\n")[0], /^satir \d+ dolgu dolgu$/);
  assert.equal(capLog("x".repeat(50_000)).length, 40_000);
  assert.equal(capLog(`${"x".repeat(50_000)}\n`).length, 40_000);
});

test("hızlı seçimde yalnızca son seçilen kod ekrana gelir", async () => {
  const { latestOnly } = await stream();
  const waiting = [];
  const load = latestOnly((key) => new Promise((resolve, reject) => waiting.push({ key, resolve, reject })));
  const slow = load("a");
  const fast = load("b");
  waiting[1].resolve("B");
  assert.deepEqual(await fast, { value: "B" });
  waiting[0].resolve("A");
  assert.equal(await slow, null);
  const stale = load("c");
  const current = load("c");
  waiting[2].reject(new Error("eski hata"));
  assert.equal(await stale, null);
  waiting[3].reject(new Error("güncel hata"));
  await assert.rejects(current, /güncel hata/);
});
