// crossBoundary.js — çok katmanlı modüller arası kenar (xedges) bağlama ve sorgulama

const pick = (obj, ...keys) => {
  for (const key of keys) {
    if (obj?.[key] !== undefined && obj[key] !== null) return obj[key];
  }
  return undefined;
};

const toAddr = (value) => {
  const n = Number(value ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
};

const baseName = (value) => String(value ?? "").split(/[\\/]/).pop().toLowerCase();

const addonKey = (value) => baseName(value).replace(/\.node$/, "");

const parseEvidence = (value) => {
  if (typeof value !== "string") return value ?? {};
  try {
    return JSON.parse(value) ?? {};
  } catch {
    return { raw: value };
  }
};

function dedupeEdges(edges) {
  const unique = new Map();
  for (const edge of edges) {
    const key = JSON.stringify([
      edge.srcAddr, edge.dstModule, edge.dstAddr, edge.kind, edge.evidence?.symbol ?? null,
    ]);
    const previous = unique.get(key);
    if (!previous || edge.confidence > previous.confidence) unique.set(key, edge);
  }
  return [...unique.values()];
}

function createModuleResolver(modules) {
  const lookup = new Map();
  const add = (key, mod) => {
    if (key && !lookup.has(key)) lookup.set(key, mod);
  };
  for (const mod of modules) add(String(mod.moduleId).toLowerCase(), mod);
  for (const mod of modules) {
    add(String(mod.path ?? "").toLowerCase(), mod);
    add(String(mod.name ?? mod.displayName ?? "").toLowerCase(), mod);
  }
  for (const mod of modules) add(baseName(mod.path), mod);
  return (ref) => {
    const value = typeof ref === "object" ? pick(ref, "moduleId", "name", "displayName", "path") : ref;
    if (value === undefined || value === null || value === "") return undefined;
    const key = String(value).toLowerCase();
    return lookup.get(key) ?? lookup.get(baseName(key)) ?? lookup.get(`${key}.dll`);
  };
}

export function linkSuiteXEdges(indexStore, suiteModules = [], suiteLinks = []) {
  const resolve = createModuleResolver(suiteModules);
  const bySource = new Map();

  for (const link of suiteLinks) {
    const source = resolve(link.sourceModuleId ?? link.sourceModule);
    const target = resolve(link.targetModuleId ?? link.targetModule);
    if (!source || !target || source.moduleId === target.moduleId) continue;

    const iatRva = toAddr(link.iatRva);
    const dstAddr = toAddr(link.rva);
    const refs = iatRva
      ? indexStore.listEdges(source.moduleId, iatRva, { direction: "to", limit: 200 }) ?? []
      : [];
    const callers = [...new Set(refs.map((e) => toAddr(pick(e, "srcRva", "src_rva"))).filter(Boolean))];
    const edges = bySource.get(source.moduleId) ?? [];
    const isApiSet = link.kind === "api_set" || link.kind === "apiset_map";

    for (const srcAddr of callers.length ? callers : [iatRva]) {
      edges.push({
        srcAddr,
        dstModule: target.moduleId,
        dstAddr,
        kind: isApiSet ? "api_set" : link.delayed ? "delay_import" : "cross_import",
        confidence: dstAddr > 0 ? 0.95 : 0.7,
        evidence: {
          symbol: link.symbol || link.importedSymbol || link.symbolName || null,
          targetModule: target.name ?? target.displayName ?? baseName(target.path),
          iatRva,
        },
      });
    }
    bySource.set(source.moduleId, edges);
  }

  let totalEdges = 0;
  for (const [moduleId, edges] of bySource) {
    const unique = dedupeEdges(edges);
    indexStore.replaceXEdgesBatch(moduleId, unique);
    totalEdges += unique.length;
  }
  return { linkedModules: bySource.size, totalEdges };
}

export function linkAsarNativeXEdges(indexStore, jsModuleId, nativeModules = [], jsRefs = []) {
  const modules = new Map(nativeModules.map((mod) => [addonKey(mod.name ?? mod.displayName), mod]));
  const edges = [];

  for (const ref of jsRefs) {
    const mod = modules.get(addonKey(ref.addonName));
    if (!mod) continue;
    const exp = mod.exports?.find((item) => item.name === ref.symbol);
    const dstAddr = toAddr(exp?.rva);
    const srcAddr = toAddr(ref.srcAddr);
    edges.push({
      srcAddr,
      dstModule: mod.moduleId,
      dstAddr,
      kind: ref.kind || (srcAddr > 0 ? "napi_addon" : "module_ref"),
      confidence: dstAddr ? 0.9 : (srcAddr > 0 ? 0.65 : 0.5),
      evidence: { symbol: ref.symbol ?? null, addonName: ref.addonName, file: ref.file ?? null },
    });
  }

  const unique = dedupeEdges(edges);
  indexStore.replaceXEdgesBatch(jsModuleId, unique);
  return { linked: unique.length };
}

export function linkIl2CppXEdges(indexStore, managedModuleId, nativeModuleId, methods = []) {
  const edges = methods.filter((method) => toAddr(method.rva)).map((method) => {
    const token = toAddr(method.methodToken);
    const hasToken = token > 0;
    const symbol = [method.className, method.name].filter(Boolean).join(".");
    return {
      srcAddr: hasToken ? token : 0,
      dstModule: nativeModuleId,
      dstAddr: toAddr(method.rva),
      kind: "il2cpp_method",
      confidence: hasToken ? 0.95 : 0.65,
      evidence: hasToken ? { symbol } : { symbol, synthetic: true },
    };
  });

  const unique = dedupeEdges(edges);
  indexStore.replaceXEdgesBatch(managedModuleId, unique);
  return { linked: unique.length };
}

export function queryCrossBoundary(indexStore, moduleId, addr = null, { limit = 100 } = {}) {
  const results = [];

  for (const direction of ["from", "to"]) {
    const options = { direction, limit, ...(addr === null ? {} : { addr }) };
    const local = direction === "from" ? "src" : "dst";
    const remote = direction === "from" ? "dst" : "src";

    for (const row of indexStore.listXEdges(moduleId, options) ?? []) {
      const remoteModuleId = pick(
        row, `${remote}Module`, `${remote}ModuleId`, `${remote}_module`, `${remote}_module_id`,
      ) ?? (direction === "to" ? pick(row, "moduleId", "module_id") : undefined);
      const remoteAddr = toAddr(pick(row, `${remote}Addr`, `${remote}_addr`));
      const localAddr = toAddr(pick(row, `${local}Addr`, `${local}_addr`));
      const evidence = parseEvidence(pick(row, "evidence", "evidence_json"));
      const mod = remoteModuleId === undefined ? null : indexStore.getModuleById(remoteModuleId);
      const isToken = row.kind === "il2cpp_method" && remote === "src";
      const fn = remoteAddr && !isToken ? indexStore.getFunction(remoteModuleId, remoteAddr) : null;
      const addrKind = mod?.addrKind ?? (isToken ? "il_token" : "rva");

      results.push({
        displayName: mod?.displayName ?? mod?.display_name ?? mod?.name ?? String(remoteModuleId ?? ""),
        addrKind,
        functionName: fn?.name ?? (remote === "dst" ? evidence.symbol ?? null : null),
        direction,
        kind: row.kind,
        confidence: row.confidence,
        evidence,
        remoteModuleId,
        remoteAddr,
        localAddr,
      });
    }
  }

  return results.sort((a, b) => (b.confidence ?? 0) - (a.confidence ?? 0)).slice(0, limit);
}

export function crossBoundaryNeighbors(indexStore, moduleId, seedRvas = [], { limit = 60 } = {}) {
  const unique = new Map();

  for (const srcRva of new Set(seedRvas.map(toAddr).filter(Boolean))) {
    if (unique.size >= limit) break;
    for (const item of queryCrossBoundary(indexStore, moduleId, srcRva, { limit })) {
      const key = JSON.stringify([
        srcRva, item.remoteModuleId, item.remoteAddr, item.kind, item.direction,
        item.remoteAddr ? null : item.evidence.symbol,
      ]);
      if (unique.has(key)) continue;
      unique.set(key, {
        srcRva,
        remoteModuleId: item.remoteModuleId,
        remoteModule: item.displayName,
        remoteAddr: item.remoteAddr,
        remoteName: item.functionName,
        kind: item.kind,
        confidence: item.confidence,
        direction: item.direction,
      });
      if (unique.size >= limit) break;
    }
  }

  return [...unique.values()];
}
