# Basit Mod 1. Aşama (İlk Bakış) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Kod bilmeyen biri bir Windows programını açınca, yapay zekâ gerekmeden programın neler yapabildiğini sade cümlelerle ve kanıtıyla görsün.

**Architecture:** `backend/firstLook.js` indeksten dört yetenek için hüküm çıkarır ve mevcut `workbench:call` köprüsünden döner. `ui/simple/*` kendi DOM kökünde çalışan ayrı ekranlardır; `body[data-ui-mode]` hangi arayüzün görüneceğini belirler. Uzman arayüz yerinde durur, yalnızca gizlenir.

**Tech Stack:** Electron 45, Node 24 ESM, `node:sqlite`, `rea-core.exe`, çatısız HTML/CSS/JS, `node:test`.

> **Durum: uygulandı (2026-12-29, `feat/basit-mod`).** Güncel kod depodadır; aşağıdaki bloklar ilk hâlidir. Pencerede denerken eklenenler: açılamayan dosyada sade hata cümlesi ve eski hedefin temizlenmesi, açık programlarda yalnızca penceresi olanlar (`hasWindow`), dar pencerede tam genişlikte kanıt paneli, başlangıç kaydı kanıtında satır işareti, bütün ilk bakış metinlerinin İngilizcesini denetleyen test.

**Tasarım:** [basit-mod-tasarim.md](./basit-mod-tasarim.md)

## Global Constraints

- Kaynak metin Türkçe; ekrana çıkan her metnin `ui/lib/en.js` içinde karşılığı olur (`{}` → `{0}`).
- UI modülleri en fazla 400 satır; her modül yalnızca kendi DOM'una dokunur.
- Mevcut DOM kimlikleri ve IPC adları değişmez. Yeni bağımlılık eklenmez. İndeks şeması değişmez.
- Renkler yalnızca tema değişkenlerinden gelir; koyu, açık ve sıcak temada okunur.
- Hiçbir metin programı "güvenli" veya "zararlı" ilan etmez.
- Kullanıcının açık `llama-server` / Strata süreçleri kapatılmaz. `config/user-settings.json`, `.env*` ve anahtarlar alt modele verilmez.
- Commit iletileri `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>` satırıyla biter. Push yalnızca Selman isteyince yapılır.

## Bu plandaki kodun durumu

| Bölüm | Ne denendi |
|---|---|
| Görev 1-3 | Projenin geçici kopyasında çalıştırıldı, testleri geçti. Görev 2'nin kuralları 14 gerçek programda da denendi. |
| Görev 4-6 | Planın blokları temiz bir kopyaya sırayla uygulandı ve ayrı veri klasörüyle pencerede açıldı: mod geçişi, son bakılanlardan açma, curl, gh ve tesseract sonuçları, kanıt paneli, Uzman moda geçiş ve geri dönüş çalıştı. |
| Denenmeyen | Sürükleyip bırakma, dosya seçme penceresi, açık programlar listesi, hata ekranı, dar pencere, klavye, İngilizce metinler. Bunlar Görev 7'de. |

## Dosya haritası

| Dosya | Sorumluluk |
|---|---|
| `backend/agent/claimLedger.js` | (düzeltme) `Kart k1` biçimindeki kanıt kimliğini tanır |
| `backend/firstLook.js` | (yeni) indeksten yetenek hükümleri; DOM ve model yok |
| `backend/binaryIndexStore.js` | (ek) `listImports(moduleId)` |
| `backend/workbench.js` | (ek) `firstLook()` ve izinli yöntem adı |
| `ui/simple/texts.js` | (yeni) hükümleri cümleye çevirir; DOM yok |
| `ui/simple/shell.js` | (yeni) ekran geçişi ve Basit/Uzman düğmesi |
| `ui/simple/home.js` | (yeni) program seçme, sürükleme, son bakılanlar |
| `ui/simple/look.js` | (yeni) ilk bakış ekranı ve kanıt paneli |
| `ui/simple/simple.css` | (yeni) Basit modun görünümü |

Sıra: 1, 2 ve 3 birbirinden bağımsızdır. 4-6 aynı ekranın parçalarıdır ve birbirini içe aktarır; **tek kişi sırayla yapar, commit Görev 6'nın sonunda atılır.** 7 en sondadır.

---

### Task 1: Denetleyicinin kanıt kimliği hatası

**Files:**
- Modify: `backend/agent/claimLedger.js` (`parseBlindVerdicts`)
- Test: `scripts/tests/blindEvidence.test.mjs`

**Interfaces:**
- Consumes: yok
- Produces: `parseBlindVerdicts(text, { claims, cards })` imzası aynı kalır; dönen `evidence` artık her zaman çıplak kart kimliğidir (`k1`).

- [ ] **Step 1: Başarısız testi yaz**

```js
import assert from "node:assert/strict";
import test from "node:test";
import { parseBlindVerdicts } from "../../backend/agent/claimLedger.js";

test("kanıt kimliği 'Kart k1' diye yazılsa da tanınır; olmayan kart ve alıntı yine reddedilir", () => {
  const claims = [{ id: "a" }, { id: "b" }, { id: "c" }];
  const cards = [{ id: "k1", text: "call getaddrinfo" }];
  const verdict = (id, evidence, quote) => ({ id, verdict: "supported", evidence, quote });
  const out = parseBlindVerdicts(
    JSON.stringify({ verdicts: [verdict("a", "Kart k1", "getaddrinfo"), verdict("b", "Kart k9", "getaddrinfo"), verdict("c", "kart k1", "WinHttpOpen")] }),
    { claims, cards },
  );
  assert.deepEqual([...out.values()].map((v) => v.verdict), ["supported", "unknown", "unknown"]);
  assert.equal(out.get("a").evidence, "k1");
});
```

- [ ] **Step 2: Testin kaldığını gör**

Run: `node --no-warnings --test scripts/tests/blindEvidence.test.mjs`
Expected: FAIL, ilk hüküm `supported` yerine `unknown`.

- [ ] **Step 3: Düzelt.** `parseBlindVerdicts` içindeki `const evidence = ...` satırını değiştir:

```js
    const evidence = String(v.evidence ?? "").replace(/^\s*kart\s+/i, ""); // modeller "Kart k1" diye de yazıyor
```

- [ ] **Step 4: Testleri çalıştır**

