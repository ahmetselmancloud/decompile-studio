import { after, test } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { routeTask, buildEscalation, CloudAudit, LocalOnlyError, guardCloudCall } from "../../backend/agent/router.js";

const dir = mkdtempSync(join(tmpdir(), "router-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const both = { localAvailable: true, cloudAvailable: true };
const call = {
  projectId: "p1", task: "card", provider: "x", model: "m",
  endpoint: "https://user:key@api.example.com/v1?key=gizli", chars: 42,
};

test("yönlendirme tablosu", () => {
  const cases = [
    [{ task: "expand" }, "local"],
    [{ task: "expand", schemaFailures: 1 }, "local"],
    [{ task: "expand", schemaFailures: 2 }, "cloud"],
    [{ task: "card", codeLines: 300 }, "local"],
    [{ task: "card", codeLines: 301 }, "cloud"],
    [{ task: "card", gateFailed: true }, "cloud"],
    [{ task: "gate" }, "none"],
    [{ task: "plan" }, "cloud"],
    [{ task: "synthesize" }, "cloud"],
    [{ task: "verify" }, "cloud"],
    [{ task: "expand", localAvailable: false }, "cloud"],
    [{ task: "verify", cloudAvailable: false }, "local"],
    [{ task: "plan", cloudAvailable: false }, "local", true],
    [{ task: "synthesize", localOnly: true }, "local", true],
    [{ task: "expand", localOnly: true, localAvailable: false }, "none"],
    [{ task: "plan", localAvailable: false, cloudAvailable: false }, "none"],
  ];
  for (const [input, target, shortPlan] of cases) {
    const result = routeTask({ ...both, ...input });
    assert.equal(result.target, target, JSON.stringify(input));
    assert.equal(result.shortPlan, shortPlan, JSON.stringify(input));
    assert.ok(result.reason);
  }
  for (const task of ["yok", "toString"]) assert.throws(() => routeTask({ ...both, task }));
});

test("yalnızca yerel modda bulut asla seçilmez", () => {
  const flags = [false, true];
  for (const task of ["expand", "card", "gate", "plan", "synthesize", "verify"])
    for (const localAvailable of flags)
      for (const cloudAvailable of flags)
        for (const gateFailed of flags)
          for (const schemaFailures of [0, 2, 9])
            for (const codeLines of [0, 301]) {
              const input = { task, localAvailable, cloudAvailable, gateFailed, schemaFailures, codeLines, localOnly: true };
              assert.notEqual(routeTask(input).target, "cloud", JSON.stringify(input));
            }
});

test("yükseltme fazla alanları atar", () => {
  const claim = { id: "c1", type: "t", subject: "s", object: "o", value: 0, statement: "ifade" };
  const result = buildEscalation({
    claims: [{ ...claim, chat: "gizli" }, { id: "c2", value: { chat: "gizli" } }, null],
    evidenceIds: ["e1", { chat: "gizli" }],
    messages: ["gizli"],
  });
  assert.deepEqual(result, { claims: [claim, { id: "c2" }], evidenceIds: ["e1"] });
  assert.deepEqual(buildEscalation({}), { claims: [], evidenceIds: [] });
});

test("denetim yalnızca izinli alanları yazar, bozuk satırı atlar", () => {
  const path = join(dir, "audit.jsonl");
  const audit = new CloudAudit(path);
  assert.equal(audit.record({ ...call, prompt: "gizli", apiKey: "gizli" }), true);
  appendFileSync(path, "{bozuk");
  audit.record({ ...call, task: "plan", endpoint: "geçersiz" });
  const [newest, oldest, ...rest] = audit.list();
  assert.equal(rest.length, 0);
  assert.equal(newest.task, "plan");
  assert.equal(newest.endpoint, "");
  assert.equal(oldest.endpoint, "https://api.example.com");
  assert.deepEqual(Object.keys(oldest).sort(),
    ["blocked", "chars", "endpoint", "model", "projectId", "provider", "task", "time"]);
  assert.equal(new Date(oldest.time).toISOString(), oldest.time);
  assert.equal(audit.list(1).length, 1);
  assert.equal(new CloudAudit(dir).record(call), false);
});

test("dosya tek yedeğe döndürülür", () => {
  const path = join(dir, "rotate.jsonl");
  const audit = new CloudAudit(path, { maxBytes: 10 });
  for (const task of ["a", "b", "c"]) audit.record({ ...call, task });
  assert.ok(existsSync(`${path}.1`));
  assert.ok(!existsSync(`${path}.2`));
  assert.deepEqual(audit.list().map((e) => e.task), ["c", "b"]);
});

test("guardCloudCall engeller ve kaydeder", () => {
  const audit = new CloudAudit(join(dir, "guard.jsonl"));
  guardCloudCall({ ...call, localOnly: true, isCloud: false, audit });
  assert.equal(audit.list().length, 0);
  guardCloudCall({ ...call, settings: {}, isCloud: true, audit });
  assert.equal(audit.list()[0].blocked, false);
  assert.throws(() => guardCloudCall({ ...call, localOnly: true, isCloud: true, audit }), LocalOnlyError);
  assert.equal(audit.list().length, 2);
  assert.equal(audit.list()[0].blocked, true);
});
