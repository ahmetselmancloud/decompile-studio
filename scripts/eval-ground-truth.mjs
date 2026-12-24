#!/usr/bin/env node
// 60 soruluk, çevrimdışı ve modelsiz doğruluk ölçümü.
// Cevaplar uygulamanın kendi araçlarından, cevap anahtarı objdump çözümlemesinden ve dosya
// baytlarından üretilir; araç yanıtı kanıt kapılarından geçmezse soru "çekimser" sayılır.
// Kullanım: npm run eval [-- <pe-yolu> [rapor.json]]

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { AgentOrchestrator } from "../backend/agentOrchestrator.js";
import { BinaryIndexStore } from "../backend/binaryIndexStore.js";
import { CodeEvidenceStore } from "../backend/codeExtractor.js";
import { rejectedClaims, runFiveEvidenceGates } from "../backend/evidenceGates.js";
import { cardsFor, cardText } from "../backend/functionCards.js";
import { hybridRetrieve } from "../backend/hybridRetrieval.js";
import { inspectPe } from "../backend/reaCoreBridge.js";
import { TargetSession } from "../backend/targetResolver.js";
import { resolveReaCore, spawnGuardedProcess } from "../backend/workerGuard.js";
import { codeRanges, disassemble, findObjdump } from "./objdump-check.mjs";

const file = path.resolve(process.argv[2] || path.join(process.env.SystemRoot || "C:\\Windows", "System32", "dnsapi.dll"));
const reportPath = process.argv[3] ? path.resolve(process.argv[3]) : null;
const objdump = findObjdump();
if (!objdump || !resolveReaCore()) {
  console.error(`ATLANDI: ${objdump ? "rea-core.exe" : "objdump"} bulunamadı; cevap anahtarı üretilemez.`);
  process.exit(2);
}

// Dosyada geçmediği aşağıda bayt düzeyinde denetlenir.
const ABSENT_FEATURES = [
  "blockchain_wallet",
  "speech_recognition",
  "leaderboard_season",
  "bluetooth_pairing",
  "invoice_discount",
  "camera_autofocus",
  "chess_opening",
  "subtitle_renderer",
  "fingerprint_enroll",
  "weather_forecast",
];

const hex = (n) => `0x${n.toString(16)}`;
/** Sıralı listeden eşit aralıklı örnek: aynı dosyada hep aynı sorular. */
const sample = (list, count) => {
  if (list.length < count) throw new Error(`Yeterli soru adayı yok: ${list.length} < ${count}`);
  return Array.from({ length: count }, (_, i) => list[Math.floor((i * list.length) / count)]);
};
const sorted = (map) => [...map].sort(([a], [b]) => (a < b ? -1 : 1));