Run: `node --no-warnings --test scripts/tests/blindEvidence.test.mjs scripts/tests/ledger.test.mjs scripts/tests/ledgerRun.test.mjs`
Expected: hepsi PASS.

- [ ] **Step 5: Commit**

```bash
git add backend/agent/claimLedger.js scripts/tests/blindEvidence.test.mjs
git commit -m "fix(ledger): accept evidence ids written as 'Kart k1'"
```

---

### Task 2: İlk bakış hükümleri

**Files:**
- Create: `backend/firstLook.js`
- Modify: `backend/binaryIndexStore.js` (`getStringXrefCallers` üstüne), `backend/workbench.js` (import, `info` sonrası, `WORKBENCH_METHODS`)
- Test: `scripts/tests/firstLook.test.mjs`

**Interfaces:**
- Consumes: `store.getModuleCoverage`, `store.searchStrings`, `store.getStringXrefCallers`, `store.listEdges`
- Produces:
  - `store.listImports(moduleId) → [{ targetModule, symbolName, iatRva }]`
  - `buildFirstLook(store, moduleId, filePath) → { state: "ready"|"scanning"|"unsupported", closed: null|"packed"|"dotnet_host"|"go", companions: string[], rows }`
  - `rows: [{ id: "internet"|"files"|"startup"|"programs", verdict: "yes"|"trace"|"no"|"unsure", trace: string|null, total: number, evidence: [{ fnRva, siteRva, name, symbol, module }] }]`
  - `api.workbench("firstLook", {})` aynı nesneyi döner.

- [ ] **Step 1: Başarısız testi yaz**

```js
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
  assert.equal(row.evidence[0].fnRva, 0x1000);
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
```

- [ ] **Step 2: Testin kaldığını gör**

Run: `node --no-warnings --test scripts/tests/firstLook.test.mjs`
Expected: FAIL, `Cannot find module ... firstLook.js`.

- [ ] **Step 3: `backend/firstLook.js` dosyasını yaz**

```js
import fs from "node:fs";
import path from "node:path";

const NET_DLL = /^(?:ws2_32|wsock32|winhttp|wininet|urlmon|libcurl[\w.-]*)\.dll$/i;
// Bağlantı kurmayan yardımcılar: tek başlarına "internete bağlanır" demek değildir.
const NET_HELPER = /^(?:WSAGetLastError|WSASetLastError|WSACleanup|WSAStartup|[nh]to[nh][sl]|inet_\w+|gethostname|#(?:8|9|1[0-2]|14|15|57|11[1256])|InternetCrackUrl\w*|WinHttpCrackUrl|FindMimeFromData|CoInternet\w*)$/i;

const ABILITIES = [
  { id: "internet", hit: (i) => (NET_DLL.test(i.targetModule) && !NET_HELPER.test(i.symbolName)), names: ["ws2_32.dll", "winhttp.dll", "wininet.dll", "urlmon.dll", "WinHttpOpen", "InternetOpenW", "getaddrinfo"] },
  { id: "files", hit: (i) => /^(?:DeleteFile|RemoveDirectory|MoveFile|ReplaceFile|SHFileOperation)/.test(i.symbolName), names: ["DeleteFileW", "DeleteFileA", "MoveFileExW", "RemoveDirectoryW", "SHFileOperationW"] },
  { id: "startup", hit: (i) => /^CreateService[AW]$/.test(i.symbolName), names: ["CreateServiceW"], text: "\\CurrentVersion\\Run" },
  { id: "programs", hit: (i) => /^(?:CreateProcess|ShellExecute|WinExec)/.test(i.symbolName), names: ["CreateProcessW", "CreateProcessA", "ShellExecuteW", "ShellExecuteExW", "WinExec"] },
];
// Kanıt olarak önce asıl işi yapan işlev gösterilir.
const CLEAREST = /connect|getaddrinfo|^#4$|Open|Send|perform/i;
const SYSTEM_DIR = /[\\/]windows[\\/](?:system32|syswow64)[\\/]/i;
const MAX_EVIDENCE = 5;

/** Tam eşleşen metinler; `searchStrings` parça arar, burada bütün değer gerekir. */
function exactStrings(store, moduleId, value) {
  return store.searchStrings({ moduleId, query: value, limit: 50 }).items.filter((s) => s.value.toLowerCase() === value.toLowerCase());
}

/** İçeriği başka katmanda olan dosyalar: Windows işlevlerine bakarak "yapmıyor" denemez. */
function closedReason(store, moduleId, limitations) {
  if (limitations.some((l) => l.code === "packed_low_coverage")) return "packed";
  const has = (query) => store.searchStrings({ moduleId, query, limit: 1 }).total > 0;
  if (has("hostfxr") || has("DOTNET_BUNDLE")) return "dotnet_host";
  if (has("Go build ID:") || has("runtime.goexit")) return "go";
  return null;
}

/** Programın yanında duran ve onun kullandığı dosyalar: asıl iş onlarda olabilir. */
function companions(imports, filePath) {
  if (!filePath || SYSTEM_DIR.test(filePath)) return [];
  const dir = path.dirname(filePath);
  return [...new Set(imports.map((i) => i.targetModule).filter(Boolean))].filter((name) => fs.existsSync(path.join(dir, name))).slice(0, 20);
}

export function buildFirstLook(store, moduleId, filePath) {
  const coverage = store.getModuleCoverage(moduleId);
  if (!coverage) return { state: "unsupported", rows: [], companions: [], closed: null };
  if (coverage.stageL2 !== 1) return { state: "scanning", rows: [], companions: [], closed: null };
  const imports = store.listImports(moduleId);
  const closed = closedReason(store, moduleId, coverage.limitations);
  const complete = !closed && !coverage.l2Stats.stringsCapped;
  const near = companions(imports, filePath);
  const rows = ABILITIES.map((ability) => {
    const evidence = [];
    const hits = imports.filter(ability.hit).sort((a, b) => CLEAREST.test(b.symbolName) - CLEAREST.test(a.symbolName));
    for (const hit of hits) {
      const [edge] = hit.iatRva ? store.listEdges(moduleId, hit.iatRva, { limit: 1 }) : [];
      if (edge) evidence.push({ fnRva: edge.srcRva, siteRva: edge.siteRva, name: edge.name || "", symbol: hit.symbolName, module: hit.targetModule });
    }
    if (ability.text) {
      const found = store.searchStrings({ moduleId, query: ability.text, limit: 20 }).items;
      for (const x of store.getStringXrefCallers(moduleId, found.map((s) => s.rva), 20)) {
        evidence.push({ fnRva: x.srcRva, siteRva: null, name: x.fnName, symbol: found.find((s) => s.rva === x.strRva)?.value ?? ability.text, module: null });
      }
    }
    const trace = hits[0]?.symbolName ?? ability.names.flatMap((name) => exactStrings(store, moduleId, name))[0]?.value ?? null;
    // Aynı fonksiyondaki birden çok işlev kullanıcı için tek yerdir.
    const places = evidence.filter((e, i) => evidence.findIndex((x) => x.fnRva === e.fnRva) === i);
    const verdict = places.length ? "yes" : trace ? "trace" : complete ? "no" : "unsure";
    return { id: ability.id, verdict, trace, total: places.length, evidence: places.slice(0, MAX_EVIDENCE) };
  });
  return { state: "ready", closed, companions: near, rows };
}
```

