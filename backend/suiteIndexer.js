import { readdirSync, statSync } from "node:fs";
import path from "node:path";
import { linkSuiteXEdges } from "./crossBoundary.js";
import { inspectPeBinary } from "./peInspector.js";
import { canIndexWithCore, indexModuleL2, inspectPe } from "./reaCoreBridge.js";

const SYSTEM_DLLS = new Set(
  (
    "kernel32 kernelbase ntdll user32 gdi32 advapi32 shell32 ole32 oleaut32 combase ws2_32 rpcrt4 " +
    "bcrypt crypt32 winhttp wininet shlwapi ucrtbase msvcrt msvcp140 vcruntime140 vcruntime140_1 dxgi d3d11 d3d12 opengl32 " +
    "imm32 winmm secur32 version psapi dbghelp cfgmgr32 setupapi powrprof dwmapi uxtheme comctl32 comdlg32 netapi32 iphlpapi"
  )
    .split(" ")
    .map((n) => `${n}.dll`),
);
const SKIP_DIRS = new Set(["node_modules", ".git", "cache", "gpucache", "code cache"]);
const EXTENSIONS = new Set([".exe", ".dll", ".sys", ".node"]);
const IPC_PATTERNS = [
  "\\\\.\\pipe\\",
  "CreateNamedPipe",
  "ConnectNamedPipe",
  "http://localhost",
  "127.0.0.1:",
  "ipcRenderer",
];
const API_SETS = [
  ["api-ms-win-crt-", "ucrtbase.dll"],
  ["api-ms-win-core-", "kernelbase.dll"],
  ["api-ms-win-security-", "advapi32.dll"],
  ["ext-ms-win-", "kernelbase.dll"],
];

const lower = (v) => String(v ?? "").toLowerCase();

export function isSystemDll(dllName) {
  const n = lower(dllName);
  return SYSTEM_DLLS.has(n) || n.startsWith("api-ms-win-") || n.startsWith("ext-ms-");
}

export function resolveApiSet(dllName) {
  const n = lower(dllName);
  return API_SETS.find(([prefix]) => n.startsWith(prefix))?.[1] ?? null;
}

export function discoverSuiteBinaries(dirPath, { maxModules = 250, maxDepth = 3 } = {}) {
  const found = [];
  const walk = (dir, depth) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(lower(e.name))) walk(full, depth + 1);
      } else if (e.isFile() && EXTENSIONS.has(lower(path.extname(e.name)))) {
        try {
          found.push({ path: full, size: statSync(full).size });
        } catch {
          // inaccessible file
        }
      }
    }
  };
  walk(path.resolve(dirPath), 0);
  found.sort((a, b) => b.size - a.size);
  return {
    files: found.slice(0, maxModules).map((f) => f.path),
    totalFound: found.length,
    capped: found.length > maxModules,
  };
}

function flattenImports(list = []) {
  return list.flatMap((entry) => {
    const dll = entry.dll ?? entry.dllName ?? entry.name;
    const symbols =
      entry.functions ?? entry.symbols ?? entry.imports ?? (entry.dll || entry.dllName ? [entry] : []);
    return symbols.map((s) => {
      const name = typeof s === "string" ? s : s.name ?? null;
      const ordinal = typeof s === "string" ? null : s.ordinal ?? null;
      return { dll: lower(dll), symbol: name ?? `#${ordinal}`, ordinal, iatRva: Number(s.iatRva ?? 0) };
    });
  });
}

