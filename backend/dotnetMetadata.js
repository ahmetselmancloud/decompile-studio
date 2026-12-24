// ECMA-335 metadata tablo okuyucusu. Girdi güvenilmezdir: her ofset ve sayaç sınırlanır.

// Sütun türleri: 2/4 sabit, s/g/b heap indeksi, tXX tablo indeksi, diğerleri coded index
const SCHEMA_SRC = {
  0x00: 'Generation:2 Name:s Mvid:g EncId:g EncBaseId:g',
  0x01: 'ResolutionScope:ResolutionScope TypeName:s TypeNamespace:s',
  0x02: 'Flags:4 TypeName:s TypeNamespace:s Extends:TypeDefOrRef FieldList:t04 MethodList:t06',
  0x03: 'Field:t04',
  0x04: 'Flags:2 Name:s Signature:b',
  0x05: 'Method:t06',
  0x06: 'RVA:4 ImplFlags:2 Flags:2 Name:s Signature:b ParamList:t08',
  0x07: 'Param:t08',
  0x08: 'Flags:2 Sequence:2 Name:s',
  0x09: 'Class:t02 Interface:TypeDefOrRef',
  0x0A: 'Class:MemberRefParent Name:s Signature:b',
  0x0B: 'Type:2 Parent:HasConstant Value:b',
  0x0C: 'Parent:HasCustomAttribute Type:CustomAttributeType Value:b',
  0x0D: 'Parent:HasFieldMarshal NativeType:b',
  0x0E: 'Action:2 Parent:HasDeclSecurity PermissionSet:b',
  0x0F: 'PackingSize:2 ClassSize:4 Parent:t02',
  0x10: 'Offset:4 Field:t04',
  0x11: 'Signature:b',
  0x12: 'Parent:t02 EventList:t14',
  0x13: 'Event:t14',
  0x14: 'EventFlags:2 Name:s EventType:TypeDefOrRef',
  0x15: 'Parent:t02 PropertyList:t17',
  0x16: 'Property:t17',
  0x17: 'Flags:2 Name:s Type:b',
  0x18: 'Semantics:2 Method:t06 Association:HasSemantics',
  0x19: 'Class:t02 MethodBody:MethodDefOrRef MethodDeclaration:MethodDefOrRef',
  0x1A: 'Name:s',
  0x1B: 'Signature:b',
  0x1C: 'MappingFlags:2 MemberForwarded:MemberForwarded ImportName:s ImportScope:t1A',
  0x1D: 'RVA:4 Field:t04',
  0x1E: 'Token:4 FuncCode:4',
  0x1F: 'Token:4',
  0x20: 'HashAlgId:4 MajorVersion:2 MinorVersion:2 BuildNumber:2 RevisionNumber:2 Flags:4 PublicKey:b Name:s Culture:s',
  0x21: 'Processor:4',
  0x22: 'OSPlatformID:4 OSMajorVersion:4 OSMinorVersion:4',
  0x23: 'MajorVersion:2 MinorVersion:2 BuildNumber:2 RevisionNumber:2 Flags:4 PublicKeyOrToken:b Name:s Culture:s HashValue:b',
  0x24: 'Processor:4 AssemblyRef:t23',
  0x25: 'OSPlatformID:4 OSMajorVersion:4 OSMinorVersion:4 AssemblyRef:t23',
  0x26: 'Flags:4 Name:s HashValue:b',
  0x27: 'Flags:4 TypeDefId:4 TypeName:s TypeNamespace:s Implementation:Implementation',
  0x28: 'Offset:4 Flags:4 Name:s Implementation:Implementation',
  0x29: 'NestedClass:t02 EnclosingClass:t02',
  0x2A: 'Number:2 Flags:2 Owner:TypeOrMethodDef Name:s',
  0x2B: 'Method:MethodDefOrRef Instantiation:b',
  0x2C: 'Owner:t2A Constraint:TypeDefOrRef',
};

// [etiket biti, etiket sırasına göre tablolar]; '-' kullanılmayan etiket
const CODED = Object.fromEntries(Object.entries({
  TypeDefOrRef: '2 02 01 1B',
  HasConstant: '2 04 08 17',
  HasCustomAttribute: '5 06 04 01 02 08 09 0A 00 0E 17 14 11 1A 1B 20 23 26 27 28 2A 2C 2B',
  HasFieldMarshal: '1 04 08',
  HasDeclSecurity: '2 02 06 20',
  MemberRefParent: '3 02 01 1A 06 1B',
  HasSemantics: '1 14 17',
  MethodDefOrRef: '1 06 0A',
  MemberForwarded: '1 04 06',
  Implementation: '2 26 23 27',
  CustomAttributeType: '3 - - 06 0A -',
  ResolutionScope: '2 00 1A 23 01',
  TypeOrMethodDef: '1 02 06',
}).map(([name, src]) => {
  const [bits, ...ids] = src.split(' ');
  return [name, { bits: Number(bits), tables: ids.map((x) => (x === '-' ? -1 : parseInt(x, 16))) }];
}));

