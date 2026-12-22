// backend/jsBundleIndexer.js
// Dev (50+ MB) tek satırlık minified Electron/JS bundle'ları için byte-offset segmentleyici,
// Source Map v3 (Base64-VLQ) çözücü ve app.asar.unpacked/*.node native addon bağlayıcı.
import fs from "node:fs";
import path from "node:path";

const SAMPLE = 65_536;
const TAIL = 2048;
const MAX_MAP = 32 * 1024 * 1024;
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const fail = (reason) => ({ ok: false, reason });

export function isMinifiedBundle(text) {
  const lines = String(text ?? "").slice(0, SAMPLE).split("\n");
  if (lines.length > 1 && !lines.at(-1)) lines.pop();
  let maxLineLen = 0;
  let sum = 0;
  for (const l of lines) {
    sum += l.length;
    maxLineLen = Math.max(maxLineLen, l.length);
  }
  const avgLineLen = Math.round(sum / Math.max(1, lines.length));
  return {
    isMinified: maxLineLen >= 4096 || avgLineLen >= 400,
    maxLineLen,
    avgLineLen,
    lineCountSampled: lines.length,
  };
}

export function decodeVlq(str) {
  const out = [];
  let value = 0;
  let scale = 1;
  for (const ch of str) {
    const d = B64.indexOf(ch);
    if (d < 0) throw new Error("invalid_vlq");
    value += (d & 31) * scale;
    if (d & 32) {
      scale *= 32;
      continue;
    }
    const n = Math.floor(value / 2);
    out.push(value % 2 ? -n : n);
    value = 0;
    scale = 1;
  }
  if (scale !== 1) throw new Error("truncated_vlq");
  return out;
}

export function parseSourceMapV3(rawJsonOrObj, { maxMappings = 2000 } = {}) {
  try {
    const map =
      typeof rawJsonOrObj === "string"
        ? JSON.parse(rawJsonOrObj.replace(/^\)\]\}'[^\n]*\n/, ""))
        : rawJsonOrObj;
    if (map?.version !== 3) return fail("unsupported_version");
    if (!Array.isArray(map.sources) || typeof map.mappings !== "string") return fail("invalid_sourcemap");
    const sampleMappings = [];
    const re = /;|[^,;]+/g;
    let m;
    let genLine = 0;
    let genCol = 0;
    let src = 0;
    let line = 0;
    let col = 0;
    let name = 0;
    let mappingCount = 0;
    while ((m = re.exec(map.mappings))) {
      if (m[0] === ";") {
        genLine++;
        genCol = 0;
        continue;
      }
      mappingCount++;
      if (sampleMappings.length >= maxMappings) continue;
      const v = decodeVlq(m[0]);
      genCol += v[0];
      const has = v.length >= 4;
      if (has) {
        src += v[1];
        line += v[2];
        col += v[3];
      }
      if (v.length >= 5) name += v[4];
      sampleMappings.push({
        genLine,
        genCol,
        sourceIdx: has ? src : null,
        origLine: has ? line : null,
        origCol: has ? col : null,
        nameIdx: v.length >= 5 ? name : null,
      });
    }
    const sourcesContentCount = (map.sourcesContent ?? []).filter((s) => typeof s === "string").length;
    return {
      ok: true,
      version: 3,
      sources: map.sources,
      names: map.names ?? [],
      hasSourcesContent: sourcesContentCount > 0,
      sourcesContentCount,
      mappingCount,
      sampleMappings,
    };
  } catch {
    return fail("invalid_sourcemap");
  }
}

