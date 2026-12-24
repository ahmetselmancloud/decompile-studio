// Decompile Studio — sabit / alan / enum çıkarımı.
//
// Decompile edilmiş kodda "değeri istemcide açık mı, yoksa sunucudan mı
// geliyor?" ayrımını yapar. Kural basit ve dürüsttür: tip + ad + atama
// yoksa "sunucudan gelir" denir; yalnızca gerçek değer okunur, uydurulmaz.

const SCALAR_TYPES = new Set([
  "int",
  "float",
  "double",
  "string",
  "bool",
  "long",
  "decimal",
  "uint",
  "short",
  "byte",
]);

const NUMBER_LITERAL = /^-?\d+(?:[.,]\d+)?[fdm]?$/i;
const HEX_LITERAL = /^0x[0-9a-fA-F]+$/;
const STRING_LITERAL = /^"(?:[^"\\]|\\.)*"$|^'(?:[^'\\]|\\.)*'$/;
const BOOL_LITERAL = /^(true|false)$/i;

function isLiteral(value) {
  const text = String(value ?? "").trim();
  return NUMBER_LITERAL.test(text) || HEX_LITERAL.test(text) || STRING_LITERAL.test(text) || BOOL_LITERAL.test(text);
}

function stripQuotes(value) {
  const text = String(value ?? "").trim();
  if (
    text.length >= 2 &&
    ((text[0] === '"' && text.at(-1) === '"') || (text[0] === "'" && text.at(-1) === "'"))
  ) {
    return text.slice(1, -1);
  }
  return text;
}

function qualifierBlock(raw) {
  return String(raw ?? "")
    .split(/\s+/)
    .map((token) => token.toLowerCase())
    .filter(Boolean);
}

export function extractConstants(code, { max = 100 } = {}) {
  const source = String(code ?? "");
  const results = [];

  // Tanımcı (declaration) satırları: tip + ad + (opsiyonel) = literal;
  const declRegex = /^[ \t]*((?:public|private|protected|internal|readonly|static|const|volatile|new)\s+)*([A-Za-z_][\w.]*)\s+([A-Za-z_]\w*)\s*(?:=\s*([^;]+))?;[ \t]*$/gm;
  for (const match of source.matchAll(declRegex)) {
    if (results.length >= max) break;
    const qualifiers = qualifierBlock(match[1]);
    const type = match[2];
    const name = match[3];
    const init = match[4] != null ? match[4].trim() : null;

    const isScalar = SCALAR_TYPES.has(type.toLowerCase());
    const isConstLike = qualifiers.includes("const") || qualifiers.includes("readonly");
    if (!isScalar && !isConstLike) continue;
    if (["if", "return", "while", "for", "new", "case"].includes(type.toLowerCase())) continue;

    if (init) {
      if (!isLiteral(init)) {
        results.push({ kind: "field", name, type, value: null, verdict: "istemci başlatma değeri (ifade)" });
        continue;
      }
      results.push({
        kind: isConstLike || NUMBER_LITERAL.test(init) || HEX_LITERAL.test(init) ? "constant" : "field",
        name,
        type,
        value: stripQuotes(init),
        verdict: "istemci sabiti",
      });
      continue;
    }
    results.push({
      kind: "field",
      name,
      type,
      value: null,
      verdict: "sunucudan gelir (istemci kodunda atama yok)",
    });
  }

  // enum üyeleri: enum Status { Open = 0, Closed = 1 }
  for (const match of source.matchAll(/enum\s+(\w+)\s*\{([^}]*)\}/g)) {
    if (results.length >= max) break;
    const enumName = match[1];
    for (const member of String(match[2]).split(",")) {
      const part = member.trim();
      if (!part) continue;
      const [name, rawValue] = part.split("=").map((piece) => piece.trim());
      if (!name) continue;
      results.push({
        kind: "enum",
        name: `${enumName}.${name}`,
        type: "enum",
        value: rawValue || null,
        verdict: "enum üyesi (istemci)",
      });
    }
  }

  return results;
}

export const CLIENT_CONSTANT = "istemci sabiti";
export const SERVER_VALUE = "sunucudan gelir (istemci kodunda atama yok)";
