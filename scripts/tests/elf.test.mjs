import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AnnotationStore } from "../../backend/annotationStore.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { elfBodyHash, inspectElf, scanElfCalls } from "../../backend/elfInspector.js";
import { indexElf } from "../../backend/indexWorker.js";
import { handlers as nativeTools } from "../../backend/tools/native.js";
import { Workbench } from "../../backend/workbench.js";

const dir = await mkdtemp(join(tmpdir(), "elf-test-"));
after(() => rm(dir, { recursive: true, force: true }));

const JAVA = 0x1000, WORK = 0x1010, ANON = 0x1020, PLT = 0x1040;
const EH = 0x1100, HDR = 0x1200, GOT = 0x1800, TABLE = 0x1900;
const BUILD_ID = Buffer.from(Array.from({ length: 20 }, (_, i) => 0xa0 + i));

function buildElf({ tableEnc = 0x3b } = {}) {
  const b = Buffer.alloc(0x2000);
  const u8 = (o, ...v) => Buffer.from(v).copy(b, o);
  const u16 = (o, v) => b.writeUInt16LE(v, o);
  const u32 = (o, v) => b.writeUInt32LE(v >>> 0, o);
  const i32 = (o, v) => b.writeInt32LE(v, o);
  const u64 = (o, v) => b.writeBigUInt64LE(BigInt(v), o);
  const str = (o, s) => b.write(s + "\0", o, "latin1");

  // ELF başlığı
  u8(0, 0x7f, 0x45, 0x4c, 0x46, 2, 1, 1);
  u16(16, 3); u16(18, 62); u32(20, 1);
  u64(32, 64); u64(40, 0x1c00);
  u16(52, 64); u16(54, 56); u16(56, 4); u16(58, 64); u16(60, 4); u16(62, 3);

  // dynstr
  const names = ["libc.so", "libx.so", "puts", "Java_com_a_B_run", "work"];
  const off = {};
  let strsz = 1;
  for (const n of names) { off[n] = strsz; str(0x300 + strsz, n); strsz += n.length + 1; }

  // dynsym
  const sym = (i, name, value, size, shndx) => {
    const o = 0x400 + i * 24;
    u32(o, off[name]); u8(o + 4, 0x12); u16(o + 6, shndx); u64(o + 8, value); u64(o + 16, size);
  };
  sym(1, "puts", 0, 0, 0);
  sym(2, "Java_com_a_B_run", JAVA, 16, 1);
  sym(3, "work", WORK, 16, 1);

  // SysV hash: nbucket, nchain
  u32(0x500, 1); u32(0x504, 4); u32(0x508, 3); u32(0x514, 1); u32(0x518, 2);

  // relokasyonlar ve JNINativeMethod üçlüsü
  str(0x1a00, "nAdd"); str(0x1a10, "(II)I");
  [0x1a00, 0x1a10, WORK].forEach((addend, i) => {
    const o = 0x600 + i * 24;
    u64(o, TABLE + i * 8); u64(o + 8, 8); u64(o + 16, addend);
    u64(TABLE + i * 8, addend);
  });
  u64(0x700, GOT); u64(0x708, (1n << 32n) | 7n);

  const dt = [
    [1, off["libc.so"]], [14, off["libx.so"]], [5, 0x300], [6, 0x400], [10, strsz], [11, 24],
    [4, 0x500], [7, 0x600], [8, 72], [9, 24], [23, 0x700], [2, 24], [20, 7], [0, 0],
  ];
  dt.forEach(([tag, val], i) => { u64(0x800 + i * 16, tag); u64(0x808 + i * 16, val); });

  // build-id notu
  u32(0x200, 4); u32(0x204, 20); u32(0x208, 3); str(0x20c, "GNU"); BUILD_ID.copy(b, 0x210);

  // program başlıkları
  [
    [1, 0, 0x2000], [2, 0x800, dt.length * 16], [0x6474e550, HDR, 36], [4, 0x200, 36],
  ].forEach(([type, at, size], i) => {
    const o = 64 + i * 56;
    u32(o, type); u32(o + 4, 7); u64(o + 8, at); u64(o + 16, at); u64(o + 24, at);
    u64(o + 32, size); u64(o + 40, size); u64(o + 48, type === 1 ? 0x1000 : 4);
  });

  // kod
  b.fill(0x90, JAVA, PLT);
  for (const f of [JAVA, WORK, ANON]) u8(f + 15, 0xc3);
  u8(JAVA, 0xe8); i32(JAVA + 1, WORK - (JAVA + 5));
  u8(JAVA + 5, 0xe8); i32(JAVA + 6, PLT - (JAVA + 10));
  u8(PLT, 0xff, 0x25); i32(PLT + 2, GOT - (PLT + 6));

  // .eh_frame: CIE, üç FDE, sonlandırıcı
  u32(EH, 16); u8(EH + 8, 1, 0x7a, 0x52, 0, 1, 0x78, 16, 1, 0x1b);
  // .eh_frame_hdr
  u8(HDR, 1, 0x1b, 0x03, tableEnc); i32(HDR + 4, EH - (HDR + 4)); u32(HDR + 8, 3);
  [JAVA, WORK, ANON].forEach((start, i) => {
    const fde = EH + 20 + i * 20;
    u32(fde, 16); u32(fde + 4, fde + 4 - EH); i32(fde + 8, start - (fde + 8)); u32(fde + 12, 16);
    i32(HDR + 12 + i * 8, start - HDR); i32(HDR + 16 + i * 8, fde - HDR);
  });

  // bölüm başlıkları
  const shstr = "\0.text\0.plt\0.shstrtab\0";
  b.write(shstr, 0x1b00, "latin1");
  [
    [".text", 1, 6, JAVA, PLT - JAVA], [".plt", 1, 6, PLT, 16], [".shstrtab", 3, 0, 0x1b00, shstr.length],
  ].forEach(([name, type, flags, at, size], i) => {
    const o = 0x1c00 + (i + 1) * 64;
    u32(o, shstr.indexOf(name + "\0")); u32(o + 4, type); u64(o + 8, flags);
    u64(o + 16, flags ? at : 0); u64(o + 24, at); u64(o + 32, size); u64(o + 48, 1);
  });
  return b;
}