- [ ] **Step 4: `binaryIndexStore.js` içine, `getStringXrefCallers` yönteminin hemen üstüne ekle**

```js
  /** Dosyanın dışarıdan kullandığı bütün işlevler; `iatRva` çağıranları bulmak içindir. */
  listImports(moduleId) {
    return this.#stmt(
      "SELECT target_module AS targetModule, symbol_name AS symbolName, iat_rva AS iatRva FROM links WHERE module_id = ? AND direction = 'import' ORDER BY id",
    ).all(moduleId);
  }
```

- [ ] **Step 5: `workbench.js` içinde bağla.** Import ekle, yöntemi `resolveMany` açıklamasının üstüne koy, `WORKBENCH_METHODS` listesinin sonuna `"firstLook"` ekle:

```js
import { buildFirstLook } from "./firstLook.js";
```

```js
  /** Basit modun ilk ekranı: model kullanılmadan, yalnızca indeksten. */
  firstLook() {
    const target = this.targetSession.activeTarget;
    if (target?.kind !== "native" || !target.indexModuleId) return { state: "unsupported", rows: [], companions: [], closed: null };
    return buildFirstLook(this.store, target.indexModuleId, target.path);
  }
```

- [ ] **Step 6: Testleri çalıştır**

Run: `node --no-warnings --test scripts/tests/firstLook.test.mjs scripts/tests/workbench.test.mjs`
Expected: hepsi PASS.

- [ ] **Step 7: Commit**

```bash
git add backend/firstLook.js backend/binaryIndexStore.js backend/workbench.js scripts/tests/firstLook.test.mjs
git commit -m "feat(simple): derive a model-free first look from the index"
```

---

### Task 3: Ekrandaki cümleler

**Files:**
- Create: `ui/simple/texts.js`
- Modify: `ui/lib/en.js`, `scripts/studio-tests.mjs` (iki dosya listesi)
- Test: `scripts/tests/simpleTexts.test.mjs`

**Interfaces:**
- Consumes: Task 2'deki `firstLook` sonucu
- Produces:
  - `lookView(look) → { title, note, box: null|{ title, text }, rows: [{ id, tone: "found"|"clear"|"unsure", canOpen, title, sub }] }`
  - `evidenceSentence(evidence) → string`

- [ ] **Step 1: Başarısız testi yaz**

```js
import assert from "node:assert/strict";
import test from "node:test";
import { evidenceSentence, lookView } from "../../ui/simple/texts.js";

const row = (id, verdict, total = 0) => ({ id, verdict, total, trace: null, evidence: Array.from({ length: total }, () => ({ symbol: "x" })) });
const look = (rows, extra = {}) => ({ state: "ready", closed: null, companions: [], rows, ...extra });

test("bulunan, bulunamayan ve emin olunmayan satırlar farklı söylenir", () => {
  const { rows } = lookView(look([row("internet", "yes", 2), row("files", "no"), row("startup", "trace"), row("programs", "unsure")]));
  assert.deepEqual(rows.map((r) => [r.tone, r.title, r.canOpen]), [
    ["found", "İnternete bağlanabiliyor", true],
    ["clear", "Dosya sildiğini veya taşıdığını görmedik", false],
    ["unsure", "Açılışta çalışma: izi var, emin değiliz", false],
    ["unsure", "Başka programlar: göremedik", false],
  ]);
});

test("gösterilenden fazla yer varsa bu söylenir", () => {
  const many = { ...row("internet", "yes", 5), total: 12 };
  assert.equal(lookView(look([many])).rows[0].sub, "Kodda en az 12 yerde bulduk, 5 tanesini gösteriyoruz");
});

test("bakılmayan dosya varken 'tamamına bakıldı' denmez", () => {
  const no = [row("internet", "no")];
  assert.equal(lookView(look(no)).rows[0].sub, "Bu dosyanın tamamına bakıldı");
  assert.equal(lookView(look(no, { companions: ["a.dll", "b.dll"] })).rows[0].sub, "Yanındaki 2 dosyaya bakmadık");
  assert.equal(lookView(look([...no, row("programs", "yes", 1)])).rows[0].sub, "Çalıştırdığı diğer programlara bakmadık");
});

test("hiçbir metin programı güvenli veya zararlı ilan etmez", () => {
  const all = ["yes", "no", "trace", "unsure"].flatMap((v) => ["internet", "files", "startup", "programs"].map((id) => row(id, v, v === "yes" ? 1 : 0)));
  const texts = JSON.stringify([null, "packed", "dotnet_host", "go"].map((closed) => lookView(look(all, { closed }))));
  assert.doesNotMatch(texts, /güvenli|zararl|tehlike|virüs/i);
});

test("tarama sürerken ve desteklenmeyen türde satır yoktur; kanıt cümlesi işleve göre değişir", () => {
  for (const state of ["scanning", "unsupported"]) assert.deepEqual(lookView({ state, rows: [], companions: [], closed: null }).rows, []);
  assert.match(evidenceSentence({ symbol: "DeleteFileW" }), /siliniyor/);
  assert.match(evidenceSentence({ symbol: "Software\\Microsoft\\Windows\\CurrentVersion\\Run" }), /okuyor da olabilir/);
  assert.match(evidenceSentence({ symbol: "#4" }), /ağ/);
});
```

- [ ] **Step 2: Testin kaldığını gör**

Run: `node --no-warnings --test scripts/tests/simpleTexts.test.mjs`
Expected: FAIL, `Cannot find module ... texts.js`.

