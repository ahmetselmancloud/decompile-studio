import test from "node:test";
import assert from "node:assert/strict";
import {
  parseEntityId, formatEntityId, collectEntityIds, buildClaimPrompt, parseClaims, verifyClaims,
  buildBlindMessages, parseBlindVerdicts, mergeVerdicts, formatLedger,
} from "../../backend/agent/claimLedger.js";

const A = "1:rva:0x1000", B = "1:rva:0x2000", Z = "1:rva:0x9000";
const claim = (type, ids, extra = {}) => ({ type, statement: `${type} iddiası`, subject: ids[0], object: ids[1] ?? null, ...extra });
const parse = (claims, allowed = [A, B, Z]) => parseClaims(JSON.stringify({ claims }), { allowedIds: new Set(allowed) });
const FULL = { stageL1: 1, stageL2: 1, l2Stats: { graphPartial: false, stringsCapped: false } };
const store = (o = {}) => ({
  hasFunctionRva: (m, a) => a === "0x1000" || a === "0x2000",
  findContainingFunctionRva: () => null,
  hasEdgeBetween: (m, a, b) => a === "0x1000" && b === "0x2000",
  hasCrossEdge: () => false,
  getFunction: (m, a) => ({ name: a === "0x2000" ? "sub_2000" : "AyarOku" }),
  searchStrings: () => ({ total: o.total ?? 0 }),
  queryExplorerItems: () => ({ total: o.total ?? 0 }),
});

test("varlık kimliği biçimlenir ve çözülür", () => {
  assert.equal(formatEntityId({ moduleId: 1, addrKind: "rva", addr: 4096 }), A);
  assert.equal(formatEntityId({ moduleId: 1, addrKind: "rva", addr: "0x1000" }), A);
  assert.equal(formatEntityId(parseEntityId(A)), A);
  assert.equal(typeof buildClaimPrompt, "function");
});

test("araç sonuçlarından kimlik toplanır", () => {
  const ids = collectEntityIds(
    [{ address: "0x1000", name: "sub_2000" }, { token: "il_token:0x6000001", small: "0x12" }],
    [{ moduleId: 1, addrKind: "rva" }, { moduleId: 2, addrKind: "il_token" }],
  );
  for (const id of [A, B, "2:il_token:0x6000001"]) assert.ok(ids.has(id), id);
  assert.ok(![...ids].some((id) => id.endsWith(":0x12")));
});

test("iddialar düz yazı içinden ayrıştırılır ve elenir", () => {
  const json = JSON.stringify({ claims: [
    claim("existence", ["1:rva:0x0001000"]), claim("existence", ["1:rva:0x7777"]),
    claim("uydurma", [A]), claim("existence", [B]),
  ] });
  const out = parseClaims(`Sonuç:\n\`\`\`json\n${json}\n\`\`\`\nbitti`, { allowedIds: new Set([A, B]) });
  assert.deepEqual(out.claims.map((c) => c.id), ["c1", "c2"]);
  assert.deepEqual(out.rejected.map((r) => r.reason), ["kimlik araçtan gelmedi", "geçersiz iddia"]);
  const empty = parseClaims("anlamsız {{", { allowedIds: new Set() });
  assert.deepEqual([empty.claims, empty.rejected], [[], []]);
});

test("deterministik doğrulama tablosu", async () => {
  const ex = (id) => claim("existence", [id]);
  const edge = (a, b) => claim("edge", [a, b]);
  const cons = claim("constant", [A], { value: "0x5A4D" });
  const name = (id, n) => claim("name", [id], { value: n });
  const abs = claim("absence", [A], { value: "password" });
  const partial = { ...FULL, l2Stats: { graphPartial: true, stringsCapped: true } };
  const rows = [
    [ex(A), "supported"], [ex(Z), "refuted"], [ex(Z), "unknown", { coverage: {} }],
    [edge(A, B), "supported"], [edge(B, A), "refuted"], [edge(A, Z), "refuted"],
    [edge(A, Z), "unknown", { coverage: partial }],
    [cons, "supported", { read: true }], [cons, "refuted", { read: false }], [cons, "unknown", { read: null }],
    [name(A, "AyarOku"), "supported"], [name(A, "AyarYaz"), "refuted"], [name(B, "AyarOku"), "unknown"],
    [abs, "refuted", { total: 2 }], [abs, "supported"], [abs, "unknown", { coverage: partial }],
    [claim("behavior", [A]), "unknown"],
    [ex(A), "unknown", { indexStore: new Proxy({}, { get: () => () => { throw new Error("bozuk"); } }) }],
  ];
  for (const [i, [c, want, o = {}]] of rows.entries()) {
    const { claims } = parse([c]);
    assert.equal(claims.length, 1, `satır ${i} ayrıştırılmadı`);
    const [res] = await verifyClaims(claims, {
      indexStore: o.indexStore ?? store(o), coverage: o.coverage ?? FULL, moduleId: 1, readConstant: () => o.read ?? null,
    });
    assert.equal(res.verdict, want, `satır ${i}: ${c.type}`);
    if (c.type === "constant" && want !== "unknown") assert.equal(res.method, "bytes");
  }
});

test("kör doğrulama alıntı ister ve yalnız bilinmeyeni değiştirir", () => {
  const { claims } = parse([1, 2, 3].map(() => claim("behavior", [A], { reasoning: "GIZLI_GEREKCE" })));
  const cards = [{ id: "k1", text: "dosyayı açar ve okur" }];
  const messages = buildBlindMessages({ claims, cards });
  const body = messages.map((m) => m.content).join("\n");
  assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
  assert.ok(body.includes("behavior iddiası") && body.includes(cards[0].text));
  assert.ok(!body.includes("GIZLI_GEREKCE"));

  const v = (id, quote, evidence = "k1") => ({ id, verdict: "supported", evidence, quote });
  const map = parseBlindVerdicts(
    JSON.stringify({ verdicts: [v("c1", "dosyayı açar"), v("c2", "ağa gönderir"), v("c3", "okur")] }),
    { claims, cards },
  );
  const get = (id) => { const x = map instanceof Map ? map.get(id) : map[id]; return x?.verdict ?? x ?? "unknown"; };
  assert.deepEqual(["c1", "c2", "c3"].map(get), ["supported", "unknown", "unknown"]);

  const row = (c, verdict) => ({ claim: c, verdict, method: "index", detail: "" });
  const merged = mergeVerdicts([row(claims[0], "unknown"), row(claims[1], "unknown")], map);
  assert.deepEqual(merged.map((r) => r.verdict), ["supported", "unknown"]);
  assert.equal(merged[0].method, "blind");
  const [kept] = mergeVerdicts([row(claims[0], "refuted")], map);
  assert.deepEqual([kept.verdict, kept.method], ["refuted", "index"]);
});

test("defter biçimi", () => {
  assert.equal(formatLedger([]), "");
  const { claims } = parse([claim("behavior", [A]), claim("existence", [Z])]);
  const out = formatLedger(claims.map((c, i) => ({ claim: c, verdict: i ? "refuted" : "unknown", method: "index", detail: "" })));
  for (const part of ["### İddia defteri", "**hipotez:**", "❌ çürütüldü"]) assert.ok(out.includes(part), part);
});
