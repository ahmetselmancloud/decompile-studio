// İddia defterinin ajan akışına bağlanışı: çıkarım → deterministik denetim → kör doğrulama.
import fs from "node:fs";
import { buildBlindMessages, buildClaimPrompt, collectEntityIds, formatEntityId, formatLedger, mergeVerdicts, parseBlindVerdicts, parseClaims, parseEntityId, verifyClaims } from "./claimLedger.js";
import { buildEscalation, pickEngine } from "./router.js";
import { disassembleFunction } from "../reaCoreBridge.js";

const CARD_LIMIT = 24;

/** İddia edilen sabiti koddaki anlık değerlerde veya veri adresindeki baytlarda arar; karar verilemezse null. */
export function constantReader(target, indexStore, signal) {
  const bodies = new Map();
  return async ({ moduleId, addrKind, addr }, value) => {
    if (addrKind !== "rva" || moduleId !== target.indexModuleId) return null;
    const rva = Number(addr);
    const wanted = String(value).trim();
    const number = Number(wanted);
    const owner = indexStore.findContainingFunctionRva(moduleId, rva);
    if (owner != null) {
      if (!Number.isInteger(number)) return null;
      if (!bodies.has(owner)) bodies.set(owner, await disassembleFunction(target.path, owner, { signal }));
      const body = bodies.get(owner);
      // Sabit derleyicinin hesapladığı bir ara değer olabilir; kodda görünmemesi yanlış olduğunu göstermez.
      return body.ok && body.instructions.some((i) => operandNumbers(i.operands).has(number)) ? true : null;
    }
    const section = target.peInfo?.sections?.find((s) => rva >= s.virtualAddress && rva < s.virtualAddress + s.virtualSize);
    if (!section) return null;
    const data = Buffer.alloc(Math.max(8, Buffer.byteLength(wanted, "utf16le") + 2));
    const fd = fs.openSync(target.path, "r");
    try {
      fs.readSync(fd, data, 0, data.length, section.rawPointer + rva - section.virtualAddress);
    } finally {
      fs.closeSync(fd);
    }
    return bytesHold(data, wanted, number);
  };
}

/** `0FFh`, `0xff` ve ondalık yazımlar; adres parçaları da sayı sayılır, bu yalnızca destek yönünde kullanılır. */
export function operandNumbers(operands) {
  return new Set(
    [...String(operands).matchAll(/\b(?:0x([0-9a-f]+)|([0-9][0-9a-f]*)h|(\d+))\b/gi)].map((m) =>
      m[1] || m[2] ? Number.parseInt(m[1] ?? m[2], 16) : Number(m[3]),
    ),
  );
}

export function bytesHold(data, wanted, number) {
  if (Number.isFinite(number)) {
    const near = (x) => Math.abs(x - number) <= Math.abs(number) * 1e-6;
    if (near(data.readFloatLE(0)) || near(data.readDoubleLE(0))) return true;
    if (!Number.isInteger(number)) return false;
    return [1, 2, 4].some((n) => data.readUIntLE(0, n) === number || data.readIntLE(0, n) === number) || Number(data.readBigInt64LE(0)) === number;
  }
  return ["utf8", "utf16le"].some((enc) => data.subarray(0, Buffer.byteLength(wanted, enc)).equals(Buffer.from(wanted, enc)));
}

/** Yanıttaki tipli iddiaları denetler; iddia çıkarılamazsa "" döner ve çağıran eski denetleyiciye düşer. */
export async function runLedger(o, { baseUrl, modelId, settings, reviewer, answer, corpus, emit, signal }) {
  const target = o.targetSession?.activeTarget;
  const indexStore = o.targetSession?.binaryIndexStore;
  if (!target?.indexModuleId || !indexStore) return "";
  const moduleId = target.indexModuleId;
  const linked = indexStore.getLinkedModules(moduleId);
  const scopes = [...linked.filter((m) => m.moduleId === moduleId), ...linked.filter((m) => m.moduleId !== moduleId)];
  const entityIds = new Set();
  for (const id of collectEntityIds(corpus.map((c) => c?.content || ""), scopes)) {
    // Ghidra çıktısı sanal adres yazar; indeks RVA tutar.
    const e = parseEntityId(id);
    entityIds.add(e.addrKind === "rva" ? formatEntityId({ ...e, addr: indexStore.resolveRva(e.moduleId, e.addr) ?? e.addr }) : id);
  }
  if (!entityIds.size) return "";

  const ask = async (engine, messages, task) => {
    const turn = await o._callModelStream({
      baseUrl, modelId, settings: { ...engine, enableThinking: false }, messages, task,
      tools: null, signal, emit: () => {}, maxTokens: 2048, temperature: 0,
    });
    return turn.content;
  };
  emit("status", "Cevaptaki iddialar tek tek denetleniyor…");
  const tagger = pickEngine(settings, "expand", { localOnly: o.isLocalOnly() }) ?? settings;
  const { claims } = parseClaims(await ask(tagger, [{ role: "user", content: buildClaimPrompt({ answer, entityIds }) }], "claims"), { allowedIds: entityIds });
  if (!claims.length) return "";

  let results = await verifyClaims(claims, {
    indexStore, moduleId, coverage: indexStore.getModuleCoverage(moduleId), readConstant: constantReader(target, indexStore, signal),
  });
  const open = results.filter((r) => r.verdict === "unknown").map((r) => r.claim);
  if (open.length) {
    // Kör doğrulayıcı yanıtı ve sohbeti görmez; yalnızca iddiaları ve araçların okuduğu kodu görür.
    const cards = corpus.slice(-CARD_LIMIT).reverse().map((c, i) => ({ id: `k${i + 1}`, text: String(c?.content || "") }));
    const { claims: sent } = buildEscalation({ claims: open });
    results = mergeVerdicts(results, parseBlindVerdicts(await ask(reviewer, buildBlindMessages({ claims: sent, cards }), "verify"), { claims: sent, cards }));
  }
  emit("claim_ledger", { claims: results.map(({ claim, verdict, method, detail }) => ({ ...claim, verdict, method, detail })) });
  return formatLedger(results);
}
