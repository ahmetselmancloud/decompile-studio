// Orkestratörün davranışını sabitler: sahte model yanıtlarıyla 13 konuşma, modele giden her istek ve
// arayüze giden her olay kayıtla karşılaştırılır. Davranış bilerek değiştiyse: UPDATE_GOLDEN=1 ile yeniden kaydet.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { AgentOrchestrator } from "../../backend/agentOrchestrator.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";
import { CodeEvidenceStore } from "../../backend/codeExtractor.js";

const GOLDEN = path.join(path.dirname(fileURLToPath(import.meta.url)), "conversations.golden.json");
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ds-conv-"));
fs.mkdirSync(path.join(dir, "src"));
fs.writeFileSync(path.join(dir, "src", "trade.js"), "export const FEE = 12;\nexport function trade(a) {\n  return a * FEE;\n}\n");
const recorded = {};
const golden = fs.existsSync(GOLDEN) ? JSON.parse(fs.readFileSync(GOLDEN, "utf8")) : {};
after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  if (process.env.UPDATE_GOLDEN) fs.writeFileSync(GOLDEN, `${JSON.stringify(recorded, null, 1)}\n`);
});

const call = (name, args, id = name) => ({ id: `c_${id}`, type: "function", function: { name, arguments: JSON.stringify(args) } });
const say = (content) => ({ content });
const use = (...calls) => ({ tool_calls: calls });

function indexedNative() {
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  const { id } = store.upsertModule({ path: "app.exe", imageBase: "0x140000000" });
  store.replaceFunctionsBatch(id, [
    { rva: 0x1000, endRva: 0x1100, size: 256, name: "upload_file", nameSource: "export" },
    { rva: 0x2000, endRva: 0x2040, size: 64, name: "sub_2000" },
  ]);
  store.replaceStringsBatch(id, [{ rva: 0x5000, value: "upload failed: timeout" }]);
  store.replaceEdgesBatch(id, [
    { srcRva: 0x1000, dstRva: 0x2000, kind: "call_direct", siteRva: 0x1010 },
    { srcRva: 0x2000, dstRva: 0x5000, kind: "string_xref", siteRva: 0x2010 },
  ]);
  store.markStageL2(id);
  return { store, target: { kind: "native", displayName: "app.exe", path: "", reaBinaryOpen: false, indexModuleId: id, procedures: [], limitations: [] } };
}
const electron = () => ({ kind: "electron", displayName: "Uygulama", path: dir, format: "directory", files: ["src/trade.js", "src/ui.js"], evidenceId: "ev_js" });
const android = () => ({
  kind: "android", displayName: "Oyun", path: "x.apk", packageName: "com.acme.game", parentEvidenceId: "ev_apk",
  classes: ["com.acme.game.OfferManager", "com.google.ads.Offer", "com.acme.game.Shop"], types: [], files: [],
});
const il2cpp = () => ({
  kind: "pc", displayName: "Oyun", path: "GameAssembly.dll",
  il2cppIndex: {
    ok: true,
    searchTypes: (q) => ({ game_match_count: 1, matches: [{ full_name: "Game.OfferController", name: "OfferController", assembly: "Assembly-CSharp", method_count: 2 }], query: q }),
    inspectType: (name) => ({
      full_name: name, assembly: "Assembly-CSharp", source_files: [], fields: [], properties: [], nested: [],
      methods: [{ name: "SendOffer", rva: "0x1010" }, { name: "Awake", rva: "0x1020" }], previewCSharp: `class ${name} {}`,
    }),
    searchStringLiterals: () => ({ matches: ["offer_sent"] }),
    resolveAddressLabel: () => null,
  },
});
const rea = {
  inspect_android_class: { class_name: "com.acme.game.OfferManager", methods: [{ name: "send" }] },
  inspect_android_method: { class_name: "com.acme.game.OfferManager", method: { name: "send" }, representation: "java", source: { text: "void send() { retry = 3; }" } },
  inspect_managed_members: { types: [{ full_name: "App.License", methods: [{ name: "Check" }] }] },
  inspect_analysis_view: { rows: [], item: { text: "<manifest/>" } },
};

