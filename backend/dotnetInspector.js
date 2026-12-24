import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { setImmediate as yieldLoop } from "node:timers/promises";
import { openClrImage } from "./dotnetMetadata.js";
import { spawnGuardedProcess } from "./workerGuard.js";

const MAX_FILE = 512 * 1024 * 1024;
const MAX_ROWS = 1 << 21;
const MAX_NAME = 1024;
const MAX_STRING_CHARS = 32 * 1024 * 1024;

// İşlenen (operand) boyutları; 255 = tanımsız opcode
function sizeTable(spec) {
  const t = new Uint8Array(256).fill(255);
  for (const [size, list] of spec) {
    for (const part of list.split(" ")) {
      const [a, b = a] = part.split("-").map((x) => parseInt(x, 16));
      t.fill(size, a, b + 1);
    }
  }
  return t;
}
const ONE = sizeTable([
  [0, "00-0d 14-1e 25-26 2a 46-6e 76 7a 82-8b 8e 90-a2 b3-ba c3 d1-dc df-e0"],
  [1, "0e-13 1f 2b-37 de"],
  [4, "20 22 27-29 38-45 6f-75 79 7b-81 8c-8d 8f a3-a5 c2 c6 d0 dd"],
  [8, "21 23"],
]);
const TWO = sizeTable([[0, "00-05 0f 11 13-14 17-18 1a 1d-1e"], [1, "12 19"], [2, "09-0e"], [4, "06-07 15-16 1c"]]);
const KINDS = new Map([
  [0x27, "call"], [0x28, "call"], [0x6f, "call"], [0x73, "call"],
  [0xfe06, "ldftn"], [0xfe07, "ldftn"], [0x7e, "ldsfld"], [0x7f, "ldsfld"], [0x80, "stsfld"],
]);

/** 4 baytlık işleneni belirteç olmayan komutlar: sabitler ve dallanmalar. */
const isToken = (op) => !(op === 0x20 || op === 0x22 || (op >= 0x38 && op <= 0x45) || op === 0xdd);

// Sıkıştırılmış tamsayı: [değer, yeni konum] veya null
function compressed(b, p) {
  if (p >= b.length) return null;
  const x = b[p];
  if (!(x & 0x80)) return [x, p + 1];
  if ((x & 0xc0) === 0x80) return p + 2 <= b.length ? [((x & 0x3f) << 8) | b[p + 1], p + 2] : null;
  if ((x & 0xe0) === 0xc0 && p + 4 <= b.length) return [b.readUInt32BE(p) & 0x1fffffff, p + 4];
  return null;
}

export async function inspectDotnet(filePath, { maxEdges = 5_000_000 } = {}) {
  try {
    const st = await fs.promises.stat(filePath);
    if (!st.isFile()) return { ok: false, reason: "Yol normal bir dosya değil." };
    if (st.size > MAX_FILE) return { ok: false, reason: "Dosya 512 MB sınırını aşıyor." };
    const buf = await fs.promises.readFile(filePath);
    const clr = openClrImage(buf);
    if (!clr) return { ok: false, reason: "Geçerli bir .NET (CLR) imajı değil." };
    return await analyze(buf, clr, maxEdges);
  } catch (e) {
    return { ok: false, reason: `.NET analizi başarısız: ${String(e?.message ?? e).slice(0, 300)}` };
  }
}

