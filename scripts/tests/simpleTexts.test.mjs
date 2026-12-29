import assert from "node:assert/strict";
import test from "node:test";
import { setLanguage, tr } from "../../ui/lib/i18n.js";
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

test("ilk bakışın bütün metinleri İngilizceye çevrilir", () => {
  const rows = ["yes", "no", "trace", "unsure"].flatMap((v) => ["internet", "files", "startup", "programs"].map((id) => row(id, v, v === "yes" ? 2 : 0)));
  const views = [...[null, "packed", "dotnet_host", "go"].map((closed) => look(rows, { closed })), look([]), { state: "scanning" }, { state: "unsupported" }].map(lookView);
  const texts = views.flatMap((v) => [v.title, v.note, v.box?.title, v.box?.text, ...v.rows.flatMap((r) => [r.title, r.sub])]).filter(Boolean);
  setLanguage("en");
  try {
    assert.deepEqual([...new Set(texts)].filter((text) => tr(text) === text), []);
  } finally {
    setLanguage("tr");
  }
});

test("tarama sürerken ve desteklenmeyen türde satır yoktur; kanıt cümlesi işleve göre değişir", () => {
  for (const state of ["scanning", "unsupported"]) assert.deepEqual(lookView({ state, rows: [], companions: [], closed: null }).rows, []);
  assert.match(evidenceSentence({ symbol: "DeleteFileW" }), /siliniyor/);
  assert.match(evidenceSentence({ symbol: "Software\\Microsoft\\Windows\\CurrentVersion\\Run" }), /okuyor da olabilir/);
  assert.match(evidenceSentence({ symbol: "#4" }), /ağ/);
});
