// scripts/tests/crossBoundary.test.mjs — Çok katmanlı modüller arası kenar (xedges) testleri
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";

import {
  linkSuiteXEdges,
  linkAsarNativeXEdges,
  linkIl2CppXEdges,
  queryCrossBoundary,
  crossBoundaryNeighbors,
} from "../../backend/crossBoundary.js";
import { AnnotationStore } from "../../backend/annotationStore.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { hybridRetrieve } from "../../backend/hybridRetrieval.js";
import { Workbench } from "../../backend/workbench.js";

const hex = (n) => `0x${n.toString(16)}`;

function makeStore(t) {
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  t.after(() => store.close());
  return store;
}

function addModule(store, displayName, { format = "pe", arch = "x64", addrKind = "rva" } = {}) {
  const { id } = store.upsertModule({
    path: `/fixtures/${displayName}`,
    displayName,
    format,
    arch,
    addrKind,
    quickFingerprint: `fp:${displayName}`,
  });
  return id;
}

const fn = (rva, name, size = 0x40) => ({ rva, endRva: rva + size, name, size, nameSource: "symbol" });

const IMPORTS = [
  { caller: 0x1100, name: "LoadPlugin", iatRva: 0x5000, rva: 0x2000, kind: "import", delayed: false, expectedKind: "cross_import" },
  { caller: 0x1200, name: "DelayInit", iatRva: 0x5008, rva: 0x2100, kind: "delay_import", delayed: true, expectedKind: "delay_import" },
  { caller: 0x1300, name: "ApiSetCall", iatRva: 0x5010, rva: 0x2200, kind: "apiset_map", delayed: false, expectedKind: "api_set" },
];

function suiteFixture(t) {
  const store = makeStore(t);
  const exeId = addModule(store, "app.exe");
  const dllId = addModule(store, "core.dll");

  store.replaceFunctionsBatch(exeId, IMPORTS.map((i) => fn(i.caller, `Call${i.name}`)));
  store.replaceFunctionsBatch(dllId, IMPORTS.map((i) => fn(i.rva, i.name)));
  store.replaceEdgesBatch(
    exeId,
    IMPORTS.map((i) => ({ srcRva: i.caller, dstRva: i.iatRva, kind: "call_iat" })),
  );

  const modules = [
    { moduleId: exeId, name: "app.exe", path: "/fixtures/app.exe" },
    { moduleId: dllId, name: "core.dll", path: "/fixtures/core.dll" },
  ];
  const links = IMPORTS.map((i) => ({
    sourceModuleId: exeId,
    targetModuleId: dllId,
    targetModule: "core.dll",
    symbol: i.name,
    iatRva: i.iatRva,
    rva: i.rva,
    delayed: i.delayed,
    kind: i.kind,
  }));

  return { store, exeId, dllId, modules, links };
}

test("linkSuiteXEdges links IAT callers to DLL exports and supports deduplication", (t) => {
  const { store, exeId, dllId, modules, links } = suiteFixture(t);
  const res = linkSuiteXEdges(store, modules, [...links, links[0]]);

  assert.equal(res.linkedModules, 1);
  assert.equal(res.totalEdges, IMPORTS.length);

  const out = store.listXEdges(exeId, { direction: "from", limit: 50 });
  assert.equal(out.length, IMPORTS.length);
  for (const expected of IMPORTS) {
    const edge = out.find((e) => e.kind === expected.expectedKind);
    assert.ok(edge, `missing ${expected.expectedKind}`);
    assert.equal(edge.srcAddr, expected.caller);
    assert.equal(edge.dstAddr, expected.rva);
    assert.equal(edge.confidence, 0.95);
  }

  assert.equal(store.listXEdges(dllId, { direction: "to", limit: 50 }).length, IMPORTS.length);
  assert.equal(store.listXEdges(dllId, { direction: "from", limit: 50 }).length, 0);
  assert.ok(store.getLinkedModules(exeId).some((m) => m.moduleId === dllId));
  assert.equal(store.hasCrossEdge([exeId, dllId], hex(0x1100), hex(0x2000)), true);
  assert.equal(store.hasCrossEdge([exeId, dllId], hex(0x1100), hex(0x2200)), false);
});