async function save(name, bytes) {
  const path = join(dir, name);
  await writeFile(path, bytes);
  return path;
}

function assertFunctions(elf) {
  for (const [rva, name] of [[JAVA, "Java_com_a_B_run"], [WORK, "work"], [ANON, `sub_${ANON.toString(16)}`]]) {
    const fn = elf.functions.find((f) => f.rva === rva);
    assert.ok(fn, `fonksiyon yok: ${name}`);
    assert.equal(fn.name.toLowerCase(), name.toLowerCase());
    assert.equal(fn.endRva, rva + 16);
    assert.equal(fn.size, 16);
  }
  assert.equal(elf.functions.find((f) => f.rva === ANON).nameSource, "eh_frame");
}

test("sentetik ELF64: semboller, JNI, importlar ve çağrı kenarları bulunur", async () => {
  const path = await save("valid.so", buildElf());
  const elf = await inspectElf(path);
  assert.equal(elf.ok, true, elf.reason);
  assert.equal(elf.arch, "x64");
  assert.equal(elf.buildId, BUILD_ID.toString("hex"));
  assert.equal(elf.soname, "libx.so");
  assert.deepEqual(elf.needed, ["libc.so"]);
  assertFunctions(elf);
  assert.equal(elf.ehFrameCoverage, 0.75); // .text 64 bayt, üç FDE 48 bayt

  const puts = elf.imports.find((i) => i.symbolName === "puts");
  assert.equal(puts?.gotRva, GOT);
  assert.equal(puts?.pltRva, PLT);
  for (const [symbolName, rva] of [["Java_com_a_B_run", JAVA], ["work", WORK]]) {
    assert.equal(elf.exports.find((e) => e.symbolName === symbolName)?.rva, rva);
  }

  assert.equal(elf.jniExports.length, 1);
  const [jni] = elf.jniExports;
  assert.equal(jni.symbol, "Java_com_a_B_run");
  assert.equal(jni.rva, JAVA);
  assert.match(jni.className, /^com[./]a[./]B$/);
  assert.equal(jni.methodName, "run");

  assert.equal(elf.registeredNatives.length, 1);
  const [native] = elf.registeredNatives;
  assert.deepEqual(
    { name: native.name, signature: native.signature, rva: native.rva, entryRva: native.entryRva },
    { name: "nAdd", signature: "(II)I", rva: WORK, entryRva: TABLE },
  );

  const { edges, scannedRatio } = await scanElfCalls(path, elf);
  assert.ok(scannedRatio > 0 && scannedRatio <= 1, `oran: ${scannedRatio}`);
  assert.ok(edges.every((e) => e.confidence !== undefined));
  assert.deepEqual(
    edges.map(({ srcRva, dstRva, kind, siteRva }) => ({ srcRva, dstRva, kind, siteRva }))
      .sort((a, b) => a.siteRva - b.siteRva),
    [
      { srcRva: JAVA, dstRva: WORK, kind: "call_direct", siteRva: JAVA },
      { srcRva: JAVA, dstRva: GOT, kind: "call_import", siteRva: JAVA + 5 },
    ],
  );
});