export function resolveSuiteLinks(modulesData) {
  const dlls = new Set();
  const exportMap = new Map();
  const add = (key, value) =>
    exportMap.has(key) ? exportMap.get(key).push(value) : exportMap.set(key, [value]);

  for (const mod of modulesData) {
    const dll = lower(path.basename(mod.path));
    dlls.add(dll);
    for (const exp of mod.exports ?? []) {
      const target = {
        mod,
        rva: exp.rvaNum ?? (typeof exp.rva === "number" ? exp.rva : 0),
        forwarder: exp.forwarder ?? exp.forwardedTo ?? null,
      };
      if (exp.name) add(`${dll}\0${lower(exp.name)}`, target);
      if (exp.ordinal != null) add(`${dll}\0#${exp.ordinal}`, target);
    }
  }

  const lookup = (dll, symbol, from) => {
    const hits = exportMap.get(`${dll}\0${lower(symbol)}`);
    return hits?.find((h) => path.dirname(h.mod.path) === path.dirname(from.path)) ?? hits?.[0];
  };

  const resolveOne = (source, imp, delayed) => {
    const link = (kind, confidence, targetDll, symbol = imp.symbol, targetModuleId = null, rva = 0) => ({
      sourceModuleId: source.moduleId,
      targetModuleId,
      direction: "import",
      targetModule: targetDll,
      importedDll: imp.dll,
      targetDll,
      symbolName: symbol,
      importedSymbol: imp.symbol,
      symbol,
      ordinal: imp.ordinal,
      iatRva: imp.iatRva,
      rva,
      delayed,
      kind,
      confidence,
    });
    const apiSet = resolveApiSet(imp.dll);
    if (apiSet) return link("apiset_map", 0.9, apiSet);

    let dll = imp.dll;
    let symbol = imp.symbol;
    let from = source;
    for (let hops = 0; hops <= 4; hops++) {
      const hit = dlls.has(dll) ? lookup(dll, symbol, from) : null;
      if (!hit) break;
      if (!hit.forwarder) {
        const kind = hops ? "forwarder" : delayed ? "delay_import" : "import";
        return link(kind, 0.98, dll, symbol, hit.mod.moduleId, hit.rva);
      }
      if (hops === 4) return link("unresolved_stub", 0.3, dll, symbol);
      const dot = hit.forwarder.lastIndexOf(".");
      if (dot < 1) return link("unresolved_stub", 0.3, dll, symbol);
      dll = lower(hit.forwarder.slice(0, dot));
      if (!dll.endsWith(".dll")) dll += ".dll";
      dll = resolveApiSet(dll) ?? dll;
      symbol = hit.forwarder.slice(dot + 1);
      from = hit.mod;
    }
    return isSystemDll(dll)
      ? link("system_leaf", 0.95, dll, symbol)
      : link("unresolved_stub", 0.3, dll, symbol);
  };

  const links = modulesData.flatMap((mod) => [
    ...flattenImports(mod.imports).map((i) => resolveOne(mod, i, false)),
    ...flattenImports(mod.delayImports).map((i) => resolveOne(mod, i, true)),
  ]);
  const systemLeafCount = links.filter((l) => l.kind === "system_leaf").length;
  const unresolvedStubs = links.filter((l) => l.kind === "unresolved_stub").length;
  const totalImports = links.length;
  return {
    links,
    resolved: totalImports - systemLeafCount - unresolvedStubs,
    systemLeafCount,
    unresolvedStubs,
    totalImports,
    resolutionRatio: totalImports ? Math.round(((totalImports - unresolvedStubs) / totalImports) * 1000) / 1000 : 0,
  };
}

function findIpcHints(mod) {
  const values = [
    ...mod.strings.map((s) => (typeof s === "string" ? s : s.value ?? s.text ?? "")),
    ...flattenImports([...mod.imports, ...mod.delayImports]).map((i) => i.symbol),
  ];
  const hints = new Map();
  for (const value of values) {
    for (const hint of IPC_PATTERNS) {
      if (lower(value).includes(lower(hint))) {
        hints.set(`${hint}\0${value}`, { moduleId: mod.moduleId, path: mod.path, hint, value });
      }
    }
  }
  return [...hints.values()];
}

