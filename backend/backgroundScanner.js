import { open } from "node:fs/promises";

const CHUNK = 2 * 1024 * 1024;
const OVERLAP = 16;
const MIN_LEN = 5;
const MAX_LEN = 240;

const rvaOf = (s) => (s.virtualAddress ?? s.rva ?? 0) >>> 0;
const rawOf = (s) => s.pointerToRawData ?? s.rawPointer ?? s.rawOffset ?? 0;
const sizeOf = (s) => {
  const raw = s.sizeOfRawData ?? s.rawSize ?? 0;
  return s.virtualSize ? Math.min(raw, s.virtualSize) : raw;
};
const isExec = (s) => s.executable ?? ((s.characteristics ?? 0) & 0x20000000) !== 0;
const printable = (b) => (b >= 0x20 && b <= 0x7e) || b === 0x09;

export function findContainingFunctionRva(sortedStarts, sortedEnds, rva) {
  let lo = 0;
  let hi = sortedStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (rva < sortedStarts[mid]) hi = mid - 1;
    else if (rva >= sortedEnds[mid]) lo = mid + 1;
    else return sortedStarts[mid];
  }
  return -1;
}

async function yieldOrPause(signal, shouldPause) {
  await new Promise((r) => setImmediate(r));
  while (!signal?.aborted && shouldPause()) {
    await new Promise((r) => setTimeout(r, 50));
  }
  return !signal?.aborted;
}

async function readFull(fh, buf, length, position) {
  let done = 0;
  while (done < length) {
    const { bytesRead } = await fh.read(buf, done, length - done, position + done);
    if (!bytesRead) break;
    done += bytesRead;
  }
  return done;
}

export async function extractStringsStreaming({
  fh,
  peInfo,
  signal = null,
  shouldPause = () => false,
  maxStrings = 100_000,
  maxStringBytes = 32 * 1024 * 1024,
  onProgress = () => {},
}) {
  const strings = [];
  const strRvaSet = new Set();
  const sections = (peInfo.sections || []).filter(
    (s) => !isExec(s) && /^\.?(rdata|data|rodata)$/i.test(String(s.name || "").replace(/\0+$/, "")),
  );
  const total = Math.min(
    maxStringBytes,
    sections.reduce((n, s) => n + sizeOf(s), 0),
  );
  const buf = Buffer.allocUnsafe(CHUNK);
  let scanned = 0;
  let capped = false;

  for (const s of sections) {
    const size = sizeOf(s);
    const limit = Math.min(size, maxStringBytes - scanned);
    if (limit < size) capped = true;
    const ascii = { chars: [], len: 0, start: 0 };
    const wide = { chars: [], len: 0, start: 0 };

    const flush = (st, encoding) => {
      if (st.len >= MIN_LEN && st.len <= MAX_LEN) {
        if (strings.length >= maxStrings) {
          capped = true;
        } else {
          const rva = (rvaOf(s) + st.start) >>> 0;
          strings.push({
            fileOffset: rawOf(s) + st.start,
            rva,
            encoding,
            value: String.fromCharCode(...st.chars),
          });
          strRvaSet.add(rva);
        }
      }
      st.len = 0;
      st.chars.length = 0;
    };

    const push = (st, b, pos) => {
      if (!st.len) st.start = pos;
      if (++st.len <= MAX_LEN) st.chars.push(b);
    };

    for (let off = 0; off < limit && strings.length < maxStrings; off += CHUNK) {
      if (!(await yieldOrPause(signal, shouldPause))) return { strings, strRvaSet, capped };
      const n = await readFull(fh, buf, Math.min(CHUNK, limit - off), rawOf(s) + off);
      for (let i = 0; i < n; i++) {
        const b = buf[i];
        if (printable(b)) push(ascii, b, off + i);
        else flush(ascii, "ascii");
        if ((i & 1) === 0) {
          if (i + 1 < n && printable(b) && buf[i + 1] === 0) push(wide, b, off + i);
          else flush(wide, "utf16le");
        }
      }
      scanned += n;
      onProgress(total ? Math.min(1, scanned / total) : 1);
    }
    flush(ascii, "ascii");
    flush(wide, "utf16le");
    if (strings.length >= maxStrings || scanned >= maxStringBytes) break;
  }

  if (strings.length >= maxStrings) capped = true;
  return { strings, strRvaSet, capped };
}

