import assert from "node:assert/strict";
import test from "node:test";
import { AgentOrchestrator } from "../../backend/agentOrchestrator.js";
import { BinaryIndexStore } from "../../backend/binaryIndexStore.js";

function setup() {
  const store = new BinaryIndexStore({ dbPath: ":memory:" });
  const { id } = store.upsertModule({ path: "app.exe", imageBase: "0x140000000" });
  store.replaceFunctionsBatch(id, [{ rva: 0x1000, endRva: 0x1100, size: 256, name: "upload", nameSource: "export" }]);
  store.markStageL2(id);
  const o = new AgentOrchestrator({
    llamaManager: {}, reaClient: {}, codeStore: null,
    targetSession: { activeTarget: { kind: "native", indexModuleId: id, path: "" }, binaryIndexStore: store },
  });
  const corpus = [{ id: "a", content: "upload 0x1000" }];
  const finish = (text, regenerate) => o._finalizeAnswer({ text, corpus, emit: () => {}, regenerate });
  const breakIndex = () => (store.getModuleCoverage = () => { throw new Error("disk hatası"); });
  return { finish, breakIndex };
}

test("onarım turunda kapı hata verirse düzeltme kabul edilmez, yanıt hipotez olarak kalır", async () => {
  const { finish, breakIndex } = setup();
  const text = await finish("Fonksiyon 0x9999 adresinde.", async () => (breakIndex(), "Fonksiyon 0x8888 adresinde."));
  assert.match(text, /\*\*Hipotez:\*\*/);
  assert.match(text, /0x9999/);
  assert.doesNotMatch(text, /0x8888/);
});

test("kapı baştan hata verirse yanıt geçmiş sayılmaz, denetlenmediği yazılır", async () => {
  const { finish, breakIndex } = setup();
  breakIndex();
  assert.match(await finish("upload 0x1000 adresinde.", async () => ""), /\*\*Doğrulanamadı:\*\* Kanıt kapısı çalışmadı/);
});
