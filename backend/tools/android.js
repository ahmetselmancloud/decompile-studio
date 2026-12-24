import { getIl2CppToolDefs } from "./il2cpp.js";
import { formatManagedMembersPreview } from "./managed.js";
import fs from "node:fs";
import path from "node:path";
import { truncateText, ANDROID_SDK_PREFIX_RE } from "../agent/context.js";
import { detectLanguageFromPath } from "../codeExtractor.js";
import { decompileTargetedWithGhidra } from "../ghidraTargeted.js";
import { unwrapReaData } from "../targetResolver.js";
import { unsupportedTool } from "./unsupported.js";
import { extractZipEntryToFile, readZipEntryBuffer } from "../zipLite.js";

/** apktool çözümü: manifest metni ve strings.xml girdileri; hedef başına bir kez yapılır. */
async function decodedResources(o, settings, target) {
  if (!target.decodedResources) {
    const res = await o.rea.callTool(settings, "decode_android_resources", { path: target.path, include_strings: true }, 120_000);
    const d = unwrapReaData(res) || {};
    // Dizinin de `entries` adlı bir yöntemi vardır; yalnızca gerçek diziler kabul edilir.
    const strings = [d.strings, d.strings?.entries, d.default_strings?.entries, d.string_resources].find(Array.isArray) || [];
    target.decodedResources = { manifest: typeof d.manifest === "string" ? d.manifest : "", strings, coverage: d.coverage || null };
  }
  return target.decodedResources;
}

