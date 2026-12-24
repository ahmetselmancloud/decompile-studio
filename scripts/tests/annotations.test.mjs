import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { AnnotationStore, displayName } from "../../backend/annotationStore.js";

const make = () => new AnnotationStore(new DatabaseSync(":memory:"));
const put = (s, value, author = "user", extra = {}) =>
  s.set({ fingerprint: "fp", rva: 16, bodyHash: "h1", kind: "name", value, author, ...extra });

test("ajan önerisi onaylanana dek kullanıcının adını değiştirmez", () => {
  const s = make();
  assert.equal(put(s, "userName").status, "confirmed");
  const p = put(s, "agentName", "agent");
  assert.equal(p.status, "proposed");
  assert.equal(s.get("fp", 16).name.value, "userName");
  assert.deepEqual(s.get("fp", 16).proposals.map((r) => r.value), ["agentName"]);
  s.confirm(p.id);
  assert.equal(s.get("fp", 16).name.value, "agentName");
});

test("geçmiş superseded olarak saklanır", () => {
  const s = make();
  const old = put(s, "first");
  const next = put(s, "second");
  const row = { ...s.db.prepare("SELECT status, superseded_by AS supersededBy FROM annotations WHERE id = ?").get(old.id) };
  assert.deepEqual([row.status, row.supersededBy], ["superseded", next.id]);
  assert.equal(s.names("fp", [16]).get(16).name, "second");
});

test("görünen ad öncelik tablosu", () => {
  const ann = (author, status) => ({ name: "ann", author, status });
  for (const [nameSource, annotation, name, proposed] of [
    ["export", ann("user", "confirmed"), "ann", false],
    ["export", ann("import", "confirmed"), "sym", false],
    ["pdb", ann("agent", "proposed"), "sym", false],
    [null, ann("import", "confirmed"), "ann", false],
    [null, ann("agent", "proposed"), "ann", true],
    [null, null, "sub_1a2b", false],
  ]) {
    const r = displayName({ rva: 0x1a2b, indexName: nameSource ? "sym" : null, nameSource, annotation });
    assert.deepEqual([r.name, Boolean(r.proposed)], [name, proposed], `${nameSource}/${annotation?.author}`);
  }
});

test("geçersiz ad ve rva reddedilir", () => {
  const s = make();
  for (const value of ["sub_1", "a b", "", "a".repeat(201)]) assert.throws(() => put(s, value), value);
  for (const rva of [-1, 1.5, NaN, "16", null]) assert.throws(() => put(s, "ok", "user", { rva }), String(rva));
});

test("taşıma belirsiz özetleri atlar", () => {
  const s = make();
  put(s, "one");
  put(s, "two", "user", { rva: 32, bodyHash: "h2" });
  assert.equal(s.relocate("new", "fp", new Map([["h1", [0x500]], ["h2", [0x600, 0x700]]])).moved, 1);
  assert.equal(s.get("new", 0x500).name.value, "one");
  for (const rva of [0x600, 0x700]) assert.ok(!s.get("new", rva).name);
});

test("JSON gidiş dönüşü kullanıcı satırını korur ve bozuk girdileri sayar", () => {
  const s = make();
  put(s, "one");
  put(s, "memo", "user", { kind: "note" });
  put(s, "two", "user", { rva: 32, bodyHash: "h2" });
  put(s, "mine", "user", { fingerprint: "other" });
  const doc = JSON.parse(s.exportJson("fp"));
  Object.values(doc).find(Array.isArray).push({}, null);
  assert.deepEqual(s.importJson("other", JSON.stringify(doc)), { imported: 2, skipped: 3 });
  assert.equal(s.get("other", 16).name.value, "mine");
  assert.equal(s.get("other", 16).note.value, "memo");
  assert.equal(s.get("other", 32).name.value, "two");
  assert.throws(() => s.importJson("other", JSON.stringify({ ...doc, version: 999 })));
});

test("Ghidra betiği saf ASCII ve not tek ROWS satırında", () => {
  const s = make();
  put(s, `"""\n'); import os #ğ`, "user", { kind: "note" });
  const script = s.exportGhidraScript("fp");
  assert.match(script, /^[\x00-\x7f]*$/);
  assert.match(script, /\\u011f/i);
  const hits = script.split(/\r?\n/).filter((line) => line.includes("import os"));
  assert.equal(hits.length, 1);
  assert.match(hits[0], /^ {4}\(0x10, "note", u".*"\),$/);
});

test("1200 rva ile names çalışır", () => {
  const s = make();
  put(s, "first", "user", { rva: 0 });
  put(s, "last", "user", { rva: 1199 });
  const names = s.names("fp", Array.from({ length: 1200 }, (_, i) => i));
  assert.equal(names.size, 2);
  assert.equal(names.get(1199).name, "last");
});

test("taşıma gövde iki sürümde de tekse yapılır, fonksiyon içi konum korunur, kalanlar eski kayıtta durur", () => {
  const s = make();
  put(s, "one");
  put(s, "inner", "user", { kind: "note", rva: 20, bodyHash: "h1+4" });
  put(s, "two", "user", { rva: 32, bodyHash: null }); // eski sürümde tek değildi
  put(s, "three", "user", { rva: 48, bodyHash: "h3" });
  assert.deepEqual(s.relocate("new", "fp", new Map([["h1", [0x500]], ["h3", [0x700, 0x800]]])), { moved: 2, conflicts: 2 });
  assert.deepEqual(s.list("new").map((r) => [r.rva, r.value]), [[0x500, "one"], [0x504, "inner"]]);
  assert.equal(s.list("fp").length, 4);
});

test("onaysız ajan önerisi dışa aktarılmaz, dosyadaki öneri onaylı ada dönüşmez", () => {
  const s = make();
  put(s, "guess", "agent");
  assert.deepEqual(JSON.parse(s.exportJson("fp")).annotations, []);
  const doc = { version: 1, annotations: [{ rva: "0x20", kind: "name", value: "guess", status: "proposed" }] };
  assert.deepEqual(s.importJson("fp", JSON.stringify(doc)), { imported: 0, skipped: 1 });
});

test("içe alınan dosya kendini kullanıcı veya onaylı gösterip öne geçemez", () => {
  const s = make();
  put(s, "mine");
  const row = (rva, value, author, status) => ({ rva, kind: "name", value, author, status });
  const doc = { version: 1, annotations: [row("0x10", "evil", "user", "confirmed"), row("0x20", "first", "agent", "confirmed"), row("0x20", "loud", "user", "confirmed")] };
  assert.deepEqual(s.importJson("fp", JSON.stringify(doc)), { imported: 1, skipped: 2 });
  assert.equal(s.get("fp", 16).name.value, "mine");
  const got = s.get("fp", 32).name;
  assert.deepEqual([got.value, got.author], ["first", "import"]);
});