const SCHEMA = Object.entries(SCHEMA_SRC)
  .sort((a, b) => Number(a[0]) - Number(b[0]))
  .map(([, src]) => src.split(' ').map((c) => c.split(':')));

const MAX_SECTIONS = 256;
const MAX_STREAMS = 16;
const MAX_NAME = 4096; // tek bir #Strings girdisi için üst sınır
const MAX_CACHE = 1 << 20;
const EMPTY = Buffer.alloc(0);

export function openClrImage(buf) {
  try {
    return parse(buf);
  } catch {
    return null;
  }
}

function parsePe(buf) {
  const len = buf.length;
  if (len < 0x40 || buf.readUInt16LE(0) !== 0x5A4D) return null;
  const pe = buf.readUInt32LE(0x3C);
  if (pe + 24 > len || buf.readUInt32LE(pe) !== 0x4550) return null;
  const nsec = Math.min(buf.readUInt16LE(pe + 6), MAX_SECTIONS);
  const optSize = buf.readUInt16LE(pe + 20);
  const opt = pe + 24;
  if (opt + optSize > len || optSize < 2) return null;
  const magic = buf.readUInt16LE(opt);
  if (magic !== 0x10B && magic !== 0x20B) return null;
  const dirs = magic === 0x20B ? 112 : 96;
  const cliDir = dirs + 14 * 8;
  if (cliDir + 8 > optSize || buf.readUInt32LE(opt + dirs - 4) <= 14) return null;

  const headerSize = buf.readUInt32LE(opt + 60);
  const sections = [];
  for (let i = 0, p = opt + optSize; i < nsec && p + 40 <= len; i++, p += 40) {
    sections.push({
      vsize: buf.readUInt32LE(p + 8),
      va: buf.readUInt32LE(p + 12),
      rawSize: buf.readUInt32LE(p + 16),
      raw: buf.readUInt32LE(p + 20),
    });
  }
  const rvaToOffset = (rva) => {
    if (!Number.isInteger(rva) || rva < 0) return -1;
    for (const s of sections) {
      const d = rva - s.va;
      if (d >= 0 && d < Math.max(s.vsize, s.rawSize)) {
        return d < s.rawSize && s.raw + d < len ? s.raw + d : -1;
      }
    }
    return rva < headerSize && rva < len ? rva : -1;
  };
  return { rvaToOffset, cliRva: buf.readUInt32LE(opt + cliDir) };
}

function parseRoot(md) {
  if (md.length < 20 || md.readUInt32LE(0) !== 0x424A5342) return null;
  const verLen = md.readUInt32LE(12);
  if (verLen > 256) return null;
  let p = 16 + verLen;
  if (p + 4 > md.length) return null;
  const ver = md.subarray(16, p);
  const nul = ver.indexOf(0);
  const runtimeVersion = ver.toString('utf8', 0, nul < 0 ? ver.length : nul);
  const count = Math.min(md.readUInt16LE(p + 2), MAX_STREAMS);
  p += 4;
  const streams = new Map();
  for (let i = 0; i < count && p + 9 <= md.length; i++) {
    const off = md.readUInt32LE(p);
    const size = md.readUInt32LE(p + 4);
    const raw = md.subarray(p + 8, p + 40);
    const end = raw.indexOf(0);
    if (end < 0) break;
    const name = raw.toString('latin1', 0, end);
    if (!streams.has(name)) streams.set(name, md.subarray(off, off + size));
    p += 8 + ((end + 4) & ~3);
  }
  return { runtimeVersion, streams };
}

