import { UNTRUSTED_SOURCE_RULE, buildNoCodeMessage, buildFallbackExplanation } from "./prompts.js";
import { wrapUntrustedData } from "../contextGuard.js";
import { buildEvidencePrompt, rankTypeCandidates, resolveFeaturePlan, selectActionMethods, wantsCodeEvidence } from "../featurePipeline.js";
import { locale, replyLanguageRule } from "../../ui/lib/i18n.js";

/**
 * Görev Modu: arama → puanlama → inspect → decompile → sepete ekleme hattını
 * modelden bağımsız çalıştırır. Model yalnızca çıkan gerçek kodu açıklar.
 */
export async function runFeatureTask(o, {
  settings,
  history = [],
  userMessage,
  signal,
  emit = () => {},
  recentActivity = "",
  evidenceCorpus = [],
}) {
  if (settings?.analysisMode === "clean-room") {
    throw new Error("Clean Room modu aktif: kod çıkaran Görev modu kapalı. Sohbet modunu kullanın veya Deep moda geçin.");
  }
  const target = o.targetSession.activeTarget;
  const startedAt = Date.now();
  const taskId = `task_${startedAt}_${Math.random().toString(36).slice(2, 6)}`;
  const steps = [];
  const blockers = [];
  const emitRaw = emit;
  let codeCount = 0;

  emit = (type, data) => {
    if (type === "code_artifact" && data) {
      if (data.meta?.kind !== "type_summary") {
        codeCount += 1;
      }
    }
    emitRaw(type, data);
  };

  const addStep = (label, status = "ok", detail = "", extra = {}) => {
    const entry = {
      id: `${taskId}_s${steps.length + 1}`,
      taskId,
      label,
      status,
      detail,
      elapsedMs: Date.now() - startedAt,
      at: new Date().toISOString(),
      ...extra,
    };
    steps.push(entry);
    emit("task_step", entry);
    return entry;
  };
  const updateStep = (entry, status, detail, extra = {}) => {
    if (!entry) return null;
    Object.assign(entry, { status, detail, elapsedMs: Date.now() - startedAt, ...extra });
    emit("task_step", entry);
    return entry;
  };
  const finish = (status, reason = "") => {
    emit("task_end", {
      id: taskId,
      status,
      reason,
      elapsedMs: Date.now() - startedAt,
      codeCount,
      stepCount: steps.length,
      blockers,
    });
  };

  // Görev adımları yalnızca IL2CPP oyunlarına özgü; diğer hedefler doğrudan sohbet turuna gider.
  if (target && !target.il2cppIndex?.ok) {
    const text = await o.runChatTurn({ settings, history, userMessage, signal, emit, recentActivity, evidenceCorpus });
    return {
      text,
      evidence: { requested: wantsCodeEvidence(userMessage), codeCount: null, blockers: [], mode: "chat" },
      mode: "chat",
    };
  }

  emit("task_start", {
    id: taskId,
    title: userMessage,
    targetName: target?.displayName || "",
    mode: "task",
  });

  if (!target) {
    addStep("Hedef kontrolü", "fail", "Aktif hedef yok. Sol panelden bir uygulama aç.");
    emit("task_failed", {
      taskId,
      reason: "Aktif hedef yok.",
      blockers: ["Hedef açılmadı."],
      codeCount: 0,
    });
    finish("fail", "Aktif hedef yok.");
    return {
      text: "**Kod çıkarılamadı.** Önce sol panelden bir hedef uygulama açmalısın.",
      evidence: { requested: wantsCodeEvidence(userMessage), codeCount: 0, blockers: ["Aktif hedef yok."], mode: "task" },
      mode: "task",
    };
  }

  const plan = resolveFeaturePlan(userMessage);
  addStep("Kavramlar eşlendi", "ok", `${plan.label} → ${plan.searchTerms.join(", ")}`, {
    kind: "plan",
    terms: plan.searchTerms,
  });

  // 1) Tek arama turu — her kavram için bir kez, yerel indekste.
  const candidates = new Map();
  const searchStats = [];
  for (const term of plan.searchTerms) {
    if (signal?.aborted) throw new Error("İşlem kullanıcı tarafından durduruldu.");
    try {
      const res = target.il2cppIndex.searchTypes(term, { limit: 40 });
      const matches = res.matches || [];
      searchStats.push(`${term}:${res.game_match_count ?? matches.length}`);
      for (const match of matches) {
        if (!candidates.has(match.full_name)) candidates.set(match.full_name, match);
      }
    } catch (err) {
      blockers.push(`${term} araması: ${err?.message || err}`);
    }
  }
  addStep(
    "Tek turda sınıf arandı",
    candidates.size ? "ok" : "fail",
    candidates.size
      ? `${candidates.size} tekil sınıf adayı bulundu (${searchStats.join(" · ")})`
      : "Eşleşen C# sınıfı bulunamadı.",
    { kind: "search", candidateCount: candidates.size, searchStats },
  );
  if (candidates.size === 0) {
    blockers.push("Aranan kavramlarla eşleşen C# sınıfı yok.");
  }

  // 2) Puanlama — iş mantığına yakın tipler öne.
  const ranked = rankTypeCandidates([...candidates.values()], plan, 3);
  addStep(
    "Adaylar puanlandı",
    ranked.length ? "ok" : "fail",
    ranked.length ? ranked.map((r) => `${r.full_name} (${r.score})`).join(" · ") : "Puanlanacak aday yok.",
    {
      kind: "rank",
      top: ranked.map((r) => ({ name: r.full_name, score: r.score, reasons: r.reasons })),
    },
  );

  // 3) Otomatik inspect — modelden bağımsız.
  const inspected = [];
  for (const candidate of ranked.slice(0, 2)) {
    if (signal?.aborted) throw new Error("İşlem kullanıcı tarafından durduruldu.");
    try {
      const info = target.il2cppIndex.inspectType(candidate.full_name);
      inspected.push({ ...info, score: candidate.score });

      // Tip özeti kanıt olarak sepete girer; gerçek kod sayılmaz.
      if (info.previewCSharp) {
        const artifact = o.codeStore.addArtifact({
          title: `${info.full_name} (C# Özeti)`,
          source: `${info.assembly} · ${info.full_name}`,
          language: "csharp",
          code: info.previewCSharp,
          meta: { origin: "agent", kind: "type_summary" },
        });
        if (artifact) {
          o.codeStore.addToBasket(artifact.id);
          emit("code_artifact", artifact);
        }
      }

      const rvaCount = (info.methods || []).filter((m) => m.rva).length;
      addStep(
        "Tip incelendi",
        "ok",
        `${info.full_name}: ${info.methods?.length || 0} metot, ${rvaCount} RVA`,
        { kind: "inspect", type: info.full_name, methodCount: info.methods?.length || 0, rvaCount },
      );
    } catch (err) {
      blockers.push(`Inspect ${candidate.full_name}: ${err?.message || err}`);
      addStep("Tip incelenemedi", "warn", `${candidate.full_name}: ${err?.message || err}`, {
        kind: "inspect",
        type: candidate.full_name,
      });
    }
  }

  // 4) Aksiyon metotlarını seç.
  let selections = selectActionMethods(inspected, plan, { limit: 4 });
  if (selections.length === 0) {
    for (const info of inspected) {
      for (const method of info.methods || []) {
        if (!method.rva) continue;
        selections.push({
          label: `${info.full_name}::${method.name}`,
          rva: method.rva,
          typeName: info.full_name,
          methodName: method.name,
          score: 0,
          reason: "yedek",
        });
        if (selections.length >= 3) break;
      }
      if (selections.length >= 3) break;
    }
  }
  addStep(
    "Decompile hedefleri seçildi",
    selections.length ? "ok" : "fail",
    selections.length
      ? selections.map((s) => `${s.methodName} (${s.rva})`).join(" · ")
      : "RVA'lı metot bulunamadı.",
    { kind: "select", methods: selections },
  );

  // 5) Ghidra ile gerçek kodu çıkar.
  let decompiled = [];
  if (selections.length > 0) {
    const running = addStep(
      "Ghidra decompile başladı",
      "running",
      `${selections.length} metot C koduna çevriliyor…`,
      { kind: "decompile" },
    );
    try {
      const runner = o.decompileImpl || ((args) => o._decompileRvas(args));
      const result = await runner({ settings, target, selections, signal, emit });
      decompiled = result.functions || [];
      const totalChars = decompiled.reduce((sum, fn) => sum + String(fn.code || "").length, 0);
      updateStep(
        running,
        codeCount > 0 ? "ok" : "warn",
        `${decompiled.length} fonksiyon, ${totalChars.toLocaleString(locale())} karakter C kodu`,
        { kind: "decompile", functionCount: decompiled.length, chars: totalChars },
      );
      if (codeCount === 0) {
        blockers.push("Decompile çalıştı ama Kod Sepetim'e kod artifact'i eklenemedi.");
      }
    } catch (err) {
      const message = err?.message || String(err);
      blockers.push(`Decompile: ${message}`);
      updateStep(running, "fail", message, { kind: "decompile" });
    }
  }

  if (codeCount > 0) {
    addStep("Kod Sepetim'e eklendi", "ok", `${codeCount} kod artifact'i sepete düştü.`, {
      kind: "basket",
      codeCount,
    });
  } else {
    blockers.push("Gerçek kod artifact'i üretilemedi.");
    addStep(
      "Kod üretilemedi",
      "fail",
      blockers.slice(-3).join(" · ") || "Bilinmeyen engel.",
      { kind: "evidence" },
    );
  }

  // 6) Model yalnızca kanıtı açıklar; araç seçme yetkisi yok.
  let text = "";
  let regenerate = async () => "";
  let review = null;
  if (codeCount > 0) {
    addStep("Model kanıtı açıklıyor", "running", "Çıkarılan gerçek kodlar modele verildi; sadece açıklama isteniyor.", {
      kind: "explain",
    });
    try {
      const { baseUrl } = await o.llama.ensureStarted(settings);
      const modelId = o.llama.getModelId(settings);
      const evidencePrompt = buildEvidencePrompt({ userMessage, plan, methods: decompiled });
      const activityNote = recentActivity
        ? `\n\nÖnceki turda yapılanlar (tekrar etme):\n${wrapUntrustedData(String(recentActivity).slice(0, 1200), "aktivite")}`
        : "";
      const messages = [
        {
          role: "system",
          content:
            "Sen Decompile Studio'nun kanıt açıklayıcısısın. Sana yalnızca uygulamanın gerçekten çıkardığı kod parçaları verilir. Görevin: bu kodu sade Türkçe ile adım adım açıklamak. Kurallar: (1) Sana verilmeyen hiçbir kodu, sınıfı, metodu veya formülü uydurma. (2) Her iddiayı 'Sınıf::Metot' biçiminde bir kod parçasına bağla. (3) Kodun tamamını tekrar yazma; önemli satırlara atıf yap. (4) Önce 'ne buldum', sonra 'mekanizma', en sonda 'engel/sonraki adım' başlıklarıyla kısa ve net yaz. " +
            UNTRUSTED_SOURCE_RULE +
            activityNote +
            replyLanguageRule(),
        },
        { role: "user", content: evidencePrompt },
      ];
      const turns = await o._callModelStream({
        baseUrl,
        modelId,
        settings,
        messages,
        tools: null,
        signal,
        emit,
        maxTokens: 2048,
        temperature: o._modelTemperature(settings, "explainer"),
      });
      text = (turns.content || "").trim();
      if (!text) throw new Error("Model boş açıklama döndürdü.");
      regenerate = o._regenerator({ baseUrl, modelId, settings, messages, answer: text, signal, emit });
      review = { baseUrl, modelId, settings, question: userMessage };
      addStep("Açıklama hazır", "ok", `${text.length.toLocaleString(locale())} karakter`, {
        kind: "explain",
      });
    } catch (err) {
      blockers.push(`Açıklama modeli: ${err?.message || err}`);
      addStep("Açıklama üretilemedi", "warn", err?.message || String(err), { kind: "explain" });
      text = buildFallbackExplanation({ plan, decompiled });
    }
  } else {
    text = buildNoCodeMessage({ plan, blockers, ranked, inspected });
    emit("task_failed", {
      taskId,
      reason: "Gerçek kod artifact'i yok",
      blockers,
      codeCount: 0,
    });
  }

  if (codeCount > 0) {
    const auditCorpus = [
      ...(Array.isArray(evidenceCorpus) ? evidenceCorpus : []),
      ...decompiled.map((fn) => ({
        id: fn.rva || fn.label,
        title: fn.label,
        kind: "code",
        source: "Ghidra",
        content: fn.code || "",
      })),
      ...inspected.map((typeInfo) => ({
        id: typeInfo.full_name || typeInfo.name,
        title: typeInfo.full_name || typeInfo.name,
        kind: "code",
        source: "tip incelemesi",
        content: JSON.stringify(typeInfo).slice(0, 20_000),
      })),
    ];
    text = await o._finalizeAnswer({ text, corpus: auditCorpus, emit, signal, regenerate, review });
  }

  // Kod çıktıysa mekanizmayı model anlattı; kanıt özeti her durumda görünür.
  const evidence = {
    requested: wantsCodeEvidence(userMessage),
    codeCount,
    mode: "task",
    blockers,
    plan: { label: plan.label, terms: plan.searchTerms },
    types: inspected.map((t) => t.full_name),
    methods: decompiled.map((fn) => ({ label: fn.label, rva: fn.rva })),
  };

  finish(codeCount > 0 ? "ok" : "fail", codeCount > 0 ? "" : "Kod çıkarılamadı");
  return { text, evidence, mode: "task" };
}
