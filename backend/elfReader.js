import { openSync, closeSync, fstatSync, readSync } from 'node:fs';

const PAGE = 65536, MAX_PAGES = 256, MAX_READ = 64 * 1024 * 1024;
const MAX_SYMS = 2_000_000, MAX_RELOCS = 4_000_000, MAX_SEGS = 4096, MAX_SECS = 65536;
const MAX_MISSES = 40_000, MAX_NAME_BYTES = MAX_READ;
const ARCH = { 62: 'x64', 183: 'arm64', 3: 'x86', 40: 'arm' };
const RELATIVE = { x64: 8, arm64: 1027, x86: 8, arm: 23 };
const ABSOLUTE = { x64: 1, arm64: 257, x86: 1, arm: 2 };

const u16 = (b, o) => b.readUInt16LE(o);
const u32 = (b, o) => b.readUInt32LE(o);
// Güvenli aralık dışındaki 64 bit değerler NaN (geçersiz)
const safe = (v) => (Number.isSafeInteger(v) ? v : NaN);
const u64 = (b, o) => safe(u32(b, o + 4) * 2 ** 32 + u32(b, o));
const i64 = (b, o) => safe(Number(b.readBigInt64LE(o)));

export class ElfReader {
  static open(filePath) {
    let fd = null;
    try {
      fd = openSync(filePath, 'r');
      const st = fstatSync(fd);
      if (st.isFile()) {
        const r = new ElfReader(fd, st.size);
        if (r._parseHeaders()) return r;
      }
    } catch { /* bozuk ya da okunamayan dosya */ }
    if (fd !== null) closeSync(fd);
    return null;
  }

  constructor(fd, fileSize) {
    this._fd = fd;
    this.fileSize = fileSize;
    this.segments = [];
    this.sections = [];
    this.limitations = [];
    this._pages = new Map();
    this._misses = 0;
    this._loads = [];
  }

  close() {
    if (this._fd === null) return;
    try { closeSync(this._fd); } catch { /* yok say */ }
    this._fd = null;
    this._pages.clear();
  }

  _limit(code, message, severity = 'warning') {
    if (!this.limitations.some((l) => l.code === code)) this.limitations.push({ code, severity, message });
  }

  _word(b, o) { return this.is64 ? u64(b, o) : u32(b, o); }

  _parseHeaders() {
    const h = this.readFileAt(0, 64);
    if (h.length < 52 || h.readUInt32BE(0) !== 0x7f454c46 || h[5] !== 1 || (h[4] !== 1 && h[4] !== 2)) return false;
    const is64 = (this.is64 = h[4] === 2);
    if (is64 && h.length < 64) return false;
    this.arch = ARCH[u16(h, 18)] ?? 'unknown';
    const phoff = this._word(h, is64 ? 32 : 28), shoff = this._word(h, is64 ? 40 : 32);
    const base = is64 ? 54 : 42;
    const phent = u16(h, base), shent = u16(h, base + 4);
    let phnum = u16(h, base + 2), shnum = u16(h, base + 6), strndx = u16(h, base + 8);
    const minSh = is64 ? 64 : 40;
    const sec0 = shoff > 0 && shent >= minSh ? this.readFileAt(shoff, minSh) : null;
    if (sec0?.length === minSh) {
      if (shnum === 0) shnum = this._word(sec0, is64 ? 32 : 20);
      if (strndx === 0xffff) strndx = u32(sec0, is64 ? 40 : 24);
      if (phnum === 0xffff) phnum = u32(sec0, is64 ? 44 : 28);
    }
    if (phnum > 0) {
      if (phent < (is64 ? 56 : 32) || !(phoff > 0) || !(phoff + phnum * phent <= this.fileSize)) return false;
      if (phnum > MAX_SEGS) this._limit('elf_segments_capped', 'Program başlığı sayısı sınırlandı.');
      this._parseSegments(phoff, phent, Math.min(phnum, MAX_SEGS));
    }
    if (sec0 && shnum > 0 && shnum <= MAX_SECS && shoff + shnum * shent <= this.fileSize) {
      this._parseSections(shoff, shent, shnum, strndx);
    } else if (shoff) {
      this._limit('elf_sections_damaged', 'Bölüm tablosu bozuk; bölümler yok sayıldı.');
    } else {
      this._limit('elf_sections_stripped', 'Bölüm tablosu yok (sıyrılmış dosya).', 'info');
    }
    return true;
  }

