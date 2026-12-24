import assert from "node:assert/strict";
import test from "node:test";
import { AgentOrchestrator } from "../../backend/agentOrchestrator.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { bytesHold, operandNumbers } from "../../backend/agent/ledgerRun.js";
import { isCloudSettings, LocalOnlyError, pickEngine } from "../../backend/agent/router.js";

function setup(cloudPolicy) {
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  const { id } = store.upsertModule({ path: "app.exe", imageBase: "0x140000000" });
  store.replaceFunctionsBatch(id, [
    { rva: 0x1000, endRva: 0x1100, size: 256, name: "upload_file", nameSource: "export" },
    { rva: 0x2000, endRva: 0x2040, size: 64, name: "sub_2000" },
  ]);
  store.replaceEdgesBatch(id, [{ srcRva: 0x1000, dstRva: 0x2000, kind: "call_direct", siteRva: 0x1010 }]);
  store.markStageL2(id);
  const o = new AgentOrchestrator({
    llamaManager: {}, reaClient: {}, codeStore: null, cloudPolicy,
    targetSession: { activeTarget: { kind: "native", indexModuleId: id, path: "" }, binaryIndexStore: store },
  });
  return { o, id };
}
const settings = { engineMode: "external", externalBaseUrl: "http://127.0.0.1:1/v1", externalModelName: "buyuk-70b", reviewer: "model" };
const review = (o, extra = {}) =>
  o._reviewAnswer({
    baseUrl: settings.externalBaseUrl, modelId: "buyuk-70b", settings, question: "GIZLI_SORU", answer: "GIZLI_CEVAP upload_file 0x2000'i çağırır.",
    corpus: [{ id: "a", content: "0x140001000 call 0x2000 ; retry = 3 kez dener" }], emit: () => {}, signal: null, ...extra,
  });

test("denetleyici açıkken indeksli hedefte iddia defteri çıkar, doğrulayıcı sohbeti görmez", async () => {
  const { o, id } = setup();
  const seen = [];
  const claims = [
    { type: "edge", subject: `${id}:rva:0x1000`, object: `${id}:rva:0x2000`, value: null, statement: "upload_file 0x2000'i çağırır" },
    { type: "edge", subject: `${id}:rva:0x2000`, object: `${id}:rva:0x1000`, value: null, statement: "0x2000 upload_file'ı çağırır" },
    { type: "behavior", subject: null, object: null, value: null, statement: "3 kez yeniden dener" },
    { type: "behavior", subject: null, object: null, value: null, statement: "sunucuya bağlanır" },
  ];
  o._callModelStream = async (call) => {
    seen.push(call);
    return { content: call.task === "claims" ? JSON.stringify({ claims }) : JSON.stringify({ verdicts: [{ id: "c3", verdict: "supported", evidence: "k1", quote: "retry = 3 kez dener" }] }) };
  };
  const text = await review(o);
  assert.match(text, /4 iddia: 2 desteklendi, 1 çürütüldü, 1 hipotez/);
  assert.match(text, /\*\*hipotez:\*\* sunucuya bağlanır/);
  assert.deepEqual(seen.map((c) => c.task), ["claims", "verify"]);
  assert.match(JSON.stringify(seen[0].messages), new RegExp(`${id}:rva:0x1000`), "sanal adres RVA kimliğine iner");
  assert.doesNotMatch(JSON.stringify(seen[1].messages), /GIZLI/);
});

test("iddia çıkarılamazsa yanıtı bütün okuyan denetleyici çalışır", async () => {
  const { o } = setup();
  o._callModelStream = async (call) => ({ content: call.task === "claims" ? "bilmem" : "[]" });
  assert.match(await review(o), /### Denetleyici/);
});

test("yalnızca yerel projede bulut isteği ağa çıkmadan durur ve kayda geçer", async () => {
  const log = [];
  const { o } = setup(() => ({ localOnly: true, projectId: "p1", audit: { record: (r) => log.push(r) } }));
  const cloud = { ...settings, externalBaseUrl: "https://api.example.com/v1" };
  const call = { baseUrl: cloud.externalBaseUrl, modelId: "m", settings: cloud, messages: [{ role: "user", content: "kod" }], emit: () => {} };
  await assert.rejects(o._callModelStream(call), LocalOnlyError);
  assert.equal(log[0].blocked, true);
  assert.equal(log[0].chars, 3);
  assert.match(await review(o, { settings: { ...settings, reviewer: "cli", cliModel: "x-70b" } }), /yalnızca yerel modda/, "denetleyici durur, yanıt kalır");
});

test("motor seçimi: yerel iş yerelde, doğrulama bulutta, yalnızca yerelde hepsi yerelde", () => {
  const both = { engineMode: "embedded", reviewer: "cli", cliProvider: "claude" };
  assert.equal(pickEngine(both, "expand").engineMode, "embedded");
  assert.equal(pickEngine(both, "verify").engineMode, "cli");
  assert.equal(pickEngine(both, "expand", { schemaFailures: 2 }).engineMode, "cli");
  assert.equal(pickEngine(both, "verify", { localOnly: true }).engineMode, "embedded");
  assert.equal(pickEngine({ engineMode: "cli" }, "verify", { localOnly: true }), null);
  assert.equal(pickEngine(both, "gate"), null);
  assert.equal(isCloudSettings({ engineMode: "external", externalBaseUrl: "http://localhost:1234/v1" }), false);
});

test("sabit denetimi: işlenen sayılar ve veri baytları", () => {
  assert.deepEqual([...operandNumbers("eax, 0FFh")], [255]);
  assert.ok(operandNumbers("eax, 0x7a120").has(500000));
  const data = Buffer.alloc(16);
  data.writeUInt32LE(500);
  assert.equal(bytesHold(data, "500", 500), true);
  assert.equal(bytesHold(data, "501", 501), false);
  data.writeFloatLE(0.15);
  assert.equal(bytesHold(data, "0.15", 0.15), true);
  assert.equal(bytesHold(Buffer.from("merhaba\0\0\0"), "merhaba", NaN), true);
});
