import { looksLikeStallingPlan } from "./context.js";
import { GATE_FAILED_NOTE, HYPOTHESIS_NOTE, buildRepairPrompt } from "./prompts.js";
import { buildReviewMessages, formatReview, parseReview, resolveReviewer, smallModelNote } from "../answerReview.js";
import { auditTextClaims, formatClaimAudit } from "../claimVerifier.js";
import { formatFiveGateReport, rejectedClaims, runFiveEvidenceGates } from "../evidenceGates.js";
import { isSmallModel } from "../modelIdentity.js";
import { stripTextToolCalls } from "../textToolCalls.js";
import { getToolsForTarget } from "../tools/registry.js";
import { runLedger } from "./ledgerRun.js";
import { tr } from "../../ui/lib/i18n.js";

const REVIEW_TIMEOUT_MS = 240_000;

/** `null`: hedefin indeksi yok, kapı uygulanmaz. `failed`: kapı hata verdi; bu "geçti" demek değildir. */
export function runGates(o, text, corpus) {
  const target = o.targetSession?.activeTarget;
  const indexStore = o.targetSession?.binaryIndexStore;
  if (!target?.indexModuleId || !indexStore) return null;
  try {
    return runFiveEvidenceGates({
      text,
      corpus,
      indexStore,
      moduleId: target.indexModuleId,
      coverage: indexStore.getModuleCoverage(target.indexModuleId),
      limitations: target.limitations || [],
    });
  } catch {
    return { ok: false, passed: false, failed: true, gates: null };
  }
}

/**
 * Kanıt kapısından geçemeyen yanıta tek bir onarım hakkı verir. İkinci kez de geçemezse yanıt
 * hipotez olarak etiketlenir. `regenerate(prompt)` araçsız, akışsız bir model çağrısıdır.
 */
export async function finalizeAnswer(o, { text, corpus, emit, signal = null, regenerate, review = null }) {
  let answer = String(text || "");
  let rejected = rejectedClaims(o._runGates(answer, corpus));
  if (rejected.length && !signal?.aborted) {
    emit("status", "Kanıt kapısı yanıtı reddetti; bir kez düzeltiliyor…");
    let repaired = "";
    try {
      repaired = String((await regenerate(buildRepairPrompt(rejected))) || "").trim();
    } catch (err) {
      if (signal?.aborted) throw err;
    }
    if (repaired) {
      // Denetlenemeyen düzeltme kabul edilmez: ilk yanıt ve ret listesi kalır.
      const report = o._runGates(repaired, corpus);
      const still = rejectedClaims(report);
      if (report && !report.failed && still.length <= rejected.length) [answer, rejected] = [repaired, still];
    }
    if (rejected.length) answer = `${tr(HYPOTHESIS_NOTE)}\n\n${answer}`;
    emit("answer_replace", { text: answer });
  }
  const audited = o._applyClaimAudit(answer, corpus, emit);
  if (!review) return audited;
  const final = `${audited}${await o._reviewAnswer({ ...review, answer, corpus, emit, signal })}`;
  if (final !== audited) emit("answer_replace", { text: final });
  return final;
}

