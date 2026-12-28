import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { runFiveEvidenceGates } from "../../backend/evidenceGates.js";

/** edges tablosunu v7 öncesi yerleşimine (ayrı id + idx_edge_src) çevirir. */
const OLD_EDGES = `
  DROP INDEX idx_fn_name;
  ALTER TABLE edges RENAME TO edges_v7;
  CREATE TABLE edges (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    module_id INTEGER NOT NULL REFERENCES modules(id) ON DELETE CASCADE,
    src_rva INTEGER NOT NULL, dst_rva INTEGER NOT NULL, kind TEXT NOT NULL,
    confidence REAL NOT NULL DEFAULT 1.0, site_rva INTEGER DEFAULT 0
  );
  CREATE INDEX idx_edge_src ON edges (module_id, src_rva, kind);
  INSERT INTO edges (module_id, src_rva, dst_rva, kind, confidence, site_rva)
    SELECT module_id, src_rva, dst_rva, kind, confidence, site_rva FROM edges_v7 ORDER BY module_id, src_rva, site_rva;
  DROP TABLE edges_v7;`;

test("v3 indeksi satır kaybetmeden v7 olur ve ikinci açılış bir şey değiştirmez", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-schema-"));
  const file = path.join(dir, "index.db");
  const open = () => new BinaryIndexStore({ dbPath: file });
  let store = open();
  const { id } = store.upsertModule({ path: "a.exe", quickFingerprint: "f" });
  store.replaceFunctionsBatch(id, [{ rva: 0x1000, size: 16, name: "main" }]);
  store.close();
  const raw = new DatabaseSync(file);
  raw.exec(OLD_EDGES);
  raw.exec("DROP TABLE xedges; ALTER TABLE modules DROP COLUMN addr_kind; PRAGMA user_version = 3");
  raw.close();
  for (let i = 0; i < 2; i++) {
    store = open();
    const mod = store.getModuleById(id);
    assert.equal(mod.addrKind, "rva");
    assert.equal(mod.stageL1, 1);
    assert.equal(store.hasFunctionRva(id, 0x1000), true);
    assert.deepEqual(store.listXEdges(id), []);
    store.close();
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test("P1-4: v4/v5/v6 göçü scan_runs işaretini temizler ve yeniden tarama taze indeksle birebir eşleşir", () => {
  const coreBin = path.resolve("native/rea-core/target/release/rea-core.exe");
  const targetPe = fs.existsSync("C:\\Windows\\System32\\version.dll") ? "C:\\Windows\\System32\\version.dll" : coreBin;
  if (!fs.existsSync(coreBin) || !fs.existsSync(targetPe)) return;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-schema-mig-"));
  const runL2 = (dbPath, moduleId) => {
    const out = execFileSync(coreBin, ["index-l2", targetPe, "--module-id", String(moduleId), "--db", dbPath], {
      encoding: "utf8",
      windowsHide: true,
    });
    const lines = out.trim().split(/\r?\n/).filter(Boolean);
    return JSON.parse(lines[lines.length - 1]);
  };
  const snapshot = (dbPath) => {
    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const counts = Object.fromEntries(
        ["functions", "strings", "edges", "edges_in", "fragments"].map((t) => [
          t,
          db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n,
        ]),
      );
      const digest = (sql) => {
        const hash = createHash("sha256");
        for (const row of db.prepare(sql).iterate()) hash.update(JSON.stringify(row));
        return hash.digest("hex");
      };
      const COLUMNS = "module_id, src_rva, kind, dst_rva, site_rva";
      return {
        counts,
        edges: digest(`SELECT ${COLUMNS}, confidence FROM edges ORDER BY ${COLUMNS}`),
        edgesIn: digest(`SELECT ${COLUMNS}, confidence FROM edges_in ORDER BY ${COLUMNS}`),
        functions: digest("SELECT id, rva, end_rva, name, body_hash, lib_match FROM functions ORDER BY id"),
      };
    } finally {
      db.close();
    }
  };

  try {
    // 1) Taze indeks
    const freshDb = path.join(dir, "fresh.db");
    const sFresh = new BinaryIndexStore({ dbPath: freshDb });
    const freshMod = sFresh.upsertModule({ path: targetPe, quickFingerprint: "fp-mig" }).id;
    sFresh.close();
    const freshRes = runL2(freshDb, freshMod);
    assert.equal(freshRes.ok, true);
    assert.equal(freshRes.resumed, false);
    assert.ok(freshRes.edgeCount > 0);
    const freshSnap = snapshot(freshDb);

    // 2) v4, v5 ve v6 sürümlerinden göç: scan_runs silinmeli ve yeniden tarama taze ile birebir aynı olmalı
    const ck = new DatabaseSync(freshDb);
    ck.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    ck.close();
    for (const oldVer of [4, 5, 6]) {
      const migDb = path.join(dir, `mig-v${oldVer}.db`);
      fs.copyFileSync(freshDb, migDb);
      const raw = new DatabaseSync(migDb);
      raw.exec(`${OLD_EDGES}
        DELETE FROM edges WHERE id % 2 = 0;
        UPDATE modules SET stage_l2 = 1;
        PRAGMA user_version = ${oldVer};
      `);
      assert.ok(raw.prepare("SELECT COUNT(*) AS n FROM scan_runs").get().n > 0, "göç öncesi scan_runs dolu olmalı");
      raw.close();

      const sMig = new BinaryIndexStore({ dbPath: migDb });
      assert.equal(sMig.getModuleById(freshMod).stageL1, 1);
      assert.equal(sMig.getModuleById(freshMod).stageL2, 0);
      sMig.close();

      const checkRaw = new DatabaseSync(migDb, { readOnly: true });
      const object = (name) => checkRaw.prepare("SELECT sql FROM sqlite_master WHERE name = ?").get(name)?.sql;
      assert.equal(checkRaw.prepare("PRAGMA user_version").get().user_version, 7);
      assert.match(object("edges"), /WITHOUT ROWID/);
      assert.equal(object("idx_edge_src"), undefined);
      assert.match(object("idx_fn_name"), /COLLATE NOCASE/);
      assert.equal(checkRaw.prepare("SELECT COUNT(*) AS n FROM functions").get().n, freshSnap.counts.functions, "L1 korunmalı");
      assert.equal(checkRaw.prepare("SELECT COUNT(*) AS n FROM scan_runs").get().n, 0, "göç scan_runs'ı temizlemeli");
      checkRaw.close();

      const migRes = runL2(migDb, freshMod);
      assert.equal(migRes.ok, true);
      assert.equal(migRes.resumed, false, `v${oldVer} göçünden sonra resumed false olmalı`);
      assert.deepEqual(migRes.edgesByKind, freshRes.edgesByKind);
      assert.deepEqual(snapshot(migDb), freshSnap);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("kanıt kapıları adresi türüyle ve modüller arası kenarla doğrular", () => {
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  const pe = store.upsertModule({ path: "n.dll" }).id;
  const il = store.upsertModule({ path: "m.dll", format: "managed", addrKind: "il_token" }).id;
  const other = store.upsertModule({ path: "x.dll", addrKind: "il_token" }).id;
  store.replaceFunctionsBatch(pe, [{ rva: 0x1000, size: 16, name: "native_open" }]);
  store.replaceFunctionsBatch(il, [{ rva: 0x06000012, name: "App.Native::Open" }]);
  store.replaceFunctionsBatch(other, [{ rva: 0x06000099, name: "Other::M" }]);
  store.replaceXEdgesBatch(il, [{ srcAddr: 0x06000012, dstModule: pe, dstAddr: 0x1000, kind: "pinvoke", evidence: { symbol: "native_open" } }]);
  const gates = (text) => runFiveEvidenceGates({ text, indexStore: store, moduleId: il }).gates;
  assert.equal(gates("il_token:0x06000012 ve 0x1000 var").existence.passed, true);
  assert.deepEqual(gates("rva:0x06000012 ve 0x06000099").existence.unverified, ["rva:0x06000012", "0x06000099"]);
  assert.equal(gates("0x06000012 -> native_open").edge.passed, true);
  assert.equal(gates("0x06000012 -> 0x1000").edge.passed, true);
  assert.equal(gates("0x1000 -> 0x06000012").edge.passed, false);
  assert.throws(() => store.upsertModule({ path: "z", addrKind: "bos" }));
  store.close();
});
