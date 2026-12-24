import test from "node:test";
import assert from "node:assert/strict";
import { demangleItanium, parseJniExport } from "../../backend/itanium.js";
import { readDexNativeMethods, linkJniMethods } from "../../backend/jniBridge.js";

const squash = (s) => s.replace(/\s+/g, "");

test("Itanium adları çözülür", () => {
  for (const [input, want] of [
    ["_ZN3foo3barEv", "foo::bar"], ["_ZN3FooC2Ev", "Foo::Foo"], ["_ZN3FooD0Ev", "Foo::~Foo"],
    ["_ZNSt6vectorIiSaIiEE9push_backERKi", "std::vector<int, std::allocator<int>>::push_back"],
    ["_ZTI3Foo", "typeinfo for Foo"], ["_ZTVN1a1bE", "vtable for a::b"],
    ["_ZN12_GLOBAL__N_13runEv", "(anonymous namespace)::run"],
  ]) assert.equal(squash(demangleItanium(input)), squash(want), input);
});

test("çözülemeyen girdiler değişmeden döner", () => {
  for (const s of ["main", "_Z", "_ZN3fo", `_ZN${"3foo".repeat(749)}E`.padEnd(3000, "x")])
    assert.equal(demangleItanium(s), s);
});

test("JNI dışa aktarım adı ayrıştırılır", () => {
  for (const [input, want] of [
    ["Java_com_a_B_run", { className: "com.a.B", methodName: "run", signature: null }],
    ["Java_a_B_my_1method__ILjava_lang_String_2", { className: "a.B", methodName: "my_method", signature: "ILjava/lang/String;" }],
    ["JNI_OnLoad", null],
  ]) assert.deepEqual(parseJniExport(input), want, input);
});

function buildDex() {
  const strings = ["I", "V", "La/B;", "III", "nAdd", "run"];
  const b = Buffer.alloc(512);
  b.write("dex\n035\0", 0, "latin1");
  b.writeUInt32LE(b.length, 32); b.writeUInt32LE(112, 36); b.writeUInt32LE(0x12345678, 40);
  let at = 112;
  const table = (header, count, size) => {
    const off = at;
    b.writeUInt32LE(count, header); b.writeUInt32LE(off, header + 4);
    at += count * size;
    return off;
  };
  const sids = table(56, strings.length, 4), tids = table(64, 3, 4), pids = table(72, 2, 12);
  const mids = table(88, 2, 8), cdefs = table(96, 1, 32);
  strings.forEach((s, i) => {
    b.writeUInt32LE(at, sids + i * 4);
    b[at++] = s.length; at += b.write(s, at, "utf8"); b[at++] = 0;
  });
  [0, 1, 2].forEach((s, i) => b.writeUInt32LE(s, tids + i * 4));
  at = (at + 3) & ~3;
  const params = at;
  b.writeUInt32LE(2, at); at += 8; // iki giriş de tip 0 (I)
  b.writeUInt32LE(3, pids); b.writeUInt32LE(0, pids + 4); b.writeUInt32LE(params, pids + 8);
  b.writeUInt32LE(1, pids + 12); b.writeUInt32LE(1, pids + 16);
  [[0, 4], [1, 5]].forEach(([proto, name], i) => {
    b.writeUInt16LE(2, mids + i * 8); b.writeUInt16LE(proto, mids + i * 8 + 2); b.writeUInt32LE(name, mids + i * 8 + 4);
  });
  b.writeUInt32LE(2, cdefs); b.writeUInt32LE(at, cdefs + 24);
  for (const v of [0, 0, 1, 1, 0, 0x88, 0x02, 0, 1, 0x01, 0]) b[at++] = v;
  return b.subarray(0, at);
}

test("DEX içindeki yalnız native metot okunur", () => {
  assert.deepEqual(readDexNativeMethods(buildDex()), {
    methods: [{ className: "a.B", methodName: "nAdd", signature: "(II)I", methodIdx: 0, isStatic: true }], limitations: [],
  });
});

test("kesilmiş DEX hiçbir uzunlukta hata fırlatmaz", () => {
  const dex = buildDex();
  for (let n = 0; n < dex.length; n++) assert.doesNotThrow(() => readDexNativeMethods(dex.subarray(0, n)), `uzunluk ${n}`);
});

const method = (className, methodName) => ({ className, methodName, signature: "()V", isStatic: false });
const native = (name, rva, entryRva) => ({ name, signature: "()V", rva, entryRva });
const link = (dexMethods, registeredNatives = [], jniExports = []) =>
  linkJniMethods({ dexMethods, elf: { is64: true, jniExports, registeredNatives } });

test("tekil kayıtlı native ve dışa aktarım bağlanır", () => {
  for (const [natives, exports, kind, confidence] of [
    [[native("go", 0x100, 1000)], [], "jni_static", 0.95],
    [[], [{ symbol: "Java_a_B_go", rva: 0x100, className: "a.B", methodName: "go", signature: null }], "jni_export", 1],
  ]) {
    const { links } = link([method("a.B", "go")], natives, exports);
    assert.equal(links.length, 1, kind);
    assert.deepEqual([links[0].method.className, links[0].rva, links[0].kind, links[0].confidence], ["a.B", 0x100, kind, confidence]);
  }
});

test("aynı ad ve imza tablo komşularıyla ayrılır", () => {
  const { links } = link(
    [method("a.A", "init"), method("a.B", "init"), method("a.A", "onlyA"), method("a.B", "onlyB")],
    [native("onlyA", 1, 1000), native("init", 2, 1024), native("onlyB", 3, 5000), native("init", 4, 5024)]);
  const got = links.filter((l) => l.method.methodName === "init")
    .map((l) => [l.method.className, l.rva, l.confidence]).sort();
  assert.deepEqual(got, [["a.A", 2, 0.8], ["a.B", 4, 0.8]]);
});

test("gerçek eşitlik bağlanmadan kalır", () => {
  const r = link([method("a.A", "x"), method("a.B", "x")], [native("x", 7, 1000)]);
  assert.equal(r.links.length, 0);
  assert.deepEqual(r.orphanNatives.map((n) => n.rva), [7]);
  assert.equal(r.unmatched.length, 2);
  assert.ok(r.unmatched.every((m) => m.dynamicQueue === true));
});