export function definitions(activeTarget) {
  const tools = [];

  if (activeTarget.il2cppIndex?.ok) {
    tools.push(...getIl2CppToolDefs(Boolean(activeTarget.il2cppSoPath || activeTarget.il2cppSoEntry)));
  }

  if (activeTarget.jni) {
    tools.push({
      type: "function",
      function: {
        name: "search_jni_links",
        description: "Java native metotlarının hangi .so dosyasındaki hangi adrese bağlandığını arar; karşılığı statik bulunamayanları ayrıca listeler.",
        parameters: { type: "object", properties: { query: { type: "string", description: "Sınıf, metot veya kütüphane adı parçası" } }, required: ["query"] },
      },
    });
  }

  if (activeTarget.monoTarget) {
    tools.push(
      {
        type: "function",
        function: {
          name: "search_mono_types",
          description: "APK içindeki Unity Mono C# sınıflarında arama yapar.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "inspect_mono_types",
          description: "Seçilen Unity Mono C# sınıflarının metot ve alanlarını çıkarır.",
          parameters: {
            type: "object",
            properties: {
              type_names: { type: "array", items: { type: "string" } },
            },
            required: ["type_names"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "search_mono_strings",
          description: "Unity Mono DLL metin sabitlerinde arama yapar.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      },
    );
  }

  if (activeTarget.flutterInfo?.parentEvidenceId) {
    tools.push(
      {
        type: "function",
        function: {
          name: "search_flutter_packages",
          description: "Flutter libapp.so içindeki Dart package:/dart: kaynak yollarında arama yapar.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "search_flutter_tokens",
          description: "Flutter Dart AOT izolat havuzundaki sınıf ve sembol token'larında arama yapar.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
      },
    );
  }

  if (activeTarget.rnBundle) {
    tools.push({
      type: "function",
      function: {
        name: "search_rn_bundle",
        description: "React Native index.android.bundle (JS veya Hermes) içindeki metin ve kod satırlarında arama yapar.",
        parameters: {
          type: "object",
          properties: { query: { type: "string" } },
          required: ["query"],
        },
      },
    });
  }

  // Temel Android (JADX / Kaynak / Asset) araçları
  tools.push(
    {
      type: "function",
      function: {
        name: "search_classes",
        description: "APK DEX/Java sınıf adlarında arama yapar (uygulama sınıflarını üstte, SDK/reklam gürültüsünü sayısal özetle döner).",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Aranacak sınıf veya paket parçası" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "inspect_class",
        description: "Bir Android Java sınıfının tüm metodlarını (overload_index ile) ve alanlarını listeler.",
        parameters: {
          type: "object",
          properties: {
            class_name: { type: "string", description: "Tam sınıf adı" },
          },
          required: ["class_name"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "decompile_method",
        description: "Belirli bir Android Java metodunu JADX ile Java/Smali koduna çevirir.",
        parameters: {
          type: "object",
          properties: {
            class_name: { type: "string" },
            method_name: { type: "string" },
            overload_index: { type: "integer" },
          },
          required: ["class_name", "method_name"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "trace_references",
        description: "Bir Java sınıfının veya metodun APK içinde nerelerden çağrıldığını bulur.",
        parameters: {
          type: "object",
          properties: {
            class_name: { type: "string" },
            method_name: { type: "string" },
            overload_index: { type: "integer" },
          },
          required: ["class_name"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_manifest",
        description: "APK AndroidManifest.xml içeriğini okur (Activity, Service, Permission).",
        parameters: {
          type: "object",
          properties: {
            offset: { type: "integer", default: 0 },
            limit: { type: "integer", default: 12000 },
          },
        },
      },
    },
  );

  if (activeTarget.zipEntries?.length) {
    tools.push(
      {
        type: "function",
        function: {
          name: "list_apk_assets",
          description: "APK ve split APK parçalarının içindeki varlık/konfigürasyon/kütüphane dosya yollarını arar.",
          parameters: {
            type: "object",
            properties: {
              query: { type: "string", description: "Dosya adı/yol parçası (boşsa önemli dosyalar)" },
            },
          },
        },
      },
      {
        type: "function",
        function: {
          name: "read_apk_asset",
          description: "APK içindeki okunabilir JSON/XML/HTML/JS/TXT asset dosyasını satır aralığıyla okur.",
          parameters: {
            type: "object",
            properties: {
              asset_path: { type: "string", description: "list_apk_assets sonucu tam yol (örn: assets/www/index.html)" },
              start_line: { type: "integer", default: 1 },
              line_count: { type: "integer", default: 200 },
            },
            required: ["asset_path"],
          },
        },
      },
    );
  }

  tools.push({
    type: "function",
    function: {
      name: "search_apk_strings",
      description: "APK strings.xml kaynaklarındaki arayüz metinlerinde arama yapar.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Aranacak metin veya anahtar" },
        },
        required: ["query"],
      },
    },
  });

  if (activeTarget.engines?.nativeLibs?.some((n) => !/^(?:libil2cpp|libflutter|libreactnativejni)\.so$/i.test(n))) {
    tools.push({
      type: "function",
      function: {
        name: "decompile_native_so",
        description: "APK içindeki belirli bir native .so kütüphanesinin belirtilen RVA adresini hedefli Ghidra ile C koduna çevirir.",
        parameters: {
          type: "object",
          properties: {
            lib_name: { type: "string", description: "Örn: libnative-lib.so veya libUE4.so" },
            rvas: { type: "array", items: { type: "string" }, description: "0x... RVA adres listesi" },
          },
          required: ["lib_name", "rvas"],
        },
      },
    });
  }

  return tools;
}

export const handlers = {
  async search_jni_links({ o, target, args }) {
    if (!target.jni) throw unsupportedTool("search_jni_links");
    const store = o.targetSession.binaryIndexStore;
    const q = String(args.query || "").toLowerCase();
    const matches = store
      .listXEdges(target.jni.dexModuleId, { limit: 1000 })
      .map((e) => ({
        java_method: store.getFunction(e.srcModule, e.srcAddr)?.name || e.evidence.name,
        signature: e.evidence.signature, library: e.evidence.library, address: `0x${e.dstAddr.toString(16)}`,
        native_name: store.getFunction(e.dstModule, e.dstAddr)?.name || "", via: e.evidence.via, confidence: e.confidence,
      }))
      .filter((m) => JSON.stringify(m).toLowerCase().includes(q));
    const waiting = target.jni.dynamicQueue.filter((m) => m.method.toLowerCase().includes(q));
    return {
      matches: matches.slice(0, 60), total: matches.length,
      unresolved: waiting.slice(0, 30), unresolved_total: waiting.length, limitations: target.jni.limitations,
    };
  },

  async search_classes({ target, args }) {
    const q = String(args.query || "").trim().toLowerCase();
    if (q.length < 3) {
      return {
        error: "Sorgu en az 3 karakter olmalı.",
        next_action:
          "Tek harfli/genel aramalar 27.000+ sınıfın tamamını döndürür. Anlamlı bir İngilizce kelime (örn: Offer, Market, Rent, Price) gir.",
      };
    }

    const pkgPrefix = target.packageName
      ? target.packageName.split(".").slice(0, 2).join(".").toLowerCase() + "."
      : "";
    const appOrCustom = [];
    const sdkMatches = [];
    const appRoots = new Map();

    for (const c of target.classes) {
      const lc = c.toLowerCase();
      if (lc.includes(q)) {
        if (pkgPrefix && lc.startsWith(pkgPrefix)) {
          appOrCustom.unshift(c);
        } else if (ANDROID_SDK_PREFIX_RE.test(lc)) {
          sdkMatches.push(c);
        } else {
          appOrCustom.push(c);
        }
      }
      // Uygulamanın gerçek paket köklerini bir kez çıkar (SDK olmayanlar).
      if (!ANDROID_SDK_PREFIX_RE.test(lc)) {
        const root = lc.split(".").slice(0, 3).join(".");
        appRoots.set(root, (appRoots.get(root) || 0) + 1);
      }
    }

    const combined = [...appOrCustom, ...sdkMatches];
    const result = {
      total_classes: target.classes.length,
      match_count: combined.length,
      app_or_custom_count: appOrCustom.length,
      sdk_match_count: sdkMatches.length,
      matches: combined.slice(0, 60),
    };

    if (appOrCustom.length === 0) {
      result.next_action =
        "Bu kelime uygulama sınıflarında eşleşmedi; yalnızca SDK/framework sonuçları var. Aynı kelimeyi veya eş anlamlılarını TEKRAR ARAMA. Bunun yerine search_apk_strings ile oyun içi metni ara, list_apk_assets ile varlıklara bak ya da doğrudan bulguları özetle.";
    } else {
      result.next_action =
        "Uygulama sınıfı bulundu. Bir sonraki adımda bu isimlerden birini inspect_class ile aç veya decompile_method ile kodunu çıkar; yeni arama yapma.";
    }

    if (appOrCustom.length === 0) {
      result.app_package_roots = [...appRoots.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 20)
        .map(([root, count]) => `${root} (${count})`);
    }

    return result;
  },

  async inspect_class({ o, settings, target, args }) {
    const res = await o.rea.callTool(settings, "inspect_android_class", {
      path: target.path,
      class_name: args.class_name,
    });
    return unwrapReaData(res);
  },

  async decompile_method({ o, settings, target, args, emit, recordArtifact }) {
    const payload = {
      path: target.path,
      class_name: args.class_name,
      method_name: args.method_name,
    };
    if (args.overload_index !== undefined && args.overload_index !== null) {
      payload.overload_index = Number(args.overload_index);
    }
    const res = await o.rea.callTool(settings, "inspect_android_method", payload);
    const data = unwrapReaData(res) || {};
    const codeText = data.source?.text || "";
    if (codeText) {
      const artifact = recordArtifact({
        title: `${args.class_name}.${args.method_name}`,
        source: `${args.class_name} (${data.representation || "java"})`,
        language: data.representation === "smali" ? "smali" : "java",
        code: codeText,
        meta: { signature: data.method?.reported_signature },
      });
      if (artifact) emit("code_artifact", artifact);
    }
    return {
      class_name: data.class_name,
      method: data.method,
      representation: data.representation,
      body_status: data.body_status,
      code: truncateText(codeText, 12_000),
    };
  },

  async trace_references({ o, settings, target, args }) {
    const payload = {
      path: target.path,
      class_name: args.class_name,
    };
    if (args.method_name) payload.method_name = args.method_name;
    if (args.overload_index !== undefined && args.overload_index !== null) {
      payload.overload_index = Number(args.overload_index);
    }
    const res = await o.rea.callTool(settings, "trace_android_references", payload);
    const data = unwrapReaData(res) || {};
    return {
      total: data.total,
      references: Array.isArray(data.references) ? data.references.slice(0, 40) : [],
    };
  },

  async read_manifest({ o, settings, target, args, emit, recordArtifact }) {
    const offset = Math.max(0, Number(args.offset) || 0);
    const limit = Math.min(Math.max(1, Number(args.limit) || 12_000), 12_000);
    let data = {};
    let manifestText = "";
    let totalChars = null;
    if (target.parentEvidenceId) {
      const res = await o.rea.callTool(settings, "inspect_analysis_view", {
        source: { kind: "retained-evidence", evidence_id: target.parentEvidenceId },
        view: { kind: "android", facet: "manifest", offset, limit },
      });
      data = unwrapReaData(res) || {};
      manifestText = data.item?.text || data.text || "";
    } else {
      // JADX çalışmadıysa manifesti apktool çözer.
      const { manifest } = await decodedResources(o, settings, target);
      if (!manifest) throw new Error("Manifest çözülemedi.");
      manifestText = manifest.slice(offset, offset + limit);
      totalChars = manifest.length;
    }
    if (manifestText) {
      const artifact = recordArtifact({
        title: "AndroidManifest.xml",
        source: target.packageName || target.displayName,
        language: "xml",
        code: manifestText,
      });
      if (artifact) emit("code_artifact", artifact);
    }
    return {
      status: data.item?.source_status || null,
      offset,
      ...(totalChars == null ? {} : { total_chars: totalChars, next_offset: offset + limit < totalChars ? offset + limit : null }),
      text: truncateText(manifestText, 12_000),
      coverage: data.coverage || null,
    };
  },

  async list_apk_assets({ target, args }) {
    const q = String(args.query || "").trim().toLowerCase();
    const list = (target.zipEntries || [])
      .filter((e) => {
        if (q) return e.name.toLowerCase().includes(q);
        return !/\.(?:png|jpg|jpeg|webp|ogg|wav|mp3|ttf|otf)$/i.test(e.name);
      })
      .slice(0, 80)
      .map((e) => ({
        path: e.name,
        apk: e.apkName,
        size: e.uncompressedSize,
      }));
    return {
      total_zip_entries: (target.zipEntries || []).length,
      matches: list,
    };
  },

  async read_apk_asset({ target, args, emit, recordArtifact }) {
    const reqPath = String(args.asset_path || "").replaceAll("\\", "/").replace(/^\/+/, "");
    const entry =
      (target.zipEntries || []).find((e) => e.name === reqPath) ||
      (target.zipEntries || []).find((e) => e.name.toLowerCase() === reqPath.toLowerCase());
    if (!entry) throw new Error(`APK içinde dosya bulunamadı: ${reqPath}`);
    const buf = readZipEntryBuffer(entry.apkPath, entry, 16 * 1024 * 1024);
    const text = buf.toString("utf8");
    const lines = text.split(/\r?\n/);
    const start = Math.max(1, Number(args.start_line || 1));
    const count = Math.min(350, Math.max(20, Number(args.line_count || 200)));
    const slice = lines.slice(start - 1, start - 1 + count);
    const rawSlice = slice.join("\n");
    const artifact = recordArtifact({
      title: `${entry.name} (satır ${start}-${start + slice.length - 1})`,
      source: `${entry.apkName} :: ${entry.name}`,
      language: detectLanguageFromPath(entry.name),
      code: rawSlice,
    });
    if (artifact) emit("code_artifact", artifact);
    return {
      asset_path: entry.name,
      apk: entry.apkName,
      total_lines: lines.length,
      code: truncateText(slice.map((l, idx) => `${start + idx}: ${l}`).join("\n"), 12_000),
    };
  },

  async search_apk_strings({ o, settings, target, args }) {
    const { strings, coverage } = await decodedResources(o, settings, target);
    const q = String(args.query || "").toLowerCase();
    const matches = strings.filter((s) => JSON.stringify(s).toLowerCase().includes(q));
    return {
      total_cached: strings.length,
      match_count: matches.length,
      matches: matches.slice(0, 60),
      coverage,
    };
  },

  async search_mono_types({ o, settings, target, args }) {
    if (!(target.monoTarget)) throw unsupportedTool("search_mono_types");
    const list = await o._pagedManagedTypes(settings, target.monoTarget);
    const q = String(args.query || "").toLowerCase();
    const matches = list.filter((t) => {
      const name = typeof t === "string" ? t : t.full_name || t.name || "";
      return name.toLowerCase().includes(q);
    });
    return { total_loaded: list.length, match_count: matches.length, matches: matches.slice(0, 60) };
  },

  async inspect_mono_types({ o, settings, target, args, emit, recordArtifact }) {
    if (!(target.monoTarget)) throw unsupportedTool("inspect_mono_types");
    const names = Array.isArray(args.type_names) ? args.type_names.slice(0, 5) : [];
    const res = await o.rea.callTool(settings, "inspect_managed_members", {
      path: target.monoTarget.mainDllPath,
      type_names: names,
    });
    const data = unwrapReaData(res) || {};
    const pseudoCSharp = formatManagedMembersPreview(data);
    if (pseudoCSharp) {
      const artifact = recordArtifact({
        title: names.join(", "),
        source: target.monoTarget.mainDllPath,
        language: "csharp",
        code: pseudoCSharp,
      });
      if (artifact) emit("code_artifact", artifact);
    }
    return data;
  },

  async search_mono_strings({ o, settings, target, args }) {
    if (!(target.monoTarget)) throw unsupportedTool("search_mono_strings");
    const list = await o._pagedManagedStrings(settings, target.monoTarget);
    const q = String(args.query || "").toLowerCase();
    const matches = list.filter((s) => JSON.stringify(s).toLowerCase().includes(q));
    return { match_count: matches.length, matches: matches.slice(0, 60) };
  },

  async search_flutter_packages({ o, settings, target, args }) {
    if (!(target.flutterInfo?.parentEvidenceId)) throw unsupportedTool("search_flutter_packages");
    const rows = await o._pagedFlutterCollection(
      settings,
      target.flutterInfo.parentEvidenceId,
      "package_uris",
      "flutterPackagesCache",
    );
    const q = String(args.query || "").toLowerCase();
    const matches = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q));
    return { total_loaded: rows.length, match_count: matches.length, matches: matches.slice(0, 60) };
  },

  async search_flutter_tokens({ o, settings, target, args }) {
    if (!(target.flutterInfo?.parentEvidenceId)) throw unsupportedTool("search_flutter_tokens");
    const rows = await o._pagedFlutterCollection(
      settings,
      target.flutterInfo.parentEvidenceId,
      "class_like_tokens",
      "flutterTokensCache",
    );
    const q = String(args.query || "").toLowerCase();
    const matches = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q));
    return { total_loaded: rows.length, match_count: matches.length, matches: matches.slice(0, 60) };
  },

  async search_rn_bundle({ target, args, emit, recordArtifact }) {
    if (!(target.rnBundle)) throw unsupportedTool("search_rn_bundle");
    const q = String(args.query || "").toLowerCase();
    if (target.rnBundle.mode === "hermes") {
      const matches = (target.rnBundle.strings || [])
        .filter((s) => s.toLowerCase().includes(q))
        .slice(0, 80);
      return { mode: "hermes-strings", matches };
    }
    const text = target.rnBundle.text || "";
    const idx = text.toLowerCase().indexOf(q);
    if (idx < 0) return { mode: "js", matches: [] };
    const snippet = text.slice(Math.max(0, idx - 300), Math.min(text.length, idx + 1800));
    const artifact = recordArtifact({
      title: `index.android.bundle (${args.query})`,
      source: "assets/index.android.bundle",
      language: "javascript",
      code: snippet,
    });
    if (artifact) emit("code_artifact", artifact);
    return { mode: "js", snippet: truncateText(snippet, 6_000) };
  },

  async decompile_native_so({ o, settings, target, args, emit, signal, recordArtifact }) {
    const libQuery = String(args.lib_name || "").toLowerCase();
    const entry = (target.zipEntries || []).find(
      (e) => e.name.startsWith("lib/") && e.name.toLowerCase().endsWith(`/${libQuery}`),
    );
    if (!entry) throw new Error(`APK içinde native kütüphane bulunamadı: ${args.lib_name}`);
    const abiDir = path.dirname(entry.name).split("/").pop() || "arm64-v8a";
    const outSo = path.join(target.cacheDir, abiDir, path.posix.basename(entry.name));
    if (!fs.existsSync(outSo) || fs.statSync(outSo).size !== entry.uncompressedSize) {
      await extractZipEntryToFile(entry.apkPath, entry, outSo);
    }
    const results = await decompileTargetedWithGhidra({
      settings,
      binaryPath: outSo,
      rvas: args.rvas || [],
      indexStore: o.targetSession.binaryIndexStore,
      signal,
      onProgress: (msg) => emit("status", msg),
    });
    const code = results.map((r) => `// ${entry.name} @ ${r.rva}\n${r.code}`).join("\n\n");
    if (code) {
      const artifact = recordArtifact({
        title: `${path.posix.basename(entry.name)} (${(args.rvas || []).join(", ")})`,
        source: entry.name,
        language: "c",
        code,
      });
      if (artifact) emit("code_artifact", artifact);
    }
    return { library: entry.name, functions: results };
  },
};
