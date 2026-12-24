import { truncateText } from "../agent/context.js";
import { decompileTypeWithIlspy } from "../dotnetInspector.js";
import { unwrapReaData } from "../targetResolver.js";
import { HYBRID_SEARCH_DEF, handlers as native } from "./native.js";

export function definitions(activeTarget) {
  // Çağrı indeksi arka planda kurulur; hazır olana dek araçlar listede görünmez.
  const indexed = activeTarget.indexModuleId
    ? [
        HYBRID_SEARCH_DEF,
        {
          type: "function",
          function: {
            name: "get_xrefs",
            description: "Bir .NET metodunu kimlerin çağırdığını, neyi çağırdığını ve P/Invoke ile hangi native DLL'e gittiğini listeler.",
            parameters: { type: "object", properties: { address: { type: "string", description: "0x06... metot belirteci veya Tip::Metot adı" } }, required: ["address"] },
          },
        },
      ]
    : [];
  return [
    ...indexed,
    {
      type: "function",
      function: {
        name: "decompile_type",
        description: "Seçilen .NET sınıfının C# kaynağını ilspycmd ile çıkarır; kurulu değilse bunu açıkça bildirir.",
        parameters: { type: "object", properties: { type_name: { type: "string", description: "Tam sınıf adı" } }, required: ["type_name"] },
      },
    },
    {
      type: "function",
      function: {
        name: "search_types",
        description: ".NET / Unity içindeki sınıf (type) adlarında arama yapar.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Sınıf veya namespace parçası" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "inspect_types",
        description: "Seçilen .NET / Unity sınıflarının tüm metodlarını, alanlarını, çağrı kenarlarını ve kullandığı metinleri getirir.",
        parameters: {
          type: "object",
          properties: {
            type_names: {
              type: "array",
              items: { type: "string" },
              description: "Tam sınıf adları listesi (en fazla 5 sınıf önerilir)",
            },
          },
          required: ["type_names"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_user_strings",
        description: "Derleme içindeki metin sabitlerinde (#US string literals) arama yapar.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
          },
          required: ["query"],
        },
      },
    },
  ];
}

export function formatManagedMembersPreview(data) {
  const types = data.types || [];
  const methods = data.methods || [];
  const fields = data.fields || [];
  if (types.length === 0 && methods.length === 0) return "";

  const fieldType = (f) =>
    f.signature?.field_type || f.field_type || f.type || "var";
  const methodReturn = (m) => m.signature?.return_type || m.return_type || "void";
  const methodParams = (m) =>
    Array.isArray(m.signature?.parameter_types) ? m.signature.parameter_types.join(", ") : "";

  const lines = [];
  for (const t of types) {
    lines.push(`// Tip: ${t.full_name || t.name}`);
    lines.push(`class ${t.name || t.full_name} {`);
    for (const f of fields.filter((x) => x.declaring_type === t.full_name || !x.declaring_type)) {
      lines.push(`    ${fieldType(f)} ${f.name};`);
    }
    for (const m of methods.filter((x) => x.declaring_type === t.full_name || !x.declaring_type)) {
      lines.push(`    ${methodReturn(m)} ${m.name}(${methodParams(m)});`);
    }
    lines.push("}");
    lines.push("");
  }
  if (lines.length === 0 && methods.length > 0) {
    lines.push("// Seçili tiplerin metotları");
    for (const m of methods.slice(0, 500)) {
      lines.push(`${methodReturn(m)} ${m.declaring_type || ""}.${m.name}(${methodParams(m)});`);
    }
  }
  return lines.join("\n");
}

export const handlers = {
  hybrid_search: native.hybrid_search,
  get_xrefs: native.get_xrefs,

  async decompile_type({ target, args, emit, signal, recordArtifact }) {
    const typeName = String(args.type_name || "").trim();
    const res = await decompileTypeWithIlspy({ filePath: target.path, typeName, signal });
    if (!res.ok) return { type_name: typeName, code: "", limitations: [res.limitation], note: "C# kaynağı yok; metotlar ve çağrılar için inspect_types ve get_xrefs kullan." };
    const artifact = recordArtifact({ title: typeName, source: target.displayName, language: "csharp", code: res.code });
    if (artifact) emit("code_artifact", artifact);
    return { type_name: typeName, code: truncateText(res.code, 12_000) };
  },

  async search_types({ o, settings, target, args }) {
    const list = await o._pagedManagedTypes(settings, target);
    const q = String(args.query || "").toLowerCase();
    const matches = list.filter((t) => {
      const name = typeof t === "string" ? t : t.full_name || t.name || "";
      return name.toLowerCase().includes(q);
    });
    return { total_loaded: list.length, match_count: matches.length, matches: matches.slice(0, 60) };
  },

  async inspect_types({ o, settings, target, args, emit, recordArtifact }) {
    const names = Array.isArray(args.type_names) ? args.type_names.slice(0, 5) : [];
    const res = await o.rea.callTool(settings, "inspect_managed_members", {
      path: target.path,
      type_names: names,
    });
    const data = unwrapReaData(res) || {};
    const pseudoCSharp = formatManagedMembersPreview(data);
    if (pseudoCSharp) {
      const artifact = recordArtifact({
        title: names.join(", "),
        source: target.displayName,
        language: "csharp",
        code: pseudoCSharp,
      });
      if (artifact) emit("code_artifact", artifact);
    }
    return data;
  },

  async search_user_strings({ o, settings, target, args }) {
    if (!target.membersEvidenceId) throw new Error("Managed metadata referansı yok.");
    const list = await o._pagedManagedStrings(settings, target);
    const q = String(args.query || "").toLowerCase();
    const matches = list.filter((s) => JSON.stringify(s).toLowerCase().includes(q));
    return { match_count: matches.length, matches: matches.slice(0, 60) };
  },
};
