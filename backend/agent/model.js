import { runCliCompletion } from "../cliBridge.js";
import { buildExternalHeaders, describeFetchFailure, fetchWithLocalHttpFallback, isLocalBaseUrl, shouldSendThinkingParam } from "../llamaManager.js";
import { isStrataSettings } from "../modelIdentity.js";
import { resolveModelProfiles } from "../modelProfiles.js";
import { adoptTextToolCalls } from "../textToolCalls.js";

export function modelTemperature(o, settings, role) {
  try {
    const profiles = resolveModelProfiles(settings);
    return role === "explainer" ? profiles.explainer.temperature : profiles.extractor.temperature;
  } catch {
    return null;
  }
}

export async function callModelStream(o, { baseUrl, modelId, settings, messages, tools, signal, emit, maxTokens = null, temperature = null, forceTool = false, task = "chat" }) {
  o.guardCloud({ settings, baseUrl, modelId, messages, task });
  if (settings?.engineMode === "cli") {
    return await runCliCompletion({
      settings,
      messages: o._compactMessagesForPrompt(messages),
      tools,
      signal,
      onToken: (chunk) => emit("token", chunk),
    });
  }
  const strata = isStrataSettings(settings);
  const body = {
    model: modelId,
    messages: o._compactMessagesForPrompt(messages),
    stream: true,
    temperature:
      temperature ??
      (settings?.engineMode === "embedded" ? 0.15 : settings.enableThinking ? 0.75 : 0.35),
    top_p: 0.9,
    presence_penalty: 0.2,
    max_tokens:
      maxTokens ||
      Math.max(1536, Math.min(4096, Math.floor(Number(settings.contextSize || 24576) * 0.22))),
  };
  if (!strata && (settings.engineMode !== "external" || isLocalBaseUrl(baseUrl))) {
    body.repeat_penalty = 1.12;
  }
  if (strata) {
    // Strata kendi çıkarım motorunu kullanır; düşünme isteği bu alanla
    // iletilir. "none" düşünmeyi kapatır, "medium" dengeli bir bütçe verir.
    body.reasoning_effort = settings.enableThinking ? "medium" : "none";
  }
  if (shouldSendThinkingParam(settings, baseUrl)) {
    body.chat_template_kwargs = {
      enable_thinking: Boolean(settings.enableThinking),
    };
  }
  if (tools && tools.length > 0) {
    body.tools = tools;
    // Yalnızca gömülü llama-server: "required" desteği dış sunucularda garanti değil.
    body.tool_choice = forceTool && settings?.engineMode === "embedded" ? "required" : "auto";
  }

  const send = async () => {
    try {
      return await fetchWithLocalHttpFallback(
        `${baseUrl}/chat/completions`,
        {
          method: "POST",
          headers: buildExternalHeaders(settings, { "Content-Type": "application/json" }),
          body: JSON.stringify(body),
          signal,
        },
        (from, to) => {
          emit("status", `HTTPS yerine düz HTTP denendi: ${to}`);
        },
      );
    } catch (err) {
      if (signal?.aborted) throw new Error("İşlem kullanıcı tarafından durduruldu.");
      throw new Error(`Model sunucusuna bağlanılamadı (${baseUrl}): ${describeFetchFailure(err)}`);
    }
  };
  let res = await send();
  let errBody = res.ok ? "" : await res.text();
  // Yeni bulut modelleri örnekleme ayarlarını veya max_tokens adını reddedebilir; yalnızca itiraz ettiği alanlarla bir kez daha denenir.
  if (res.status === 400 && settings?.engineMode === "external" && /temperature|top_p|presence_penalty|max_tokens/.test(errBody)) {
    delete body.temperature;
    delete body.top_p;
    delete body.presence_penalty;
    if (/max_completion_tokens/.test(errBody)) {
      body.max_completion_tokens = body.max_tokens;
      delete body.max_tokens;
    }
    res = await send();
    errBody = res.ok ? "" : await res.text();
  }

  if (!res.ok) {
    throw new Error(`Model API hatası (${res.status}): ${errBody.slice(0, 400)}`);
  }

  const turn = await readSseChatCompletion(res.body, signal, (ev) => {
    if (ev.type === "thinking") emit("thinking", ev.text);
    if (ev.type === "token") emit("token", ev.text);
  }, (content) => adoptTextToolCalls({ content }, tools).adopted || (settings?.engineMode === "embedded" && loopStart(content) !== -1));
  const loop = settings?.engineMode === "embedded" ? loopStart(turn.content) : -1;
  if (loop !== -1) turn.content = turn.content.slice(0, loop).trimEnd();
  return adoptTextToolCalls(turn, tools);
}