export function extractSourceMapFromBundle(bundleText, bundleFilePath = "") {
  const at = bundleText.lastIndexOf("sourceMappingURL=");
  if (at < 0 || !/\/\/[#@][ \t]*$/.test(bundleText.slice(Math.max(0, at - 16), at))) return fail("no_sourcemap");
  const urlStart = at + "sourceMappingURL=".length;
  const inline = bundleText.startsWith("data:", urlStart);
  if (!inline && at < bundleText.length - TAIL) return fail("no_sourcemap");
  if (bundleText.length - urlStart > MAX_MAP * 1.5) return fail("sourcemap_too_large");
  const rest = bundleText.slice(urlStart).trimEnd();
  const url = rest.split(/\s/, 1)[0];
  if (inline) {
    const data = /^data:application\/json[^,]*;base64,/.exec(url);
    if (!data || url !== rest) return fail("no_sourcemap");
    return {
      ...parseSourceMapV3(Buffer.from(url.slice(data[0].length), "base64").toString("utf8")),
      origin: "inline",
    };
  }
  if (!bundleFilePath || /^[a-z][\w+.-]*:/i.test(url) || path.isAbsolute(url)) return fail("no_sourcemap");
  try {
    const dir = fs.realpathSync(path.dirname(path.resolve(bundleFilePath)));
    const file = fs.realpathSync(path.resolve(dir, decodeURIComponent(url.split(/[?#]/)[0])));
    const rel = path.relative(dir, file);
    if (!file.endsWith(".map") || rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return fail("no_sourcemap");
    }
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_MAP) return fail("sourcemap_too_large");
    return { ...parseSourceMapV3(fs.readFileSync(file, "utf8")), origin: "file" };
  } catch {
    return fail("no_sourcemap");
  }
}

export function segmentJsBundle(bundleText, { maxSegments = 5000, fallbackChunkBytes = 32_768 } = {}) {
  const totalBytes = Buffer.byteLength(bundleText, "utf8");
  const collect = (re, toModule) => {
    const hits = [];
    for (const m of bundleText.matchAll(re)) {
      hits.push({ index: m.index, ...toModule(m) });
      if (hits.length > maxSegments) break;
    }
    return hits;
  };

  let bundler = "unknown";
  let hits = [];
  if (/webpackChunk|__webpack_require__|__webpack_modules__/.test(bundleText)) {
    hits = collect(
      /(?<=(?:[{,]|\*\/)\s{0,16})(\d+|"[^"\n]{2,120}")\s*:\s*(?:function\s*\(|(?:\([^)]{0,200}\)|[a-zA-Z_$][\w$]*)\s*=>)/g,
      (m) => ({ id: m[1].replace(/^"|"$/g, ""), kind: "webpack_module", confidence: 0.85 }),
    );
    if (hits.length) bundler = "webpack";
  }
  if (!hits.length) {
    hits = collect(/(?<![\w$])([a-zA-Z_$][\w$]*)\s*=\s*(__commonJS|__esm)\s*\(/g, (m) => ({
      id: m[1],
      kind: m[2] === "__esm" ? "esm_module" : "commonjs_module",
      confidence: 0.8,
    }));
    if (hits.length) bundler = "esbuild/rollup";
  }

  const segments = [];
  let capped = false;
  if (hits.length) {
    let chars = 0;
    let bytes = 0;
    for (const h of hits) {
      bytes += Buffer.byteLength(bundleText.slice(chars, h.index), "utf8");
      chars = h.index;
      h.startByte = bytes;
    }
    capped = hits.length > maxSegments;
    for (let i = 0; i < Math.min(hits.length, maxSegments); i++) {
      const { id, kind, confidence, startByte } = hits[i];
      const endByte = hits[i + 1]?.startByte ?? totalBytes;
      segments.push({ id, name: id, startByte, endByte, sizeBytes: endByte - startByte, kind, confidence });
    }
  } else {
    const step = Math.max(1, Math.floor(fallbackChunkBytes) || 32_768);
    for (let startByte = 0; startByte < totalBytes; startByte += step) {
      if (segments.length >= maxSegments) {
        capped = true;
        break;
      }
      const endByte = Math.min(startByte + step, totalBytes);
      const id = `chunk_${segments.length}`;
      segments.push({ id, name: id, startByte, endByte, sizeBytes: endByte - startByte, kind: "byte_chunk", confidence: 0.5 });
    }
  }

  const limitations = capped
    ? [{ code: "js_segments_capped", severity: "info", message: `Segment listesi ${maxSegments} ile sınırlandı.` }]
    : [];
  return {
    ok: true,
    isMinified: isMinifiedBundle(bundleText).isMinified,
    totalBytes,
    bundler,
    segments,
    limitations,
  };
}

function formatJs(code) {
  const out = [];
  const stack = [];
  let last = 0;
  let depth = 0;
  let prev = "";
  let word = "";
  const newline = (end) => {
    out.push(code.slice(last, end), "\n", "  ".repeat(Math.min(depth, 32)));
    last = end;
  };
  const skipQuoted = (i, q) => {
    let inClass = false;
    for (; i < code.length; i++) {
      const c = code[i];
      if (c === "\\") i++;
      else if (q === "/" && (c === "[" || c === "]")) inClass = c === "[";
      else if ((c === q && !inClass) || (c === "\n" && q !== "`")) return i;
      else if (q === "`" && c === "$" && code[i + 1] === "{") {
        stack.push("`");
        return i + 1;
      }
    }
    return i;
  };

  for (let i = 0; i < code.length; i++) {
    const c = code[i];
    if (/\s/.test(c)) continue;
    if (c === "/" && (code[i + 1] === "/" || code[i + 1] === "*")) {
      const block = code[i + 1] === "*";
      const end = code.indexOf(block ? "*/" : "\n", i + 2);
      i = end < 0 ? code.length : end + (block ? 1 : 0);
      continue;
    }
    if (
      c === '"' ||
      c === "'" ||
      c === "`" ||
      (c === "/" &&
        (!prev || "(,=:[!&|?{};+-*%<>~^".includes(prev) || /^(return|typeof|case|throw|delete|void|in|of)$/.test(word)))
    ) {
      i = skipQuoted(i + 1, c);
      prev = code[i] === "{" ? "{" : "a";
      word = "";
      continue;
    }
    if (/[\w$]/.test(c)) {
      word = /[\w$]/.test(code[i - 1] ?? "") ? word + c : c;
    } else {
      word = "";
    }
    if (c === "{" || c === "(" || c === "[") {
      stack.push(c);
      if (c === "{") {
        depth++;
        newline(i + 1);
      }
    } else if (c === "}" || c === ")" || c === "]") {
      if (stack.at(-1) === "`" && c === "}") {
        stack.pop();
        i = skipQuoted(i + 1, "`");
        prev = code[i] === "{" ? "{" : "a";
        continue;
      }
      stack.pop();
      if (c === "}") {
        depth = Math.max(0, depth - 1);
        newline(i);
        newline(i + 1);
      }
    } else if (c === ";" && stack.at(-1) !== "(") {
      newline(i + 1);
    }
    prev = c;
  }
  out.push(code.slice(last));
  return out
    .join("")
    .replace(/\n[ \t]*(?=\n)/g, "")
    .replace(/\}\n[ \t]*(?=[;,)])/g, "}");
}

export function sliceAndFormatSegment(
  bundleText,
  { startByte = 0, endByte = 32_768, maxBytes = 64_000, forceFormat = false } = {},
) {
  const buf = Buffer.from(bundleText, "utf8");
  const clamp = (n) => Math.min(buf.length, Math.max(0, Math.floor(n) || 0));
  const align = (n) => {
    while (n > 0 && n < buf.length && (buf[n] & 0xc0) === 0x80) n--;
    return n;
  };
  const start = align(clamp(startByte));
  const wanted = Math.max(start, clamp(endByte));
  const truncated = wanted - start > maxBytes;
  const end = Math.max(start, align(truncated ? start + Math.max(0, maxBytes) : wanted));
  const raw = buf.toString("utf8", start, end);
  const shouldFormat = forceFormat || isMinifiedBundle(raw).isMinified || (!raw.includes("\n") && raw.length > 80);
  return { code: shouldFormat ? formatJs(raw) : raw, startByte: start, endByte: end, truncated, formatted: shouldFormat };
}

export function discoverAsarNativeAddons(asarPathOrDir) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory() && depth < 16) walk(full, depth + 1);
      else if (e.isFile() && e.name.endsWith(".node")) {
        try {
          found.push({ name: e.name, path: full, size: fs.statSync(full).size });
        } catch {
          // deleted file
        }
      }
    }
  };
  const root = path.resolve(asarPathOrDir);
  walk(root.endsWith(".asar") ? `${root}.unpacked` : root, 0);
  return found;
}

export function extractRequireAddonLinks(bundleText) {
  const targets = new Set();
  const patterns = [
    /(?<![\w$.])(?:require|__require|__non_webpack_require__)\s*\(\s*["'`]([^"'`\n]{1,400}\.node)["'`]\s*\)/g,
    /process\.dlopen\s*\([^;]{0,300}?["'`]([^"'`\n]{1,400}\.node)["'`]/g,
  ];
  for (const re of patterns) {
    for (const m of bundleText.matchAll(re)) targets.add(m[1]);
  }
  return [...targets].map((targetAddon) => ({ targetAddon, kind: "addon_export", confidence: 0.85 }));
}
