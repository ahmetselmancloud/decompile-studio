import fs from "node:fs";
import { getIl2CppToolDefs } from "./il2cpp.js";
import { truncateText } from "../agent/context.js";
import { formatPaginatedToolResult } from "../contextGuard.js";
import { cardsFor, cardText } from "../functionCards.js";
import { decompileTargetedWithGhidra } from "../ghidraTargeted.js";
import { hybridRetrieve } from "../hybridRetrieval.js";
import { searchBinaryStrings } from "../peInspector.js";
import { disassembleFunction, isReaCoreAvailable } from "../reaCoreBridge.js";
import { disassembleWithRizin, resolveRizinBinary } from "../rizinFast.js";
import { unwrapReaData } from "../targetResolver.js";
import { unsupportedTool } from "./unsupported.js";

export const PROPOSE_NAME_DEF = {
  type: "function",
  function: {
    name: "propose_name",
    description: "Bir fonksiyon için ad önerir. Öneri kullanıcı onaylayana kadar yalnızca öneridir; kanıt olarak kullanma ve cevapta gerçek ad gibi yazma.",
    parameters: {
      type: "object",
      properties: {
        address: { type: "string", description: "Fonksiyonun 0x adresi" },
        name: { type: "string", description: "Önerilen ad (harf, rakam, alt çizgi)" },
      },
      required: ["address", "name"],
    },
  },
};

export const HYBRID_SEARCH_DEF = {
  type: "function",
  function: {
    name: "hybrid_search",
    description:
      "Büyük binary indeksinde RRF + IDF string XREF + hub cezalı 2-hop çağrı grafiğiyle en alakalı fonksiyon adaylarını bulur.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Özellik, kavram, hata mesajı veya sembol sorgusu" },
        limit: { type: "integer", default: 20 },
      },
      required: ["query"],
    },
  },
};

