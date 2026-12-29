import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { buildFirstLook } from "../../backend/firstLook.js";
import { Workbench } from "../../backend/workbench.js";

const imp = (targetModule, symbolName, iatRva) => ({ direction: "import", kind: "import", targetModule, symbolName, iatRva });

function setup({ links = [], strings = [], calls = [], limitations = [], scanned = true } = {}) {
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  const { id } = store.upsertModule({ path: "app.exe", imageBase: "0x140000000", limitations });
  store.replaceFunctionsBatch(id, [{ rva: 0x1000, endRva: 0x1100, size: 256, name: "sync_photos", nameSource: "export" }]);
  store.replaceLinksBatch(id, links);
  store.replaceStringsBatch(id, strings.map((value, i) => ({ rva: 0x8000 + i * 0x100, value })));
  store.replaceEdgesBatch(id, calls);
  if (scanned) store.markStageL2(id);
  return { store, id, verdicts: (look = buildFirstLook(store, id, "")) => Object.fromEntries(look.rows.map((r) => [r.id, r.verdict])) };
}

test("çağrılan ağ işlevi kanıtıyla görünür, aranıp bulunamayan 'no' olur", () => {
  const { store, id, verdicts } = setup({
    links: [imp("WS2_32.dll", "WSAGetLastError", 0x5000), imp("WINHTTP.dll", "WinHttpConnect", 0x5008)],
    calls: [{ srcRva: 0x1000, dstRva: 0x5008, kind: "call_iat", siteRva: 0x1010 }],
  });
  const look = buildFirstLook(store, id, "");
  assert.equal(look.state, "ready");
  assert.deepEqual(verdicts(look), { internet: "yes", files: "no", startup: "no", programs: "no" });
  assert.deepEqual(look.rows[0].evidence, [{ fnRva: 0x1000, siteRva: 0x1010, name: "sync_photos", symbol: "WinHttpConnect", module: "WINHTTP.dll" }]);
});

test("aynı fonksiyondaki iki işlev tek yer sayılır", () => {
  const { store, id } = setup({
    links: [imp("WINHTTP.dll", "WinHttpReadData", 0x5000), imp("WINHTTP.dll", "WinHttpConnect", 0x5008), imp("WINHTTP.dll", "WinHttpQueryHeaders", 0x5010)],
    calls: [
      { srcRva: 0x1000, dstRva: 0x5000, kind: "call_iat" },
      { srcRva: 0x2000, dstRva: 0x5008, kind: "call_iat" },
      { srcRva: 0x2000, dstRva: 0x5010, kind: "call_iat" },
    ],
  });
  const [row] = buildFirstLook(store, id, "").rows;
  assert.equal(row.total, 2);
  assert.deepEqual(row.evidence.map((e) => e.symbol), ["WinHttpConnect", "WinHttpReadData"], "en açık işlev önde kalır");
});

test("yalnızca yardımcı ağ işlevi varsa internete bağlanıyor denmez", () => {
  const { verdicts } = setup({
    links: [imp("WS2_32.dll", "#111", 0x5000), imp("WININET.dll", "InternetCrackUrlW", 0x5008)],
    calls: [{ srcRva: 0x1000, dstRva: 0x5000, kind: "call_iat" }, { srcRva: 0x1000, dstRva: 0x5008, kind: "call_iat" }],
  });
  assert.equal(verdicts().internet, "no");
});

test("çağıranı bulunamayan veya yalnızca adı geçen işlev 'trace' olur", () => {
  const { verdicts } = setup({ links: [imp("KERNEL32.dll", "DeleteFileW", 0x5000)], strings: ["winhttp.dll", "xx CreateProcessW yy"] });
  assert.deepEqual(verdicts(), { internet: "trace", files: "trace", startup: "no", programs: "no" });
});

test("başlangıç kaydı metni onu kullanan fonksiyonla birlikte kanıttır", () => {
  const { store, id } = setup({
    strings: ["Software\\Microsoft\\Windows\\CurrentVersion\\Run"],
    calls: [{ srcRva: 0x1000, dstRva: 0x8000, kind: "string_xref", siteRva: 0x1020 }],
  });
  const row = buildFirstLook(store, id, "").rows.find((r) => r.id === "startup");
  assert.equal(row.verdict, "yes");
  assert.deepEqual([row.evidence[0].fnRva, row.evidence[0].siteRva], [0x1000, 0x1020]);
});

test("paketli, .NET başlatıcısı ve Go programında 'yok' yerine 'göremedik' denir", () => {
  const packed = setup({ limitations: [{ code: "packed_low_coverage", severity: "warning", message: "x" }] });
  const cases = [["packed", packed], ["dotnet_host", setup({ strings: ["hostfxr_main"] })], ["go", setup({ strings: ["Go build ID: \"abc\""] })]];
  for (const [reason, { store, id, verdicts }] of cases) {
    const look = buildFirstLook(store, id, "");
    assert.equal(look.closed, reason);
    assert.deepEqual(new Set(Object.values(verdicts(look))), new Set(["unsure"]), reason);
  }
  const dense = setup({ limitations: [{ code: "packed_high_entropy", severity: "warning", message: "x" }] });
  assert.equal(dense.verdicts().internet, "no", "yalnızca sıkışık bölüm olması paketli demek değildir");
});

test("tarama bitmeden hüküm yok; yanındaki dosyalar ayrıca söylenir", () => {
  const { store, id } = setup({ scanned: false });
  assert.deepEqual(buildFirstLook(store, id, ""), { state: "scanning", rows: [], companions: [], closed: null });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "bakis-"));
  try {
    fs.writeFileSync(path.join(dir, "core.dll"), "");
    const near = setup({ links: [imp("core.dll", "Run", 0x5000), imp("KERNEL32.dll", "ReadFile", 0x5008)] });
    assert.deepEqual(buildFirstLook(near.store, near.id, path.join(dir, "app.exe")).companions, ["core.dll"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Windows dosyası olmayan hedefte ilk bakış desteklenmiyor der", () => {
  const wb = new Workbench({ targetSession: { activeTarget: { kind: "electron" }, binaryIndexStore: {} }, annotations: {}, getSettings: () => ({}) });
  assert.equal(wb.firstLook().state, "unsupported");
});
