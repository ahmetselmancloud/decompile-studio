import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WORKSPACE_DIR } from "../config/defaults.js";
import { computeDynamicHeapGb, spawnGuardedProcess } from "./workerGuard.js";

export const DECOMP_CACHE_VERSION = 3;
export const OVERSIZED_FN_BYTES = 65536;
export const DECOMPILE_TIMEOUT_SECS = 20;

export const FAST_ANALYSIS_SCRIPT_SOURCE = `import ghidra.app.script.GhidraScript;
import java.util.Map;

public class ReaFastAnalysis extends GhidraScript {
    private static final String[] SLOW = {
        "Decompiler Switch Analysis",
        "Decompiler Parameter ID",
        "Aggressive Instruction Finder",
        "Embedded Media"
    };

    @Override
    public void run() throws Exception {
        Map<String, String> options = getCurrentAnalysisOptionsAndValues(currentProgram);
        for (String name : SLOW) {
            if (options.containsKey(name)) {
                setAnalysisOption(currentProgram, name, "false");
            }
        }
    }
}
`;

/**
 * Windows'ta .bat dosyasını çalıştırmak için cmd.exe'nin tam yolunu bulur.
 */
export function resolveWindowsCommandShell(env = process.env) {
  const root = env.SystemRoot || env.windir || "C:\\Windows";
  const candidates = [env.ComSpec, path.join(root, "System32", "cmd.exe")].filter(Boolean);
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // try next candidate
    }
  }
  return "cmd.exe";
}

