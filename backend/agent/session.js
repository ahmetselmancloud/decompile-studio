import fs from "node:fs";
import path from "node:path";
import { decompileTargetedWithGhidra } from "../ghidraTargeted.js";
import { extractViewRows, unwrapReaData } from "../targetResolver.js";
import { extractZipEntryToFile } from "../zipLite.js";

export async function pagedManagedTypes(o, settings, targetObj) {
  if (!o.managedTypesCache && targetObj.membersEvidenceId) {
    const collected = [...(targetObj.types || [])];
    let offset = collected.length;
    for (let page = 0; page < 8 && offset < 2000; page++) {
      const pageRes = await o.rea.callTool(settings, "inspect_analysis_view", {
        source: { kind: "retained-evidence", evidence_id: targetObj.membersEvidenceId },
        view: { kind: "managed-members", collection: "types", offset, limit: 250 },
      });
      const rows = extractViewRows(unwrapReaData(pageRes) || {});
      if (rows.length === 0) break;
      collected.push(...rows);
      offset += rows.length;
      if (rows.length < 250) break;
    }
    o.managedTypesCache = collected;
  }
  return o.managedTypesCache || targetObj.types || [];
}

export async function pagedManagedStrings(o, settings, targetObj) {
  if (!o.managedStringsCache && targetObj.membersEvidenceId) {
    const collected = [];
    let offset = 0;
    for (let page = 0; page < 6; page++) {
      const pageRes = await o.rea.callTool(settings, "inspect_analysis_view", {
        source: { kind: "retained-evidence", evidence_id: targetObj.membersEvidenceId },
        view: { kind: "managed-members", collection: "user_strings", offset, limit: 250 },
      });
      const rows = extractViewRows(unwrapReaData(pageRes) || {});
      if (rows.length === 0) break;
      collected.push(...rows);
      offset += rows.length;
      if (rows.length < 250) break;
    }
    o.managedStringsCache = collected;
  }
  return o.managedStringsCache || [];
}

export async function pagedFlutterCollection(o, settings, evidenceId, collection, cacheKey) {
  if (o[cacheKey]) return o[cacheKey];
  const collected = [];
  let offset = 0;
  for (let page = 0; page < 10 && offset < 2500; page++) {
    const res = await o.rea.callTool(settings, "inspect_analysis_view", {
      source: { kind: "retained-evidence", evidence_id: evidenceId },
      view: { kind: "dart-aot", collection, offset, limit: 250 },
    });
    const d = unwrapReaData(res) || {};
    const rows = extractViewRows(d);
    if (rows.length === 0) break;
    collected.push(...rows);
    offset += rows.length;
    if (rows.length < 250) break;
  }
  o[cacheKey] = collected;
  return collected;
}

export async function ensureAndroidIl2CppSo(o, target) {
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
  return target.il2cppSoPath;
}

/**
 * Seçilen RVA'ları Ghidra ile C sözde koduna çevirir ve doğrudan Kod Sepetim'e ekler.
 * Android (libil2cpp.so) ve PC (GameAssembly.dll) için ortaktır.
 */
export async function decompileRvas(o, { settings, target, selections, signal, emit = () => {} }) {
  if (!target?.il2cppIndex?.ok) {
    throw new Error("IL2CPP indeksi hazır değil.");
  }
  const clean = (selections || []).filter((s) => s?.rva).slice(0, 6);
  if (clean.length === 0) {
    throw new Error("Decompile edilecek RVA bulunamadı.");
  }

  const binaryPath =
    target.kind === "android"
      ? await o._ensureAndroidIl2CppSo(target)
      : target.path;
  if (!binaryPath || !fs.existsSync(binaryPath)) {
    throw new Error(`Native ikili dosya bulunamadı: ${binaryPath || "(boş)"}`);
  }

  const decResults = await decompileTargetedWithGhidra({
    settings,
    binaryPath,
    rvas: clean.map((s) => s.rva),
    il2cppIndex: target.il2cppIndex,
    indexStore: o.targetSession.binaryIndexStore,
    signal,
    onProgress: (msg) => emit("status", msg),
  });

  const rvaKey = (value) => {
    const s = String(value || "").trim().toLowerCase();
    const num = s.startsWith("0x") ? Number.parseInt(s.slice(2), 16) : Number.parseInt(s, 10);
    return Number.isFinite(num) ? `0x${num.toString(16)}` : s;
  };
  const byRva = new Map(clean.map((s) => [rvaKey(s.rva), s]));

  const functions = [];
  const parts = [];
  for (const item of decResults) {
    const key = rvaKey(item.rva);
    const picked = byRva.get(key);
    const label =
      picked?.label ||
      target.il2cppIndex.resolveAddressLabel(Number.parseInt(key.slice(2), 16)) ||
      key;
    const code = String(item.code || "");
    parts.push(`// ${label} (RVA ${item.rva})\n${code}`);
    functions.push({
      label,
      rva: item.rva,
      typeName: picked?.typeName || "",
      methodName: picked?.methodName || "",
      code,
      cached: Boolean(item.cached),
      resolvedCalls: (item.resolvedCalls || []).slice(0, 25),
      sourceHints: item.sourceHints || [],
    });
  }

  const fullCode = parts.join("\n\n// ----------------------------------------\n\n");
  if (!fullCode.trim()) {
    throw new Error("Ghidra boş kod döndürdü (RVA'lar gövdesiz veya harici olabilir).");
  }

  const title =
    functions.length === 1
      ? functions[0].label
      : `${clean[0].typeName || target.displayName} (${functions.length} metot)`;
  const artifact = o.codeStore.addArtifact({
    title,
    source: `${path.basename(binaryPath)} · ${clean.map((s) => rvaKey(s.rva)).join(", ")}`,
    language: "c",
    code: fullCode,
    meta: {
      origin: "agent",
      kind: "decompiled",
      rvas: clean.map((s) => rvaKey(s.rva)),
      labels: functions.map((f) => f.label),
    },
  });
  if (artifact) {
    o.codeStore.addToBasket(artifact.id);
    emit("code_artifact", artifact);
  }

  return { functions, artifact, code: fullCode };
}
