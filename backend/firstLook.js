import fs from "node:fs";
import path from "node:path";

const NET_DLL = /^(?:ws2_32|wsock32|winhttp|wininet|urlmon|libcurl[\w.-]*)\.dll$/i;
// Bağlantı kurmayan yardımcılar: tek başlarına "internete bağlanır" demek değildir.
const NET_HELPER = /^(?:WSAGetLastError|WSASetLastError|WSACleanup|WSAStartup|[nh]to[nh][sl]|inet_\w+|gethostname|#(?:8|9|1[0-2]|14|15|57|11[1256])|InternetCrackUrl\w*|WinHttpCrackUrl|FindMimeFromData|CoInternet\w*)$/i;

const ABILITIES = [
  { id: "internet", hit: (i) => (NET_DLL.test(i.targetModule) && !NET_HELPER.test(i.symbolName)), names: ["ws2_32.dll", "winhttp.dll", "wininet.dll", "urlmon.dll", "WinHttpOpen", "InternetOpenW", "getaddrinfo"] },
  { id: "files", hit: (i) => /^(?:DeleteFile|RemoveDirectory|MoveFile|ReplaceFile|SHFileOperation)/.test(i.symbolName), names: ["DeleteFileW", "DeleteFileA", "MoveFileExW", "RemoveDirectoryW", "SHFileOperationW"] },
  { id: "startup", hit: (i) => /^CreateService[AW]$/.test(i.symbolName), names: ["CreateServiceW"], text: "\\CurrentVersion\\Run" },
  { id: "programs", hit: (i) => /^(?:CreateProcess|ShellExecute|WinExec)/.test(i.symbolName), names: ["CreateProcessW", "CreateProcessA", "ShellExecuteW", "ShellExecuteExW", "WinExec"] },
];
// Kanıt olarak önce asıl işi yapan işlev gösterilir.
const CLEAREST = /connect|getaddrinfo|^#4$|Open|Send|perform/i;
const SYSTEM_DIR = /[\\/]windows[\\/](?:system32|syswow64)[\\/]/i;
const MAX_EVIDENCE = 5;

/** Tam eşleşen metinler; `searchStrings` parça arar, burada bütün değer gerekir. */
function exactStrings(store, moduleId, value) {
  return store.searchStrings({ moduleId, query: value, limit: 50 }).items.filter((s) => s.value.toLowerCase() === value.toLowerCase());
}

/** İçeriği başka katmanda olan dosyalar: Windows işlevlerine bakarak "yapmıyor" denemez. */
function closedReason(store, moduleId, limitations) {
  if (limitations.some((l) => l.code === "packed_low_coverage")) return "packed";
  const has = (query) => store.searchStrings({ moduleId, query, limit: 1 }).total > 0;
  if (has("hostfxr") || has("DOTNET_BUNDLE")) return "dotnet_host";
  if (has("Go build ID:") || has("runtime.goexit")) return "go";
  return null;
}

/** Programın yanında duran ve onun kullandığı dosyalar: asıl iş onlarda olabilir. */
function companions(imports, filePath) {
  if (!filePath || SYSTEM_DIR.test(filePath)) return [];
  const dir = path.dirname(filePath);
  return [...new Set(imports.map((i) => i.targetModule).filter(Boolean))].filter((name) => fs.existsSync(path.join(dir, name))).slice(0, 20);
}

export function buildFirstLook(store, moduleId, filePath) {
  const coverage = store.getModuleCoverage(moduleId);
  if (!coverage) return { state: "unsupported", rows: [], companions: [], closed: null };
  if (coverage.stageL2 !== 1) return { state: "scanning", rows: [], companions: [], closed: null };
  const imports = store.listImports(moduleId);
  const closed = closedReason(store, moduleId, coverage.limitations);
  const complete = !closed && !coverage.l2Stats.stringsCapped;
  const near = companions(imports, filePath);
  const rows = ABILITIES.map((ability) => {
    const evidence = [];
    const hits = imports.filter(ability.hit).sort((a, b) => CLEAREST.test(b.symbolName) - CLEAREST.test(a.symbolName));
    for (const hit of hits) {
      const [edge] = hit.iatRva ? store.listEdges(moduleId, hit.iatRva, { limit: 1 }) : [];
      if (edge) evidence.push({ fnRva: edge.srcRva, siteRva: edge.siteRva, name: edge.name || "", symbol: hit.symbolName, module: hit.targetModule });
    }
    if (ability.text) {
      const found = store.searchStrings({ moduleId, query: ability.text, limit: 20 }).items;
      for (const x of store.getStringXrefCallers(moduleId, found.map((s) => s.rva), 20)) {
        evidence.push({ fnRva: x.srcRva, siteRva: null, name: x.fnName, symbol: found.find((s) => s.rva === x.strRva)?.value ?? ability.text, module: null });
      }
    }
    const trace = hits[0]?.symbolName ?? ability.names.flatMap((name) => exactStrings(store, moduleId, name))[0]?.value ?? null;
    // Aynı fonksiyondaki birden çok işlev kullanıcı için tek yerdir.
    const places = evidence.filter((e, i) => evidence.findIndex((x) => x.fnRva === e.fnRva) === i);
    const verdict = places.length ? "yes" : trace ? "trace" : complete ? "no" : "unsure";
    return { id: ability.id, verdict, trace, total: places.length, evidence: places.slice(0, MAX_EVIDENCE) };
  });
  return { state: "ready", closed, companions: near, rows };
}