- [ ] **Step 3: `ui/simple/texts.js` dosyasını yaz**

```js
// Basit modun cümleleri. DOM'a dokunmaz; ne gösterileceğine burada karar verilir.
const ABILITY = {
  internet: { yes: "İnternete bağlanabiliyor", no: "İnternete bağlandığını görmedik", topic: "İnternet" },
  files: { yes: "Dosya silebiliyor veya taşıyabiliyor", no: "Dosya sildiğini veya taşıdığını görmedik", topic: "Dosyaların" },
  startup: { yes: "Windows ile birlikte başlayabiliyor", no: "Windows ile birlikte başladığını görmedik", topic: "Açılışta çalışma" },
  programs: { yes: "Başka programları çalıştırabiliyor", no: "Başka program çalıştırdığını görmedik", topic: "Başka programlar" },
};

const CLOSED = {
  packed: { title: "Bu program paketlenmiş", text: "Kodunun çoğu, program çalışana kadar açılmıyor. Biz programı çalıştırmadığımız için o kısmı göremiyoruz." },
  dotnet_host: { title: "Bu dosya yalnızca bir başlatıcı", text: "Asıl program bu dosyanın içine .NET ile paketlenmiş. İlk bakış o kısmı henüz okuyamıyor." },
  go: { title: "Bu program Go diliyle yazılmış", text: "Go programları Windows işlevlerini farklı bir yoldan çağırır. İlk bakış o yolu henüz izleyemiyor." },
};

function foundText({ total, evidence }) {
  if (total === 1) return "Kodda bir yerde bulduk";
  return total > evidence.length ? `Kodda en az ${total} yerde bulduk, ${evidence.length} tanesini gösteriyoruz` : `Kodda ${total} ayrı yerde bulduk`;
}

function rowView(row, { companions, startsPrograms }) {
  const words = ABILITY[row.id];
  if (row.verdict === "yes") return { title: words.yes, sub: foundText(row) };
  if (row.verdict === "trace") return { title: `${words.topic}: izi var, emin değiliz`, sub: "Gereken işlevin adı geçiyor ama kullanıldığı yeri bulamadık" };
  if (row.verdict === "unsure") return { title: `${words.topic}: göremedik`, sub: "Okuyabildiğimiz kısımda iz yok" };
  const unseen = companions ? `Yanındaki ${companions} dosyaya bakmadık` : startsPrograms ? "Çalıştırdığı diğer programlara bakmadık" : "Bu dosyanın tamamına bakıldı";
  return { title: words.no, sub: unseen };
}

/** `firstLook` sonucunu ekrandaki başlık, not ve satırlara çevirir. */
export function lookView(look) {
  if (look.state === "scanning") return { title: "Programın içine bakıyoruz", note: "Büyük dosyalarda biraz sürebilir.", box: null, rows: [] };
  if (look.state !== "ready") {
    return { title: "Bu tür programlar için ilk bakış henüz yok", note: "Şimdilik yalnızca Windows için derlenmiş programları okuyabiliyoruz. Uzman modda inceleyebilirsin.", box: null, rows: [] };
  }
  const startsPrograms = look.rows.some((r) => r.id === "programs" && r.verdict === "yes");
  const context = { companions: look.companions.length, startsPrograms };
  const tone = { yes: "found", no: "clear", trace: "unsure", unsure: "unsure" };
  return {
    title: look.closed ? "İçinin büyük kısmı kapalı" : "Bu program neler yapabiliyor?",
    note: look.closed ? "Yalnızca bir bölümünü okuyabildik." : look.rows.some((r) => r.evidence.length) ? "Dosyanın içinde bunlara baktık. Merak ettiğine tıkla." : "Dosyanın içinde bunlara baktık.",
    box: look.closed ? CLOSED[look.closed] : null,
    rows: look.rows.map((row) => ({ id: row.id, tone: tone[row.verdict], canOpen: row.evidence.length > 0, ...rowView(row, context) })),
  };
}

const PLAIN = [
  [/^(?:CreateProcess|ShellExecute|WinExec)/, "Burada başka bir program veya dosya açılıyor."],
  [/^(?:DeleteFile|RemoveDirectory)/, "Burada bir dosya veya klasör siliniyor."],
  [/^(?:MoveFile|ReplaceFile)/, "Burada bir dosya taşınıyor ya da yerine yenisi konuyor."],
  [/^SHFileOperation/, "Burada Windows'un kopyalama, taşıma ve silme işlevi kullanılıyor."],
  [/^CreateService/, "Burada Windows'a bir hizmet ekleniyor. Hizmetler bilgisayar açılınca kendiliğinden çalışabilir."],
  [/CurrentVersion\\Run/i, "Burada Windows'un açılışta çalıştırdığı programların listesine bakılıyor. Program bu listeyi okuyor da olabilir, değiştiriyor da."],
];

/** Kanıt panelindeki tek cümlelik açıklama. */
export function evidenceSentence(evidence) {
  return PLAIN.find(([re]) => re.test(evidence.symbol))?.[1] ?? "Burada internet veya ağ için kullanılan bir işlev çağrılıyor.";
}
```

- [ ] **Step 4: `studio-tests.mjs` denetimlerine yeni klasörü ekle.** İki yerde:

```js
  const files = ["store.js", ...["lib", "tabs", "simple"].flatMap((d) => fs.readdirSync(path.join(ROOT, "ui", d)).filter((f) => f.endsWith(".js")).map((f) => `${d}/${f}`))];
```

```js
  const files = ["ui", "ui/lib", "ui/tabs", "ui/simple", "electron", "config", "backend", "backend/agent", "backend/tools"].flatMap((dir) =>
```

- [ ] **Step 5: İngilizce karşılıkları ekle.** `node scripts/studio-tests.mjs` çalıştır; [43] testi eksik metinleri `dosya:satır metin` biçiminde listeler. Listelenen her metni `ui/lib/en.js` sonuna ekle. Ton örnekleri (öbürleri bunlara uyar, "safe" ve "malicious" geçmez):

```js
  "İnternete bağlanabiliyor": "It can connect to the internet",
  "İnternete bağlandığını görmedik": "We did not see it connect to the internet",
  "{}: göremedik": "{0}: we could not tell",
  "{}: izi var, emin değiliz": "{0}: there are signs, but we are not sure",
  "Yanındaki {} dosyaya bakmadık": "We did not look at the {0} files next to it",
  "İçinin büyük kısmı kapalı": "Most of it is closed to us",
```