/** Cevabı ikinci bir model turuyla kodla karşılaştırır; küçük modelin cevabına uyarı ekler. */
export async function reviewAnswer(o, { baseUrl, modelId, settings, question, answer, corpus, emit, signal }) {
  const note = isSmallModel(settings, modelId) ? smallModelNote() : "";
  const reviewer = resolveReviewer(settings, modelId);
  if (!reviewer || !corpus.length || !answer.trim()) return note;
  if (reviewer.blocked) return formatReview(reviewer) + note;
  const timeout = AbortSignal.timeout(REVIEW_TIMEOUT_MS);
  const limited = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let result;
  try {
    const ledger = await runLedger(o, { baseUrl, modelId, settings, reviewer: reviewer.settings, answer, corpus, emit, signal: limited });
    if (ledger) return ledger + note;
  } catch (err) {
    // İddia defteri kurulamazsa bütün yanıtı okuyan denetleyici yine çalışır.
    if (signal?.aborted) throw err;
  }
  try {
    emit("status", "Denetleyici cevabı kodla karşılaştırıyor…");
    const turn = await o._callModelStream({
      baseUrl,
      modelId,
      settings: { ...reviewer.settings, enableThinking: false },
      messages: buildReviewMessages({ question, answer, corpus }),
      tools: null,
      signal: limited,
      emit: () => {},
      maxTokens: 2048,
      temperature: 0,
      task: "verify",
    });
    result = parseReview(turn.content, corpus) || { error: tr("Model okunur bir sonuç yazmadı.") };
  } catch (err) {
    if (signal?.aborted) throw err;
    result = { error: timeout.aborted ? tr("Süre doldu.") : tr(err?.message || String(err)) };
  }
  return formatReview(result) + note;
}

/** Onarım çağrısı: aynı konuşma, reddedilen iddialar, araç yok; belirteçler ekrana akmaz. */
export function regenerator(o, { messages, answer, emit, ...call }) {
  return async (prompt) => {
    const turn = await o._callModelStream({
      ...call,
      messages: [...messages, { role: "assistant", content: answer }, { role: "user", content: prompt }],
      tools: null,
      maxTokens: 2048,
      temperature: o._modelTemperature(call.settings, "extractor"),
      emit: (type, data) => {
        if (type !== "token") emit(type, data);
      },
    });
    // Düzeltme yerine araç çağrısı yazdıysa düzeltme sayılmaz; ilk yanıt kalır.
    const cleaned = stripTextToolCalls(turn.content, getToolsForTarget(o.targetSession?.activeTarget));
    // Küçük modeller düzeltme isteminin kendisini de yankılayabilir veya yeniden plan yazabilir.
    const usable = cleaned === turn.content && !cleaned.includes("Reddedilen iddialar:") && !looksLikeStallingPlan(cleaned.slice(0, 300));
    return usable ? cleaned : "";
  };
}

// Model yanıtındaki sayı/metot/düğme iddialarını yalnızca verilen kanıtlarda
// arar. Eşleşmeyenler yanıta "doğrulanamadı" bloğu olarak eklenir.
export function applyClaimAudit(o, text, corpus, emit) {
  const answer = String(text || "");
  if (!answer.trim()) return answer;
  let audit;
  try {
    audit = auditTextClaims(answer, corpus, { source: "assistant" });
  } catch {
    return answer;
  }
  const gateReport = o._runGates(answer, corpus);
  // Kapı aynı iddiaları daha sıkı denetler (sayı başka şeyin değeri olabilir); alt bilgi onunla çelişmesin.
  if (gateReport?.gates && audit) {
    const { claims, total, verified, unverified } = gateReport.gates.number;
    audit = { ...audit, claims, summary: { ...audit.summary, total, verified, unverified } };
  }
  if (audit?.claims.length) {
    const unverified = audit.claims
      .filter((claim) => claim.status !== "verified")
      .slice(0, 20)
      .map((claim) => ({ kind: claim.kind, raw: claim.raw }));

    emit("claim_audit", {
      summary: audit.summary,
      unverified,
      corpusCount: audit.corpusCount,
      corpusAvailable: audit.corpusAvailable,
    });
  }

  const markdown = audit?.claims.length ? formatClaimAudit(audit) : "";
  const gateMarkdown = gateReport && !gateReport.passed ? `\n\n${gateReport.failed ? tr(GATE_FAILED_NOTE) : formatFiveGateReport(gateReport)}` : "";
  const suffix = `${markdown || ""}${gateMarkdown}`;
  if (!suffix) return answer;
  const audited = `${answer}${suffix}`;
  // Eklenen belirteç geç ulaşırsa arayüz denetimi iki kez gösterir; tam metin tekrar gelse de zararsızdır.
  emit("answer_replace", { text: audited });
  return audited;
}