async function analyze(buf, clr, maxEdges) {
  const limitations = [];
  const limit = (code, severity, message) => limitations.push({ code, severity, message });
  let clipped = false;
  const rowCap = Math.min(MAX_ROWS, buf.length);
  const count = (id) => {
    const n = clr.rows?.[id] >>> 0;
    if (n > rowCap) clipped = true;
    return Math.min(n, rowCap);
  };
  const R = (id, n) => {
    if (!(n >= 1 && n <= count(id))) return null;
    try { return clr.row(id, n) || null; } catch { return null; }
  };
  const strCache = new Map();
  const S = (off) => {
    let s = strCache.get(off);
    if (s === undefined) {
      try { s = String(clr.str(off) ?? "").slice(0, MAX_NAME); } catch { s = ""; }
      strCache.set(off, s);
    }
    return s;
  };
  const B = (off) => {
    try { return clr.blob(off) || Buffer.alloc(0); } catch { return Buffer.alloc(0); }
  };
  const join = (ns, name) => (ns ? `${ns}.${name}` : name);

  const enclosing = new Map();
  for (let i = 1; i <= count(0x29); i++) {
    const r = R(0x29, i);
    if (r) enclosing.set(r.NestedClass, r.EnclosingClass);
  }

  // İç içe tip adı; derinlik sınırı döngüleri de keser
  const chainName = (table, n) => {
    const parts = [];
    for (let depth = 0; n && depth < 32; depth++) {
      const r = R(table, n);
      if (!r) break;
      parts.push(join(S(r.TypeNamespace), S(r.TypeName)));
      if (table === 2) n = enclosing.get(n);
      else n = (r.ResolutionScope & 3) === 3 ? r.ResolutionScope >>> 2 : 0;
    }
    return parts.reverse().join("/").slice(0, 2 * MAX_NAME);
  };
  const defNames = new Map(), refNames = new Map();
  const typeName = (table, n) => {
    const cache = table === 2 ? defNames : refNames;
    let s = cache.get(n);
    if (s === undefined) cache.set(n, (s = chainName(table, n)));
    return s;
  };

  const types = [];
  for (let i = 1; i <= count(2); i++) types.push({ token: 0x02000000 + i, fullName: typeName(2, i) });

  // Sahiplik: imleç yalnızca ileri gider, bozuk aralıklar karesel maliyet üretemez
  const owners = (column, memberTable, ptrTable, map) => {
    const owner = new Int32Array(count(memberTable) + 1);
    const listCount = count(ptrTable) || count(memberTable);
    let cursor = 1;
    for (let t = 1; t <= count(2); t++) {
      const start = Math.max(cursor, R(2, t)?.[column] ?? cursor);
      const next = t < count(2) ? R(2, t + 1)?.[column] ?? start : listCount + 1;
      const end = Math.max(start, Math.min(next, listCount + 1));
      for (let i = start; i < end; i++) {
        let m = 0;
        try { m = map(i); } catch { /* bozuk işaretçi */ }
        if (m >= 1 && m < owner.length) owner[m] = t;
      }
      cursor = end;
    }
    return owner;
  };
  const methodOwner = owners("MethodList", 6, 5, (i) => (count(5) ? clr.methodIndex(i) : i));
  const fieldOwner = owners("FieldList", 4, 3, (i) => (count(3) ? R(3, i)?.Field ?? i : i));

  const pinvokes = [], imports = new Set();
  for (let i = 1; i <= count(0x1c); i++) {
    const r = R(0x1c, i);
    if (!r || !(r.MemberForwarded & 1)) continue;
    const m = r.MemberForwarded >>> 1;
    const def = R(6, m);
    if (!def) continue;
    imports.add(m);
    pinvokes.push({ token: 0x06000000 + m, module: S(R(0x1a, r.ImportScope)?.Name ?? 0), entryPoint: S(r.ImportName) || S(def.Name) });
  }

  const methods = [];
  for (let i = 1; i <= count(6); i++) {
    const r = R(6, i);
    if (!r) continue;
    const owner = methodOwner[i] ? typeName(2, methodOwner[i]) : "";
    const name = S(r.Name);
    methods.push({
      token: 0x06000000 + i, name, typeName: owner, fullName: `${owner}::${name}`,
      bodyRva: r.RVA >>> 0, codeSize: 0,
      isPInvoke: imports.has(i) || (r.Flags & 0x2000) !== 0,
      isStatic: (r.Flags & 0x10) !== 0, isPublic: (r.Flags & 7) === 6,
      il: (r.ImplFlags & 3) === 0,
    });
  }

  const sigKey = (off) => {
    const b = B(off);
    return b.length <= 4096 ? b.toString("latin1") : null;
  };
  const defMaps = {};
  const findDef = (table, owner, typeRow, name, sig) => {
    let map = defMaps[table];
    if (!map) {
      map = defMaps[table] = new Map();
      for (let i = 1; i < owner.length; i++) {
        const r = owner[i] ? R(table, i) : null;
        const k = r ? sigKey(r.Signature) : null;
        if (k !== null) map.set(`${owner[i]}\0${S(r.Name)}\0${k}`, i);
      }
    }
    return map.get(`${typeRow}\0${name}\0${sig}`);
  };
  // GENERICINST imzasındaki açık tip
  const specType = (n) => {
    const r = R(0x1b, n);
    if (!r) return null;
    const b = B(r.Signature);
    if (b[0] !== 0x15 || (b[1] !== 0x11 && b[1] !== 0x12)) return null;
    const c = compressed(b, 2);
    return c && { tag: c[0] & 3, row: c[0] >>> 2 };
  };

  const memberRefs = {};
  const resolved = new Map();
  const resolveMember = (n) => {
    const r = R(0x0a, n);
    if (!r) return null;
    const tag = r.Class & 7, row = r.Class >>> 3, name = S(r.Name);
    let typeDef = 0, parent = "";
    if (tag === 0) { typeDef = row; parent = typeName(2, row); }
    else if (tag === 1) parent = typeName(1, row);
    else if (tag === 2) parent = S(R(0x1a, row)?.Name ?? 0);
    else if (tag === 3) parent = methods[row - 1]?.typeName ?? "";
    else if (tag === 4) {
      const t = specType(row);
      if (t?.tag === 0) typeDef = t.row;
      parent = t?.tag === 0 ? typeName(2, t.row) : t?.tag === 1 ? typeName(1, t.row) : "TypeSpec";
    }
    if (typeDef) {
      const b = B(r.Signature), k = sigKey(r.Signature);
      const isField = b[0] === 0x06;
      const hit = k === null ? 0 : findDef(isField ? 4 : 6, isField ? fieldOwner : methodOwner, typeDef, name, k);
      if (hit) return { token: (isField ? 0x04000000 : 0x06000000) + hit, label: `${parent}::${name}`, isDef: !isField };
    }
    return { token: 0x0a000000 + n, label: `${parent}::${name}`, isDef: false };
  };
  const target = (token) => {
    let t = resolved.get(token);
    if (t !== undefined) return t;
    let table = token >>> 24, n = token & 0xffffff;
    if (table === 0x2b) {
      const m = R(0x2b, n)?.Method ?? 0;
      table = m & 1 ? 0x0a : 6;
      n = m >>> 1;
    }
    if (table === 0x0a) t = resolveMember(n);
    else if (table === 6 && n >= 1 && n <= methods.length) t = { token: 0x06000000 + n, isDef: true };
    else if (table === 4 && n >= 1 && n < fieldOwner.length) {
      t = { token: 0x04000000 + n, label: `${typeName(2, fieldOwner[n])}::${S(R(4, n).Name)}`, isDef: false };
    } else t = null;
    resolved.set(token, t ?? null);
    return t ?? null;
  };

  const edges = [], stringRefs = [], strings = new Map();
  let undecodable = 0, capped = false, stringChars = 0, bodies = 0;
  for (const m of methods) {
    if (!m.bodyRva || !m.il || m.isPInvoke) continue;
    if (++bodies % 2000 === 0) await yieldLoop();
    const at = clr.rvaToOffset(m.bodyRva);
    if (at < 0 || at >= buf.length) { undecodable++; continue; }
    let p = at + 1, size = buf[at] >> 2;
    if ((buf[at] & 3) === 3 && at + 12 <= buf.length) {
      p = at + (buf.readUInt16LE(at) >>> 12) * 4;
      size = buf.readUInt32LE(at + 4);
    } else if ((buf[at] & 3) !== 2) { undecodable++; continue; }
    if (p + size > buf.length) { undecodable++; continue; }
    m.codeSize = size;
    const start = p, end = p + size;
    // Özet: belirteçler derlemeden derlemeye değişir; sıfırlanır, yerlerine gösterdikleri adlar girer.
    const il = Buffer.from(buf.subarray(start, end)), names = [m.fullName];
    let whole = true;
    while (p < end) {
      const ilOffset = p - start;
      let op = buf[p++], operand = ONE[op];
      if (op === 0xfe && p < end) { operand = TWO[buf[p]]; op = 0xfe00 | buf[p++]; }
      if (operand === 255 || p + operand > end) { undecodable++; whole = false; break; }
      if (operand === 4 && isToken(op)) il.fill(0, ilOffset + (op > 0xff ? 2 : 1), ilOffset + (op > 0xff ? 6 : 5));
      const kind = KINDS.get(op);
      if (kind) {
        const t = target(buf.readUInt32LE(p));
        if (t) {
          names.push(t.isDef ? methods[(t.token & 0xffffff) - 1]?.fullName : t.label);
          if (edges.length >= maxEdges) { capped = true; whole = false; break; }
          edges.push({ srcToken: m.token, dstToken: t.token, kind, ilOffset });
          if (!t.isDef) memberRefs[t.token] = t.label;
        }
      } else if (op === 0x72) {
        const token = buf.readUInt32LE(p);
        if (!strings.has(token) && stringChars < MAX_STRING_CHARS) {
          const value = clr.userString(token & 0xffffff);
          stringChars += value.length;
          strings.set(token, value);
        }
        names.push(strings.get(token) ?? "");
        if (stringRefs.length < maxEdges) stringRefs.push({ srcToken: m.token, stringToken: token, ilOffset });
        else capped = true;
      } else if (op === 0x45) operand += buf.readUInt32LE(p) * 4;
      p += operand;
    }
    if (whole) m.bodyHash = createHash("sha256").update(il).update(names.join("\0")).digest("hex").slice(0, 16);
  }
  for (const m of methods) delete m.il;

  if (clr.isReadyToRun) limit("r2r_il_used", "info", "ReadyToRun derlemesi: önceden derlenmiş kod yerine IL okundu.");
  if (clr.damaged || clipped) limit("clr_metadata_damaged", "warning", "CLR metadata tabloları eksik veya bozuk; okunabilen kısım kullanıldı.");
  if (undecodable) limit("il_undecodable", "warning", `${undecodable} metot gövdesi çözülemedi (şifreli veya bozuk olabilir).`);
  if (capped) limit("il_edges_capped", "warning", `Kenar sayısı ${maxEdges} sınırında kesildi.`);
  return {
    ok: true,
    flavor: clr.isReadyToRun ? "readytorun" : clr.flags & 1 ? "il" : "mixed",
    assemblyName: S(R(0x20, 1)?.Name ?? 0), runtimeVersion: clr.runtimeVersion,
    types, methods, pinvokes, edges, stringRefs, memberRefs, limitations,
    strings: [...strings].map(([token, value]) => ({ token, value })),
  };
}