- [ ] **Step 6: Testleri çalıştır**

Run: `node --no-warnings --test scripts/tests/simpleTexts.test.mjs && node scripts/studio-tests.mjs`
Expected: hepsi PASS.

- [ ] **Step 7: Commit**

```bash
git add ui/simple/texts.js ui/lib/en.js scripts/studio-tests.mjs scripts/tests/simpleTexts.test.mjs
git commit -m "feat(simple): plain-language wording for the first look"
```

---

### Task 4: Çatı ve Basit/Uzman düğmesi

**Files:**
- Create: `ui/simple/shell.js`, `ui/simple/simple.css`
- Modify: `config/defaults.js` (`uiTheme` altına), `ui/index.html`, `ui/renderer.js`

**Interfaces:**
- Consumes: `api.saveSettings(partial) → { settings }`; Task 5'ten `initHome({ openTarget })`, `showHome()`; Task 6'dan `initLook()`, `showLook()`
- Produces: `initSimple({ openTarget })`, `applyUiMode(mode)`, `setUiMode(mode)`, `showScreen("home"|"opening"|"look")`; ayar `uiMode: "expert" | "simple"`

- [ ] **Step 1: Ayarı ekle** (`config/defaults.js`, `uiTheme` satırının altına)

```js
    uiMode: "expert", // "expert" | "simple"
```

- [ ] **Step 2: `ui/index.html` değişiklikleri**

`styles.css` bağlantısının altına:

```html
  <link rel="stylesheet" href="./simple/simple.css" />
```

`<div class="titlebar-right">` içinde ilk öğe olarak:

```html
      <button id="btnUiMode" class="mode-pill-toggle" type="button" aria-pressed="false" title="Basit: sade cümleler | Uzman: kodun tamamı">
        <span class="mode-opt" data-ui-mode-opt="simple">Basit</span>
        <span class="mode-opt active" data-ui-mode-opt="expert">Uzman</span>
      </button>
```

`<div class="workspace-shell">` satırının hemen üstüne:

```html
  <main id="simpleRoot" class="simple" hidden>
    <section class="simple-page" data-simple-screen="home">
      <h1 tabindex="-1">Hangi programa bakalım?</h1>
      <p class="simple-muted">Program çalıştırılmaz, yalnızca okunur.</p>
      <div id="simpleDrop" class="simple-drop">
        <p>Dosyayı buraya sürükle</p>
        <div class="simple-actions">
          <button id="btnSimplePick" class="btn btn-primary" type="button">Dosya seç</button>
          <button id="btnSimpleRunning" class="btn btn-outline" type="button">Açık programlardan seç</button>
        </div>
      </div>
      <p id="simpleHomeStatus" class="simple-muted" role="status"></p>
      <div id="simpleRunning" class="simple-list" hidden></div>
      <div id="simpleRecentBox" hidden>
        <h2>Son baktıkların</h2>
        <div id="simpleRecent" class="simple-list"></div>
      </div>
    </section>
    <section class="simple-page" data-simple-screen="opening" hidden>
      <h1 tabindex="-1">Programı açıyoruz</h1>
      <p id="simpleOpeningText" class="simple-muted" role="status"></p>
    </section>
    <section class="simple-split" data-simple-screen="look" hidden>
      <div class="simple-page">
        <div class="simple-target"><strong id="simpleTargetName" data-raw-text></strong><button id="btnSimpleOther" class="link-btn" type="button">Başka program aç</button></div>
        <h1 id="simpleLookTitle" tabindex="-1"></h1>
        <p id="simpleLookNote" class="simple-muted"></p>
        <div id="simpleLookBox" class="simple-box" hidden><strong id="simpleLookBoxTitle"></strong><p id="simpleLookBoxText"></p></div>
        <div id="simpleLookRows" class="simple-rows" aria-live="polite"></div>
        <p class="simple-muted">Bu liste yapay zekâ kullanılmadan, doğrudan dosyadan okundu.</p>
      </div>
      <aside id="simpleEvidence" class="simple-evidence" aria-label="Kanıt" hidden>
        <div class="simple-target"><h2>Kanıt</h2><span id="simpleEvidenceCount" data-raw-text></span><button id="btnSimpleCloseEvidence" class="link-btn" type="button">Kapat</button></div>
        <p id="simpleEvidenceText"></p>
        <p class="simple-muted">Kullandığı işlev: <code id="simpleEvidenceSymbol" data-raw-text></code></p>
        <div id="simpleEvidenceCode" class="simple-code"></div>
        <div class="simple-actions">
          <button id="btnSimpleNextEvidence" class="btn btn-outline" type="button">Sonraki yer</button>
          <button id="btnSimpleToExpert" class="btn btn-outline" type="button">Bu yeri Uzman modda aç</button>
        </div>
      </aside>
    </section>
  </main>
```

- [ ] **Step 3: `ui/simple/shell.js` dosyasını yaz**

```js
// Basit modun çatısı: hangi ekranın görüneceği ve Basit | Uzman geçişi.
import { api, attempt } from "../lib/ipc.js";
import { state } from "../store.js";
import { initHome, showHome } from "./home.js";
import { initLook, showLook } from "./look.js";

const root = document.getElementById("simpleRoot");
const toggle = document.getElementById("btnUiMode");

/** Ekranlar `data-simple-screen` ile ayrılır; aynı anda yalnızca biri görünür. */
export function showScreen(name) {
  for (const el of root.querySelectorAll("[data-simple-screen]")) el.hidden = el.dataset.simpleScreen !== name;
  root.querySelector(`[data-simple-screen="${name}"] h1`)?.focus();
}

export function applyUiMode(mode) {
  const simple = mode === "simple";
  document.body.dataset.uiMode = simple ? "simple" : "expert";
  root.hidden = !simple;
  toggle.setAttribute("aria-pressed", String(simple));
  for (const el of toggle.querySelectorAll("[data-ui-mode-opt]")) el.classList.toggle("active", el.dataset.uiModeOpt === document.body.dataset.uiMode);
  if (!simple) return;
  if (state.activeTarget) showLook();
  else showHome();
}

/** Kullanıcının seçimi saklanır; Uzman moddaki ekran, hedef ve adres olduğu gibi kalır. */
export async function setUiMode(mode) {
  applyUiMode(mode);
  await attempt(async () => {
    const res = await api.saveSettings({ uiMode: mode });
    if (res?.settings) state.settings = res.settings;
  });
}

export function initSimple({ openTarget }) {
  initHome({ openTarget });
  initLook();
  toggle.addEventListener("click", () => setUiMode(document.body.dataset.uiMode === "simple" ? "expert" : "simple"));
}
```