// Tablo akışı: satır sayıları, sütun genişlikleri ve tablo yerleşimi
function parseTables(ts) {
  if (ts.length < 24) return null;
  const heap = ts[6];
  const valid = ts.readBigUInt64LE(8);
  const rows = new Array(64).fill(0);
  let p = 24;
  for (let i = 0; i < 64; i++) {
    if (!((valid >> BigInt(i)) & 1n)) continue;
    if (p + 4 > ts.length) return null;
    rows[i] = ts.readUInt32LE(p);
    p += 4;
  }
  if (heap & 0x40) p += 4;

  const width = (type) => {
    if (type === '2' || type === '4') return Number(type);
    if (type === 's') return heap & 1 ? 4 : 2;
    if (type === 'g') return heap & 2 ? 4 : 2;
    if (type === 'b') return heap & 4 ? 4 : 2;
    const coded = CODED[type];
    if (!coded) return rows[parseInt(type.slice(1), 16)] < 0x10000 ? 2 : 4;
    const limit = 2 ** (16 - coded.bits);
    return coded.tables.every((t) => t < 0 || rows[t] < limit) ? 2 : 4;
  };

  let damaged = false;
  const layouts = SCHEMA.map((cols) => {
    let size = 0;
    const fields = cols.map(([name, type]) => {
      const f = { name, off: size, w: width(type) };
      size += f.w;
      return f;
    });
    return { fields, size, start: 0 };
  });
  // Genişlikler bildirilen sayılara göre hesaplandıktan sonra sığmayanlar sıfırlanır
  layouts.forEach((l, id) => {
    l.start = p;
    const bytes = rows[id] * l.size;
    if (!damaged && p + bytes <= ts.length) p += bytes;
    else if (damaged || rows[id]) {
      damaged = true;
      rows[id] = 0;
    }
  });
  rows.fill(0, SCHEMA.length); // bilinmeyen tablolar okunmaz
  return { rows, layouts, damaged };
}

function parse(buf) {
  if (!Buffer.isBuffer(buf)) return null;
  const pe = parsePe(buf);
  const cli = pe ? pe.rvaToOffset(pe.cliRva) : -1;
  if (cli <= 0 || cli + 72 > buf.length) return null;
  const at = pe.rvaToOffset(buf.readUInt32LE(cli + 8));
  if (at < 0) return null;
  const root = parseRoot(buf.subarray(at, at + buf.readUInt32LE(cli + 12)));
  const ts = root?.streams.get('#~') ?? root?.streams.get('#-');
  const tables = ts && parseTables(ts);
  if (!tables) return null;
  const { rows, layouts, damaged } = tables;
  const strings = root.streams.get('#Strings') ?? EMPTY;
  const blobs = root.streams.get('#Blob') ?? EMPTY;
  const users = root.streams.get('#US') ?? EMPTY;

  const r2r = pe.rvaToOffset(buf.readUInt32LE(cli + 64));
  const isReadyToRun = buf.readUInt32LE(cli + 68) > 0 && r2r > 0 && buf.toString('latin1', r2r, r2r + 4) === 'RTR\0';

  const entry = (heap, off) => {
    if (!(off >= 0 && off < heap.length)) return EMPTY;
    const b = heap[off];
    let n = b, p = off + 1;
    if ((b & 0xC0) === 0x80 && p < heap.length) n = ((b & 0x3F) << 8) | heap[p++];
    else if ((b & 0xE0) === 0xC0 && off + 4 <= heap.length) { n = heap.readUInt32BE(off) & 0x1FFFFFFF; p = off + 4; }
    else if (b & 0x80) return EMPTY;
    return p + n <= heap.length ? heap.subarray(p, p + n) : EMPTY;
  };
  const row = (id, n) => {
    const l = layouts[id];
    if (!l || !Number.isInteger(n) || n < 1 || n > rows[id]) return null;
    const base = l.start + (n - 1) * l.size, out = {};
    for (const f of l.fields) out[f.name] = f.w === 2 ? ts.readUInt16LE(base + f.off) : ts.readUInt32LE(base + f.off);
    return out;
  };
  const cache = new Map();
  return {
    flags: buf.readUInt32LE(cli + 16), runtimeVersion: root.runtimeVersion, isReadyToRun, damaged, rows,
    rvaToOffset: pe.rvaToOffset,
    row,
    str(off) {
      let s = cache.get(off);
      if (s !== undefined) return s;
      const end = off < strings.length ? strings.indexOf(0, off) : -1;
      s = end < 0 ? '' : strings.toString('utf8', off, Math.min(end, off + MAX_NAME));
      if (cache.size < MAX_CACHE) cache.set(off, s);
      return s;
    },
    blob: (off) => entry(blobs, off),
    userString(off) {
      const b = entry(users, off);
      return b.toString('utf16le', 0, b.length & ~1);
    },
    decode(kind, value) {
      const { bits, tables: ids } = CODED[kind];
      return { table: ids[value & ((1 << bits) - 1)] ?? -1, row: value >>> bits };
    },
    methodIndex: (n) => (rows[5] ? row(5, n)?.Method ?? n : n),
  };
}