test("bozuk table_enc: doğrusal eh_frame taraması aynı fonksiyonları bulur", async () => {
  const elf = await inspectElf(await save("nohdr.so", buildElf({ tableEnc: 0xff })));
  assert.equal(elf.ok, true, elf.reason);
  assertFunctions(elf);
  assert.ok(elf.limitations.some((l) => l.code === "eh_frame_hdr_missing"));
});

test("düşmanca girdi: istisna fırlatılmaz ve süre sınırı aşılmaz", { timeout: 90_000 }, async () => {
  const junk = await inspectElf(await save("junk.bin", Buffer.from("bu bir ELF dosyası değil".repeat(20))));
  assert.equal(junk.ok, false);
  assert.ok(junk.reason);

  const valid = buildElf();
  let seed = 0x2545f491;
  const rand = (n) => {
    seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
    return (seed >>> 0) % n;
  };
  // Mutasyonların yarısı yapısal bölgelere yönlendirilir; boş alanlar pek bir şey sınamaz.
  const regions = [[0, 0x120], [0x200, 0x720], [0x800, 0xe0], [EH, 0x54], [HDR, 36], [0x1c00, 0x100]];
  const cases = [];
  for (let i = 0; i < 300; i++) {
    const copy = Buffer.from(valid);
    const [start, length] = i % 2 ? regions[rand(regions.length)] : [0, valid.length];
    const at = start + rand(length);
    const mask = 1 + rand(255);
    copy[at] ^= mask;
    cases.push([`mutasyon ${i} (ofset 0x${at.toString(16)}, maske ${mask})`, copy]);
  }
  for (let i = 0; i < 40; i++) {
    const length = Math.floor((valid.length * i) / 40);
    cases.push([`kesme ${length}`, valid.subarray(0, length)]);
  }

  const began = performance.now();
  for (const [label, bytes] of cases) {
    const path = await save("hostile.so", bytes);
    const t0 = performance.now();
    let result;
    try {
      result = await inspectElf(path);
    } catch (error) {
      assert.fail(`${label}: istisna: ${error?.stack ?? error}`);
    }
    const elapsed = performance.now() - t0;
    assert.ok(elapsed < 2000, `${label}: ${elapsed.toFixed(0)} ms`);
    assert.equal(typeof result?.ok, "boolean", label);
  }
  assert.ok(performance.now() - began < 60_000, "toplam süre 60 sn sınırını aştı");
});

test("desteklenmeyen assembly ve metin XREF'i boş liste yerine açık mesaj döndürür", async () => {
  const file = await save("unsupported.so", buildElf());
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  const elf = await indexElf(store, file);
  const arm = store.upsertModule({ path: "arm.exe", format: "pe", arch: "arm64" });
  store.replaceFunctionsBatch(arm.id, [{ rva: WORK, endRva: WORK + 16, size: 16, name: "work" }]);
  const targetSession = { binaryIndexStore: store, activeTarget: { kind: "native", indexModuleId: elf.moduleId, path: file, displayName: "a.so", reaBinaryOpen: false } };
  const wb = new Workbench({ targetSession, annotations: new AnnotationStore(new DatabaseSync(":memory:")) });
  assert.match(wb.xrefs({ address: WORK }).limitations.join(), /metin çapraz referansları henüz desteklenmiyor/);
  const tool = await nativeTools.get_xrefs({ o: { targetSession }, target: targetSession.activeTarget, args: { address: "work" } });
  assert.ok(tool.limitations.some((l) => l.code === "elf_string_xref_missing"));
  for (const id of [elf.moduleId, arm.id]) {
    targetSession.activeTarget.indexModuleId = id;
    const res = await wb.disasm({ address: WORK });
    assert.equal(res.ok, false);
    assert.match(res.reason, /desteklenmiyor/);
  }
  store.close();
});

test("ELF gövde özeti adres alanlarını yok sayar, kod değişikliğini görür", () => {
  const hash = (words) => elfBodyHash(Buffer.from(Uint32Array.from(words).buffer), "arm64");
  // adrp x0 ; add x0, x0, #lo12 ; bl ; add x1, x1, #n ; ret
  const base = hash([0x90000000, 0x91004000, 0x94000010, 0x91000421, 0xd65f03c0]);
  assert.equal(hash([0xb0000100, 0x91123000, 0x97ffff00, 0x91000421, 0xd65f03c0]), base);
  assert.notEqual(hash([0x90000000, 0x91004000, 0x94000010, 0x91000821, 0xd65f03c0]), base);
});
