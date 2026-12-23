// Bazı yerel modeller (ör. Qwen2.5-Coder) araç çağrısını tool_calls yerine metin içinde JSON
// olarak yazar. Tanınan çağrılar gerçek çağrıya çevrilir; izin denetimi çağıranda değişmeden işler.
const MAX_CALLS = 4;

function objectEnd(text, start) {
  let depth = 0;
  let inString = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\\") i++;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return i + 1;
  }
  return -1;
}

/** Model tek zorunlu alanı başka adla yazdıysa ("pattern" yerine "query") şemadaki ada taşır. */
function fitArguments(args, schema = {}) {
  const known = schema.properties || {};
  const missing = (schema.required || []).filter((key) => !(key in args));
  const unknown = Object.keys(args).filter((key) => !(key in known));
  if (missing.length !== 1 || unknown.length !== 1) return args;
  const { [unknown[0]]: value, ...rest } = args;
  return { ...rest, [missing[0]]: value };
}

/** `{ content, toolCalls }` içindeki JSON çağrıları toolCalls'a taşır; bulunursa `adopted: true`. */
export function adoptTextToolCalls(turn, tools) {
  const text = String(turn?.content || "");
  if (turn?.toolCalls?.length || !tools?.length || !text.includes('"name"')) return turn;
  const schemas = new Map(tools.map((tool) => [tool.function.name, tool.function.parameters]));
  const toolCalls = [];
  let content = "";
  let kept = 0;
  for (let i = text.indexOf("{"); i !== -1 && toolCalls.length < MAX_CALLS; i = text.indexOf("{", i)) {
    const end = objectEnd(text, i);
    if (end === -1) break;
    let call = null;
    try {
      call = JSON.parse(text.slice(i, end));
    } catch {
      // JSON değil; sonraki açılış denenir.
    }
    let args = call?.arguments ?? call?.parameters;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = null;
      }
    }
    if (!schemas.has(call?.name) || !args || typeof args !== "object" || Array.isArray(args)) {
      i += 1;
      continue;
    }
    // "<fonksiyon-adresi>" gibi yer tutucular önceki sonucu bekler; çalıştırılırsa yanıltıcı hata verir.
    if (!Object.values(args).some((value) => /^<[^<>]+>$/.test(value))) {
      toolCalls.push({
        id: `text_tc_${Date.now()}_${toolCalls.length}`,
        type: "function",
        function: { name: call.name, arguments: JSON.stringify(fitArguments(args, schemas.get(call.name))) },
      });
    }
    content += text.slice(kept, i);
    kept = i = end;
  }
  if (!toolCalls.length) return turn;
  content = (content + text.slice(kept))
    .replace(/```[\w-]*\s*(?:```|$)/g, "")
    .replace(/<tool_call>\s*<\/tool_call>/g, "")
    .trim();
  return { ...turn, content, toolCalls, adopted: true };
}

/** Araçsız turda yazılan çağrı çalıştırılmaz; metinden ayıklanır. */
export function stripTextToolCalls(content, tools) {
  return adoptTextToolCalls({ content }, tools).content || "";
}