/** Üretim aynı 80 karakteri dördüncü kez yazıyorsa döngüdür: ilk yazılışın bittiği yer, yoksa -1. */
export function loopStart(content) {
  const text = String(content || "");
  const tail = text.slice(-80);
  if (tail.length < 80) return -1;
  const first = text.indexOf(tail);
  let seen = 0;
  for (let i = first; i !== -1 && seen < 4; i = text.indexOf(tail, i + 1)) seen++;
  return seen < 4 ? -1 : first + tail.length;
}

/** `shouldStop(content)` doğru dönerse üretim kesilir: çağrıdan sonra yazılanlar uydurma sonuçtur. */
async function readSseChatCompletion(stream, signal, onDelta, shouldStop = () => false) {
  const reader = stream.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let content = "";
  const toolCallMap = new Map();
  let insideThinkTag = false;
  let checked = 0;

  while (true) {
    // Tam metin her belirteçte değil, çağrı kapanınca veya 200 karakterde bir denetlenir.
    if (content.length > checked && (content.indexOf("}", checked) !== -1 || content.length - checked >= 200)) {
      checked = content.length;
      if (shouldStop(content)) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
    if (signal?.aborted) {
      try {
        await reader.cancel();
      } catch {
        // ignore
      }
      throw new Error("İşlem kullanıcı tarafından durduruldu.");
    }
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nlIndex;
    while ((nlIndex = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nlIndex).trim();
      buffer = buffer.slice(nlIndex + 1);
      if (!line || !line.startsWith("data:")) continue;
      const dataStr = line.slice(5).trim();
      if (dataStr === "[DONE]") continue;

      let json;
      try {
        json = JSON.parse(dataStr);
      } catch {
        continue;
      }

      const choice = json?.choices?.[0];
      const delta = choice?.delta || {};

      if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0) {
        onDelta({ type: "thinking", text: delta.reasoning_content });
      }

      if (typeof delta.content === "string" && delta.content.length > 0) {
        let piece = delta.content;
        if (piece.includes("<think>")) {
          insideThinkTag = true;
          piece = piece.replace("<think>", "");
        }
        if (insideThinkTag) {
          const endIdx = piece.indexOf("</think>");
          if (endIdx >= 0) {
            const thinkPart = piece.slice(0, endIdx);
            const restPart = piece.slice(endIdx + 8);
            if (thinkPart) onDelta({ type: "thinking", text: thinkPart });
            insideThinkTag = false;
            if (restPart) {
              content += restPart;
              onDelta({ type: "token", text: restPart });
            }
          } else if (piece) {
            onDelta({ type: "thinking", text: piece });
          }
        } else {
          content += piece;
          onDelta({ type: "token", text: piece });
        }
      }

      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = toolCallMap.get(idx) || {
            id: tc.id || `call_${idx}_${Date.now()}`,
            type: "function",
            function: { name: "", arguments: "" },
          };
          if (tc.id) existing.id = tc.id;
          if (tc.function?.name) existing.function.name += tc.function.name;
          if (tc.function?.arguments) existing.function.arguments += tc.function.arguments;
          toolCallMap.set(idx, existing);
        }
      }
    }
  }

  const toolCalls = [...toolCallMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, val]) => val)
    .filter((tc) => tc.function.name);

  return { content, toolCalls };
}