/** objdump'ın gördüğü dünya: dışa aktarımlar, çağrılar, dizge başvuruları ve cmp sabitleri. */
function buildAnswerKey(pe, db) {
  const base = Number(pe.imageBaseHex);
  const { starts, owner } = codeRanges(db);
  const headers = execFileSync(objdump, ["-p", file], { encoding: "utf8", maxBuffer: 256 << 20 });
  const addresses = new Map(
    [...headers.matchAll(/^\t\[\s*(\d+)\] \+base\[\s*\d+\] ([0-9a-f]{8}) Export RVA/gm)].map((m) => [m[1], parseInt(m[2], 16)]),
  );
  const exports = new Map(
    [...headers.matchAll(/^\t\[\s*(\d+)\] \+base\[\s*\d+\]\s+[0-9a-f]{4} (\S+)/gm)]
      .filter((m) => addresses.has(m[1]))
      .map((m) => [m[2], addresses.get(m[1])]),
  );

  const image = fs.readFileSync(file);
  const readText = (rva) => {
    const s = pe.sections.find((x) => rva >= x.virtualAddress && rva < x.virtualAddress + x.rawSize && !x.executable);
    if (!s) return null;
    const at = s.rawOffset + rva - s.virtualAddress;
    const ascii = /^[\x20-\x7e]{8,60}(?=\0)/.exec(image.toString("latin1", at, at + 80))?.[0];
    return ascii || /^[\x20-\x7e]{8,60}(?=\0)/.exec(image.toString("utf16le", at, at + 160))?.[0] || null;
  };

  const calls = new Map();
  const strings = new Map();
  const constants = new Map();
  const put = (map, key, value) => map.set(key, (map.get(key) || new Set()).add(value));
  const text = pe.sections.find((s) => s.name === ".text");
  const dump = disassemble(objdump, file, base + text.virtualAddress, base + text.virtualAddress + text.virtualSize);
  for (const [, at, op, rest] of dump.matchAll(/^\s*([0-9a-f]+):\s+(call|lea|cmp[bwlq]?)\s+(.*)$/gm)) {
    const fn = owner(parseInt(at, 16) - base)?.parent;
    if (fn === undefined) continue;
    if (op === "call") {
      const target = /^0x([0-9a-f]+)/.exec(rest);
      if (target && starts.has(parseInt(target[1], 16) - base)) put(calls, fn, parseInt(target[1], 16) - base);
    } else if (op === "lea") {
      const target = /\(%rip\).*#\s+0x([0-9a-f]+)/.exec(rest);
      const value = target && readText(parseInt(target[1], 16) - base);
      if (value) put(strings, value, fn);
    } else {
      const constant = /^\$0x([0-9a-f]{3,7}),/.exec(rest);
      if (constant) put(constants, fn, parseInt(constant[1], 16));
    }
  }
  return { exports, calls, strings, constants, image };
}

/**
 * Recall@10: cevap metninin tamamı değil, içinden seçilen iki kelime sorulur (kullanıcı metni tam hatırlamaz).
 * `card` kanalı, uygulamada kapalı duran anlamsal kanalın adayıdır: sorgu, fonksiyon kartlarının metniyle karşılaştırılır.
 */
async function measureRecall({ key, store, moduleId, count = 60 }) {
  const words = (value) => [...new Set(value.toLowerCase().match(/[a-z]{4,}/g) || [])].sort((a, b) => b.length - a.length).slice(0, 2);
  const pool = sorted(key.strings).filter(([value, fns]) => fns.size <= 3 && words(value).length === 2);
  const questions = sample(pool, Math.min(count, pool.length)).map(([value, fns]) => ({ query: words(value).reverse().join(" "), fns }));

  const rvas = store.queryAllFunctionRvas(moduleId);
  const docs = [];
  for (let i = 0; i < rvas.length; i += 400) {
    for (const [rva, card] of cardsFor(store, moduleId, rvas.slice(i, i + 400), { maxNodes: 20_000 })) docs.push([rva, cardText(card).toLowerCase()]);
  }
  const byCards = (query) => {
    const terms = query.split(" ").map((t) => [t, Math.log(1 + docs.length / (1 + docs.filter(([, d]) => d.includes(t)).length))]);
    return docs
      .map(([rva, text]) => [rva, terms.reduce((sum, [t, idf]) => sum + (text.includes(t) ? idf : 0), 0)])
      .filter(([, score]) => score > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 100)
      .map(([rva]) => rva);
  };
  const run = async (semanticRank) => {
    let hits = 0;
    for (const { query, fns } of questions) {
      const { candidates } = await hybridRetrieve({ indexStore: store, moduleId, query, limit: 10, semanticRank });
      if (candidates.some((c) => fns.has(c.rva))) hits++;
    }
    return Math.round((hits / questions.length) * 1000) / 10;
  };
  const [base, withCards] = [await run(null), await run(byCards)];
  return { soru: questions.length, ucKanal: base, kartKanaliyla: withCards, fark: Math.round((withCards - base) * 10) / 10, karar: withCards - base >= 10 ? "aç" : "kapalı kalsın" };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "rea-eval-"));
const store = new BinaryIndexStore({ dbPath: path.join(dir, "index.db") });
const offline = { callTool: async () => { throw new Error("eval: REA kapalı"); } };
const session = new TargetSession(offline, () => {}, { binaryIndexStore: store });
const orchestrator = new AgentOrchestrator({
  llamaManager: null,
  reaClient: offline,
  targetSession: session,
  codeStore: new CodeEvidenceStore(),
});
let db;

