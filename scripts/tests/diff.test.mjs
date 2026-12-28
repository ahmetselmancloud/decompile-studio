// scripts/tests/diff.test.mjs — Binary Diff motoru ve kütüphane eşleme doğrulaması
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  diffLineTexts,
  diffStores,
  compareBinaryIndexes,
  relocateDiffAnnotations,
  renderBinaryDiffMarkdown,
} from "../../backend/binaryDiff.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { AnnotationStore } from "../../backend/annotationStore.js";
import { isReaCoreAvailable, diffIndexes } from "../../backend/reaCoreBridge.js";
import { libraryFactor } from "../../backend/hybridRetrieval.js";

const findItem = (report, side, rva) =>
  report.items.find((i) => Number(side === "old" ? i.oldRva : i.newRva) === rva);

const fn = (rva, size, name) => ({
  rva,
  endRva: rva + size,
  size,
  name,
  nameSource: name.startsWith("sub_") ? "auto" : "symbol",
  isExternal: false,
});

const call = (srcRva, dstRva, siteRva) => ({
  srcRva, dstRva, kind: "call_direct", confidence: 1, siteRva,
});

const stringRef = (srcRva, dstRva, siteRva) => ({
  srcRva, dstRva, kind: "string_xref", confidence: 1, siteRva,
});

const UNIQUE_A = 'config.yaml: missing required key "endpoint"';
const UNIQUE_B = "retry budget exhausted for upstream shard";

const OLD_FIXTURE = {
  label: "old",
  functions: [
    fn(0x1000, 0x80, "init_config"),
    fn(0x2000, 0x60, "parse_header"),
    fn(0x3000, 0x120, "validate_license"),
    fn(0x4000, 0x90, "sub_4000"),
    fn(0x5000, 0x40, "legacy_telemetry"),
    fn(0x7000, 0x20, "sub_7000"),
    fn(0x7100, 0x20, "sub_7100"),
  ],
  hashes: [
    [0x1000, "hash-exact"],
    [0x2000, "hash-moved"],
    [0x3000, "hash-license-v1"],
    [0x4000, "hash-struct-v1"],
    [0x5000, "hash-removed"],
    [0x7000, "hash-duplicate"],
    [0x7100, "hash-duplicate"],
  ],
  strings: [
    { rva: 0x9000, value: UNIQUE_A },
    { rva: 0x9100, value: UNIQUE_B },
  ],
  edges: [
    call(0x1000, 0x2000, 0x1010),
    call(0x1000, 0x3000, 0x1020),
    stringRef(0x4000, 0x9000, 0x4010),
    stringRef(0x4000, 0x9100, 0x4020),
  ],
};

const NEW_FIXTURE = {
  label: "new",
  functions: [
    fn(0x1000, 0x80, "init_config"),
    fn(0x2400, 0x60, "parse_header"),
    fn(0x3000, 0x130, "validate_license"),
    fn(0x4800, 0x94, "sub_4800"),
    fn(0x6000, 0x300, "oauth_refresh"),
    fn(0x7800, 0x20, "sub_7800"),
    fn(0x7900, 0x20, "sub_7900"),
  ],
  hashes: [
    [0x1000, "hash-exact"],
    [0x2400, "hash-moved"],
    [0x3000, "hash-license-v2"],
    [0x4800, "hash-struct-v2"],
    [0x6000, "hash-added"],
    [0x7800, "hash-duplicate"],
    [0x7900, "hash-duplicate"],
  ],
  strings: [
    { rva: 0xa000, value: UNIQUE_A },
    { rva: 0xa100, value: UNIQUE_B },
  ],
  edges: [
    call(0x1000, 0x3000, 0x1020),
    call(0x2400, 0x3000, 0x2410),
    stringRef(0x4800, 0xa000, 0x4810),
    stringRef(0x4800, 0xa100, 0x4820),
  ],
};

function seed(dbPath, fixture) {
  const store = new BinaryIndexStore({ dbPath });
  const { id } = store.upsertModule({
    path: `/fixtures/${fixture.label}/app.exe`,
    displayName: "app.exe",
    format: "pe",
    arch: "x64",
    fileSize: 65536,
    mtimeMs: 1_700_000_000_000,
    quickFingerprint: `fp-${fixture.label}`,
  });
  store.replaceFunctionsBatch(id, fixture.functions);
  store.setBodyHashes(id, fixture.hashes.map(([rva, hash]) => ({ rva, hash })));
  store.replaceStringsBatch(id, fixture.strings);
  store.replaceEdgesBatch(id, fixture.edges);
  return { store, id };
}

