import path from "node:path";
import { truncateText, isStdioBudgetError } from "../agent/context.js";
import { detectLanguageFromPath, readAsarTextFile, readDirectoryTextFile, readTargetFile } from "../codeExtractor.js";
import { extractSourceMapFromBundle, isMinifiedBundle, segmentJsBundle, sliceAndFormatSegment } from "../jsBundleIndexer.js";
import { unwrapReaData } from "../targetResolver.js";

const JS_BUNDLE_MAX_CHARS = 64 * 1024 * 1024;

const JS_SEGMENT_BYTES = 24_000;

const CODE_FILE = /\.(?:[cm]?jsx?|tsx?|vue|svelte|html?|css|json|ya?ml|toml|ini|env|txt|md|xml|sql|sh|ps1|bat)$/i;
const MAX_LINES_PER_FILE = 5;
const MAX_CODE_MATCHES = 60;
const SNIPPET_CHARS = 200;

export function definitions(activeTarget) {
  return [
    {
      type: "function",
      function: {
        name: "search_code",
        description: "Uygulama dosyalarının İÇİNDE düz metin arar (büyük/küçük harf duyarsız): port, URL, ayar adı, fonksiyon adı, hata metni. Dosya, satır ve kod parçası döner.",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Kodda geçen metin parçası (ör. port, listen(, https://)" },
            path_filter: { type: "string", description: "Yalnızca yolu bu parçayı içeren dosyalarda ara (isteğe bağlı)" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_files",
        description: "Electron/JS uygulamasındaki dosya yollarında arama yapar (büyük/küçük harf duyarsız).",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "Dosya adı veya klasör parçası (boş bırakılırsa ilk 80 dosya)" },
          },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_source_file",
        description: "Uygulamanın (ASAR veya klasör) içindeki gerçek JS/TS/HTML/JSON dosyasının kodunu satır aralığıyla okur.",
        parameters: {
          type: "object",
          properties: {
            file_path: { type: "string", description: "search_files ile bulunan göreli dosya yolu" },
            start_line: { type: "integer", default: 1 },
            line_count: { type: "integer", default: 220 },
            segment: { type: "string", description: "Büyük/minified JS paketinde segment kimliği (önceki yanıttaki bundle.segments)" },
            segment_offset: { type: "integer", default: 0, description: "Segment içinde bayt konumu (yanıttaki next_offset)" },
            segment_query: { type: "string", description: "Segmentleri kimlik veya içerik metnine göre süzer" },
          },
          required: ["file_path"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "trace_feature",
        description: "REA uygulama grafiğinde belirli bir metin, IPC kanalı, route veya modül adını izler.",
        parameters: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["string", "module", "channel", "route", "api"], default: "string" },
            value: { type: "string", description: "Aranacak değer" },
          },
          required: ["kind", "value"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "inspect_module_facts",
        description: "Bir modül için çıkarılan IPC kanalları, native eklentiler ve API gözlemlerini okur.",
        parameters: {
          type: "object",
          properties: {
            file_path: { type: "string" },
          },
          required: ["file_path"],
        },
      },
    },
  ];
}

/** Büyük/minified JS paketini modül segmentlerine böler ve istenen segmenti biçimlendirip döndürür. */
export function readJsBundle(o, { target, args, fileRes, isAsar, recordArtifact, emit }) {
  const { resolvedPath, text } = fileRes;
  if (target.jsBundle?.path !== resolvedPath || target.jsBundle.chars !== text.length) {
    // shortcut: asar içindeki ayrı .map dosyaları okunmaz, yalnızca satır içi map; gerekirse extractFile ile eklenir.
    const map = extractSourceMapFromBundle(text, isAsar ? "" : path.join(target.path, resolvedPath));
    target.jsBundle = { path: resolvedPath, chars: text.length, index: segmentJsBundle(text), map };
  }
  const { index, map } = target.jsBundle;
  const query = String(args.segment_query || "").toLowerCase();
  let listed = index.segments;
  if (query) {
    const bytes = Buffer.from(text, "utf8");
    listed = listed.filter(
      (s) =>
        s.id.toLowerCase().includes(query) ||
        bytes.toString("utf8", s.startByte, s.endByte).toLowerCase().includes(query),
    );
  }
  const segment = args.segment ? index.segments.find((s) => s.id === String(args.segment)) : listed[0];
  if (args.segment && !segment) throw new Error(`JS segmenti bulunamadı: ${args.segment}`);

  const bundle = {
    bundler: index.bundler,
    total_bytes: index.totalBytes,
    segment_count: index.segments.length,
    match_count: listed.length,
    segments: listed.slice(0, 40).map((s) => ({ id: s.id, kind: s.kind, bytes: s.sizeBytes })),
    source_map: map.ok
      ? { origin: map.origin, source_count: map.sources.length, sources: map.sources.slice(0, 40), names: map.names.slice(0, 60) }
      : { available: false, reason: map.reason },
    limitations: [
      ...index.limitations,
      ...(fileRes.truncated ? [{ code: "js_bundle_capped", severity: "warning", message: "Paketin yalnızca ilk 64 MB'ı okundu." }] : []),
    ],
  };
  if (!segment) return { file: resolvedPath, bundle, source: "" };

  const offset = Math.max(0, Number(args.segment_offset) || 0);
  const slice = sliceAndFormatSegment(text, {
    startByte: segment.startByte + offset,
    endByte: segment.endByte,
    maxBytes: JS_SEGMENT_BYTES,
  });
  const artifact = recordArtifact({
    title: `${resolvedPath} [${segment.id}]`,
    source: resolvedPath,
    language: "javascript",
    code: slice.code,
  });
  if (artifact) emit("code_artifact", artifact);
  return {
    file: resolvedPath,
    segment: segment.id,
    next_offset: slice.truncated ? slice.endByte - segment.startByte : null,
    source: truncateText(slice.code, 6_000),
    bundle,
  };
}

export const handlers = {
  async search_code({ target, args }) {
    const query = String(args.query || "").toLowerCase();
    if (query.length < 2) return { error: "Arama metni en az 2 karakter olmalı.", matches: [] };
    const filter = String(args.path_filter || "").toLowerCase();
    const files = target.files.filter((f) => CODE_FILE.test(f) && f.toLowerCase().includes(filter));
    const matches = [];
    let matchCount = 0;
    let unreadable = 0;
    // shortcut: her aramada dosyalar yeniden okunur; binlerce dosyalı uygulamada yavaşlarsa indekse alınır.
    for (const [i, file] of files.entries()) {
      if (i % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
      let text;
      try {
        text = readTargetFile(target, file);
      } catch {
        unreadable++;
        continue;
      }
      if (!text.toLowerCase().includes(query)) continue;
      let shown = 0;
      for (const [n, line] of text.split(/\r?\n/).entries()) {
        const at = line.toLowerCase().indexOf(query);
        if (at < 0) continue;
        matchCount++;
        if (++shown > MAX_LINES_PER_FILE || matches.length >= MAX_CODE_MATCHES) continue;
        const start = Math.max(0, at - SNIPPET_CHARS / 2);
        matches.push({ file, line: n + 1, code: line.slice(start, start + SNIPPET_CHARS).trim() });
      }
    }
    return { searched_files: files.length - unreadable, unreadable_files: unreadable, match_count: matchCount, matches };
  },

  async search_files({ target, args }) {
    const q = String(args.query || "").toLowerCase();
    const matches = target.files.filter((f) => f.toLowerCase().includes(q));
    return {
      total_files: target.files.length,
      match_count: matches.length,
      files: matches.slice(0, 80),
    };
  },

  async read_source_file({ o, target, args, emit, recordArtifact }) {
    const isAsar = target.format === "asar" || target.path.toLowerCase().endsWith(".asar");
    const readFile = isAsar ? readAsarTextFile : readDirectoryTextFile;
    const isJs = /\.(?:js|mjs|cjs)$/i.test(String(args.file_path || ""));
    const fileRes = readFile(target.path, args.file_path, isJs ? JS_BUNDLE_MAX_CHARS : 120_000);
    if (isJs && (args.segment || isMinifiedBundle(fileRes.text).isMinified)) {
      return o._readJsBundle({ target, args, fileRes, isAsar, recordArtifact, emit });
    }
    const allLines = fileRes.text.split(/\r?\n/);
    const startLine = Math.max(1, Number(args.start_line || 1));
    const lineCount = Math.min(350, Math.max(20, Number(args.line_count || 220)));
    const slice = allLines.slice(startLine - 1, startLine - 1 + lineCount);
    const numbered = slice.map((l, idx) => `${startLine + idx}: ${l}`).join("\n");
    const rawSlice = slice.join("\n");

    const artifact = recordArtifact({
      title: `${fileRes.resolvedPath} (satır ${startLine}-${startLine + slice.length - 1})`,
      source: fileRes.resolvedPath,
      language: detectLanguageFromPath(fileRes.resolvedPath),
      code: rawSlice,
    });
    if (artifact) emit("code_artifact", artifact);

    return {
      file: fileRes.resolvedPath,
      total_lines: allLines.length,
      shown_range: [startLine, startLine + slice.length - 1],
      code: truncateText(numbered, 12_000),
    };
  },

  async trace_feature({ o, settings, target, args }) {
    if (!target.evidenceId) throw new Error("JS uygulama grafiği referansı yok.");
    const payload = (direction) => ({
      application: { kind: "retained-evidence", evidence_id: target.evidenceId },
      direction,
      seed: {
        kind: args.kind || "string",
        value: args.value,
        match: "contains",
        case_sensitive: false,
      },
    });
    try {
      const res = await o.rea.callTool(settings, "trace_application_feature", payload("both"));
      return unwrapReaData(res);
    } catch (err) {
      if (!isStdioBudgetError(err)) throw err;
      try {
        const outgoing = await o.rea.callTool(settings, "trace_application_feature", payload("outgoing"));
        return unwrapReaData(outgoing);
      } catch {
        return {
          error: "İzleme sonucu MCP yanıt sınırını aştı.",
          hint: "Daha dar bir seed kullan veya search_files + read_source_file ile ilerle.",
        };
      }
    }
  },

  async inspect_module_facts({ o, settings, target, args }) {
    if (!target.evidenceId) throw new Error("JS uygulama grafiği referansı yok.");
    const res = await o.rea.callTool(settings, "inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: target.evidenceId },
      view: {
        kind: "javascript-facts",
        where: { paths: [args.file_path] },
        property_keys: ["name", "operation", "analysis_status", "availability"],
        include_available_property_keys: true,
        offset: 0,
        limit: 64,
      },
    });
    return unwrapReaData(res);
  },
};