const JAVA_SCRIPT_SOURCE = `import ghidra.app.script.GhidraScript;
import ghidra.app.cmd.disassemble.DisassembleCommand;
import ghidra.app.cmd.function.CreateFunctionCmd;
import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileResults;
import ghidra.program.model.address.Address;
import ghidra.program.model.address.AddressSet;
import ghidra.program.model.listing.Function;
import ghidra.program.model.listing.FunctionManager;
import ghidra.program.model.listing.FlowOverride;
import ghidra.program.model.listing.Instruction;
import ghidra.program.model.listing.InstructionIterator;
import ghidra.program.model.listing.Listing;
import ghidra.program.model.symbol.FlowType;
import ghidra.program.model.symbol.SourceType;

public class DecompileTargeted extends GhidraScript {
    private void prepareFunction(Function fn) {
        if (fn == null) return;
        Listing listing = currentProgram.getListing();
        FunctionManager fm = currentProgram.getFunctionManager();
        for (int pass = 0; pass < 2; pass++) {
            InstructionIterator it = listing.getInstructions(fn.getBody(), true);
            while (it.hasNext()) {
                Instruction ins = it.next();
                FlowType ft = ins.getFlowType();
                if (ft.isJump() && !ft.isConditional() && !ins.getAddress().equals(fn.getEntryPoint()) && ins.getReferencesFrom().length > 0) {
                    Address to = ins.getReferencesFrom()[0].getToAddress();
                    if (to != null && to.isMemoryAddress() && !fn.getBody().contains(to)) {
                        try {
                            ins.setFlowOverride(FlowOverride.CALL_RETURN);
                        } catch (Exception ignored) {}
                    }
                }
                if ((ft.isCall() || (ft.isJump() && !ft.isConditional())) && ins.getReferencesFrom().length > 0) {
                    Address to = ins.getReferencesFrom()[0].getToAddress();
                    if (to == null || !to.isMemoryAddress() || fn.getBody().contains(to)) continue;
                    if (fm.getFunctionAt(to) == null) {
                        if (listing.getInstructionAt(to) == null) {
                            DisassembleCommand d = new DisassembleCommand(to, new AddressSet(to, to), false);
                            d.enableCodeAnalysis(false);
                            d.applyTo(currentProgram, monitor);
                        }
                        Instruction ti = listing.getInstructionAt(to);
                        Address endAddr = (ti != null) ? ti.getMaxAddress() : to;
                        try {
                            Function tf = fm.createFunction(null, to, new AddressSet(to, endAddr), SourceType.ANALYSIS);
                            if (tf != null) {
                                tf.setNoReturn(false);
                                tf.setComment("REA_STUB");
                            }
                        } catch (Exception ignored) {}
                    }
                }
            }
        }
    }

    @Override
    public void run() throws Exception {
        String[] args = getScriptArgs();
        if (args == null || args.length == 0) {
            return;
        }
        String joined = String.join(",", args);
        String[] tokens = joined.split("[,;\\\\s]+");
        boolean forceOversized = false;

        long imageBaseOffset = currentProgram.getImageBase().getOffset();
        DecompInterface ifc = new DecompInterface();
        ifc.openProgram(currentProgram);
        try {
            for (String raw : tokens) {
                String clean = raw.trim();
                if (clean.isEmpty()) continue;
                if ("FORCE_OVERSIZED".equalsIgnoreCase(clean)) {
                    forceOversized = true;
                    continue;
                }
                try {
                    long rva = clean.startsWith("0x") || clean.startsWith("0X")
                        ? Long.parseUnsignedLong(clean.substring(2), 16)
                        : Long.parseUnsignedLong(clean, 16);
                    Address addr = currentProgram.getImageBase().add(rva);
                    Function existingFn = getFunctionAt(addr);
                    if (existingFn != null && "REA_STUB".equals(existingFn.getComment())) {
                        currentProgram.getFunctionManager().removeFunction(addr);
                        existingFn = null;
                    }
                    if (existingFn == null) {
                        AddressSet scope = new AddressSet(addr, addr.add(0x10000));
                        DisassembleCommand dis = new DisassembleCommand(addr, scope, true);
                        dis.enableCodeAnalysis(false);
                        dis.applyTo(currentProgram, monitor);
                        CreateFunctionCmd cf = new CreateFunctionCmd(addr);
                        cf.applyTo(currentProgram, monitor);
                    }
                    Function fn = getFunctionAt(addr);
                    if (fn != null && "REA_STUB".equals(fn.getComment())) {
                        fn.setComment(null);
                    }
                    if (fn == null) {
                        println("===REA_FN_ERROR===" + clean.toLowerCase() + "|no_function|Fonksiyon siniri olusturulamadi");
                        continue;
                    }
                    long fnSize = fn.getBody().getNumAddresses();
                    if (!forceOversized && fnSize > ${OVERSIZED_FN_BYTES}) {
                        println("===REA_FN_DEFERRED===" + clean.toLowerCase() + "|oversized_function|" + fnSize);
                        continue;
                    }
                    prepareFunction(fn);
                    String body = String.valueOf(fn.getBody());
                    DecompileResults res = ifc.decompileFunction(fn, ${DECOMPILE_TIMEOUT_SECS}, monitor);
                    if (res != null && res.decompileCompleted() && res.getDecompiledFunction() != null) {
                        println("===REA_FN_START===" + clean.toLowerCase() + "|" + Long.toHexString(imageBaseOffset) + "|" + body);
                        println(res.getDecompiledFunction().getC());
                        println("===REA_FN_END===" + clean.toLowerCase());
                    } else {
                        String code = (res != null && res.isTimedOut()) ? "timeout" : "decompile_error";
                        String msg = (res != null && res.getErrorMessage() != null)
                            ? res.getErrorMessage().replaceAll("[\\\\r\\\\n]+", " ")
                            : "bilinmiyor";
                        println("===REA_FN_ERROR===" + clean.toLowerCase() + "|" + code + "|" + msg);
                    }
                } catch (Exception ex) {
                    String msg = String.valueOf(ex.getMessage()).replaceAll("[\\\\r\\\\n]+", " ");
                    println("===REA_FN_ERROR===" + clean.toLowerCase() + "|exception|" + msg);
                }
            }
        } finally {
            ifc.dispose();
        }
    }
}
`;

const projectQueues = new Map();

function enqueueForProject(key, taskFn) {
  const prev = projectQueues.get(key) || Promise.resolve();
  const next = prev.then(taskFn, taskFn);
  projectQueues.set(
    key,
    next.catch(() => {}),
  );
  return next;
}