async function withStores(run) {
  const older = seed(":memory:", OLD_FIXTURE);
  const newer = seed(":memory:", NEW_FIXTURE);
  try {
    const report = await diffStores({
      oldStore: older.store,
      newStore: newer.store,
      oldModuleId: older.id,
      newModuleId: newer.id,
      limit: 1000,
    });
    await run(report);
  } finally {
    older.store.close();
    newer.store.close();
  }
}

function assertCoreStatuses(report) {
  assert.equal(report.ok, true);
  assert.equal(report.summary.exact, 1);
  assert.equal(report.summary.moved, 3);
  assert.equal(report.summary.changed, 2);
  assert.equal(report.summary.added, 1);
  assert.equal(report.summary.removed, 1);
  assert.equal(report.summary.ambiguousHashes, 1);

  const moved = findItem(report, "old", 0x2000);
  assert.equal(moved?.status, "moved");
  assert.equal(moved?.newRva, 0x2400);

  const byName = findItem(report, "old", 0x3000);
  assert.equal(byName?.status, "changed");
  assert.equal(byName?.newRva, 0x3000);

  const structural = findItem(report, "old", 0x4000);
  assert.equal(structural?.status, "changed");
  assert.equal(structural?.method, "structural");
  assert.equal(structural?.newRva, 0x4800);

  assert.equal(findItem(report, "old", 0x5000)?.status, "removed");
  assert.equal(findItem(report, "new", 0x6000)?.status, "added");
}

test("diffLineTexts: identical texts have no changes", () => {
  const text = "mov eax, 1\nadd eax, 2\nret";
  const result = diffLineTexts(text, text, { maxLines: 100 });
  assert.equal(result.added, 0);
  assert.equal(result.removed, 0);
  assert.equal(result.truncated, false);
  assert.equal(result.hunks.filter((r) => r.type !== "same").length, 0);
});

test("diffLineTexts: added, deleted and modified lines keep accurate line numbers", () => {
  const result = diffLineTexts("a\nb\nc\nd\ne", "a\nB\nc\ne\nf", { maxLines: 100 });
  assert.equal(result.added, 2);
  assert.equal(result.removed, 2);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.hunks.filter((r) => r.type === "del").map((r) => r.oldLine), [2, 4]);
  assert.deepEqual(result.hunks.filter((r) => r.type === "add").map((r) => r.newLine), [2, 5]);
});

test("diffLineTexts: maxLines sets the truncation flag", () => {
  const make = (prefix) => Array.from({ length: 50 }, (_, i) => `${prefix}${i}`).join("\n");
  const result = diffLineTexts(make("old"), make("new"), { maxLines: 10 });
  assert.equal(result.truncated, true);
});

test("diffStores: classifies exact, moved, changed, added, removed and callerDelta", async () => {
  await withStores((report) => {
    assert.equal(report.engine, "js");
    assertCoreStatuses(report);
    assert.equal(findItem(report, "old", 0x1000)?.status, "exact");
    assert.equal(findItem(report, "old", 0x3000)?.callerDelta, 1);
    assert.equal(findItem(report, "old", 0x2000)?.callerDelta, -1);

    const duplicates = report.items.filter(
      (i) => [0x7000, 0x7100].includes(i.oldRva) || [0x7800, 0x7900].includes(i.newRva),
    );
    assert.equal(duplicates.length, 2);
    for (const item of duplicates) {
      assert.equal(item.method, "body_hash_bucket");
      assert.equal(item.ambiguous, true);
      assert.equal(item.status, "moved");
    }
  });
});