  _parseSegments(off, ent, num) {
    const t = this.readFileAt(off, ent * num);
    for (let p = 0; p + ent <= t.length; p += ent) {
      const is64 = this.is64;
      const f = (a, b) => this._word(t, p + (is64 ? a : b));
      const s = {
        type: u32(t, p), flags: u32(t, p + (is64 ? 4 : 24)), offset: f(8, 4), vaddr: f(16, 8),
        fileSize: f(32, 16), memSize: f(40, 20), align: f(48, 28),
      };
      if (![s.offset, s.vaddr, s.fileSize, s.memSize].every(Number.isSafeInteger)) {
        this._limit('elf_bad_segment', 'Geçersiz program başlığı atlandı.');
        continue;
      }
      const avail = Math.max(0, this.fileSize - s.offset);
      if (s.fileSize > avail) {
        this._limit('elf_truncated', 'Segment verisi dosya sonunu aşıyor; kırpıldı.');
        s.fileSize = avail;
      }
      this.segments.push(s);
      if (s.type === 1) this._loads.push(s);
    }
  }

  _parseSections(off, ent, num, strndx) {
    const t = this.readFileAt(off, ent * num);
    const is64 = this.is64, raw = [];
    for (let p = 0; p + ent <= t.length; p += ent) {
      const f = (a, b) => this._word(t, p + (is64 ? a : b));
      const s = {
        nameOff: u32(t, p), type: u32(t, p + 4), flags: f(8, 8), rva: f(16, 12), offset: f(24, 16),
        size: f(32, 20), link: u32(t, p + (is64 ? 40 : 24)), entsize: f(56, 36),
      };
      const inFile = s.type === 0 || s.type === 8 || s.offset + s.size <= this.fileSize;
      if (!inFile || ![s.flags, s.rva, s.offset, s.size, s.entsize].every(Number.isSafeInteger)) {
        this._limit('elf_sections_damaged', 'Bölüm tablosu bozuk; bölümler yok sayıldı.');
        return;
      }
      raw.push(s);
    }
    const str = raw[strndx];
    const names = str && str.type === 3 ? this.readFileAt(str.offset, Math.min(str.size, 1 << 20)) : Buffer.alloc(0);
    this.sections = raw.map(({ nameOff, flags, ...s }) => ({
      name: cut(names, nameOff, 256), ...s, flags, executable: (flags & 4) !== 0,
    }));
  }

  readFileAt(offset, size) {
    if (this._fd === null || !Number.isSafeInteger(offset) || offset < 0 || !(size > 0)) return Buffer.alloc(0);
    let n = Math.min(Math.floor(size), this.fileSize - offset);
    if (n > MAX_READ) {
      n = MAX_READ;
      this._limit('elf_read_capped', 'Tek okuma 64 MB ile sınırlandı.');
    }
    if (!(n > 0)) return Buffer.alloc(0);
    const buf = Buffer.alloc(n);
    let got = 0;
    try {
      while (got < n) {
        const k = readSync(this._fd, buf, got, n - got, offset + got);
        if (k <= 0) break;
        got += k;
      }
    } catch { this._limit('elf_io_error', 'Dosya okuma hatası.'); }
    return buf.subarray(0, got);
  }

  _seg(rva) {
    if (!Number.isSafeInteger(rva)) return null;
    const hit = this._last;
    if (hit && rva >= hit.vaddr && rva - hit.vaddr < hit.fileSize) return hit;
    const s = this._loads.find((x) => rva >= x.vaddr && rva - x.vaddr < x.fileSize);
    if (s) this._last = s;
    return s ?? null;
  }