export function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (d) => hash.update(d));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

export async function quickFileFingerprint(filePath) {
  const handle = await fs.promises.open(filePath, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    const len = Math.min(size, 65536);
    const hash = crypto.createHash("sha256").update(`${size}:${Math.trunc(mtimeMs)}:`);
    for (const pos of [0, Math.max(0, size - len)]) {
      const buf = Buffer.alloc(len);
      const { bytesRead } = await handle.read(buf, 0, len, pos);
      hash.update(buf.subarray(0, bytesRead));
    }
    return hash.digest("hex").slice(0, 16);
  } finally {
    await handle.close();
  }
}

function normalizeRvaHex(rvaInput) {
  const s = String(rvaInput || "").trim().toLowerCase();
  const num = s.startsWith("0x") ? Number.parseInt(s.slice(2), 16) : Number(rvaInput);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`Geçersiz RVA adresi: ${rvaInput}`);
  }
  return `0x${num.toString(16)}`;
}

function sanitizeCIdentifier(label) {
  return (
    String(label || "")
      .replaceAll("::", "__")
      .replace(/[^A-Za-z0-9_]/g, "_")
      .replace(/^_+/, "")
      .slice(0, 72) || "fn_resolved"
  );
}

export function enrichGhidraC(rawC, imageBaseHex, il2cppIndex) {
  if (!rawC) return { code: "", resolvedCalls: [], sourceHints: [] };
  const imageBase = imageBaseHex ? Number.parseInt(imageBaseHex, 16) : 0;
  const resolvedCalls = [];
  const seenCalls = new Set();
  const sourceHints = new Set();

  const strippedRaw = rawC
    .replace(
      /\/\*\s*WARNING:\s*(?:Removing unreachable block|Possible PIC construction|Globals starting with|Restarting|Type propagation|Subroutine does not return|Treating indirect jump)[\s\S]*?\*\/[ \t]*\r?\n?/g,
      "",
    )
    .replace(/^[ \t]+\r?$/gm, "")
    .replace(/\n{3,}/g, "\n\n");

  const code = strippedRaw.replace(/\b(?:func_0x|FUN_)([0-9a-fA-F]{5,16})\b/g, (full, hex) => {
    const absAddr = Number.parseInt(hex, 16);
    if (!Number.isFinite(absAddr)) return full;
    const rva = absAddr >= imageBase ? absAddr - imageBase : absAddr;
    const label = il2cppIndex?.resolveAddressLabel?.(rva);
    if (!label) return `${full}_rva_0x${rva.toString(16)}`;

    const usym = il2cppIndex?.lookupSourceAtRva?.(rva);
    if (usym?.file) sourceHints.add(`${usym.file}:${usym.line}`);
    if (!seenCalls.has(label)) {
      seenCalls.add(label);
      resolvedCalls.push({ rva: `0x${rva.toString(16)}`, label });
    }
    return `${sanitizeCIdentifier(label)} /* 0x${rva.toString(16)} */`;
  });

  return {
    code: code.trim(),
    resolvedCalls,
    sourceHints: [...sourceHints].slice(0, 20),
  };
}

