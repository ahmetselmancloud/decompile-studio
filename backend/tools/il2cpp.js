import fs from "node:fs";
import path from "node:path";
import { truncateText } from "../agent/context.js";
import { decompileTargetedWithGhidra } from "../ghidraTargeted.js";
import { unsupportedTool } from "./unsupported.js";
import { extractZipEntryToFile } from "../zipLite.js";

export function definitions(activeTarget) {
  return getIl2CppToolDefs(activeTarget.kind === "android" && Boolean(activeTarget.il2cppSoPath || activeTarget.il2cppSoEntry));
}

export function getIl2CppToolDefs(forAndroidNative) {
  const tools = [
    {
      type: "function",
      function: {
        name: "search_il2cpp_types",
        description:
          "Unity IL2CPP C# sınıf adlarında arama yapar (oyun derlemeleri en üstte gelir). Tek bir İngilizce kavram gönder: Offer, Trade, Market, Price, Auction, Property. Aynı anda birden fazla kelimeyi boşlukla gönderme.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Tek sınıf/namespace parçası (örn: Offer)" },
            assembly: { type: "string", description: "İsteğe bağlı derleme filtresi (örn: Scripts.dll)" },
            include_sdk: { type: "boolean", default: false },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "inspect_il2cpp_type",
        description:
          "Bir Unity C# sınıfının alanlarını, metotlarını (RVA native adresleriyle), iç içe async state machine (<...>d__*::MoveNext) sınıflarını ve varsa .cs dosya satırını getirir. Bu araç KOD DÖNDÜRMEZ; gerçek kodu görmek için dönen metot/RVA ile decompile_il2cpp_method çağır.",
        parameters: {
          type: "object",
          properties: {
            type_name: { type: "string", description: "Tam sınıf adı (örn: UI.New.Offers.CounterOfferPopup)" },
          },
          required: ["type_name"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_il2cpp_strings",
        description:
          "Unity IL2CPP metadata içindeki sabit metinlerde (API uç noktaları, mesajlar, popup adları, anahtarlar) arama yapar.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Aranacak metin parçası (en az 3 karakter)" },
          },
          required: ["query"],
        },
      },
    },
  ];

  if (forAndroidNative) {
    tools.push({
      type: "function",
      function: {
        name: "decompile_il2cpp_method",
        description:
          "Unity C# metodunun (ve varsa async MoveNext alt metodunun) libil2cpp.so içindeki native ARM64/x64 makine kodunu hedefli Ghidra ile gerçek C pseudocode'a çevirir ve çağrılan alt metot adlarını çözer.",
        parameters: {
          type: "object",
          properties: {
            type_name: { type: "string", description: "Tam C# sınıf adı" },
            method_name: { type: "string", description: "Metot adı (örn: OnSendCounterOffer, Calculate, MoveNext)" },
            rvas: {
              type: "array",
              items: { type: "string" },
              description: "Doğrudan RVA hex listesi (örn: ['0x55ff1d0']). Belirtilirse doğrudan bu adresler çevrilir.",
            },
            include_nested_async: {
              type: "boolean",
              default: true,
              description: "Metot async ise ilişkili <metot>d__*::MoveNext kodunu da otomatik ekle",
            },
          },
        },
      },
    });
  }
  return tools;
}