  read(rva, size) {
    const s = this._seg(rva);
    if (!s) return Buffer.alloc(0);
    return this.readFileAt(s.offset + (rva - s.vaddr), Math.min(size, s.fileSize - (rva - s.vaddr)));
  }

  _page(no) {
    let p = this._pages.get(no);
    if (!p) {
      this._misses++;
      p = this.readFileAt(no * PAGE, PAGE);
      if (this._pages.size >= MAX_PAGES) this._pages.delete(this._pages.keys().next().value);
      this._pages.set(no, p);
    }
    return p;
  }

  cstring(rva, max = 512) {
    const s = this._seg(rva);
    if (!s) return '';
    let off = s.offset + (rva - s.vaddr);
    let left = Math.min(max, PAGE, s.fileSize - (rva - s.vaddr));
    const parts = [];
    while (left > 0) {
      const chunk = this._page(Math.floor(off / PAGE)).subarray(off % PAGE, (off % PAGE) + left);
      if (!chunk.length) break;
      const z = chunk.indexOf(0);
      parts.push(z < 0 ? chunk : chunk.subarray(0, z));
      if (z >= 0) break;
      off += chunk.length;
      left -= chunk.length;
    }
    return Buffer.concat(parts).toString('utf8');
  }

  isExecutable(rva) {
    return this._loads.some((s) => (s.flags & 1) && rva >= s.vaddr && rva - s.vaddr < s.memSize);
  }

  get dynamic() {
    if (this._dyn) return this._dyn;
    const map = (this._dyn = new Map());
    const seg = this.segments.find((s) => s.type === 2);
    if (!seg) return map;
    const w = this.is64 ? 8 : 4;
    const b = this.readFileAt(seg.offset, Math.min(seg.fileSize, 65536 * 2 * w));
    for (let p = 0; p + 2 * w <= b.length; p += 2 * w) {
      const tag = this._word(b, p), val = this._word(b, p + w);
      if (tag === 0) break;
      if (Number.isNaN(tag) || Number.isNaN(val)) continue;
      if (map.has(tag)) map.get(tag).push(val);
      else map.set(tag, [val]);
    }
    return map;
  }

  _tag(t) { return this.dynamic.get(t)?.[0]; }

  _hashCount() {
    const hash = this._tag(4);
    if (hash !== undefined) {
      const b = this.read(hash, 8);
      if (b.length === 8) return u32(b, 4);
    }
    const gnu = this._tag(0x6ffffef5);
    if (gnu === undefined) return null;
    const h = this.read(gnu, 16);
    if (h.length < 16) return null;
    const nb = u32(h, 0), first = u32(h, 4), bloom = u32(h, 8);
    if (nb > MAX_SYMS || bloom > MAX_SYMS) return null;
    const bucketAt = gnu + 16 + bloom * (this.is64 ? 8 : 4);
    const buckets = this.read(bucketAt, nb * 4);
    let last = 0;
    for (let p = 0; p + 4 <= buckets.length; p += 4) last = Math.max(last, u32(buckets, p));
    if (last < first) return first;
    const chain = bucketAt + nb * 4;
    while (last < MAX_SYMS) {
      const b = this.read(chain + (last - first) * 4, PAGE);
      if (b.length < 4) break;
      for (let p = 0; p + 4 <= b.length; p += 4, last++) if (u32(b, p) & 1) return last + 1;
    }
    return Math.min(last, MAX_SYMS);
  }

  _parseSymbols(table, strings) {
    const out = [], is64 = this.is64, ent = is64 ? 24 : 16;
    const n = Math.min(Math.floor(table.length / ent), MAX_SYMS);
    for (let i = 0, p = 0; i < n; i++, p += ent) {
      const info = table[p + (is64 ? 4 : 12)];
      out.push({
        name: cut(strings, u32(table, p), 4096),
        value: is64 ? u64(table, p + 8) : u32(table, p + 4),
        size: is64 ? u64(table, p + 16) : u32(table, p + 8),
        type: info & 15, bind: info >> 4, shndx: u16(table, p + (is64 ? 6 : 14)),
      });
    }
    return out;
  }