test("linkAsarNativeXEdges links resolved and unresolved addon exports", (t) => {
  const store = makeStore(t);
  const jsId = addModule(store, "main.js", { format: "asar", arch: "js", addrKind: "js_offset" });
  const nativeId = addModule(store, "addon.node");
  store.replaceFunctionsBatch(jsId, [fn(10, "startHash"), fn(200, "startMissing")]);
  store.replaceFunctionsBatch(nativeId, [fn(0x3000, "computeHash")]);

  const { linked } = linkAsarNativeXEdges(
    store,
    jsId,
    [{ moduleId: nativeId, name: "addon.node", exports: [{ name: "computeHash", rva: 0x3000 }] }],
    [
      { srcAddr: 10, addonName: "addon.node", symbol: "computeHash", file: "main.js" },
      { srcAddr: 200, addonName: "addon.node", symbol: "notThere", file: "main.js" },
    ],
  );
  assert.equal(linked, 2);

  const [resolved] = queryCrossBoundary(store, jsId, 10, { limit: 10 });
  assert.equal(resolved.kind, "napi_addon");
  assert.equal(resolved.confidence, 0.9);
  assert.equal(resolved.direction, "from");
  assert.equal(resolved.remoteModuleId, nativeId);
  assert.equal(resolved.remoteAddr, 0x3000);
  assert.equal(resolved.functionName, "computeHash");

  const [unresolved] = queryCrossBoundary(store, jsId, 200, { limit: 10 });
  assert.equal(unresolved.kind, "napi_addon");
  assert.equal(unresolved.confidence, 0.65);
  assert.equal(unresolved.remoteModuleId, nativeId);
});

test("linkIl2CppXEdges preserves addrKind and names in both directions", (t) => {
  const store = makeStore(t);
  const managedId = addModule(store, "Assembly-CSharp.dll", { format: "il2cpp", addrKind: "il_token" });
  const nativeId = addModule(store, "GameAssembly.dll");
  const token = 0x06000001;
  const abstractToken = 0x06000002;
  store.replaceFunctionsBatch(managedId, [fn(token, "Player.TakeDamage"), fn(abstractToken, "Player.Abstract")]);
  store.replaceFunctionsBatch(nativeId, [fn(0x4000, "Player_TakeDamage_m1")]);

  const { linked } = linkIl2CppXEdges(store, managedId, nativeId, [
    { methodToken: token, className: "Player", name: "TakeDamage", rva: 0x4000 },
    { methodToken: abstractToken, className: "Player", name: "Abstract", rva: 0 },
  ]);
  assert.equal(linked, 1);

  const fromManaged = queryCrossBoundary(store, managedId, token, { limit: 10 });
  assert.equal(fromManaged.length, 1);
  assert.equal(fromManaged[0].direction, "from");
  assert.equal(fromManaged[0].kind, "il2cpp_method");
  assert.equal(fromManaged[0].confidence, 0.95);
  assert.equal(fromManaged[0].displayName, "GameAssembly.dll");
  assert.equal(fromManaged[0].addrKind, "rva");
  assert.equal(fromManaged[0].functionName, "Player_TakeDamage_m1");

  const toNative = queryCrossBoundary(store, nativeId, 0x4000, { limit: 10 });
  assert.equal(toNative.length, 1);
  assert.equal(toNative[0].direction, "to");
  assert.equal(toNative[0].displayName, "Assembly-CSharp.dll");
  assert.equal(toNative[0].addrKind, "il_token");
  assert.equal(toNative[0].remoteModuleId, managedId);
  assert.equal(toNative[0].remoteAddr, token);
});

