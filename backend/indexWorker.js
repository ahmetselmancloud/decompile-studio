// ELF, .NET ve JNI indeksleme: büyük dosyalarda saniyeler süren eşzamanlı ayrıştırma ana iş parçacığını durdurmasın
// diye ayrı iş parçacığında çalışır ve indeks dosyasına kendi bağlantısıyla yazar.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { BinaryIndexStore } from "./binaryIndexStore.js";
import { inspectDotnet } from "./dotnetInspector.js";
import { inspectElf, scanElfCalls } from "./elfInspector.js";
import { linkJniMethods, readDexNativeMethods } from "./jniBridge.js";
import { computeQuickFingerprint, inspectPeBinary } from "./peInspector.js";
import { extractZipEntryToFile, listZipEntries, readZipEntryBuffer } from "./zipLite.js";

const MAX_STRINGS = 500_000;
const MAX_SO_BYTES = 300 * 1024 ** 2;
const ABIS = ["arm64-v8a", "armeabi-v7a", "x86_64", "x86"];

/** İşi iş parçacığında çalıştırır; hata da sonuç olarak döner, reddetmez. */
export function runIndexJob(job, { signal = null, onProgress = () => {} } = {}) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve({ ok: false, cancelled: true });
    const worker = new Worker(fileURLToPath(import.meta.url), { workerData: job });
    const finish = (result) => {
      signal?.removeEventListener("abort", stop);
      resolve(result);
    };
    // Yarım kalan modülün stage_l2 değeri 0 kalır; sonraki açılışta baştan yazılır.
    const stop = () => {
      finish({ ok: false, cancelled: true });
      worker.terminate();
    };
    signal?.addEventListener("abort", stop, { once: true });
    worker.on("message", (m) => (m.progress ? onProgress(m.progress) : finish(m)));
    worker.on("error", (err) => finish({ ok: false, reason: err?.message || String(err) }));
    worker.on("exit", (code) => finish({ ok: false, reason: `İndeksleme beklenmedik biçimde durdu (${code}).` }));
  });
}

const isDone = (mod) => mod.reused && mod.stageL2 === 1;

/** Kod dışı bölümlerdeki yazdırılabilir metinler. */
function elfStrings(filePath, sections) {
  const out = [];
  const fd = fs.openSync(filePath, "r");
  try {
    for (const s of sections) {
      if (!/^\.(rodata|data|data\.rel\.ro)/.test(s.name) || !(s.size > 0)) continue;
      const step = 8 * 1024 ** 2;
      // 1 KB örtüşme, parça sınırına denk gelen metnin bölünmesini önler.
      for (let at = 0; at < s.size; at += step) {
        const buf = Buffer.alloc(Math.min(step + 1024, s.size - at));
        const text = buf.toString("latin1", 0, fs.readSync(fd, buf, 0, buf.length, s.offset + at));
        for (const m of text.matchAll(/[\x20-\x7e]{5,1000}/g)) {
          if (m.index >= step || (at > 0 && m.index === 0)) continue;
          if (out.length >= MAX_STRINGS) return { items: out, capped: true };
          out.push({ rva: s.rva + at + m.index, fileOffset: s.offset + at + m.index, value: m[0] });
        }
      }
    }
  } finally {
    fs.closeSync(fd);
  }
  return { items: out, capped: false };
}