  get dynamicSymbols() {
    if (this._dynsym) return this._dynsym;
    const at = this._tag(6), str = this._tag(5);
    if (at === undefined || str === undefined) return (this._dynsym = []);
    const ent = this.is64 ? 24 : 16;
    const section = this.sections.find((s) => s.type === 11);
    const count = Math.min(this._hashCount() ?? Math.floor((section?.size ?? 0) / ent), MAX_SYMS);
    return (this._dynsym = this._parseSymbols(this.read(at, count * ent), this.read(str, Math.min(this._tag(10) ?? 0, MAX_NAME_BYTES))));
  }

  get sectionSymbols() {
    if (this._symtab) return this._symtab;
    const s = this.sections.find((x) => x.type === 2);
    const str = s && this.sections[s.link];
    if (!str || str.type !== 3) return (this._symtab = []);
    if (str.size > MAX_NAME_BYTES || s.size > MAX_READ) this._limit('elf_symtab_capped', 'Sembol tablosu 64 MB sınırında kesildi.');
    return (this._symtab = this._parseSymbols(this.readFileAt(s.offset, s.size), this.readFileAt(str.offset, str.size)));
  }

  // Adresteki işaretçi değeri (REL/RELR eklentisi yerinde durur)
  _pointerAt(rva) {
    const s = this._seg(rva), w = this.is64 ? 8 : 4;
    if (!s || this._misses > MAX_MISSES) return NaN;
    const off = s.offset + (rva - s.vaddr), at = off % PAGE;
    const b = at + w <= PAGE ? this._page(Math.floor(off / PAGE)).subarray(at, at + w) : this.readFileAt(off, w);
    return b.length === w ? this._word(b, 0) : NaN;
  }

  *_relTable(rva, size, rela) {
    const is64 = this.is64, ent = is64 ? (rela ? 24 : 16) : (rela ? 12 : 8), chunk = ent * 65536;
    for (let done = 0; done < size; done += chunk) {
      const b = this.read(rva + done, Math.min(chunk, size - done));
      for (let p = 0; p + ent <= b.length; p += ent) {
        const info = u32(b, p + (is64 ? 8 : 4));
        yield {
          offset: this._word(b, p),
          type: is64 ? info : info & 0xff,
          symbolIndex: is64 ? u32(b, p + 12) : info >>> 8,
          addend: rela ? (is64 ? i64(b, p + 16) : b.readInt32LE(p + 8)) : null,
        };
      }
      if (b.length < chunk) return;
    }
  }

  // Android'in paketlenmiş (APS2, SLEB128) yer değiştirme tablosu
  *_androidTable(rva, size) {
    const b = this.read(rva, Math.min(size, MAX_READ));
    if (b.toString('latin1', 0, 4) !== 'APS2') return;
    let p = 4;
    const sleb = () => {
      let v = 0, mul = 1, c = 0;
      do {
        if (p >= b.length || mul > 2 ** 63) return NaN;
        c = b[p++];
        v += (c & 0x7f) * mul;
        mul *= 128;
      } while (c & 0x80);
      return c & 0x40 ? v - mul : v;
    };
    let left = sleb(), offset = sleb(), info = 0, addend = 0;
    while (left > 0) {
      const group = sleb(), flags = sleb();
      if (!(group > 0) || Number.isNaN(flags)) return;
      const delta = flags & 2 ? sleb() : 0;
      if (flags & 1) info = sleb();
      if (!(flags & 8)) addend = 0;
      else if (flags & 4) addend += sleb();
      for (let i = 0; i < group && left > 0; i++, left--) {
        offset += flags & 2 ? delta : sleb();
        if (!(flags & 1)) info = sleb();
        if ((flags & 12) === 8) addend += sleb();
        if (!(offset >= 0) || !(info >= 0)) return;
        const split = this.is64 ? 2 ** 32 : 256;
        yield { offset, type: info % split, symbolIndex: Math.floor(info / split), addend: flags & 8 ? addend : null };
      }
    }
  }