async function converse(name, { replies, target = null, store = null, settings = {}, message, run = "runChatTurn", limits, extra = {} }) {
  const trace = [];
  const queue = [...replies];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    trace.push(["request", JSON.parse(init.body)]);
    const reply = queue.shift() ?? say("Bitti.");
    if (reply.status) return new Response(reply.body, { status: reply.status });
    const delta = { ...reply, ...(reply.tool_calls && { tool_calls: reply.tool_calls.map((c, index) => ({ index, ...c })) }) };
    return new Response(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  };
  try {
    const orch = new AgentOrchestrator({
      llamaManager: { ensureStarted: async () => ({ baseUrl: "http://127.0.0.1:9/v1" }), getModelId: () => "test-70b" },
      reaClient: { callTool: async (_s, tool) => { if (!rea[tool]) throw new Error(`REA yok: ${tool}`); return { data: rea[tool] }; } },
      targetSession: { activeTarget: target, binaryIndexStore: store },
      codeStore: new CodeEvidenceStore(),
      ...(limits && { limits }),
      decompileImpl: async ({ selections, emit }) => {
        emit("code_artifact", { id: "a1", title: "SendOffer", meta: { kind: "decompiled" } });
        return { functions: selections.map((s) => ({ label: s.label, rva: s.rva, code: "void SendOffer(void) { fee = 12; }" })) };
      },
    });
    orch.memory = { bind() {}, toPrompt: () => "", hasQuery: () => null, record: (line) => trace.push(["memory", line]) };
    const result = await orch[run]({ settings: { reviewAnswers: false, ...settings }, history: [], userMessage: message, emit: (t, d) => trace.push([t, d]), ...extra })
      .catch((err) => ({ error: err.message }));
    trace.push(["result", result]);
  } finally {
    globalThis.fetch = realFetch;
    store?.close();
  }
  const text = JSON.stringify(trace, (key, value) => (["at", "elapsedMs", "createdAt", "updatedAt", "extractedAt"].includes(key) ? 0 : value))
    .replaceAll(JSON.stringify(dir).slice(1, -1), "<dir>")
    .replace(/task_\d+_\w{1,4}|prefetch_\d+|\b(?:code|artifact|art)_[\w-]+/g, "<id>");
  recorded[name] = {
    tools: trace.filter(([t]) => t === "tool_start").map(([, d]) => `${d.name} ${JSON.stringify(d.args)}`),
    requests: trace.filter(([t]) => t === "request").length,
    events: trace.map(([t]) => t).join(" "),
    sha256: createHash("sha256").update(text).digest("hex"),
  };
  if (process.env.DUMP_CONV) fs.writeFileSync(path.join(process.env.DUMP_CONV, `${name}.json`), text);
  if (!process.env.UPDATE_GOLDEN) assert.deepEqual(recorded[name], golden[name]);
}

const cases = {
  "js-ara-oku-yanitla": { target: electron(), message: "ücret nasıl hesaplanıyor kodu göster", replies: [use(call("search_files", { query: "trade" })), use(call("read_source_file", { file_path: "src/trade.js" })), say("`trade` işlevi FEE = 12 ile çarpar.")] },
  "js-tekrar-sigortasi": { target: electron(), message: "trade bul", limits: { maxConsecutiveDuplicates: 2 }, replies: [use(...[1, 2, 3, 4, 5].map((i) => call("search_files", { query: "trade" }, i))), use(call("search_files", { query: "trade" }, 9)), say("Özet: trade.js bulundu.")] },
  "js-arac-hatasi-engeli": { target: electron(), message: "oku", replies: [use(call("read_source_file", { file_path: "yok.js" })), use(call("read_source_file", { file_path: "yok2.js" })), use(call("read_source_file", { file_path: "yok3.js" })), say("Dosya bulunamadı.")] },
  "js-plan-durtmesi": { target: electron(), message: "fiyat nerede", replies: [say("Önce dosyaları arayalım."), use(call("search_files", { query: "ui" })), say("src/ui.js dosyasında.")] },
  "js-metin-arac-cagrisi": { target: electron(), message: "fiyat nerede", replies: [say("search_files trade"), use(call("search_files", { query: "trade" })), say("src/trade.js dosyasında.")] },
  "native-ara-xref-kod": { ...pair(indexedNative()), message: "yükleme fonksiyonu nerede", replies: [use(call("hybrid_search", { query: "upload" })), use(call("get_xrefs", { address: "0x1000" }), call("search_functions", { pattern: "upload" })), use(call("decompile_function", { procedure: "0x1000" })), say("upload_file 0x1000 adresindedir ve 0x1000 -> 0x2000 çağrısını yapar.")] },
  "native-uydurma-onarimi": { ...pair(indexedNative()), message: "kim kimi çağırır", replies: [use(call("get_xrefs", { address: "0x1000" })), say("0x2000 -> 0x1000 çağrısı var, adres 0x9999."), say("0x1000 -> 0x2000 çağrısı var.")] },
  "native-hipotez-etiketi": { ...pair(indexedNative()), message: "kim kimi çağırır", replies: [use(call("get_xrefs", { address: "0x1000" })), say("0x2000 -> 0x1000 var."), say("0x2000 -> 0x1000 kesin var.")] },
  "native-clean-room": { ...pair(indexedNative()), settings: { analysisMode: "clean-room" }, message: "kodu aç", replies: [use(call("decompile_function", { procedure: "0x1000" })), say("Bu modda kod açılamaz.")] },
  "android-sinif-kod": { target: android(), message: "teklif kodunu çıkar", replies: [use(call("search_classes", { query: "offer" })), use(call("inspect_class", { class_name: "com.acme.game.OfferManager" })), use(call("decompile_method", { class_name: "com.acme.game.OfferManager", method_name: "send" })), use(call("read_manifest", {})), say("`OfferManager.send` 3 kez dener.")] },
  "il2cpp-gorev-modu": { target: il2cpp(), run: "runFeatureTask", message: "Teklif gönderme kodunu çıkar", replies: [say("SendOffer ücreti 12 yapar.")] },
  "arastirma-turu": { run: "runResearchTurn", message: "vergi kaç", replies: [use(call("search_evidence", { query: "vergi" })), say("Vergi %10.")], extra: { tools: [], evidenceCorpus: [{ title: "not", content: "vergi %10" }], executeResearchTool: async () => ({ items: [{ content: "vergi %10" }] }) } },
  "derin-mod-butce-ozeti": { target: electron(), settings: { researchDepth: "quick" }, message: "incele", replies: [use(call("search_files", { query: "a" })), use(call("search_files", { query: "trade" })), use(call("read_source_file", { file_path: "src/trade.js" })), say("FEE 12 olarak tanımlı.")] },
};
function pair({ store, target }) {
  return { store, target };
}
for (const [name, options] of Object.entries(cases)) test(`konuşma: ${name}`, () => converse(name, options));
