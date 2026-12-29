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