  *_relrTable(rva, size) {
    const w = this.is64 ? 8 : 4, b = this.read(rva, Math.min(size, MAX_READ));
    let base = 0;
    for (let p = 0; p + w <= b.length; p += w) {
      const lo = u32(b, p), hi = this.is64 ? u32(b, p + 4) : 0;
      if (!(lo & 1)) {
        base = this._word(b, p);
        yield base;
        base += w;
        continue;
      }
      for (let i = 1; i < w * 8; i++) if ((i < 32 ? lo >>> i : hi >>> (i - 32)) & 1) yield base + (i - 1) * w;
      base += (w * 8 - 1) * w;
    }
  }

  get relocations() {
    if (this._rel) return this._rel;
    const out = (this._rel = { plt: [], dyn: [], relative: new Map() });
    const relative = RELATIVE[this.arch], absolute = ABSOLUTE[this.arch];
    let total = 0;
    const take = (table, list) => {
      for (const r of table) {
        if (++total > MAX_RELOCS) return this._limit('elf_relocations_capped', 'Yer değiştirme kayıtları 4 milyonda kesildi.');
        if (Number.isNaN(r.offset)) continue;
        const addend = () => r.addend ?? this._pointerAt(r.offset);
        if (r.type === relative) out.relative.set(r.offset, addend());
        else {
          if (r.type === absolute) {
            const s = this.dynamicSymbols[r.symbolIndex];
            if (s && s.shndx !== 0) out.relative.set(r.offset, s.value + addend());
          }
          list.push({ ...r, addend: r.addend ?? 0 });
        }
      }
    };
    const table = (at, size, make) => (this._tag(at) !== undefined && this._tag(size) ? make(this._tag(at), this._tag(size)) : []);
    take(table(23, 2, (a, n) => this._relTable(a, n, this._tag(20) === 7)), out.plt);
    take(table(7, 8, (a, n) => this._relTable(a, n, true)), out.dyn);
    take(table(17, 18, (a, n) => this._relTable(a, n, false)), out.dyn);
    take(table(0x60000011, 0x60000012, (a, n) => this._androidTable(a, n)), out.dyn);
    take(table(0x6000000f, 0x60000010, (a, n) => this._androidTable(a, n)), out.dyn);
    for (const [at, size] of [[36, 35], [0x6fffe000, 0x6fffe001]]) {
      for (const rva of table(at, size, (a, n) => this._relrTable(a, n))) {
        if (++total > MAX_RELOCS) { this._limit('elf_relocations_capped', 'Yer değiştirme kayıtları 4 milyonda kesildi.'); break; }
        out.relative.set(rva, this._pointerAt(rva));
      }
    }
    if (this._misses > MAX_MISSES) this._limit('elf_relocation_reads_capped', 'Yerinde eklenti okuması sınırlandı; bazı işaretçiler çözülmedi.');
    return out;
  }

  _dynString(off) {
    const str = this._tag(5);
    return str === undefined || off === undefined ? '' : this.cstring(str + off, 1024);
  }

  get neededLibraries() { return (this.dynamic.get(1) ?? []).slice(0, 4096).map((o) => this._dynString(o)).filter(Boolean); }

  get soname() { return this._dynString(this._tag(14)); }

  get buildId() {
    for (const s of this.segments.filter((x) => x.type === 4)) {
      const b = this.readFileAt(s.offset, Math.min(s.fileSize, PAGE));
      for (let p = 0; p + 12 <= b.length;) {
        const nameSize = u32(b, p), descSize = u32(b, p + 4), desc = p + 12 + Math.ceil(nameSize / 4) * 4;
        if (desc + descSize > b.length) break;
        if (u32(b, p + 8) === 3 && b.toString('latin1', p + 12, p + 15) === 'GNU') return b.toString('hex', desc, desc + descSize);
        p = desc + Math.ceil(descSize / 4) * 4;
      }
    }
    return null;
  }
}

function cut(buf, off, max) {
  if (!(off < buf.length)) return '';
  const end = buf.indexOf(0, off);
  return buf.toString('utf8', off, Math.min(end < 0 ? buf.length : end, off + max));
}