- [ ] **Step 4: `ui/simple/simple.css` dosyasını yaz**

```css
/* Basit mod. Renkler yalnızca tema değişkenlerinden gelir. */
.simple { flex: 1; min-height: 0; overflow: auto; background: var(--bg-shell); color: var(--text); font-size: 16px; line-height: 1.55; }
.simple[hidden], .simple [hidden] { display: none !important; }
body[data-ui-mode="simple"] .workspace-shell,
body[data-ui-mode="simple"] #btnToggleLeftPanel,
body[data-ui-mode="simple"] #btnToggleInspector,
body[data-ui-mode="simple"] #btnAnalysisModeToggle,
body[data-ui-mode="simple"] .engine-status-wrap { display: none; }
.simple h1 { margin: 0 0 6px; font-size: 28px; line-height: 1.25; font-weight: 600; outline: none; }
.simple h2 { margin: 0; font-size: 17px; font-weight: 600; }
.simple-muted { color: var(--text-2); }
.simple-page { width: min(720px, 100%); margin: 0 auto; padding: 40px 24px; box-sizing: border-box; }
.simple-split { display: flex; flex-wrap: wrap; min-height: 100%; }
.simple-split > .simple-page { flex: 1 1 480px; max-width: 720px; }
.simple-evidence { flex: 0 1 400px; min-width: 300px; padding: 40px 24px; box-sizing: border-box; background: var(--bg-surface); border-left: 1px solid var(--border); }
.simple-target { display: flex; align-items: center; gap: 12px; margin-bottom: 20px; }
.simple-target > :first-child { flex: 1; min-width: 0; overflow-wrap: anywhere; }
.simple-drop { margin: 24px 0; padding: 36px 24px; text-align: center; background: var(--bg-surface); border: 1.5px dashed var(--border-strong); border-radius: var(--radius-lg); }
.simple-drop.is-over { background: var(--bg-active); border-color: var(--text-2); }
.simple-actions { display: flex; flex-wrap: wrap; gap: 10px; justify-content: center; margin-top: 16px; }
.simple-list, .simple-rows { display: grid; gap: 8px; margin: 14px 0 24px; }
.simple-item, .simple-row { display: flex; align-items: center; gap: 14px; width: 100%; box-sizing: border-box; padding: 14px 16px; text-align: left; font: inherit; color: inherit; background: var(--bg-surface); border: 1px solid var(--border); border-left: 3px solid var(--border-strong); border-radius: var(--radius-md); }
.simple-item { flex-direction: column; align-items: flex-start; gap: 2px; }
.simple-item span, .simple-row-main span { color: var(--text-2); font-size: 14px; overflow-wrap: anywhere; }
.simple-row-main { flex: 1; display: grid; gap: 2px; }
button.simple-item:hover, button.simple-row:hover { background: var(--bg-control-hover); }
button.simple-item:focus-visible, button.simple-row:focus-visible { outline: 2px solid var(--text); outline-offset: 2px; }
.simple-row.tone-found { border-left-color: var(--ok); }
.simple-row.tone-unsure { border-left-color: var(--warn); border-left-style: dashed; }
.simple-link { font-size: 14px; text-decoration: underline; white-space: nowrap; }
.simple-box { margin: 18px 0; padding: 16px 18px; background: var(--bg-elevated); border: 1px solid var(--warn); border-radius: var(--radius-md); }
.simple-box p { margin: 6px 0 0; }
.simple-code { margin: 14px 0; padding: 12px 0; overflow-x: auto; font-family: var(--font-mono); font-size: 13px; background: var(--bg-panel); border: 1px solid var(--border); border-radius: var(--radius-md); }
.simple-code:empty { display: none; }
.simple-code-line { padding: 2px 14px; white-space: pre; }
.simple-code-line.is-hit { background: var(--bg-active); box-shadow: inset 3px 0 0 var(--ok); }
```

- [ ] **Step 5: `ui/renderer.js` içinde bağla**

Import ekle ve `initPrivacy();` satırının altına başlatmayı koy:

```js
import { applyUiMode, initSimple } from "./simple/shell.js";
```

```js
initSimple({ openTarget: openLocalTargetPath });
```

`init()` içinde, `api.startEngines()` çağrısının üstüne:

```js
  applyUiMode(initData.settings?.uiMode);
```

`openLocalTargetPath` sonucu artık döner; mevcut çağıranlar dönüş değerini kullanmadığı için etkilenmez:

```js
async function openLocalTargetPath(targetPath) {
  if (!targetPath) return { ok: false, error: "Dosya seçilmedi." };
  showTargetProgress("Hedef analiz ediliyor, lütfen bekleyin...");
  try {
    const target = await api.openLocalTarget(targetPath);
    renderActiveTarget(target);
    showTargetProgress("");
    return { ok: true };
  } catch (err) {
    const error = err?.message || String(err);
    showTargetProgress(`Hedef açılamadı: ${error}`);
    return { ok: false, error };
  }
}
```

Bu görev Task 5 ve 6'daki dosyaları içe aktarır; uygulama Task 6 bitince açılır.

---

### Task 5: Giriş ekranı

**Files:**
- Create: `ui/simple/home.js`
- Modify: `electron/preload.cjs`, `electron/main.js` (`target:open-local` işleyicisinin altına)

**Interfaces:**
- Consumes: Task 4'ten `showScreen`, Task 6'dan `showLook`; `openTarget(path) → { ok, error? }`
- Produces: `initHome({ openTarget })`, `showHome()`; `api.pathForFile(file) → string`; `api.listRecentTargets() → [{ name, path }]`

- [ ] **Step 1: Köprüyü genişlet** (`electron/preload.cjs`)

```js
const { contextBridge, ipcRenderer, webUtils } = require("electron");
```

```js
  pathForFile: (file) => webUtils.getPathForFile(file),
  listRecentTargets: () => ipcRenderer.invoke("target:list-recent"),
```

- [ ] **Step 2: Son bakılanlar** (`electron/main.js`)