export function definitions(activeTarget) {
  const nativeTools = [];
  if (activeTarget.il2cppIndex?.ok) {
    nativeTools.push(...getIl2CppToolDefs(false));
  }
  if (activeTarget.indexModuleId) {
    nativeTools.push(HYBRID_SEARCH_DEF, PROPOSE_NAME_DEF);
  }
  nativeTools.push(
    {
      type: "function",
      function: {
        name: "search_functions",
        description: "Binary içindeki fonksiyon/prosedür isimlerinde arama yapar.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Fonksiyon adı parçası" },
          },
          required: ["pattern"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_strings",
        description: "Binary içindeki metin (string) sabitlerinde arama yapar.",
        parameters: {
          type: "object",
          properties: {
            pattern: { type: "string", description: "Aranacak metin" },
          },
          required: ["pattern"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "trace_feature",
        description: "Bir anahtar kelimeyi stringler, fonksiyonlar ve xref referansları üzerinden izler.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "decompile_function",
        description: "Bir fonksiyonun Ghidra C pseudocode kodunu, çağırdıklarını ve referanslarını getirir.",
        parameters: {
          type: "object",
          properties: {
            procedure: { type: "string", description: "Fonksiyon adı veya 0x... adresi" },
          },
          required: ["procedure"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "get_xrefs",
        description: "Bir adrese (ör. string adresi veya fonksiyon adresi) yapılan referansları listeler.",
        parameters: {
          type: "object",
          properties: {
            address: { type: "string", description: "0x... adresi" },
          },
          required: ["address"],
        },
      },
    },
  );
  return nativeTools;
}

function readAsciiAt(filePath, offset) {
  const fd = fs.openSync(filePath, "r");
  try {
    const buf = Buffer.alloc(256);
    return buf.toString("latin1", 0, fs.readSync(fd, buf, 0, 256, offset)).split("\0")[0];
  } finally {
    fs.closeSync(fd);
  }
}

/** Canlı Ghidra oturumu yoksa araçlar yerel indeks ve PE/Rizin verisiyle çalışır. */
const isLocalNative = (target) =>
  target.reaBinaryOpen === false || (!target.openInfo && (target.peInfo || target.rizinReady));

/** P/Invoke ve JNI gibi başka modüle giden veya oradan gelen kenarlar; yoksa alan hiç eklenmez. */
export function crossModule(store, moduleId, addr) {
  const end = (module, a) => ({ module: store.getModuleById(module)?.displayName, address: `0x${a.toString(16)}`, name: store.getFunction(module, a)?.name || "" });
  const links = ["from", "to"].flatMap((direction) =>
    store.listXEdges(moduleId, { addr, direction, limit: 50 }).map((e) => ({
      direction, kind: e.kind, confidence: e.confidence, evidence: e.evidence,
      ...(direction === "from" ? end(e.dstModule, e.dstAddr) : end(e.srcModule, e.srcAddr)),
    })),
  );
  return links.length ? { cross_module: links } : {};
}

export const handlers = {
  async propose_name({ o, target, args }) {
    const store = o.targetSession.binaryIndexStore;
    if (!store?.annotations || !target.indexModuleId) throw unsupportedTool("propose_name");
    const rva = store.resolveRva(target.indexModuleId, args.address);
    const fn = rva != null && store.getFunction(target.indexModuleId, rva);
    if (!fn) throw new Error(`${args.address} adresinde fonksiyon yok; ad önerilemedi.`);
    const row = store.annotations.set({
      fingerprint: store.getModuleById(target.indexModuleId).quickFingerprint, rva, bodyHash: store.bodyAnchor(target.indexModuleId, rva), kind: "name", value: String(args.name ?? ""), author: "agent",
    });
    o.onAnnotation?.();
    return { address: `0x${rva.toString(16)}`, proposed_name: row.value, status: row.status, note: "Kullanıcı onaylayana kadar yalnızca öneridir." };
  },

  async hybrid_search({ o, target, args }) {
    if (!(target.indexModuleId && o.targetSession?.binaryIndexStore)) throw unsupportedTool("hybrid_search");
    const res = await hybridRetrieve({
      indexStore: o.targetSession.binaryIndexStore,
      moduleId: target.indexModuleId,
      query: args.query || "",
      limit: Math.min(40, Math.max(5, Number(args.limit) || 20)),
    });
    // İlk adayların kartı, modelin hangisini açacağını koda bakmadan seçmesini sağlar.
    const store = o.targetSession.binaryIndexStore;
    const cards = cardsFor(store, target.indexModuleId, res.candidates.slice(0, 8).map((c) => c.rva));
    return formatPaginatedToolResult({
      toolName: "hybrid_search",
      items: res.candidates.map((c) => (cards.has(c.rva) ? { ...c, card: cardText(cards.get(c.rva)) } : c)),
      total: res.totalCandidates,
      offset: 0,
      limit: Math.min(40, Math.max(5, Number(args.limit) || 20)),
      coverage: res.coverage,
      limitations: res.limitations,
    });
  },

  async search_functions({ o, settings, target, args }) {
    const useLocalNative = isLocalNative(target);
    if (useLocalNative) {
      if (target.indexModuleId && o.targetSession?.binaryIndexStore) {
        const paged = o.targetSession.binaryIndexStore.queryExplorerItems({
          moduleId: target.indexModuleId,
          query: String(args.pattern || ""),
          offset: Math.max(0, Number(args.offset) || 0),
          limit: 40,
        });
        return formatPaginatedToolResult({
          toolName: "search_functions",
          items: paged.items,
          total: paged.total,
          offset: paged.offset,
          limit: paged.limit,
          coverage: paged.coverage,
          limitations: paged.limitations,
        });
      }
      const needle = String(args.pattern || "").toLowerCase();
      const pool = target.procedures?.length
        ? target.procedures
        : target.peInfo?.explorerProcedures || [];
      let matches = pool
        .filter((p) => {
          const label = typeof p === "string" ? p : p?.name || p?.value || "";
          return !needle || label.toLowerCase().includes(needle);
        })
        .slice(0, 60);
      let note = "";
      if (matches.length === 0 && pool.length > 0) {
        // Stripped C++ ikililerinde fonksiyon adları fcn.0x... şeklindedir;
        // isim eşleşmezse en büyük iç fonksiyonları adresleriyle ver.
        matches = pool
          .filter((p) => typeof p === "object" && !p.external)
          .sort((a, b) => (b.size || 0) - (a.size || 0))
          .slice(0, 30);
        note =
          "Bu binary stripped (sembol adları silinmiş); isim eşleşmediği için en büyük iç fonksiyonlar adresleriyle (0x...) döndürüldü. decompile_function(address) ile doğrudan inceleyebilirsin.";
      }
      return {
        source: target.rizinReady ? "rizin-fast" : "pe-fast",
        ...(note ? { note, fallback: true } : {}),
        matches,
        total: matches.length,
      };
    }
    const res = await o.rea.callTool(settings, "search_procedures", {
      pattern: args.pattern,
      case_sensitive: false,
      mode: "literal",
    });
    const d = unwrapReaData(res);
    if (Array.isArray(d)) return { matches: d.slice(0, 60), total: d.length };
    if (Array.isArray(d?.procedures)) {
      return { matches: d.procedures.slice(0, 60), total: d.procedures.length };
    }
    return d;
  },

  async search_strings({ o, settings, target, args }) {
    const useLocalNative = isLocalNative(target);
    if (useLocalNative && target.path) {
      const res = await searchBinaryStrings(target.path, args.pattern || "", {
        limit: 60,
        peInfo: target.peInfo,
        procedures: target.procedures || [],
      });
      return {
        source: "pe-binary-scan",
        pattern: args.pattern || "",
        matches: res.matches || [],
        total: res.total || 0,
      };
    }
    const res = await o.rea.callTool(settings, "search_strings", {
      pattern: args.pattern,
      case_sensitive: false,
      mode: "literal",
    });
    const d = unwrapReaData(res);
    if (Array.isArray(d)) return { matches: d.slice(0, 60), total: d.length };
    if (Array.isArray(d?.strings)) {
      return { matches: d.strings.slice(0, 60), total: d.strings.length };
    }
    return d;
  },

  async trace_feature({ o, settings, target, args }) {
    const useLocalNative = isLocalNative(target);
    if (useLocalNative) {
      const needle = String(args.query || "").toLowerCase();
      const pool = target.procedures?.length
        ? target.procedures
        : target.peInfo?.explorerProcedures || [];
      const procMatches = pool
        .filter((p) => {
          const label = typeof p === "string" ? p : p?.name || p?.value || "";
          return !needle || label.toLowerCase().includes(needle);
        })
        .slice(0, 30);
      const scanned = target.path
        ? await searchBinaryStrings(target.path, args.query || "", {
            limit: 40,
            peInfo: target.peInfo,
            procedures: target.procedures || [],
          })
        : { matches: [] };
      const topInternalFns = pool
        .filter((p) => typeof p === "object" && !p.external)
        .sort((a, b) => (b.size || 0) - (a.size || 0))
        .slice(0, 15);
      return {
        source: target.rizinReady ? "rizin-pe-local" : "pe-local",
        query: args.query,
        matching_functions: procMatches,
        top_internal_functions: topInternalFns,
        matching_strings: scanned.matches || [],
        imported_dlls: target.peInfo?.importedDlls || [],
        sections: target.peInfo?.sections || [],
      };
    }
    const res = await o.rea.callTool(settings, "trace_feature", {
      query: args.query,
      case_sensitive: false,
    });
    return unwrapReaData(res);
  },

  async decompile_function({ o, settings, target, args, emit, signal, recordArtifact }) {
    const useLocalNative = isLocalNative(target);
    let pseudo = "";
    let dossier = null;
    if (!useLocalNative) {
      try {
        const res = await o.rea.callTool(settings, "procedure_pseudo_code", {
          procedure: args.procedure,
        });
        const d = unwrapReaData(res) || {};
        pseudo = typeof d === "string" ? d : d.pseudo_code || d.pseudocode || d.code || "";
      } catch {
        pseudo = "";
      }

      try {
        const fnRes = await o.rea.callTool(settings, "analyze_function", {
          procedure: args.procedure,
        });
        dossier = unwrapReaData(fnRes);
      } catch {
        dossier = null;
      }
    }

    let codeText = pseudo || dossier?.pseudocode || dossier?.pseudo_code || "";
    let codeLang = "c";

    // İndeks adresleri RVA'dır; Rizin sanal adres beklediğinden bu adresler önce yerel çekirdekte çözülür.
    const store = o.targetSession.binaryIndexStore;
    let fnRva = target.indexModuleId && useLocalNative ? store?.resolveRva(target.indexModuleId, args.procedure) : null;
    const section = fnRva && target.peInfo?.sections?.find((s) => fnRva >= s.virtualAddress && fnRva < s.virtualAddress + s.virtualSize);
    if (!codeText && section && !section.executable) {
      // Dışa aktarılan ad metin aramasında da çıkar; model o metnin adresini verirse adı taşıyan fonksiyon açılır.
      const name = readAsciiAt(target.path, section.rawPointer + fnRva - section.virtualAddress);
      fnRva = name && store.resolveRva(target.indexModuleId, name);
      if (fnRva && store.hasFunctionRva(target.indexModuleId, fnRva)) args = { ...args, procedure: name };
      else throw new Error(`${args.procedure} kod değil, veri adresi (${section.name}). Fonksiyonu adıyla aç veya bu veriyi kullanan kodu get_xrefs ile bul.`);
    }
    if (!codeText && fnRva && isReaCoreAvailable()) {
      const dis = await disassembleFunction(target.path, fnRva, { signal });
      if (dis.ok) {
        codeText = dis.instructions.map((i) => `${i.rva}  ${i.mnemonic} ${i.operands}`.trimEnd()).join("\n");
        codeLang = "x86asm";
      }
    }

    // Ghidra tam oturumu kapalıysa (Rizin/PE hızlı mod) adres üzerinden Hedefli Ghidra (-noanalysis) veya Rizin disassembly dene.
    if (!codeText && target.path) {
      const addrMatch = /0x[0-9a-fA-F]{4,16}/.exec(String(args.procedure || ""));
      const matchedProc = !addrMatch
        ? (target.procedures || []).find(
            (p) =>
              typeof p === "object" &&
              (p.name === args.procedure || p.address === args.procedure),
          )
        : null;
      const targetAddr = addrMatch ? addrMatch[0] : matchedProc?.address;

      if (targetAddr && /^0x[0-9a-fA-F]+$/i.test(targetAddr)) {
        if (resolveRizinBinary(settings?.rizinPath || "")) {
          try {
            const dis = await disassembleWithRizin({
              binaryPath: target.path,
              rizinPath: settings?.rizinPath || "",
              address: targetAddr,
            });
            if (dis?.ok && dis.assembly) {
              codeText = dis.assembly;
              codeLang = "x86asm";
            }
          } catch {
            // fallback below
          }
        }
      }
    }

    if (!dossier && fnRva) {
      const calls = store.listEdges(target.indexModuleId, fnRva, { direction: "from", limit: 60 });
      dossier = {
        callees: calls
          .filter((e) => e.kind !== "string_xref")
          .map((e) => ({ name: e.name || e.kind, address: `0x${e.dstRva.toString(16)}` })),
      };
    }

    // Yerel çözümleyici yalnızca x86/x64 PE okur; ELF ve ARM kodu Ghidra ile açılır.
    if (!codeText && fnRva && target.overview?.elf && settings?.ghidraInstallDir) {
      const [item] = await decompileTargetedWithGhidra({ settings, binaryPath: target.path, rvas: [fnRva], indexStore: store, signal, onProgress: (msg) => emit("status", msg) });
      if (item?.code && !item.limitations?.length) codeText = item.code;
    }

    if (!codeText) {
      throw new Error(
        `'${args.procedure}' sembolünün kodu üretilemedi. Fonksiyon harici bir DLL kütüphanesine (import) ait olabilir veya gövdesi bulunmuyor.`
      );
    }

    const artifact = recordArtifact({
      title: String(args.procedure),
      source: target.displayName,
      language: codeLang,
      code: codeText,
      ...(fnRva && { meta: { rvas: [`0x${fnRva.toString(16)}`] } }),
    });
    if (artifact) emit("code_artifact", artifact);

    return {
      procedure: args.procedure,
      pseudocode: truncateText(codeText, 12_000),
      calls: (dossier?.callees || []).slice(0, 30).map((c) => (c?.name ? `${c.name} (${c.address})` : c?.address || String(c))),
      referenced_strings: (dossier?.referenced_strings || []).slice(0, 30).map((s) => (typeof s === "string" ? s : s?.value ?? s)),
    };
  },

  async get_xrefs({ o, settings, target, args }) {
    const useLocalNative = isLocalNative(target);
    if (useLocalNative) {
      const store = o.targetSession.binaryIndexStore;
      const rva = target.indexModuleId ? store?.resolveRva(target.indexModuleId, args.address) : null;
      if (rva != null) {
        const row = (e, end) => ({
          [end === "src" ? "from_address" : "to_address"]: `0x${e[`${end}Rva`].toString(16)}`,
          function_name: e.name || "",
          kind: e.kind,
          confidence: e.confidence,
          call_site: `0x${e.siteRva.toString(16)}`,
        });
        const coverage = store.getModuleCoverage(target.indexModuleId);
        return {
          source: "rea-core-index",
          address: `0x${rva.toString(16)}`,
          containing_function: store.findContainingFunctionRva(target.indexModuleId, rva),
          references: store.listEdges(target.indexModuleId, rva, { limit: 100 }).map((e) => row(e, "src")),
          outgoing: store.listEdges(target.indexModuleId, rva, { direction: "from", limit: 60 }).map((e) => row(e, "dst")),
          ...crossModule(store, target.indexModuleId, rva),
          coverage: coverage.summaryText,
          limitations: coverage.limitations,
        };
      }
      return {
        source: target.rizinReady ? "rizin-local" : "pe-local",
        address: args.address,
        references: [],
        note: "Hızlı yerel PE/Rizin modunda çapraz referans grafiği sınırlıdır; tam xref için Ghidra oturumu gerekir.",
      };
    }
    const res = await o.rea.callTool(settings, "xrefs", { address: args.address });
    return unwrapReaData(res);
  },
};