export async function indexNativeSuite({
  dirPath,
  indexStore,
  concurrency = 4,
  maxModules = 250,
  onProgress = () => {},
}) {
  const started = Date.now();
  const { files, totalFound, capped } = discoverSuiteBinaries(dirPath, { maxModules });
  const limitations = capped
    ? [{ code: "suite_modules_capped", severity: "info", message: `Modül sınırı: ${totalFound} dosyadan en büyük ${maxModules} tanesi işlendi.` }]
    : [];
  if (!totalFound) {
    limitations.push({ code: "suite_empty", severity: "warning", message: "İkili dosya bulunamadı veya klasör okunamadı." });
  }
  const useCore = canIndexWithCore(indexStore);
  const slots = [];
  let next = 0;
  let done = 0;
  let skipped = 0;

  const worker = async () => {
    while (next < files.length) {
      const slot = next++;
      const file = files[slot];
      try {
        const info = useCore
          ? await inspectPe(file, { maxFunctions: 0 })
          : await inspectPeBinary(file, { extractStrings: true, maxStrings: 40, sampleStringBytes: 2 * 1024 * 1024 });
        if (!info || info.ok === false) {
          skipped++;
          continue;
        }
        const stat = statSync(file);
        const mod = {
          path: file,
          displayName: path.basename(file),
          arch: info.arch ?? "unknown",
          fileSize: stat.size,
          peInfo: info,
          imports: info.imports ?? [],
          delayImports: info.delayImports ?? [],
          exports: info.exports ?? [],
          strings: info.strings ?? [],
          packedLikely: Boolean(info.packedLikely),
          limitations: info.limitations ?? [],
        };
        const functions = info.functions ?? [];
        const saved = indexStore.upsertModule({
          path: file,
          displayName: mod.displayName,
          format: "pe",
          arch: mod.arch,
          is64: info.is64,
          imageBase: info.imageBaseHex || String(info.imageBase),
          fileSize: stat.size,
          mtimeMs: stat.mtimeMs,
          quickFingerprint: info.quickFingerprint,
          packedLikely: mod.packedLikely,
          pdataCoverage: info.pdataStats?.coverageRatio ?? 0,
          limitations: mod.limitations,
        });
        Object.assign(mod, { moduleId: saved.id, reused: saved.reused, functionCount: useCore ? info.pdataStats.functionCount : functions.length });
        if (!saved.reused) {
          if (useCore) {
            const res = await indexModuleL2({ filePath: file, dbPath: indexStore.dbPath, moduleId: saved.id, stage: "l1" });
            if (!res.ok) throw new Error(res.reason || "indeksleme iptal edildi");
          } else {
            indexStore.replaceFunctionsBatch(saved.id, functions);
          }
          if (mod.strings.length) indexStore.replaceStringsBatch(saved.id, mod.strings);
        }
        // Fonksiyonlar artık veritabanında; yüzlerce modülün listesi bellekte tutulmaz.
        info.functions = [];
        info.fragments = [];
        if (slot > 0) info.explorerProcedures = [];
        slots[slot] = mod;
      } catch (error) {
        skipped++;
        limitations.push({ code: "module_inspect_error", severity: "warning", message: `${path.basename(file)}: ${error.message}` });
      } finally {
        onProgress({ phase: "inspect", done: ++done, total: files.length, file });
      }
    }
  };

  await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, files.length)) }, worker));
  // En büyük modül, taramanın bitiş sırasından bağımsız olarak ilk (birincil) modüldür.
  const data = slots.filter(Boolean);
  if (skipped) {
    limitations.push({
      code: "suite_skipped_files",
      severity: "info",
      message: `${skipped} dosya atlandı (PE değil, bozuk veya okunamadı).`,
    });
  }

  onProgress({ phase: "resolve", done: 0, total: data.length });
  const { links: allLinks, ...links } = resolveSuiteLinks(data);
  const bySource = new Map();
  for (const l of allLinks) {
    if (!bySource.has(l.sourceModuleId)) bySource.set(l.sourceModuleId, []);
    bySource.get(l.sourceModuleId).push(l);
  }
  for (const mod of data) {
    if (!mod.reused) {
      const exportLinks = (mod.exports || []).map((ex) => ({
        direction: "export",
        targetModule: null,
        symbolName: ex.name,
        ordinal: ex.ordinal,
        rva: ex.rvaNum || 0,
        kind: ex.forwarder ? "forwarder" : "export",
        confidence: 1.0,
      }));
      indexStore.replaceLinksBatch(mod.moduleId, [...(bySource.get(mod.moduleId) ?? []), ...exportLinks]);
    }
  }
  const xedges = typeof indexStore.replaceXEdgesBatch === "function"
    ? linkSuiteXEdges(indexStore, data, allLinks)
    : { linkedModules: 0, totalEdges: 0 };
  onProgress({ phase: "resolve", done: data.length, total: data.length });

  return {
    ok: true,
    dirPath,
    links,
    resolvedLinks: allLinks,
    xedges,
    ipcHints: data.flatMap(findIpcHints),
    limitations,
    modules: data.map((m) => ({
      moduleId: m.moduleId,
      path: m.path,
      displayName: m.displayName,
      arch: m.arch,
      fileSize: m.fileSize,
      functionCount: m.functionCount,
      importCount: flattenImports([...m.imports, ...m.delayImports]).length,
      exportCount: m.exports.length,
      packedLikely: m.packedLikely,
      reused: m.reused,
      limitations: m.limitations,
      peInfo: m.peInfo,
    })),
    elapsedMs: Date.now() - started,
  };
}