export function parseHeadlessOutput(stdout) {
  const results = new Map();
  const lines = String(stdout || "").split(/\r?\n/);
  let cur = null;

  for (let line of lines) {
    const prefixIdx = line.indexOf("DecompileTargeted.java> ");
    if (prefixIdx >= 0) {
      line = line.slice(prefixIdx + "DecompileTargeted.java> ".length);
    }
    const trimmed = line.replace(/\(GhidraScript\)\s*$/, "").trim();

    const startMatch = /^===REA_FN_START===([0-9a-fx]+)\|([0-9a-f]*)\|(.*)$/i.exec(trimmed);
    if (startMatch) {
      cur = {
        rva: normalizeRvaHex(startMatch[1]),
        imageBaseHex: startMatch[2] || "0",
        body: startMatch[3] || "",
        codeLines: [],
      };
      continue;
    }

    const endMatch = /^===REA_FN_END===([0-9a-fx]*)/i.exec(trimmed);
    if (endMatch && cur) {
      results.set(cur.rva, {
        rva: cur.rva,
        status: "ok",
        imageBaseHex: cur.imageBaseHex,
        body: cur.body,
        rawC: cur.codeLines.join("\n").replace(/\(GhidraScript\)\s*$/, "").trim(),
      });
      cur = null;
      continue;
    }

    const deferredMatch = /^===REA_FN_DEFERRED===([0-9a-fx]+)\|([^|]*)\|(\d*)/i.exec(trimmed);
    if (deferredMatch) {
      const rva = normalizeRvaHex(deferredMatch[1]);
      results.set(rva, {
        rva,
        status: "deferred",
        reason: deferredMatch[2] || "oversized_function",
        byteSize: Number(deferredMatch[3] || 0),
      });
      cur = null;
      continue;
    }

    const errMatch = /^===REA_FN_ERROR===([0-9a-fx]+)\|([^|]*)\|(.*)$/i.exec(trimmed);
    if (errMatch) {
      const rva = normalizeRvaHex(errMatch[1]);
      results.set(rva, {
        rva,
        status: "error",
        errorCode: errMatch[2] || "decompile_error",
        errorMessage: (errMatch[3] || "").trim(),
      });
      cur = null;
      continue;
    }

    if (cur) {
      cur.codeLines.push(line);
    }
  }
  return results;
}