export const handlers = {
  async search_il2cpp_types({ target, args }) {
    return target.il2cppIndex.searchTypes(args.query || "", {
      assembly: args.assembly || "",
      includeSdk: Boolean(args.include_sdk),
      limit: 60,
    });
  },

  async inspect_il2cpp_type({ target, args, emit, recordArtifact }) {
    const inspected = target.il2cppIndex.inspectType(args.type_name);
    if (inspected.previewCSharp) {
      const artifact = recordArtifact({
        title: `${inspected.full_name} (C# Özeti)`,
        source: `${inspected.assembly} · ${inspected.full_name}`,
        language: "csharp",
        code: inspected.previewCSharp,
        meta: { kind: "type_summary" },
      });
      if (artifact) emit("code_artifact", artifact);
    }
    return {
      full_name: inspected.full_name,
      assembly: inspected.assembly,
      source_files: inspected.source_files,
      fields: inspected.fields.slice(0, 80),
      properties: inspected.properties.slice(0, 40),
      methods: inspected.methods.slice(0, 60),
      nested_async_and_inner: inspected.nested.slice(0, 15),
    };
  },

  async search_il2cpp_strings({ target, args }) {
    return target.il2cppIndex.searchStringLiterals(args.query || "", 60);
  },

  async decompile_il2cpp_method({ o, settings, target, args, emit, signal, recordArtifact }) {
    if (!(target.kind === "android")) throw unsupportedTool("decompile_il2cpp_method");
    if (!target.il2cppSoPath && target.il2cppSoEntry) {
      const abiDir = path.dirname(target.il2cppSoEntry.name).split("/").pop() || "arm64-v8a";
      const extracted = path.join(target.cacheDir, abiDir, "libil2cpp.so");
      await extractZipEntryToFile(target.il2cppSoEntry.apkPath, target.il2cppSoEntry, extracted);
      target.il2cppSoPath = extracted;
      target.il2cppIndex.attachElfFile(extracted);
    }
    if (!target.il2cppSoPath || !fs.existsSync(target.il2cppSoPath)) {
      throw new Error("libil2cpp.so çıkarılamadı (bölünmüş APK eksik olabilir).");
    }

    const rvasToRun = [];
    const titles = [];

    if (Array.isArray(args.rvas) && args.rvas.length > 0) {
      for (const r of args.rvas.slice(0, 5)) {
        rvasToRun.push(String(r));
        const num = Number.parseInt(String(r).replace(/^0x/i, ""), 16);
        titles.push(target.il2cppIndex.resolveAddressLabel(num) || String(r));
      }
    } else if (args.type_name && args.method_name) {
      const inspected = target.il2cppIndex.inspectType(args.type_name);
      const mLower = String(args.method_name).toLowerCase();
      const matched = inspected.methods.filter(
        (m) => m.rva && (m.name.toLowerCase() === mLower || m.name.toLowerCase().includes(mLower)),
      );
      for (const m of matched.slice(0, 3)) {
        rvasToRun.push(m.rva);
        titles.push(`${inspected.full_name}::${m.name}`);
      }
      if (args.include_nested_async !== false) {
        for (const nt of inspected.nested) {
          const nmLower = nt.short_name.toLowerCase();
          if (nmLower.includes(`<${mLower}>`) || nmLower.includes(mLower)) {
            const moveNext = nt.methods.find((m) => m.name === "MoveNext" && m.rva);
            if (moveNext) {
              rvasToRun.push(moveNext.rva);
              titles.push(`${nt.full_name}::MoveNext`);
            }
          }
        }
      }
      if (rvasToRun.length === 0) {
        throw new Error(
          `${args.type_name}.${args.method_name} için native RVA bulunamadı.`,
        );
      }
    } else {
      throw new Error("type_name + method_name veya rvas belirtilmelidir.");
    }

    const decResults = await decompileTargetedWithGhidra({
      settings,
      binaryPath: target.il2cppSoPath,
      rvas: rvasToRun,
      il2cppIndex: target.il2cppIndex,
      indexStore: o.targetSession.binaryIndexStore,
      signal,
      onProgress: (msg) => emit("status", msg),
    });

    const titleByRva = new Map();
    for (let i = 0; i < rvasToRun.length; i++) {
      const key = String(rvasToRun[i] || "").toLowerCase();
      if (key && titles[i] && !titleByRva.has(key)) {
        titleByRva.set(key, titles[i]);
      }
    }

    const formattedFuncs = [];
    const combinedCodeParts = [];
    for (let i = 0; i < decResults.length; i++) {
      const item = decResults[i];
      const label =
        titleByRva.get(String(item.rva || "").toLowerCase()) ||
        target.il2cppIndex.resolveAddressLabel(Number.parseInt(item.rva.slice(2), 16)) ||
        item.rva;
      const header = `// ${label} (RVA ${item.rva})`;
      combinedCodeParts.push(`${header}\n${item.code}`);
      formattedFuncs.push({
        label,
        rva: item.rva,
        cached: item.cached,
        resolved_calls: item.resolvedCalls.slice(0, 25),
        source_hints: item.sourceHints,
        pseudocode: truncateText(item.code, 9_000),
      });
    }

    const fullCode = combinedCodeParts.join("\n\n// ----------------------------------------\n\n");
    const title =
      titles.length === 1
        ? titles[0]
        : `${args.type_name || "IL2CPP"}.${args.method_name || titles[0]}`;
    const artifact = recordArtifact({
      title,
      source: `libil2cpp.so (${rvasToRun.join(", ")})`,
      language: "c",
      code: fullCode,
    });
    if (artifact) emit("code_artifact", artifact);

    return { functions: formattedFuncs };
  },
};