test("crossBoundaryNeighbors + hybridRetrieve surface cross-module neighbors without altering ranking", async (t) => {
  const { store, exeId, dllId, modules, links } = suiteFixture(t);
  const args = { indexStore: store, moduleId: exeId, query: "CallLoadPlugin", limit: 5 };

  const before = await hybridRetrieve(args);
  assert.equal(before.ok, true);
  assert.equal(before.crossNeighbors?.length ?? 0, 0);

  linkSuiteXEdges(store, modules, links);
  const after = await hybridRetrieve(args);
  assert.equal(after.ok, true);
  assert.deepEqual(after.candidates.map((c) => c.rva), before.candidates.map((c) => c.rva));
  assert.equal(after.candidates[0].rva, 0x1100);
  assert.ok(after.crossNeighbors?.some((n) => n.remoteModuleId === dllId && n.remoteAddr === 0x2000));

  const limited = crossBoundaryNeighbors(store, exeId, IMPORTS.map((i) => i.caller), { limit: 2 });
  assert.equal(limited.length, 2);
});

test("Workbench surfaces cross-module edges in xrefs, crossBoundary and graph", (t) => {
  const { store, exeId, dllId, modules, links } = suiteFixture(t);
  linkSuiteXEdges(store, modules, links);
  const db = new DatabaseSync(":memory:");
  const annotations = new AnnotationStore(db);
  t.after(() => db.close());

  const targetSession = {
    binaryIndexStore: store,
    activeTarget: { displayName: "app.exe", path: "/fixtures/app.exe", indexModuleId: exeId, kind: "native" },
  };
  const workbench = new Workbench({ targetSession, annotations });
  const address = hex(0x1100);

  const xrefs = workbench.xrefs({ address });
  assert.equal(xrefs.cross.length, 1);
  assert.equal(xrefs.cross[0].remoteModuleId, dllId);
  assert.equal(xrefs.cross[0].remoteAddr, 0x2000);

  const cross = workbench.crossBoundary({ address, limit: 10 });
  assert.equal(cross.length, 1);
  assert.equal(cross[0].kind, "cross_import");
  assert.equal(cross[0].direction, "from");

  const graph = workbench.graph({ address, hops: 1 });
  assert.equal(graph.focus, 0x1100);
  const crossNodes = graph.nodes.filter((n) => n.kind === "cross");
  assert.equal(crossNodes.length, 1);
  assert.equal(crossNodes[0].module, "core.dll");
  assert.ok(graph.edges.some((e) => e.from === 0x1100 && e.to === crossNodes[0].id));
});

test("Faz B2: synthetic IL2CPP tokens and module-level ASAR links use honest confidence/kind, and hybridRetrieve boosts cross_boundary channel", async (t) => {
  const { store, exeId, modules, links } = suiteFixture(t);
  linkSuiteXEdges(store, modules, links);
  const res = await hybridRetrieve({ indexStore: store, moduleId: exeId, query: "CallLoadPlugin", limit: 5 });
  assert.ok(res.candidates[0].channels.includes("cross_boundary"));

  const managedId = addModule(store, "Il2Cpp.dll", { format: "il2cpp", addrKind: "il_token" });
  const nativeId = addModule(store, "GameAssembly.dll");
  linkIl2CppXEdges(store, managedId, nativeId, [
    { methodToken: null, className: "Game", name: "Tick", rva: 0x5000 },
  ]);
  const ilEdges = queryCrossBoundary(store, nativeId, 0x5000, { limit: 5 });
  assert.equal(ilEdges.length, 1);
  assert.equal(ilEdges[0].confidence, 0.65);
  assert.equal(ilEdges[0].evidence.synthetic, true);

  const jsId = addModule(store, "app.asar", { format: "asar", addrKind: "js_offset" });
  const addonId = addModule(store, "native.node");
  linkAsarNativeXEdges(store, jsId, [{ moduleId: addonId, name: "native.node", exports: [] }], [
    { srcAddr: 0, kind: "module_ref", addonName: "native.node", symbol: null, file: "app.asar" },
  ]);
  const asarEdges = queryCrossBoundary(store, jsId, null, { limit: 5 });
  assert.equal(asarEdges[0].kind, "module_ref");
  assert.equal(asarEdges[0].confidence, 0.5);
});