function createJsonCacheAdapter(decompCachePath) {
  const load = () => {
    try {
      return fs.existsSync(decompCachePath)
        ? JSON.parse(fs.readFileSync(decompCachePath, "utf8")) || {}
        : {};
    } catch {
      return {};
    }
  };
  const save = (obj) => {
    const tmp = `${decompCachePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, decompCachePath);
  };
  return {
    getDecompileCache(key) {
      const entry = load()[key];
      if (!entry) return { hit: false, quarantined: false, failCount: 0, code: "", meta: {} };
      return {
        hit: Boolean(entry.rawC && entry.v === DECOMP_CACHE_VERSION),
        quarantined: Boolean(entry.quarantined),
        failCount: Number(entry.failCount || 0),
        errorCode: entry.errorCode || null,
        code: entry.rawC || "",
        meta: { imageBaseHex: entry.imageBaseHex || "0", body: entry.body || "" },
      };
    },
    putDecompileSuccess({ cacheKey, code, meta = {} }) {
      const obj = load();
      obj[cacheKey] = {
        rawC: code,
        imageBaseHex: meta.imageBaseHex || "0",
        body: meta.body || "",
        v: DECOMP_CACHE_VERSION,
        failCount: 0,
        quarantined: false,
      };
      save(obj);
    },
    recordDecompileFailure({ cacheKey, errorCode = "error", quarantineThreshold = 2 }) {
      const obj = load();
      const prev = obj[cacheKey] || {};
      const failCount = Number(prev.failCount || 0) + 1;
      const quarantined = failCount >= quarantineThreshold;
      obj[cacheKey] = { ...prev, v: DECOMP_CACHE_VERSION, failCount, quarantined, errorCode };
      save(obj);
      return { failCount, quarantined, errorCode };
    },
  };
}

/**
 * Yerel Ghidra headless aracını kullanarak hedeflenen RVA fonksiyonlarını
 * hızlı pre-script + dinamik heap + Windows Job Object + karantina korumasıyla C koduna çevirir.
 */
export async function decompileTargetedWithGhidra({
  settings,
  binaryPath,
  rvas,
  il2cppIndex = null,
  indexStore = null,
  forceOversized = false,
  signal = null,
  onProgress = () => {},
  timeoutMs = 150_000,
}) {
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    throw new Error(`Native ikili dosya bulunamadı: ${binaryPath}`);
  }
  const ghidraDir = settings?.ghidraInstallDir;
  const headlessBat = ghidraDir
    ? path.join(ghidraDir, "support", process.platform === "win32" ? "analyzeHeadless.bat" : "analyzeHeadless")
    : "";
  if (!headlessBat || !fs.existsSync(headlessBat)) {
    throw new Error(
      `Ghidra kurulumu bulunamadı (${ghidraDir || "boş"}). Ayarlar -> GHIDRA_INSTALL_DIR yolunu kontrol edin.`,
    );
  }

  const normalizedRvas = [...new Set((rvas || []).map(normalizeRvaHex))].slice(0, 6);
  if (normalizedRvas.length === 0) {
    throw new Error("Decompile edilecek en az bir RVA adresi gerekli.");
  }

  const fingerprint = await quickFileFingerprint(binaryPath);
  const cacheBase = path.join(WORKSPACE_DIR, "ghidra-cache", fingerprint);
  const scriptsDir = path.join(WORKSPACE_DIR, "ghidra-cache", "_scripts");
  const scriptPath = path.join(scriptsDir, "DecompileTargeted.java");
  const fastScriptPath = path.join(scriptsDir, "ReaFastAnalysis.java");
  const decompCachePath = path.join(cacheBase, "decomp-cache.json");
  const importedMarker = path.join(cacheBase, `.imported.v${DECOMP_CACHE_VERSION}.ok`);

  fs.mkdirSync(cacheBase, { recursive: true });
  fs.mkdirSync(scriptsDir, { recursive: true });
  if (!fs.existsSync(scriptPath) || fs.readFileSync(scriptPath, "utf8") !== JAVA_SCRIPT_SOURCE) {
    fs.writeFileSync(scriptPath, JAVA_SCRIPT_SOURCE, "utf8");
  }
  if (!fs.existsSync(fastScriptPath) || fs.readFileSync(fastScriptPath, "utf8") !== FAST_ANALYSIS_SCRIPT_SOURCE) {
    fs.writeFileSync(fastScriptPath, FAST_ANALYSIS_SCRIPT_SOURCE, "utf8");
  }

  const store = indexStore || createJsonCacheAdapter(decompCachePath);
  const keyOf = (rva) => `ghidra:v${DECOMP_CACHE_VERSION}:${fingerprint}:${rva}`;
  // `rva` yerine "module" içe aktarma hatasını modül düzeyinde kaydeder.
  const recordFailure = (rva, errorCode, meta = {}) =>
    store.recordDecompileFailure({
      cacheKey: keyOf(rva),
      moduleFingerprint: fingerprint,
      rva,
      analyzer: "ghidra",
      errorCode,
      meta,
    });
  const saveSuccess = (item) =>
    store.putDecompileSuccess({
      cacheKey: keyOf(item.rva),
      moduleFingerprint: fingerprint,
      rva: item.rva,
      analyzer: "ghidra",
      analyzerVersion: `v${DECOMP_CACHE_VERSION}`,
      code: item.rawC,
      meta: { imageBaseHex: item.imageBaseHex, body: item.body },
    });
  const outMap = new Map();
  const pending = [];

  for (const rva of normalizedRvas) {
    const hit = store.getDecompileCache(keyOf(rva));
    if (hit?.quarantined) {
      outMap.set(rva, {
        rva,
        cached: true,
        quarantined: true,
        body: "",
        code: `/* ${rva} tekrarlayan zaman aşımı/hata nedeniyle karantinaya alındı */`,
        resolvedCalls: [],
        sourceHints: [],
        limitations: [
          {
            code: "quarantined",
            severity: "warning",
            message: `${rva} fonksiyonu tekrarlayan hatalar nedeniyle karantinada.`,
          },
        ],
      });
    } else if (hit?.hit && hit.code) {
      const enriched = enrichGhidraC(hit.code, hit.meta?.imageBaseHex || "0", il2cppIndex);
      outMap.set(rva, { rva, cached: true, body: hit.meta?.body || "", ...enriched });
    } else {
      pending.push(rva);
    }
  }

  if (pending.length === 0) {
    return normalizedRvas.map((r) => outMap.get(r));
  }

  await enqueueForProject(cacheBase, async () => {
    const stillMissing = [];
    for (const rva of pending) {
      const hit = store.getDecompileCache(keyOf(rva));
      if (hit?.quarantined) {
        outMap.set(rva, {
          rva,
          cached: true,
          quarantined: true,
          body: "",
          code: `/* ${rva} karantinaya alındı */`,
          resolvedCalls: [],
          sourceHints: [],
          limitations: [{ code: "quarantined", severity: "warning", message: `${rva} karantinada.` }],
        });
      } else if (hit?.hit && hit.code) {
        const enriched = enrichGhidraC(hit.code, hit.meta?.imageBaseHex || "0", il2cppIndex);
        outMap.set(rva, { rva, cached: true, body: hit.meta?.body || "", ...enriched });
      } else {
        stillMissing.push(rva);
      }
    }
    if (stillMissing.length === 0) return;

    const projName = "target_proj";
    const binName = path.basename(binaryPath);
    const hasExisting =
      fs.existsSync(importedMarker) && fs.existsSync(path.join(cacheBase, `${projName}.gpr`));

    if (!hasExisting) {
      for (const f of [`${projName}.gpr`, `${projName}.rep`, ".imported.ok", "analysed.ok"]) {
        fs.rmSync(path.join(cacheBase, f), { recursive: true, force: true });
      }
    }

    onProgress(
      hasExisting
        ? `Ghidra sıcak oturumla ${stillMissing.length} fonksiyon C koduna çevriliyor...`
        : `Ghidra ilk kez ${binName} indeksliyor ve fonksiyonları çeviriyor...`,
    );

    const scriptArg = `${forceOversized ? "FORCE_OVERSIZED," : ""}${stillMissing.join(",")}`;
    const args = hasExisting
      ? [
          cacheBase,
          projName,
          "-process",
          binName,
          "-noanalysis",
          "-readOnly",
          "-scriptPath",
          scriptsDir,
          "-postScript",
          "DecompileTargeted.java",
          scriptArg,
        ]
      : [
          cacheBase,
          projName,
          "-import",
          binaryPath,
          "-preScript",
          "ReaFastAnalysis.java",
          "-noanalysis",
          "-scriptPath",
          scriptsDir,
          "-postScript",
          "DecompileTargeted.java",
          scriptArg,
        ];

    const binarySize = fs.statSync(binaryPath).size;
    const heapGb = computeDynamicHeapGb(binarySize);
    const env = { ...process.env };
    if (!env.MAXMEM) env.MAXMEM = `${heapGb}G`;
    if (settings?.javaHome && fs.existsSync(settings.javaHome)) {
      env.JAVA_HOME = settings.javaHome;
      const javaBin = path.join(settings.javaHome, "bin");
      if (fs.existsSync(javaBin)) {
        env.PATH = `${javaBin}${path.delimiter}${env.PATH || ""}`;
      }
    }
    delete env.ELECTRON_RUN_AS_NODE;

    const quoteCmdArg = (s) => {
      const str = String(s);
      if (/[\r\n"&|<>^%]/.test(str)) {
        throw new Error(`Ghidra komut argümanı güvensiz karakter içeriyor: ${str}`);
      }
      return `"${str}"`;
    };

    const useWinShell = process.platform === "win32";
    const spawnCmd = useWinShell ? resolveWindowsCommandShell(env) : headlessBat;
    const spawnArgs = useWinShell
      ? ["/d", "/s", "/c", `"${[headlessBat, ...args].map(quoteCmdArg).join(" ")}"`]
      : args;

    if (useWinShell) {
      env.ComSpec = spawnCmd;
      if (path.isAbsolute(spawnCmd)) {
        const shellDir = path.dirname(spawnCmd);
        const pathParts = String(env.PATH || "").split(path.delimiter);
        if (!pathParts.some((part) => part.toLowerCase() === shellDir.toLowerCase())) {
          env.PATH = `${shellDir}${path.delimiter}${env.PATH || ""}`;
        }
      }
    }

    const res = await spawnGuardedProcess(spawnCmd, spawnArgs, {
      env,
      timeoutMs,
      signal,
      memoryLimitMb: (heapGb + 2) * 1024,
      windowsVerbatimArguments: useWinShell,
      useJobObject: true,
    });

    if (res.aborted) throw new Error("İşlem kullanıcı tarafından durduruldu.");
    if (res.timedOut) {
      const secs = Math.round(timeoutMs / 1000);
      const partial = parseHeadlessOutput(res.stdout);
      for (const item of partial.values()) if (item.status === "ok" && item.rawC) saveSuccess(item);
      // Fonksiyonlar sırayla işlenir: takılan, sonucu olmayan ilk fonksiyondur. İçe aktarma
      // bitmeden süre dolduysa suç modülündür; sağlam fonksiyonlar karantinaya girmemeli.
      const stuck = hasExisting || partial.size > 0 ? stillMissing.find((rva) => !partial.has(rva)) : null;
      if (stuck) recordFailure(stuck, "timeout");
      else recordFailure("module", "import_timeout");
      throw new Error(
        stuck
          ? `Ghidra hedef decompile zaman aşımına uğradı (${stuck}, ${secs} sn).`
          : `Ghidra modülü içe aktarırken zaman aşımına uğradı (${secs} sn).`,
      );
    }
    if (res.oomSuspected) {
      if (!hasExisting) recordFailure("module", "import_oom");
      throw new Error(`Ghidra bellek tavanını aştı (${heapGb + 2} GB Job Object limiti).`);
    }

    const parsed = parseHeadlessOutput(res.stdout);
    if (res.code !== 0 && parsed.size === 0) {
      throw new Error(
        `Ghidra headless hatası (kod=${res.code}): ${(res.stderr || res.stdout).slice(-600)}`,
      );
    }

    if (!hasExisting && parsed.size > 0 && fs.existsSync(path.join(cacheBase, `${projName}.gpr`))) {
      const stamp = new Date().toISOString();
      fs.writeFileSync(importedMarker, stamp, "utf8");
      fs.writeFileSync(path.join(cacheBase, "analysed.ok"), stamp, "utf8");
    }

    for (const rva of stillMissing) {
      const item = parsed.get(rva);
      if (item?.status === "ok" && item.rawC) {
        saveSuccess(item);
        const enriched = enrichGhidraC(item.rawC, item.imageBaseHex, il2cppIndex);
        outMap.set(rva, { rva, cached: false, body: item.body || "", ...enriched });
      } else if (item?.status === "deferred") {
        outMap.set(rva, {
          rva,
          cached: false,
          deferred: true,
          body: "",
          code: `/* ${rva} fonksiyonu > 64 KiB (${item.byteSize} bayt) olduğu için ertelendi */`,
          resolvedCalls: [],
          sourceHints: [],
          limitations: [
            {
              code: "oversized_deferred",
              severity: "info",
              message: `Fonksiyon ${item.byteSize} bayt (> 64 KiB) olduğu için otomatik decompile ertelendi.`,
            },
          ],
        });
      } else {
        const errorCode = item?.errorCode || "no_output";
        const errorMessage = item?.errorMessage || "Ghidra çıktısı üretilemedi";
        const fail = recordFailure(rva, errorCode, { errorMessage });
        outMap.set(rva, {
          rva,
          cached: false,
          quarantined: Boolean(fail?.quarantined),
          body: "",
          code: `/* ${rva} için Ghidra hatası (${errorCode}): ${errorMessage} */`,
          resolvedCalls: [],
          sourceHints: [],
          limitations: [
            {
              code: fail?.quarantined ? "quarantined" : errorCode,
              severity: "warning",
              message: fail?.quarantined
                ? `${rva} tekrarlayan hata nedeniyle karantinaya alındı.`
                : errorMessage,
            },
          ],
        });
      }
    }
  });

  return normalizedRvas.map((r) => outMap.get(r));
}