export async function scanE8CallsInExecutableSections({
  fh,
  peInfo,
  strRvaSet = new Set(),
  signal = null,
  shouldPause = () => false,
  maxEdges = 1_500_000,
  maxCodeBytes = 64 * 1024 * 1024,
  onProgress = () => {},
}) {
  const fns = (peInfo.functions ?? [])
    .map((f) => [f.beginRva ?? f.startRva ?? f.begin ?? f.rva, f.endRva ?? f.end])
    .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && a >= 0 && b > a)
    .sort((a, b) => a[0] - b[0]);
  const starts = Uint32Array.from(fns, (f) => f[0]);
  const ends = Uint32Array.from(fns, (f) => f[1]);
  const fnStartSet = new Set(starts);
  const edges = [];
  const seen = { call_direct: new Map(), string_xref: new Map() };
  const sections = (peInfo.sections || []).filter(isExec);
  const total = Math.min(
    maxCodeBytes,
    sections.reduce((n, s) => n + sizeOf(s), 0),
  );
  const buf = Buffer.allocUnsafe(CHUNK + OVERLAP);
  const lea = Boolean(peInfo.is64) && strRvaSet.size > 0;
  let scanned = 0;
  let edgesCapped = false;
  let codeCapped = false;

  const add = (dstRva, kind, confidence, siteRva) => {
    const srcRva = findContainingFunctionRva(starts, ends, siteRva);
    if (srcRva < 0) return;
    let dsts = seen[kind].get(srcRva);
    if (dsts?.has(dstRva)) return;
    if (edges.length >= maxEdges) {
      edgesCapped = true;
      return;
    }
    if (!dsts) seen[kind].set(srcRva, (dsts = new Set()));
    dsts.add(dstRva);
    edges.push({ srcRva, dstRva, kind, confidence, siteRva });
  };

  scan: for (const s of sections) {
    const size = sizeOf(s);
    const limit = Math.min(size, maxCodeBytes - scanned);
    if (limit < size) codeCapped = true;
    for (let off = 0; off < limit; off += CHUNK) {
      if (edgesCapped || !(await yieldOrPause(signal, shouldPause))) break scan;
      const n = await readFull(fh, buf, Math.min(CHUNK + OVERLAP, limit - off), rawOf(s) + off);
      const end = Math.min(n, CHUNK);
      const base = rvaOf(s) + off;
      for (let i = 0; i < end; i++) {
        const b0 = buf[i];
        if (b0 === 0xe8 && i + 5 <= n) {
          const target = (base + i + 5 + buf.readInt32LE(i + 1)) >>> 0;
          if (fnStartSet.has(target)) add(target, "call_direct", 0.9, (base + i) >>> 0);
        } else if (
          lea &&
          (b0 === 0x48 || b0 === 0x4c) &&
          i + 7 <= n &&
          buf[i + 1] === 0x8d &&
          (buf[i + 2] & 0xc7) === 0x05
        ) {
          const target = (base + i + 7 + buf.readInt32LE(i + 3)) >>> 0;
          if (strRvaSet.has(target)) add(target, "string_xref", 0.95, (base + i) >>> 0);
        }
      }
      scanned += end;
      onProgress(total ? Math.min(1, scanned / total) : 1);
    }
  }

  return { edges, edgesCapped, codeCapped };
}

export async function scanModuleL2({
  filePath,
  peInfo,
  moduleId,
  indexStore,
  signal = null,
  shouldPause = () => false,
  maxStrings = 100_000,
  maxEdges = 1_500_000,
  maxStringBytes = 32 * 1024 * 1024,
  maxCodeBytes = 64 * 1024 * 1024,
  onProgress = () => {},
}) {
  const t0 = Date.now();
  const limitations = [];
  let progress = 0;
  let stringCount = 0;
  let callEdgeCount = 0;
  let stringXrefCount = 0;
  let fh;

  const stage = (status, p, msg) => indexStore.setStageProgress(moduleId, "L2", status, p, msg);
  const report = (p) => {
    progress = p;
    onProgress(p);
  };
  const result = (cancelled) => ({
    ok: !cancelled,
    cancelled,
    stringCount,
    callEdgeCount,
    stringXrefCount,
    limitations,
    elapsedMs: Date.now() - t0,
  });
  const cancel = () => {
    stage("cancelled", progress, "L2 iptal edildi");
    return result(true);
  };

  try {
    stage("running", 0, "L2 string taraması");
    if (!(await yieldOrPause(signal, shouldPause))) return cancel();
    fh = await open(filePath, "r");
    const common = { fh, peInfo, signal, shouldPause };

    const str = await extractStringsStreaming({
      ...common,
      maxStrings,
      maxStringBytes,
      onProgress: (p) => report(p * 0.3),
    });
    if (signal?.aborted) return cancel();
    indexStore.replaceStringsBatch(moduleId, str.strings);
    stringCount = str.strings.length;
    if (str.capped) {
      limitations.push({ code: "l2_strings_capped", severity: "info", message: "L2 string taraması üst sınıra ulaştı." });
    }

    stage("running", 0.3, "L2 E8 çağrı & string XREF taraması");
    const code = await scanE8CallsInExecutableSections({
      ...common,
      strRvaSet: str.strRvaSet,
      maxEdges,
      maxCodeBytes,
      onProgress: (p) => report(0.3 + p * 0.7),
    });
    if (signal?.aborted) return cancel();
    indexStore.replaceEdgesBatch(moduleId, code.edges);
    for (const e of code.edges) {
      if (e.kind === "call_direct") callEdgeCount++;
      else stringXrefCount++;
    }
    if (code.edgesCapped) {
      limitations.push({ code: "l2_edges_capped", severity: "info", message: "L2 kenar taraması üst sınıra ulaştı." });
    }
    if (code.codeCapped) {
      limitations.push({ code: "l2_code_scan_capped", severity: "info", message: "L2 kod taraması bayt sınırına ulaştı." });
    }

    stage("done", 1, `${callEdgeCount} çağrı · ${stringXrefCount} string XREF`);
    indexStore.markStageL2?.(moduleId);
    report(1);
    return result(false);
  } catch (err) {
    stage("failed", progress, String(err?.message ?? err));
    throw err;
  } finally {
    await fh?.close();
  }
}
