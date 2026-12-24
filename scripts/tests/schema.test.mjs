import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { runFiveEvidenceGates } from "../../backend/evidenceGates.js";

test("v3 indeksi satır kaybetmeden v4 olur ve ikinci açılış bir şey değiştirmez", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-schema-"));
  const file = path.join(dir, "index.db");
  const open = () => new BinaryIndexStore({ dbPath: file });
  let store = open();
  const { id } = store.upsertModule({ path: "a.exe", quickFingerprint: "f" });
  store.replaceFunctionsBatch(id, [{ rva: 0x1000, size: 16, name: "main" }]);
  store.close();
  const raw = new DatabaseSync(file);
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
