import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { AnnotationStore } from "../../backend/annotationStore.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { enrichGhidraC } from "../../backend/ghidraTargeted.js";
import { decompileTypeWithIlspy } from "../../backend/dotnetInspector.js";
import { runIndexJob } from "../../backend/indexWorker.js";
import { isReaCoreAvailable } from "../../backend/reaCoreBridge.js";
import { TargetSession } from "../../backend/targetResolver.js";
import { handlers as managedTools } from "../../backend/tools/managed.js";
import { Workbench } from "../../backend/workbench.js";

const DLL = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../examples/secret-note/secret_note.dll");
const NET = "C:/Windows/Microsoft.NET/Framework64/v4.0.30319/System.Configuration.dll";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-test-"));
const store = new BinaryIndexStore({ dir });
after(() => {
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

test("satır haritası silinen uyarı ve baştaki boş satırlarla birlikte kayar", () => {
  const raw = ["", "/* WARNING: Removing unreachable block (ram,0x1) */", "", "void f(void) {", "  a();", "", "  b();", "}"].join("\n");
  const { code, lineMap } = enrichGhidraC(raw, "0x0", null, [[2, 1, 2], [4, 16, 20], [6, 21, 30]]);
  const lines = code.split("\n");
  assert.equal(lines[0], "void f(void) {");
  assert.doesNotMatch(code, /[\u0001\u0002]/);
  assert.deepEqual(lineMap.map(([l, min, max]) => [lines[l].trim(), min, max]), [["a();", 16, 20], ["b();", 21, 30]]);
});

test("çalışma tezgâhı: ad, not, öneri ve bağlar aynı adreste buluşur", { skip: !isReaCoreAvailable() || !fs.existsSync(DLL) }, async () => {
  const session = new TargetSession({ callTool: async () => ({}) }, () => {}, { binaryIndexStore: store, onCoverage() {} });
  const annotations = new AnnotationStore(new DatabaseSync(":memory:"));
  const calls = [];
  const wb = new Workbench({
    targetSession: session,
    annotations,
    getSettings: () => ({ ghidraInstallDir: dir }),
    decompile: async ({ rvas }) => (calls.push(rvas[0]), [{ code: "void f(void) {}", lineMap: [[0, rvas[0], rvas[0]]] }]),
  });
  const target = await session.openLocalTarget({}, DLL);
  await session.l2Done;
  const id = target.indexModuleId;
  const fn = store.findByName(id, "reveal_note");
  assert.ok(fn > 0);
  assert.equal(store.findByName(id, "reveal_not"), null);

  const asm = await wb.disasm({ address: fn });
  assert.equal(asm.rows[0].rva, fn);
  assert.ok(asm.blocks.every((b) => asm.rows.some((r) => r.rva === b.start)));
  const inner = asm.rows[2].rva;
  assert.equal((await wb.info({ address: inner })).fnRva, fn);
  const hex = await wb.hex({ address: fn });
  const file = fs.readFileSync(DLL);
  assert.equal(hex.bytes, file.subarray(hex.fileOffset, hex.fileOffset + hex.bytes.length / 2).toString("hex"));

  // Ajan önerisi onaylanana dek hiçbir görünümde gerçek ad gibi görünmez.
  const mod = store.getModuleById(id);
  const p = annotations.set({ fingerprint: mod.quickFingerprint, rva: fn, bodyHash: null, kind: "name", value: "DecryptNote", author: "agent" });
  let info = await wb.info({ address: fn });
  assert.equal(info.name, "reveal_note");
  assert.equal(info.proposals[0].value, "DecryptNote");
  assert.equal(store.resolveRva(id, "DecryptNote"), null);
  await wb.confirm({ id: p.id });
  info = await wb.info({ address: fn });
  assert.equal(info.name, "DecryptNote");
  assert.equal(info.indexName, "reveal_note");
  assert.deepEqual(await wb.resolveMany({ tokens: ["DecryptNote", "reveal_note", "yok_boyle"] }), { DecryptNote: fn, reveal_note: fn });
  assert.equal(store.queryExplorerItems({ moduleId: id, query: "DecryptNote" }).items[0].rva, fn);

  await wb.annotate({ address: inner, kind: "note", value: "anahtar burada" });
  assert.deepEqual((await wb.info({ address: fn })).notes.map((n) => [n.rva, n.value]), [[inner, "anahtar burada"]]);
  assert.ok((await wb.palette({ query: "anahtar" })).some((r) => r.type === "note" && r.rva === inner));

  const graph = await wb.graph({ address: fn, hops: 2 });
  const ids = new Set(graph.nodes.map((n) => n.id));
  assert.ok(graph.nodes.length <= 61 && graph.edges.every((e) => ids.has(e.from) && ids.has(e.to)));
  assert.equal((await wb.code({ address: inner })).fnRva, fn);
  assert.deepEqual(calls, [fn]);
  await assert.rejects(async () => wb.info({ address: "yok_boyle" }));
});

test(".NET indeksi: metotlar, çağrılar ve metinler kendi belirteçleriyle bağlanır", { skip: !fs.existsSync(NET) }, async () => {
  const dbStore = new BinaryIndexStore({ dir: path.join(dir, "net") });
  const file = path.join(dir, "net.db");
  try {
    const res = await runIndexJob({ kind: "dotnet", dbPath: file, path: NET, filePath: NET });
    const db = new DatabaseSync(file, { readOnly: true });
    const one = (sql) => db.prepare(sql).get().n;
    assert.ok(res);
    assert.ok(one("SELECT COUNT(*) n FROM functions WHERE rva BETWEEN 0x06000001 AND 0x06ffffff") > 1000);
    assert.ok(one("SELECT COUNT(*) n FROM edges") > 1000);
    const [bodies, unique] = [one("SELECT COUNT(body_hash) n FROM functions"), one("SELECT COUNT(DISTINCT body_hash) n FROM functions")];
    assert.ok(bodies > 1000 && unique / bodies > 0.9, `${unique}/${bodies}`);
    assert.equal(one("SELECT COUNT(*) n FROM edges e WHERE e.kind = 'call_direct' AND NOT EXISTS (SELECT 1 FROM functions f WHERE f.module_id = e.module_id AND f.rva = e.dst_rva)"), 0);
    db.close();
  } finally {
    dbStore.close();
  }
});

test("ilspycmd kurulu değilse decompile_type nedeni limitations içinde bildirir", { skip: !isReaCoreAvailable() }, async () => {
  const direct = await decompileTypeWithIlspy({ filePath: DLL, typeName: "A.B", command: "yok-boyle-ilspycmd" });
  assert.equal(direct.limitation.code, "ilspy_missing");
  const { PATH } = process.env;
  process.env.PATH = "";
  try {
    const res = await managedTools.decompile_type({ target: { path: DLL }, args: { type_name: "A.B" } });
    assert.deepEqual([res.code, res.limitations[0].code], ["", "ilspy_missing"]);
    assert.match(res.limitations[0].message, /ilspycmd kurulu değil/);
  } finally {
    process.env.PATH = PATH;
  }
});

test("dosyanın yeni sürümünde adlar ve iç notlar, eski indeks silinmiş olsa da taşınır", async () => {
  const s = new BinaryIndexStore({ dir: path.join(dir, "versions") });
  const annotations = new AnnotationStore(new DatabaseSync(":memory:"));
  const state = new Map();
  const target = { path: "a.exe", displayName: "a.exe" };
  const wb = new Workbench({
    targetSession: { binaryIndexStore: s, activeTarget: target }, annotations,
    appState: { getAppState: (k) => state.get(k), setAppState: (k, v) => state.set(k, v) },
  });
  const open = async (fp, fns) => {
    await s.openTarget(fp);
    target.indexModuleId = s.upsertModule({ path: "a.exe", quickFingerprint: fp }).id;
    s.replaceFunctionsBatch(target.indexModuleId, fns.map(([rva]) => ({ rva, endRva: rva + 16, size: 16, name: `sub_${rva.toString(16)}` })));
    s.setBodyHashes(target.indexModuleId, fns.map(([rva, hash]) => ({ rva, hash })));
    s.markStageL2(target.indexModuleId);
    return wb.relocate();
  };
  await open("v1", [[16, "a"], [32, "b"], [48, "twin"], [64, "twin"]]);
  await wb.annotate({ address: 16, kind: "name", value: "Alpha" });
  await wb.annotate({ address: 20, kind: "note", value: "iç not" });
  await wb.annotate({ address: 48, kind: "name", value: "Twin" });
  const old = s.dbPath;
  await s.openTarget("bos");
  fs.rmSync(old);
  assert.deepEqual(await open("v2", [[256, "b"], [512, "a"], [768, "twin"]]), { moved: 2, conflicts: 1 });
  assert.deepEqual(annotations.list("v2").map((r) => [r.rva, r.value]), [[512, "Alpha"], [516, "iç not"]]);
  s.close();
});