```js
ipcMain.handle("target:list-recent", async () =>
  studioSession.store
    .listProjects()
    .filter((p) => p.targetPath && fs.existsSync(p.targetPath))
    .slice(0, 5)
    .map((p) => ({ name: p.name, path: p.targetPath })),
);
```

- [ ] **Step 3: `ui/simple/home.js` dosyasını yaz**

```js
// Basit modun giriş ekranı: program seçme, sürükleyip bırakma, son bakılanlar.
import { escapeHtml } from "../lib/html.js";
import { api } from "../lib/ipc.js";
import { showLook } from "./look.js";
import { showScreen } from "./shell.js";

const $ = (id) => document.getElementById(id);
let openTarget = null;
let busy = false;

const setStatus = (text) => ($("simpleHomeStatus").textContent = text);

/** Dosya listesi satırları; tıklanınca o program açılır. */
function renderList(host, items, empty) {
  host.innerHTML = items.length
    ? items.map((x, i) => `<button type="button" class="simple-item" data-i="${i}"><strong data-raw-text>${escapeHtml(x.name)}</strong><span data-raw-text>${escapeHtml(x.path)}</span></button>`).join("")
    : `<p class="simple-muted">${empty}</p>`;
  for (const el of host.querySelectorAll("[data-i]")) el.addEventListener("click", () => open(items[Number(el.dataset.i)].path));
}

async function open(filePath) {
  if (!filePath || busy) return;
  busy = true;
  showScreen("opening");
  const res = await openTarget(filePath);
  busy = false;
  if (res.ok) return showLook();
  await showHome();
  setStatus(`Bu dosyayı açamadık: ${res.error}`);
}

export async function showHome() {
  showScreen("home");
  setStatus("");
  $("simpleRunning").hidden = true;
  const recent = await api.listRecentTargets().catch(() => []);
  $("simpleRecentBox").hidden = recent.length === 0;
  renderList($("simpleRecent"), recent, "");
}

async function showRunning() {
  const box = $("simpleRunning");
  box.hidden = false;
  box.innerHTML = `<p class="simple-muted">Açık programlara bakıyoruz…</p>`;
  try {
    const apps = await api.listRunningApps();
    renderList(box, apps.map((a) => ({ name: a.title || a.name, path: a.path })), "Açık bir masaüstü programı bulamadık.");
  } catch {
    box.innerHTML = `<p class="simple-muted">Açık programların listesini alamadık.</p>`;
  }
}

export function initHome(deps) {
  openTarget = deps.openTarget;
  $("btnSimplePick").addEventListener("click", async () => open(await api.pickFile()));
  $("btnSimpleRunning").addEventListener("click", showRunning);
  api.onEvent("target:progress", (text) => ($("simpleOpeningText").textContent = text || ""));
  const zone = $("simpleDrop");
  // Bırakılan dosyayı pencerenin kendisi açmasın diye varsayılan davranış her yerde durdurulur.
  for (const type of ["dragover", "drop"]) window.addEventListener(type, (e) => e.preventDefault());
  zone.addEventListener("dragover", () => zone.classList.add("is-over"));
  zone.addEventListener("dragleave", () => zone.classList.remove("is-over"));
  zone.addEventListener("drop", (e) => {
    zone.classList.remove("is-over");
    const [file] = e.dataTransfer.files;
    if (file) open(api.pathForFile(file));
  });
}
```

---

### Task 6: İlk bakış ekranı ve kanıt paneli

**Files:**
- Create: `ui/simple/look.js`
- Modify: `ui/lib/en.js`

**Interfaces:**
- Consumes: `api.workbench("firstLook", {})` (Task 2), `lookView` ve `evidenceSentence` (Task 3), `showScreen` ve `setUiMode` (Task 4), `showHome` (Task 5), mevcut `goTo(address)` ve `api.workbench("disasm", { address })`
- Produces: `initLook()`, `showLook()`

- [ ] **Step 1: `ui/simple/look.js` dosyasını yaz**

```js
// Basit modun "ilk bakış" ekranı ve kanıt paneli. Model kullanılmaz.
import { escapeHtml } from "../lib/html.js";
import { api } from "../lib/ipc.js";
import { goTo } from "../lib/navigation.js";
import { state } from "../store.js";
import { showHome } from "./home.js";
import { setUiMode, showScreen } from "./shell.js";
import { evidenceSentence, lookView } from "./texts.js";

const $ = (id) => document.getElementById(id);
const CONTEXT_LINES = 4;
let seq = 0;
let look = null;
let shown = null; // { evidence, index } — paneldeki kanıt

async function renderEvidence() {
  const { evidence, index } = shown;
  const item = evidence[index];
  const mine = ++seq;
  $("simpleEvidence").hidden = false;
  $("simpleEvidenceText").textContent = evidenceSentence(item);
  $("simpleEvidenceSymbol").textContent = item.symbol.startsWith("#") ? `${item.module} ${item.symbol}` : item.symbol;
  $("simpleEvidenceCount").textContent = evidence.length > 1 ? `${index + 1} / ${evidence.length}` : "";
  $("btnSimpleNextEvidence").hidden = evidence.length < 2;
  const code = $("simpleEvidenceCode");
  code.textContent = "";
  const asm = await api.workbench("disasm", { address: item.fnRva }).catch(() => null);
  if (mine !== seq || !asm?.ok) return;
  const at = Math.max(0, asm.rows.findIndex((r) => r.rva === item.siteRva));
  const rows = asm.rows.slice(Math.max(0, at - CONTEXT_LINES), at + CONTEXT_LINES + 1);
  code.innerHTML = rows.map((r) => `<div class="simple-code-line${r.rva === item.siteRva ? " is-hit" : ""}" data-raw-text>${escapeHtml(r.text)}</div>`).join("");
}

function openEvidence(id) {
  const row = look.rows.find((r) => r.id === id);
  shown = { evidence: row.evidence, index: 0 };
  renderEvidence();
}

function render() {
  const view = lookView(look);
  $("simpleTargetName").textContent = state.activeTarget?.displayName ?? "";
  $("simpleLookTitle").textContent = view.title;
  $("simpleLookNote").textContent = view.note;
  $("simpleLookBox").hidden = !view.box;
  $("simpleLookBoxTitle").textContent = view.box?.title ?? "";
  $("simpleLookBoxText").textContent = view.box?.text ?? "";
  $("simpleLookRows").innerHTML = view.rows
    .map((r) => {
      const body = `<span class="simple-row-main"><strong>${r.title}</strong><span>${r.sub}</span></span>`;
      return r.canOpen
        ? `<button type="button" class="simple-row tone-${r.tone}" data-row="${r.id}">${body}<span class="simple-link">Kanıtı gör</span></button>`
        : `<div class="simple-row tone-${r.tone}">${body}</div>`;
    })
    .join("");
  for (const el of $("simpleLookRows").querySelectorAll("[data-row]")) el.addEventListener("click", () => openEvidence(el.dataset.row));
}

/** Tarama bitmediyse "bakıyoruz" gösterir; `target:coverage` gelince yeniden çağrılır. */
export async function showLook() {
  const mine = ++seq;
  showScreen("look");
  $("simpleEvidence").hidden = true;
  const next = await api.workbench("firstLook", {}).catch(() => ({ state: "unsupported", rows: [], companions: [], closed: null }));
  if (mine !== seq) return;
  look = next;
  render();
}

export function initLook() {
  $("btnSimpleOther").addEventListener("click", showHome);
  $("btnSimpleCloseEvidence").addEventListener("click", () => ($("simpleEvidence").hidden = true));
  $("btnSimpleNextEvidence").addEventListener("click", () => {
    shown.index = (shown.index + 1) % shown.evidence.length;
    renderEvidence();
  });
  $("btnSimpleToExpert").addEventListener("click", async () => {
    const item = shown.evidence[shown.index];
    await setUiMode("expert");
    await goTo(item.siteRva ?? item.fnRva);
  });
  api.onEvent("target:coverage", ({ path }) => {
    if (document.body.dataset.uiMode === "simple" && state.activeTarget?.path === path && look?.state !== "ready") showLook();
  });
}
```

