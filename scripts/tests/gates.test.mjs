import assert from "node:assert/strict";
import test from "node:test";
import { AgentOrchestrator } from "../../backend/agentOrchestrator.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { checkNumberGate } from "../../backend/evidenceGates.js";
import { verifyClaims } from "../../backend/agent/claimLedger.js";
import { searchAlternatives } from "../../backend/tools/registry.js";

function setup() {
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  const { id } = store.upsertModule({ path: "app.exe", imageBase: "0x140000000" });
  store.replaceFunctionsBatch(id, [{ rva: 0x1000, endRva: 0x1100, size: 256, name: "upload", nameSource: "export" }]);
  store.markStageL2(id);
  const o = new AgentOrchestrator({
    llamaManager: {}, reaClient: {}, codeStore: null,
    targetSession: { activeTarget: { kind: "native", indexModuleId: id, path: "" }, binaryIndexStore: store },
  });
  const corpus = [{ id: "a", content: "upload 0x1000" }];
  const finish = (text, regenerate) => o._finalizeAnswer({ text, corpus, emit: () => {}, regenerate });
  const breakIndex = () => (store.getModuleCoverage = () => { throw new Error("disk hatası"); });
  return { finish, breakIndex };
}

test("onarım turunda kapı hata verirse düzeltme kabul edilmez, yanıt hipotez olarak kalır", async () => {
  const { finish, breakIndex } = setup();
  const text = await finish("Fonksiyon 0x9999 adresinde.", async () => (breakIndex(), "Fonksiyon 0x8888 adresinde."));
  assert.match(text, /\*\*Hipotez:\*\*/);
  assert.match(text, /0x9999/);
  assert.doesNotMatch(text, /0x8888/);
});

test("kapı baştan hata verirse yanıt geçmiş sayılmaz, denetlenmediği yazılır", async () => {
  const { finish, breakIndex } = setup();
  breakIndex();
  assert.match(await finish("upload 0x1000 adresinde.", async () => ""), /\*\*Doğrulanamadı:\*\* Kanıt kapısı çalışmadı/);
});

function sized() {
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  const { id } = store.upsertModule({ path: "zlib1.dll" });
  const fn = (rva, size, name) => ({ rva, endRva: rva + size, size, name });
  store.replaceFunctionsBatch(id, [fn(0x112e0, 2765, "sub_112e0"), fn(0x13a20, 235, "sub_13a20"), fn(0x20000, 1500, "adler32_z")]);
  store.markStageL2(id);
  const corpus = [{ id: "a", content: "sub_112e0 (0x112e0, 2765B) sub_13a20 adler32_z 1500 64" }];
  return { store, id, wrong: (text) => checkNumberGate({ text, corpus, indexStore: store, moduleId: id }).sizes.map((s) => [s.claimed, s.size]) };
}

test("başka fonksiyonun boyutu, kanıtta geçse bile doğrulanmış sayılmaz", () => {
  const { wrong, store, id } = sized();
  assert.deepEqual(wrong("sub_13A20 (adres: 0x13A20, boyut ~2765B)"), [[2765, 235]]);
  assert.deepEqual(wrong("`sub_13A20` fonksiyonunun boyutu 2.765 bayt."), [[2765, 235]]);
  assert.deepEqual(wrong("**sub_13A20** (2765 bytes)"), [[2765, 235]]);
  for (const ok of ["sub_112e0 (2765B), sub_13A20 (235B)", "sub_13A20 (~240 bayt)", "adler32_z (1.500 B)", "sub_13A20 (64 bayt ayırır)", "sub_13A20 64 bayt okur"])
    assert.deepEqual(wrong(ok), [], ok);
  const g = checkNumberGate({ text: "sub_13A20 (2765B)", corpus: ["2765"], indexStore: store, moduleId: id });
  assert.equal(g.passed, false);
  assert.equal(g.verified, g.total - g.unverified);
});

test("a|b araması her seçeneği ayrı arar; yokluk iddiasını tek eşleşme çürütür", async () => {
  const seen = [];
  const run = async (args) => (seen.push(args.pattern), { matches: args.pattern === "crc32" ? ["crc32_z"] : [] });
  const r = await searchAlternatives("search_strings", { pattern: "encrypt|crc32| |encrypt" }, run);
  assert.deepEqual([r.total, r.counts, seen], [1, { encrypt: 0, crc32: 1 }, ["encrypt", "crc32"]]);
  await searchAlternatives("search_rn_bundle", { pattern: "a||b" }, run);
  assert.equal(seen.at(-1), "a||b");
  const { store, id } = sized();
  const absence = { type: "absence", subject: null, object: null, value: "cipher|adler32", statement: "yok" };
  const [v] = await verifyClaims([absence], { indexStore: store, coverage: { stageL2: 1 }, moduleId: id });
  assert.equal(v.verdict, "refuted");
});

test("boşluk veya virgülle ayrılmış kelimeler yalnızca ifade bulunamazsa ayrı aranır", async () => {
  const names = ["deflateInit", "inflateEnd", "operator new"];
  const search = (tool, pattern, shape = (matches) => ({ matches })) =>
    searchAlternatives(tool, { pattern }, async (a) => shape(names.filter((n) => n.includes(a.pattern))));
  assert.deepEqual((await search("search_functions", "deflate, inflate cipher")).counts, { deflate: 1, inflate: 1, cipher: 0 });
  assert.deepEqual(await search("search_functions", "operator new"), { matches: ["operator new"] });
  assert.deepEqual(await search("search_functions", "aes cipher"), { matches: [] });
  assert.deepEqual((await search("search_functions", "aes|deflate inflate")).counts, { aes: 0, "deflate inflate": 2 });
  const trace = (m) => ({ matching_functions: m, matching_strings: [], sections: [1, 2] });
  assert.deepEqual((await search("trace_feature", "deflate|aes", trace)).counts, { deflate: 1, aes: 0 });
  // Adı silinmiş dosyada dönen "en büyük fonksiyonlar" ve reddedilen sorgu eşleşme sayılmaz.
  const stripped = (m) => (m.length ? { matches: m } : { matches: ["fcn.1"], total: 1, fallback: true });
  assert.deepEqual((await search("search_functions", "aes|deflate", stripped)).counts, { aes: 0, deflate: 1 });
  assert.deepEqual((await search("search_classes", "iv|x", () => ({ error: "kısa" }))).counts, { iv: null, x: null });
});