test("P0-4: self-diff with duplicate body_hash produces zero added/removed (JS & rea-core)", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ds-self-diff-"));
  try {
    const dbPath = path.join(dir, "same.db");
    const seeded = seed(dbPath, OLD_FIXTURE);
    const jsReport = await diffStores({
      oldStore: seeded.store, newStore: seeded.store, oldModuleId: seeded.id, newModuleId: seeded.id, limit: 1000,
    });
    assert.equal(jsReport.summary.added, 0);
    assert.equal(jsReport.summary.removed, 0);
    assert.equal(jsReport.summary.changed, 0);
    assert.equal(jsReport.summary.moved, 0);
    assert.equal(jsReport.summary.exact, OLD_FIXTURE.functions.length);
    seeded.store.close();

    const diskReport = await compareBinaryIndexes({
      oldDb: dbPath, newDb: dbPath, oldModuleId: seeded.id, newModuleId: seeded.id, limit: 1000,
    });
    assert.equal(diskReport.summary.added, 0);
    assert.equal(diskReport.summary.removed, 0);
    assert.equal(diskReport.summary.changed, 0);
    assert.equal(diskReport.summary.moved, 0);
    assert.equal(diskReport.summary.exact, OLD_FIXTURE.functions.length);
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

test("P0-3: diff rejects plain-text and foreign SQLite .db files without modifying a single byte", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ds-diff-safe-"));
  try {
    const validDb = path.join(dir, "valid.db");
    const seeded = seed(validDb, OLD_FIXTURE);
    seeded.store.close();

    const plainDb = path.join(dir, "customer.db");
    const plainContent = Buffer.from("NOT A SQLITE DATABASE — MUST NOT BE DELETED\n", "utf8");
    writeFileSync(plainDb, plainContent);

    const foreignDb = path.join(dir, "foreign.db");
    const fdb = new DatabaseSync(foreignDb);
    fdb.exec("CREATE TABLE secrets(id INTEGER PRIMARY KEY, note TEXT); INSERT INTO secrets VALUES(1, 'keep');");
    fdb.close();
    const foreignBefore = readFileSync(foreignDb);

    await assert.rejects(() => compareBinaryIndexes({ oldDb: plainDb, newDb: validDb }), /SQLite/);
    assert.deepEqual(readFileSync(plainDb), plainContent, "plain-text .db bytes must stay intact");

    await assert.rejects(() => compareBinaryIndexes({ oldDb: foreignDb, newDb: validDb }), /Decompile Studio indeksi değil/);
    assert.deepEqual(readFileSync(foreignDb), foreignBefore, "foreign SQLite .db bytes must stay intact");
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

test("P0-4 regressions: duplicate-hash same-RVA stays ambiguous (no false note relocation) and named duplicates match by symbol", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ds-dup-regress-"));
  try {
    const oldDb = path.join(dir, "old.db");
    const newDb = path.join(dir, "new.db");
    const s1 = seed(oldDb, {
      label: "gdi-v1",
      functions: [
        { rva: 0x20, endRva: 0x30, size: 16, name: "sub_20", nameSource: "auto" },
        { rva: 0x30, endRva: 0x40, size: 16, name: "sub_30", nameSource: "auto" },
        { rva: 0x100, endRva: 0x110, size: 16, name: "GdipDrawEllipseI", nameSource: "export" },
        { rva: 0x200, endRva: 0x210, size: 16, name: "GdipDrawRectangleI", nameSource: "export" },
      ],
      hashes: [
        [0x20, "dup-anon"],
        [0x30, "dup-anon"],
        [0x100, "dup-named"],
        [0x200, "dup-named"],
      ],
      strings: [],
      edges: [],
    });
    const s2 = seed(newDb, {
      label: "gdi-v2",
      functions: [
        { rva: 0x20, endRva: 0x30, size: 16, name: "sub_20", nameSource: "auto" },
        { rva: 0x40, endRva: 0x50, size: 16, name: "sub_40", nameSource: "auto" },
        { rva: 0x100, endRva: 0x110, size: 16, name: "GdipDrawRectangleI", nameSource: "export" },
        { rva: 0x200, endRva: 0x210, size: 16, name: "GdipDrawEllipseI", nameSource: "export" },
      ],
      hashes: [
        [0x20, "dup-anon"],
        [0x40, "dup-anon"],
        [0x100, "dup-named"],
        [0x200, "dup-named"],
      ],
      strings: [],
      edges: [],
    });
    const jsRep = await diffStores({ oldStore: s1.store, newStore: s2.store, oldModuleId: s1.id, newModuleId: s2.id, limit: 100 });
    s1.store.close();
    s2.store.close();
    const coreRep = await compareBinaryIndexes({ oldDb, newDb, oldModuleId: s1.id, newModuleId: s2.id, limit: 100 });

    for (const report of [jsRep, coreRep]) {
      const ellipse = findItem(report, "old", 0x100);
      const rect = findItem(report, "old", 0x200);
      assert.equal(ellipse?.newName, "GdipDrawEllipseI", `${report.engine}: GdipDrawEllipseI must match itself`);
      assert.equal(rect?.newName, "GdipDrawRectangleI", `${report.engine}: GdipDrawRectangleI must match itself`);
      assert.equal(ellipse?.method, "symbol_name");
      assert.equal(rect?.method, "symbol_name");

      const dupSameRva = findItem(report, "old", 0x20);
      assert.equal(dupSameRva?.status, "exact");
      assert.equal(dupSameRva?.ambiguous, true, `${report.engine}: duplicate-hash same-RVA must stay ambiguous`);

      // Not taşıma: 0x30'daki not yanlışlıkla 0x20'ye taşınmamalı
      const adb = new DatabaseSync(":memory:");
      const annotations = new AnnotationStore(adb);
      annotations.set({ fingerprint: "fp-gdi-1", rva: 0x30, bodyHash: "dup-anon", kind: "note", value: "must not move to 0x20", author: "user" });
      const rel = await relocateDiffAnnotations({ annotations, oldFingerprint: "fp-gdi-1", newFingerprint: "fp-gdi-2", diffReport: report });
      assert.equal(rel.moved, 0, `${report.engine}: ambiguous duplicate hash must not relocate note`);
      adb.close();
    }
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

test("compareBinaryIndexes: compares real SQLite files using rea-core or js fallback", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ds-diff-"));
  try {
    const oldDb = path.join(dir, "old.db");
    const newDb = path.join(dir, "new.db");
    const older = seed(oldDb, OLD_FIXTURE);
    older.store.close();
    const newer = seed(newDb, NEW_FIXTURE);
    newer.store.close();

    const available = isReaCoreAvailable();
    const report = await compareBinaryIndexes({
      oldDb, newDb, oldModuleId: older.id, newModuleId: newer.id, limit: 1000,
    });

    assert.equal(report.engine, available ? "rea-core" : "js");
    assertCoreStatuses(report);
    assert.equal(findItem(report, "old", 0x3000)?.callerDelta, 1);
    assert.equal(findItem(report, "old", 0x2000)?.callerDelta, -1);

    if (available) {
      const direct = await diffIndexes({ oldDb, newDb, oldModule: older.id, newModule: newer.id, limit: 1000 });
      assert.deepEqual(direct.summary, report.summary);
    }

    await assert.rejects(
      () => compareBinaryIndexes({ oldDb: path.join(dir, "missing.db"), newDb }),
      /bulunamadı/,
    );
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});

test("relocateDiffAnnotations: moves unique body_hash notes and skips ambiguous hashes", async () => {
  await withStores(async (report) => {
    const db = new DatabaseSync(":memory:");
    const annotations = new AnnotationStore(db);
    try {
      annotations.set({
        fingerprint: "fp-old", rva: 0x2000, bodyHash: "hash-moved", kind: "name", value: "ParseHeaderCustom", author: "user",
      });
      annotations.set({
        fingerprint: "fp-old", rva: 0x2008, bodyHash: "hash-moved+8", kind: "note", value: "magic check", author: "user",
      });
      annotations.set({
        fingerprint: "fp-old", rva: 0x7000, bodyHash: "hash-duplicate", kind: "name", value: "AmbiguousFn", author: "user",
      });

      const res = await relocateDiffAnnotations({
        annotations, oldFingerprint: "fp-old", newFingerprint: "fp-new", diffReport: report,
      });
      assert.equal(res.moved, 2);
      assert.equal(res.conflicts, 1);
      assert.equal(res.ambiguous, 1);

      const relocated = annotations.list("fp-new");
      assert.ok(relocated.some((r) => r.rva === 0x2400 && r.value === "ParseHeaderCustom"));
      assert.ok(relocated.some((r) => r.rva === 0x2408 && r.value === "magic check"));
      assert.ok(!relocated.some((r) => r.value === "AmbiguousFn"));
    } finally {
      db.close();
    }
  });
});

test("renderBinaryDiffMarkdown: formats summary table and error fallback", async () => {
  await withStores((report) => {
    const md = renderBinaryDiffMarkdown(report);
    assert.match(md, /# İkili Fark Raporu/);
    assert.match(md, /validate_license/);
    assert.match(md, /oauth_refresh/);
    assert.match(md, /legacy_telemetry/);
  });
  const errMd = renderBinaryDiffMarkdown({ ok: false, error: "dosya bozuk" });
  assert.match(errMd, /dosya bozuk/);
});

test("libraryFactor: demotes confident library matches without dropping them", () => {
  assert.equal(libraryFactor(null), 1);
  assert.equal(libraryFactor({ lib: "", confidence: 0.0 }), 1);
  assert.ok(Math.abs(libraryFactor({ lib: "zlib", confidence: 0.95 }) - 0.24) < 1e-6);
  assert.ok(Math.abs(libraryFactor({ lib: "openssl", confidence: 1.0 }) - 0.2) < 1e-6);
  assert.ok(Math.abs(libraryFactor({ lib: "curl", confidence: 0.6 }) - 0.52) < 1e-6);
});

test("Faz B1: relocateDiffAnnotations via newStore ignores UI item cap, empty-hash symbol is uncomparable, zero-string structural matches via callees", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ds-fazb1-"));
  try {
    const oldDb = path.join(dir, "old.db");
    const newDb = path.join(dir, "new.db");
    const s1 = seed(oldDb, {
      label: "b1-old",
      functions: [
        { rva: 0x1000, endRva: 0x1040, size: 64, name: "anchor_callee", nameSource: "export" },
        { rva: 0x2000, endRva: 0x2060, size: 96, name: "sub_2000", nameSource: "auto" },
        { rva: 0x3000, endRva: 0x3010, size: 16, name: "EmptyStub", nameSource: "export" },
        { rva: 0x4000, endRva: 0x4020, size: 32, name: "sub_moved", nameSource: "auto" },
      ],
      hashes: [
        [0x1000, "hash-anchor"],
        [0x2000, "hash-nostr-v1"],
        [0x4000, "hash-moved-beyond-cap"],
      ],
      strings: [],
      edges: [{ srcRva: 0x2000, dstRva: 0x1000, kind: "call_direct", confidence: 1, siteRva: 0x2010 }],
    });
    const s2 = seed(newDb, {
      label: "b1-new",
      functions: [
        { rva: 0x1000, endRva: 0x1040, size: 64, name: "anchor_callee", nameSource: "export" },
        { rva: 0x2200, endRva: 0x2260, size: 96, name: "sub_2200", nameSource: "auto" },
        { rva: 0x3000, endRva: 0x3010, size: 16, name: "EmptyStub", nameSource: "export" },
        { rva: 0x4800, endRva: 0x4820, size: 32, name: "sub_moved_new", nameSource: "auto" },
      ],
      hashes: [
        [0x1000, "hash-anchor"],
        [0x2200, "hash-nostr-v2"],
        [0x4800, "hash-moved-beyond-cap"],
      ],
      strings: [],
      edges: [{ srcRva: 0x2200, dstRva: 0x1000, kind: "call_direct", confidence: 1, siteRva: 0x2210 }],
    });
    s1.store.close();
    const newStore = s2.store;
    // limit: 1 ile UI listesi 1 satırla kesilmiş olsa bile not taşıma newStore.rvasByBodyHash ile çalışmalı
    const report = await compareBinaryIndexes({ oldDb, newDb, oldModuleId: s1.id, newModuleId: s2.id, limit: 100 });
    assert.equal(findItem(report, "old", 0x3000)?.status, "uncomparable");
    assert.equal(report.summary.uncomparable, 1);
    if (report.engine === "rea-core") {
      const noStr = findItem(report, "old", 0x2000);
      assert.equal(noStr?.method, "structural");
      assert.equal(noStr?.newRva, 0x2200);
    }

    const adb = new DatabaseSync(":memory:");
    const annotations = new AnnotationStore(adb);
    annotations.set({ fingerprint: "fp-b1-old", rva: 0x4000, bodyHash: "hash-moved-beyond-cap", kind: "note", value: "beyond 2000 cap", author: "user" });
    const truncatedReport = { ...report, items: [] }; // 2000 sınırı dışında kalmış gibi
    const rel = await relocateDiffAnnotations({
      annotations, oldFingerprint: "fp-b1-old", newFingerprint: "fp-b1-new",
      diffReport: truncatedReport, newStore, newModuleId: s2.id,
    });
    assert.equal(rel.moved, 1);
    assert.ok(annotations.list("fp-b1-new").some((r) => r.rva === 0x4800 && r.value === "beyond 2000 cap"));
    adb.close();
    newStore.close();
  } finally {
    try { rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* ignore */ }
  }
});