// NativeAOT çıktısı CLR dizini taşımayan sıradan bir PE'dir
export function isNativeAot(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const read = (off, size) => {
      const b = Buffer.alloc(size);
      return b.subarray(0, fs.readSync(fd, b, 0, size, off));
    };
    const h = read(0, 4096);
    if (h.toString("latin1", 0, 2) !== "MZ") return false;
    const pe = h.readUInt32LE(0x3c);
    const head = read(pe, 8192);
    if (head.readUInt32LE(0) !== 0x4550) return false;
    const dirs = 24 + (head.readUInt16LE(24) === 0x20b ? 112 : 96);
    if (head.readUInt32LE(dirs + 14 * 8)) return false;
    const table = 24 + head.readUInt16LE(20), sections = [];
    for (let i = 0; i < Math.min(head.readUInt16LE(6), 96); i++) {
      const p = table + i * 40;
      const name = head.toString("latin1", p, p + 8).replace(/\0+$/, "");
      if (name === ".managed" || name === "hydrated") return true;
      sections.push({ va: head.readUInt32LE(p + 12), size: head.readUInt32LE(p + 16), raw: head.readUInt32LE(p + 20) });
    }
    const offset = (rva) => {
      const s = sections.find((x) => rva >= x.va && rva < x.va + x.size);
      return s ? s.raw + rva - s.va : null;
    };
    const exportsAt = offset(head.readUInt32LE(dirs));
    if (exportsAt === null) return false;
    const e = read(exportsAt, 40);
    const names = read(offset(e.readUInt32LE(32)), Math.min(e.readUInt32LE(24), 4096) * 4);
    for (let i = 0; i + 4 <= names.length; i += 4) {
      if (read(offset(names.readUInt32LE(i)), 24).toString("latin1").startsWith("DotNetRuntimeDebugHeader")) return true;
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export async function decompileTypeWithIlspy({ filePath, typeName, signal = null, spawnImpl = spawnGuardedProcess, command = "ilspycmd" }) {
  const fail = (code, message) => ({ ok: false, limitation: { code, severity: "info", message } });
  if (typeof typeName !== "string" || !/^[\w.+`$<>,]+$/.test(typeName)) return fail("ilspy_bad_type", "Tip adı ilspycmd için uygun değil.");
  const missing = () => fail("ilspy_missing", "ilspycmd kurulu değil; C# kaynağı yerine IL bilgisi gösteriliyor.");
  let run;
  try {
    run = await spawnImpl(command, ["-t", typeName, filePath], { timeoutMs: 60_000, signal, maxStdoutBytes: 8 * 1024 * 1024, memoryLimitMb: 2048 });
  } catch {
    return missing();
  }
  if (run.code === 0 && run.stdout) return { ok: true, code: run.stdout };
  if (!run.stdout && /not found|bulunamad|ENOENT|cannot find|os error 2/i.test(run.stderr ?? "")) return missing();
  return fail("ilspy_failed", run.timedOut ? "ilspycmd zaman aşımına uğradı." : "ilspycmd bu tipi çözemedi.");
}
