import test from "node:test";
import assert from "node:assert/strict";
import { buildFunctionCards, cardText, categorizeApi } from "../../backend/functionCards.js";

const fn = (rva, extra = {}) => ({ rva, name: `sub_${rva.toString(16)}`, size: 16, bodyHash: `h${rva}`, lib: null, ...extra });
const call = (dstRva) => ({ dstRva, kind: "call", name: `sub_${dstRva.toString(16)}` });
const imp = (name) => ({ dstRva: 0, kind: "call_iat", name });
const build = (functions, edges = {}, cache = new Map(), strings = {}) =>
  buildFunctionCards({ functions, edgesFrom: (r) => edges[r] ?? [], stringsOf: (r) => strings[r] ?? [], cache });
const FILE = "KERNEL32.dll::CreateFileW";
const has = (card) => [...card.sideEffects].includes("dosya");

test("API kategorileri", () => {
  for (const [api, want] of [
    [FILE, "dosya"], ["WS2_32.dll::send", "ağ"], ["ADVAPI32.dll::RegOpenKeyExW", "kayıt defteri"],
    ["KERNEL32.dll::CreateProcessW", "süreç"], ["bcrypt.dll::BCryptEncrypt", "kripto"],
    ["KERNEL32.dll::VirtualAlloc", "bellek"], ["USER32.dll::MessageBoxW", "arayüz"],
    ["KERNEL32.dll::EnterCriticalSection", "eşzamanlama"], ["x::zzz", null],
  ]) assert.equal(categorizeApi(api), want, api);
});

test("yan etkiler en çok 3 çağrı seviyesi miras alınır", () => {
  const rvas = [1, 2, 3, 4, 5].map((i) => i * 0x1000);
  const edges = Object.fromEntries(rvas.map((r, i) => [r, i < 4 ? [call(rvas[i + 1])] : [imp(FILE)]]));
  const cards = build(rvas.map((r) => fn(r)), edges);
  assert.deepEqual(rvas.map((r) => has(cards.get(r))), [false, true, true, true, true]);
});

test("iki fonksiyonlu döngü işaretlenir ve etki paylaşılır", () => {
  const cards = build([fn(0x1000), fn(0x2000)], { 0x1000: [call(0x2000)], 0x2000: [call(0x1000), imp(FILE)] });
  const [a, b] = [cards.get(0x1000), cards.get(0x2000)];
  assert.ok(a.cycle && b.cycle);
  assert.notEqual(a.key, b.key);
  assert.ok(has(a) && has(b));
});

test("kütüphane fonksiyonunun içi izlenmez", () => {
  const cards = build([fn(0x1000), fn(0x2000, { lib: "zlib" })], { 0x1000: [call(0x2000)], 0x2000: [imp(FILE)] });
  const lib = cards.get(0x2000);
  assert.ok(lib.library);
  assert.equal(lib.callees.length, 0);
  assert.equal(lib.sideEffects.length, 0);
  assert.equal(has(cards.get(0x1000)), false);
});

test("çağrılanın gövdesi değişince yalnız ilgili anahtar değişir", () => {
  const edges = { 0x1000: [call(0x2000)] };
  const cache = new Map();
  const run = (hash) => build([fn(0x1000), fn(0x2000, { bodyHash: hash }), fn(0x3000)], edges, cache);
  const before = run("eski"), after = run("yeni");
  assert.notEqual(before.get(0x1000).key, after.get(0x1000).key);
  assert.equal(before.get(0x3000).key, after.get(0x3000).key);
});

test("ikinci çalıştırma önbelleği yeniden kullanır", () => {
  const cache = new Map();
  const run = () => build([fn(0x1000), fn(0x2000)], { 0x1000: [call(0x2000)] }, cache);
  const first = run(), size = cache.size, second = run();
  assert.equal(cache.size, size);
  for (const [rva, card] of first) assert.equal(second.get(rva).key, card.key);
});

test("200000 uzunluğunda zincir yığını taşırmadan biter", () => {
  const n = 200_000;
  const functions = Array.from({ length: n }, (_, i) => fn(i + 1));
  const start = performance.now();
  const cards = buildFunctionCards({
    functions, edgesFrom: (r) => (r < n ? [call(r + 1)] : []), stringsOf: () => [], cache: new Map(),
  });
  assert.equal(cards.size, n);
  assert.ok(performance.now() - start < 20_000);
});

test("kanıt kimlikleri ve kart metni sınırı", () => {
  const edges = { 0x1000: [call(0x2000), ...Array.from({ length: 80 }, (_, i) => imp(`KERNEL32.dll::CreateFileW${i}`))] };
  const strings = { 0x1000: Array.from({ length: 50 }, (_, i) => `uzun dizge ${i} ${"x".repeat(80)}`) };
  const card = build([fn(0x1000), fn(0x2000)], edges, new Map(), strings).get(0x1000);
  for (const id of ["fn:0x1000", "edge:0x1000->0x2000"]) assert.ok([...card.evidenceIds].includes(id), id);
  assert.ok(cardText(card).length <= 600);
});
