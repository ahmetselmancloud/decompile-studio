// Decompile Studio — iki sürüm karşılaştırma.
//
// İki kaynak klasörü dosya bazında, sonra sayı ve string bazında karşılaştırır.
// "Denge değişmiş olabilir" raporu üretir; hiçbir dosya değiştirilmez.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const TEXT_EXTENSIONS = new Set([
  ".js", ".mjs", ".ts", ".json", ".xml", ".csv", ".cs", ".lua", ".smali", ".txt", ".yaml", ".yml", ".ini", ".cfg", ".pro",
]);

const NUMBER_RE = /-?\d+(?:[.,]\d+)?/g;
const STRING_RE = /"[^"\n]{4,}"/g;
const IDENT_RE = /\b_?[A-Za-z][A-Za-z0-9_]{2,}\b/g;

// Daha büyük dosyalarda yalnızca özet karşılaştırılır; sayı/string farkı çıkarılmaz.
const MAX_TOKEN_DIFF_BYTES = 32 * 1024 * 1024;

/** Dosyayı 1 MiB'lık parçalarla özetler; boyuttan bağımsız sabit bellek kullanır. */
export function hashFileSync(filePath) {
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.allocUnsafe(1024 * 1024);
  const fd = fs.openSync(filePath, "r");
  let size = 0;
  try {
    for (let n; (n = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0; size += n) hash.update(chunk.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return { hash: hash.digest("hex"), size };
}

function walkFiles(root, maxFiles) {
  const files = [];
  const stack = [root];
  while (stack.length && files.length < maxFiles) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
        continue;
      }
      if (!TEXT_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) continue;
      files.push(full);
      if (files.length >= maxFiles) break;
    }
  }
  return files;
}

function tokensOf(text) {
  return {
    numbers: (String(text).match(NUMBER_RE) || []).map((n) => n.replace(",", ".")),
    strings: (String(text).match(STRING_RE) || []).map((s) => s.slice(1, -1)),
    identifiers: (String(text).match(IDENT_RE) || []).length,
  };
}

export function compareVersions({ oldDir, newDir, maxFiles = 300 } = {}) {
  if (!oldDir || !newDir) throw new Error("İki klasör seçilmeli (eski ve yeni sürüm).");
  if (!fs.existsSync(oldDir) || !fs.existsSync(newDir)) {
    throw new Error("Seçilen klasörlerden biri bulunamadı.");
  }

  const readDir = (root) => {
    const map = new Map();
    for (const filePath of walkFiles(root, maxFiles)) {
      try {
        map.set(path.relative(root, filePath).replaceAll("\\", "/"), { filePath, ...hashFileSync(filePath) });
      } catch {
        // okunamayan dosya atlanır
      }
    }
    return map;
  };

  const oldFiles = readDir(oldDir);
  const newFiles = readDir(newDir);

  const added = [...newFiles.keys()].filter((rel) => !oldFiles.has(rel));
  const removed = [...oldFiles.keys()].filter((rel) => !newFiles.has(rel));
  const changed = [];
  for (const [rel, oldEntry] of oldFiles) {
    const newEntry = newFiles.get(rel);
    if (!newEntry || newEntry.hash === oldEntry.hash) continue;
    const tokenDiffSkipped = Math.max(oldEntry.size, newEntry.size) > MAX_TOKEN_DIFF_BYTES;
    const oldText = tokenDiffSkipped ? "" : fs.readFileSync(oldEntry.filePath, "utf8");
    const newText = tokenDiffSkipped ? "" : fs.readFileSync(newEntry.filePath, "utf8");
    const oldTokens = tokensOf(oldText);
    const newTokens = tokensOf(newText);

    const missingFrom = (list) => {
      const known = new Set(list);
      return (token) => !known.has(token);
    };
    const newNumbers = newTokens.numbers.filter(missingFrom(oldTokens.numbers));
    const removedNumbers = oldTokens.numbers.filter(missingFrom(newTokens.numbers));
    const newStrings = newTokens.strings.filter(missingFrom(oldTokens.strings));

    changed.push({
      path: rel,
      kind: path.extname(rel).slice(1),
      numberDiffs: newNumbers.slice(0, 30),
      removedNumbers: removedNumbers.slice(0, 30),
      stringDiffs: newStrings.slice(0, 20),
      identifierCount: newTokens.identifiers,
      ...(tokenDiffSkipped ? { tokenDiffSkipped } : {}),
    });
  }

  const balanceSuspect = changed.filter(
    (entry) => entry.tokenDiffSkipped || entry.numberDiffs.length > 0 || entry.removedNumbers.length > 0,
  );

  return {
    oldDir,
    newDir,
    filesCompared: Math.min(oldFiles.size, maxFiles) + Math.min(newFiles.size, maxFiles),
    added,
    removed,
    changed,
    balanceSuspect,
    verdict: balanceSuspect.length > 0 ? "denge değişmiş olabilir" : "denklik farkı yok",
  };
}

export function renderVersionDiffMarkdown(report) {
  const lines = [
    `# Sürüm Karşılaştırma`,
    `Eski: ${report.oldDir}`,
    `Yeni: ${report.newDir}`,
    `Karşılaştırılan dosya: ${report.filesCompared}`,
    `Eklenen: ${report.added.length} · Silinen: ${report.removed.length} · Değişen: ${report.changed.length}`,
    `Sonuç: **${report.verdict}**`,
    "",
  ];
  for (const entry of report.changed.slice(0, 50)) {
    lines.push(`## ${entry.path}`);
    if (entry.tokenDiffSkipped) lines.push("- Dosya 32 MB'tan büyük: değişti, ancak sayı/string farkı çıkarılmadı.");
    if (entry.numberDiffs.length) lines.push(`- Yeni sayılar: ${entry.numberDiffs.join(", ")}`);
    if (entry.removedNumbers.length) lines.push(`- Giden sayılar: ${entry.removedNumbers.join(", ")}`);
    if (entry.stringDiffs.length) lines.push(`- Yeni stringler: ${entry.stringDiffs.map((s) => JSON.stringify(s)).join(" · ")}`);
    lines.push("");
  }
  return lines.join("\n");
}