export async function indexElf(store, filePath, { displayName = path.basename(filePath) } = {}) {
  const fingerprint = await computeQuickFingerprint(filePath);
  const known = store.getModuleByPath(filePath);
  const elf = inspectElf(filePath);
  if (!elf.ok) return elf;
  const summary = { moduleId: known?.id, name: displayName, arch: elf.arch, functions: elf.functions.length, elf };
  if (known?.quickFingerprint === fingerprint && known.stageL2 === 1) return { ok: true, ...summary };
  const limitations = [
    ...elf.limitations,
    { code: "elf_string_xref_missing", severity: "info", message: "ELF dosyalarında metin çapraz referansları henüz desteklenmiyor; metin araması çalışır." },
    ...(["x64", "arm64"].includes(elf.arch) ? [] : [{ code: "l2_arch_unsupported", severity: "info", message: "Bu mimaride çağrı grafiği desteklenmiyor (x64 ve arm64 desteklenir)." }]),
  ];
  const mod = store.upsertModule({
    path: filePath, displayName, format: "elf", arch: elf.arch, is64: elf.is64, imageBase: "0x0", fileSize: elf.fileSize,
    mtimeMs: fs.statSync(filePath).mtimeMs, quickFingerprint: fingerprint, pdataCoverage: elf.ehFrameCoverage, limitations,
  });
  store.replaceFunctionsBatch(mod.id, [
    ...elf.functions,
    ...elf.imports.map((i) => ({ rva: i.gotRva, name: `extern::${i.symbolName}`, nameSource: "import", isExternal: true })),
  ]);
  store.replaceFragmentsBatch(mod.id, elf.fragments);
  store.replaceLinksBatch(mod.id, [
    ...elf.imports.map((i) => ({ direction: "import", targetModule: "extern", symbolName: i.symbolName, iatRva: i.gotRva })),
    ...elf.exports.map((e) => ({ direction: "export", symbolName: e.symbolName, rva: e.rva, kind: "export" })),
    ...elf.needed.map((lib) => ({ direction: "needed", targetModule: lib, symbolName: lib, kind: "needed" })),
  ]);
  const strings = elfStrings(filePath, elf.sections);
  store.replaceStringsBatch(mod.id, strings.items);
  const scan = await scanElfCalls(filePath, elf);
  store.replaceEdgesBatch(mod.id, scan.edges.map((e) => ({ ...e, kind: e.kind === "call_import" ? "call_iat" : e.kind })));
  store.setBodyHashes(mod.id, scan.hashes);
  store.finishL2(mod.id, { codeRatio: scan.capped ? Math.min(scan.scannedRatio, 0.99) : scan.scannedRatio, stringRatio: strings.capped ? 0.99 : 1, limitations });
  return { ok: true, ...summary, moduleId: mod.id };
}

const IL_KINDS = { call: "call_direct", ldftn: "fn_pointer" };

export async function indexDotnet(store, filePath) {
  const fingerprint = await computeQuickFingerprint(filePath);
  const mod = store.upsertModule({
    path: filePath, format: "dotnet", arch: "il", imageBase: "0x0", fileSize: fs.statSync(filePath).size,
    mtimeMs: fs.statSync(filePath).mtimeMs, quickFingerprint: fingerprint, addrKind: "il_token",
  });
  if (isDone(mod)) return { ok: true, moduleId: mod.id };
  const net = await inspectDotnet(filePath);
  if (!net.ok) return net;
  const refs = Object.entries(net.memberRefs).map(([token, name]) => ({ token: Number(token), name }));
  store.replaceFunctionsBatch(mod.id, [
    ...net.methods.map((m) => ({ rva: m.token, endRva: m.token + 1, size: m.codeSize, name: m.fullName, nameSource: "metadata" })),
    ...refs.map((r) => ({ rva: r.token, name: r.name, nameSource: "memberref", isExternal: true })),
  ]);
  store.setBodyHashes(mod.id, net.methods.filter((m) => m.bodyHash).map((m) => ({ rva: m.token, hash: m.bodyHash })));
  store.replaceStringsBatch(mod.id, net.strings.map((s) => ({ rva: s.token, value: s.value, encoding: "utf16" })));
  store.replaceEdgesBatch(mod.id, [
    ...net.edges.map((e) => ({ srcRva: e.srcToken, dstRva: e.dstToken, kind: IL_KINDS[e.kind] ?? "field_ref", siteRva: e.ilOffset })),
    ...net.stringRefs.map((s) => ({ srcRva: s.srcToken, dstRva: s.stringToken, kind: "string_xref", siteRva: s.ilOffset })),
  ]);
  store.replaceLinksBatch(mod.id, refs.map((r) => {
    const cut = r.name.lastIndexOf("::");
    return { direction: "import", targetModule: r.name.slice(0, cut), symbolName: r.name.slice(cut + 2), iatRva: r.token };
  }));
  await linkPInvokes(store, mod.id, filePath, net.pinvokes);
  store.finishL2(mod.id, { codeRatio: net.limitations.some((l) => l.code === "il_edges_capped") ? 0.99 : 1, stringRatio: 1, limitations: net.limitations });
  return { ok: true, moduleId: mod.id, flavor: net.flavor, methods: net.methods.length, pinvokes: net.pinvokes.length };
}