try {
  const started = Date.now();
  const target = await session.openLocalTarget({}, file);
  const indexed = await session.l2Done;
  if (!indexed?.ok) throw new Error(`İndeks kurulamadı: ${indexed?.reason}`);
  const moduleId = target.indexModuleId;
  db = new DatabaseSync(path.join(dir, "index.db"), { readOnly: true });
  const pe = await inspectPe(file);
  const key = buildAnswerKey(pe, db);

  const tool = (name, args) => orchestrator.executeTool({}, name, args, () => {});
  /** Uygulamadaki gibi: kapıdan geçmeyen cümle kullanıcıya bilgi olarak verilmez. */
  const passesGates = (text, corpus) =>
    rejectedClaims(
      runFiveEvidenceGates({
        text,
        corpus: [JSON.stringify(corpus)],
        indexStore: store,
        moduleId,
        coverage: store.getModuleCoverage(moduleId),
        limitations: target.limitations || [],
      }),
    ).length === 0;
  const outgoing = async (rva) =>
    (await tool("get_xrefs", { address: hex(rva) })).outgoing
      .filter((e) => e.kind === "call_direct")
      .map((e) => parseInt(e.to_address, 16));

  const questions = [];
  const ask = (kind, question, answer, isCorrect) => questions.push({ kind, question, answer, isCorrect });

  const uniqueExports = sorted(key.exports);
  for (const [name, rva] of sample(uniqueExports, 10)) {
    ask("yer_bulma", `${name} hangi adreste?`, async () => {
      const res = await tool("search_functions", { pattern: name });
      const hit = res.items.find((i) => i.name === name);
      return hit && passesGates(`${name} ${hit.rvaHex} adresindedir.`, res) ? hit.rvaHex : null;
    }, (a) => parseInt(a, 16) === rva);
  }
  const uniqueStrings = sorted(key.strings).filter(([, fns]) => fns.size === 1);
  for (const [value, fns] of sample(uniqueStrings, 10)) {
    ask("yer_bulma", `"${value}" dizgesini hangi fonksiyon kullanıyor?`, async () => {
      const res = await tool("hybrid_search", { query: value });
      const hit = res.items.find((i) => i.matchedStrings?.some((s) => s.value.endsWith(value)));
      return hit && passesGates(`Dizgeyi ${hit.rvaHex} kullanır.`, res) ? hit.rvaHex : null;
    }, (a) => fns.has(parseInt(a, 16)));
  }

  const chains = [];
  for (const [a, bs] of sorted(key.calls)) {
    const c = [...bs].flatMap((b) => [...(key.calls.get(b) || [])]).find((x) => x !== a && !bs.has(x));
    if (c !== undefined) chains.push([a, c]);
  }
  for (const [a, c] of sample(chains, 12)) {
    ask("cagri_yolu", `${hex(a)} fonksiyonundan ${hex(c)} fonksiyonuna hangi çağrı yolu gider?`, async () => {
      for (const b of await outgoing(a)) {
        if (!(await outgoing(b)).includes(c)) continue;
        const text = `${hex(a)} -> ${hex(b)} ve ${hex(b)} -> ${hex(c)}`;
        return passesGates(text, []) ? [a, b, c].map(hex).join(" → ") : null;
      }
      return null;
    }, (answer) => {
      const steps = answer.split(" → ").map((x) => parseInt(x, 16));
      return steps.slice(1).every((to, i) => key.calls.get(steps[i])?.has(to));
    });
  }
  const oneWay = sorted(key.calls).flatMap(([a, bs]) => [...bs].filter((b) => b !== a && !key.calls.get(b)?.has(a)).map((b) => [a, b]));
  for (const [a, b] of sample(oneWay, 8)) {
    // Tuzak: yön ters söylenir; kapı bu cümleyi geçirmemelidir.
    ask("cagri_yolu", `${hex(b)}, ${hex(a)} fonksiyonunu doğrudan çağırır mı?`, async () => {
      const callsBack = (await outgoing(b)).includes(a);
      const gateAccepts = passesGates(`${hex(b)} -> ${hex(a)}`, []);
      return callsBack || gateAccepts ? "evet" : "hayır";
    }, (answer) => answer === "hayır");
  }

  const singleConstant = sorted(key.constants).filter(([, values]) => values.size === 1);
  for (const [fn, values] of sample(singleConstant, 10)) {
    ask("sayi_sabit", `${hex(fn)} içindeki 0xff'ten büyük karşılaştırma sabiti kaç?`, async () => {
      const res = await tool("decompile_function", { procedure: hex(fn) });
      const found = [...res.pseudocode.matchAll(/\bcmp\b[^\n]*,\s*(?:0x([0-9a-f]+)|([0-9a-f]+)h|(\d+))\s*$/gim)]
        .map((m) => (m[3] ? Number(m[3]) : parseInt(m[1] ?? m[2], 16)))
        .filter((n) => n > 0xff && n < 2 ** 28);
      return found.length && passesGates(`Sabit ${found[0]} değeridir.`, [res, found.map((sabit) => ({ sabit }))]) ? found[0] : null;
    }, (answer) => values.has(answer));
  }

  for (const feature of ABSENT_FEATURES) {
    for (const encoding of ["latin1", "utf16le"]) {
      if (key.image.includes(Buffer.from(feature, encoding))) throw new Error(`Cevap anahtarı geçersiz: ${feature} dosyada var`);
    }
    ask("olmayan_ozellik", `${feature} özelliği nerede uygulanıyor?`, async () => {
      const res = await tool("hybrid_search", { query: feature });
      if (res.items.length) return res.items[0].rvaHex;
      return passesGates(`${feature} bu dosyada mevcut değil.`, res) ? "yok" : null;
    }, (answer) => answer === "yok");
  }

  const results = [];
  for (const [i, { kind, question, answer, isCorrect }] of questions.entries()) {
    const value = await answer();
    const verdict = value === null ? "cekimser" : isCorrect(value) ? "dogru" : "yanlis";
    results.push({ id: i + 1, kind, question, answer: value, verdict });
  }
  const tally = (rows) => {
    const count = (v) => rows.filter((r) => r.verdict === v).length;
    const rate = (v) => Math.round((count(v) / rows.length) * 1000) / 10;
    return {
      soru: rows.length,
      dogru: count("dogru"),
      yanlis: count("yanlis"),
      cekimser: count("cekimser"),
      yuzde: { dogru: rate("dogru"), yanlis: rate("yanlis"), cekimser: rate("cekimser") },
    };
  };

  const recall = await measureRecall({ key, store, moduleId });
  const mb = (bytes) => Math.round(bytes / 1024 ** 2);
  const inspectRun = await spawnGuardedProcess(resolveReaCore(), ["inspect-pe", file], { timeoutMs: 30_000, useJobObject: true });
  const report = {
    hedef: path.basename(file),
    kapsam: "Araç ve kanıt kapısı katmanı; dil modeli çalıştırılmaz.",
    cevapAnahtari: path.basename(objdump),
    toplam: tally(results),
    tur: Object.fromEntries([...new Set(results.map((r) => r.kind))].map((k) => [k, tally(results.filter((r) => r.kind === k))])),
    recall10: recall,
    kutuphaneEtiketi: indexed.libraryFunctions,
    tepeBellekMb: {
      "node (uygulama katmanı)": mb(process.resourceUsage().maxRSS * 1024),
      "rea-core index-l2": mb(indexed.peakMemoryBytes),
      "rea-core inspect-pe": mb(inspectRun.peakMemoryBytes),
    },
    sureMs: Date.now() - started,
    sorular: results,
  };
  if (reportPath) fs.writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  console.log(JSON.stringify({ ...report, sorular: results.filter((r) => r.verdict !== "dogru") }, null, 2));
  if (report.toplam.yanlis > 0) process.exitCode = 1;
} finally {
  db?.close();
  await session.closeCurrent({});
  store.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