- [ ] **Step 2: Sözdizimi ve sözlük**

Run: `node --check ui/simple/shell.js && node --check ui/simple/home.js && node --check ui/simple/look.js && node --check ui/renderer.js && node --check electron/main.js && node scripts/studio-tests.mjs`
Expected: [43] testi yeni HTML ve ekran metinlerini listeler. Task 3 Step 5'teki gibi `en.js` içine ekle, yeniden çalıştır, hepsi PASS.

- [ ] **Step 3: Bütün testler (iki parça aynı anda)**

Run: `node scripts/studio-tests.mjs` ve `node --no-warnings --test "scripts/tests/*.test.mjs"`
Expected: 0 hata.

- [ ] **Step 4: Commit (Task 4-6 birlikte)**

```bash
git add config/defaults.js electron/main.js electron/preload.cjs ui/index.html ui/renderer.js ui/lib/en.js ui/simple
git commit -m "feat(simple): add the Basit mode shell, home and first-look screens"
```

---

### Task 7: Gerçek pencerede deneme ve belgeler

**Files:**
- Modify: `AGENTS.md` (Basit mod bölümü), `docs/roadmap/basit-mod-tasarim.md` (Durum satırı)

**Interfaces:**
- Consumes: önceki görevlerin tamamı
- Produces: elle doğrulanmış 1. aşama

Uygulama ayrı bir veri klasörüyle açılır (`REA_STUDIO_DATA_DIR`), böylece Selman'ın ayarlarına ve projelerine dokunulmaz.

- [ ] **Step 1: Mod geçişi.** Uygulama Uzman modda açılıyor. "Basit" seçilince giriş ekranı geliyor, kapatıp açınca seçim korunuyor. Uzman moda dönünce sohbet ve panel yerinde.
- [ ] **Step 2: Program açma.** Dosya seçerek, sürükleyip bırakarak, açık programlardan ve son baktıklarından birer program aç. Pencerenin boş yerine dosya bırakınca sayfa değişmiyor. Bozuk bir dosyada anlaşılır hata görünüyor ve giriş ekranına dönülüyor.
- [ ] **Step 3: Beklenen sonuçlar**

| Program | Beklenen |
|---|---|
| `C:\Windows\System32\curl.exe` | "İnternete bağlanabiliyor"; kanıt panelinde işaretli bir satır |
| `C:\Windows\System32\OneDriveSetup.exe` | Dört satır da bulundu; "Sonraki yer" çalışıyor |
| `C:\Program Files\GitHub CLI\gh.exe` | "İçinin büyük kısmı kapalı", Go kutusu, dört "göremedik" |
| `C:\Program Files\HandBrake\HandBrake.exe` | "Bu dosya yalnızca bir başlatıcı" kutusu |
| `C:\Program Files\Tesseract-OCR\tesseract.exe` | "görmedik" satırlarında "Yanındaki N dosyaya bakmadık" |
| Bir Electron uygulaması | "Bu tür programlar için ilk bakış henüz yok" |

- [ ] **Step 4: Kanıttan Uzman moda.** "Bu yeri Uzman modda aç" aynı adresi kod görünümünde açıyor ve işaretli satır görünür alanda. (Denemede doğru fonksiyon açıldı, ama satır görünür alanın hemen altında kaldı; sürüyorsa `codeViewer` kaydırmasını düzelt.) Basit moda dönünce aynı program duruyor.
- [ ] **Step 5: Görünüm.** Üç tema ve 1280, 1024, 760 piksel genişlikte ekran görüntüsü al. Yatay kayma yok, panel dar pencerede listenin altına iniyor. Arayüzü İngilizceye çevir: ekranda Türkçe metin kalmıyor.
- [ ] **Step 6: Klavye.** Yalnızca Tab ve Enter ile giriş ekranından kanıt paneline ulaşılabiliyor, odak her adımda görünüyor.
- [ ] **Step 7: Belgeler.** `AGENTS.md` içine `ui/simple/*`, `backend/firstLook.js`, `uiMode` ayarı ve "hüküm vermeyen dil" kuralını ekle. Tasarım belgesinin Durum satırını "1. aşama uygulandı" yap ve commit at:

```bash
git add AGENTS.md docs/roadmap/basit-mod-tasarim.md docs/roadmap/basit-mod-plan.md
git commit -m "docs(simple): record the Basit mode first phase"
```

## 1. aşamada olmayanlar

Soru sorma ve "Anlat", gizlilik yazısı, hoş geldin ve model ekranları, örnek program, sürüm karşılaştırma, Electron/.NET/telefon uygulamalarında ilk bakış. Hangi aşamada geldikleri tasarım belgesindedir.