/** DllImport → yanındaki DLL'in dışa aktarımı; DLL yoksa hedef adresi 0 kalır ve bu kanıtta yazılır. */
async function linkPInvokes(store, srcModule, filePath, pinvokes) {
  const native = new Map();
  const edges = [];
  for (const p of pinvokes) {
    const dll = path.basename(String(p.module || ""));
    if (!dll) continue;
    if (!native.has(dll)) native.set(dll, await nativeModule(store, path.join(path.dirname(filePath), /\.\w+$/.test(dll) ? dll : `${dll}.dll`), dll));
    const { moduleId, exports } = native.get(dll);
    // Windows, CharSet'e göre A/W son ekini kendisi dener.
    const symbol = [p.entryPoint, `${p.entryPoint}W`, `${p.entryPoint}A`].find((s) => exports.has(s));
    edges.push({
      srcAddr: p.token, dstModule: moduleId, dstAddr: symbol ? exports.get(symbol) : 0, kind: "pinvoke", confidence: symbol ? 1 : 0.6,
      evidence: { dll, symbol: symbol ?? p.entryPoint, resolved: Boolean(symbol) },
    });
  }
  store.replaceXEdgesBatch(srcModule, edges);
}

async function nativeModule(store, filePath, dll) {
  const exports = new Map();
  const pe = fs.existsSync(filePath) ? await inspectPeBinary(filePath).catch(() => null) : null;
  if (!pe?.ok) return { moduleId: store.upsertModule({ path: `external:${dll}`, displayName: dll, format: "external" }).id, exports };
  const mod = store.upsertModule({
    path: filePath, format: "pe", arch: pe.arch, is64: pe.is64, imageBase: pe.imageBaseHex || String(pe.imageBase),
    fileSize: pe.fileSize, mtimeMs: pe.mtimeMs, quickFingerprint: pe.quickFingerprint, limitations: pe.limitations || [],
  });
  if (!mod.reused) store.replaceFunctionsBatch(mod.id, pe.functions || []);
  for (const e of pe.exports) if (e.rvaNum) exports.set(e.name, e.rvaNum);
  return { moduleId: mod.id, exports };
}

/** APK'daki Java native metotlarını .so fonksiyonlarına bağlar. Adres: dex sırası << 16 | method_idx. */
export async function indexJni(store, { apkPaths, cacheDir }, progress = () => {}) {
  const entries = apkPaths.flatMap((apk) => listZipEntries(apk).map((e) => ({ ...e, apk })));
  const dexes = entries.filter((e) => /^classes\d*\.dex$/.test(e.name));
  const methods = [];
  const limitations = [];
  dexes.forEach((e, i) => {
    const res = readDexNativeMethods(readZipEntryBuffer(e.apk, e));
    limitations.push(...res.limitations);
    for (const m of res.methods) methods.push({ ...m, addr: i * 0x10000 + m.methodIdx });
  });
  const abi = ABIS.find((a) => entries.some((e) => e.name.startsWith(`lib/${a}/`)));
  const libs = entries.filter((e) => abi && e.name.startsWith(`lib/${abi}/`) && /(?<!\.usym|\.dbg|\.sym)\.so$/.test(e.name));

  const dex = store.upsertModule({ path: `${apkPaths[0]}!dex`, displayName: "classes.dex", format: "dex", arch: "dalvik", imageBase: "0x0", addrKind: "dex_method" });
  store.replaceFunctionsBatch(dex.id, methods.map((m) => ({ rva: m.addr, endRva: m.addr + 1, name: `${m.className}.${m.methodName}`, nameSource: "dex" })));
  const edges = [];
  const modules = [];
  const linked = new Set();
  let orphans = 0;
  for (const e of libs) {
    const name = path.posix.basename(e.name);
    if (e.uncompressedSize > MAX_SO_BYTES) {
      limitations.push({ code: "so_too_large", severity: "warning", message: `${name} çok büyük olduğu için JNI taramasına alınmadı.` });
      continue;
    }
    progress(`JNI bağları çıkarılıyor: ${name}`);
    const out = path.join(cacheDir, abi, name);
    if (!fs.existsSync(out) || fs.statSync(out).size !== e.uncompressedSize) await extractZipEntryToFile(e.apk, e, out);
    const res = await indexElf(store, out, { displayName: name });
    if (!res.ok) {
      limitations.push({ code: "so_unreadable", severity: "warning", message: `${name} okunamadı: ${res.reason}` });
      continue;
    }
    modules.push({ moduleId: res.moduleId, name, functions: res.functions });
    const jni = linkJniMethods({ dexMethods: methods, elf: res.elf });
    orphans += jni.orphanNatives.length;
    for (const l of jni.links) {
      linked.add(l.method.addr);
      edges.push({ srcAddr: l.method.addr, dstModule: res.moduleId, dstAddr: l.rva, kind: "jni_static", confidence: l.confidence, evidence: { ...l.evidence, via: l.kind, library: name } });
    }
  }
  store.replaceXEdgesBatch(dex.id, edges);
  const dynamicQueue = methods.filter((m) => !linked.has(m.addr)).map((m) => ({ method: `${m.className}.${m.methodName}`, signature: m.signature }));
  if (dynamicQueue.length) {
    limitations.push({ code: "jni_dynamic", severity: "info", message: `${dynamicQueue.length} native metodun karşılığı statik bulunamadı; çalışma anında kaydediliyor olabilir.` });
  }
  store.finishL2(dex.id, { codeRatio: 0, stringRatio: 0, limitations });
  return { ok: true, dexModuleId: dex.id, abi: abi ?? null, modules, nativeMethods: methods.length, links: edges.length, dynamicQueue: dynamicQueue.slice(0, 500), dynamicCount: dynamicQueue.length, orphanNatives: orphans, limitations };
}

const JOBS = {
  elf: async (store, job) => {
    const { elf, ...result } = await indexElf(store, job.filePath, job);
    if (!result.ok) return result;
    return { ...result, info: { buildId: elf.buildId, soname: elf.soname, needed: elf.needed, sections: elf.sections, exports: elf.exports.length, imports: elf.imports.length, ehFrameCoverage: elf.ehFrameCoverage, rttiTypes: elf.rttiTypes.slice(0, 200), registeredNatives: elf.registeredNatives.length, jniExports: elf.jniExports.length } };
  },
  dotnet: (store, job) => indexDotnet(store, job.filePath),
  jni: (store, job, progress) => indexJni(store, job, progress),
};

if (!isMainThread && workerData?.dbPath) {
  const store = new BinaryIndexStore({ dbPath: workerData.dbPath });
  let result;
  try {
    result = await JOBS[workerData.kind](store, workerData, (progress) => parentPort.postMessage({ progress }));
  } catch (err) {
    result = { ok: false, reason: err?.message || String(err) };
  } finally {
    store.close();
  }
  parentPort.postMessage(result);
}
