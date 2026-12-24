import fs from "node:fs";

const IL2CPP_MAGIC = 0xfab11baf;

const SDK_ASSEMBLY_PATTERNS = [
  /^mscorlib\.dll$/i,
  /^netstandard\.dll$/i,
  /^System(\..+)?\.dll$/i,
  /^Mono(\..+)?\.dll$/i,
  /^Microsoft(\..+)?\.dll$/i,
  /^UnityEngine(\..+)?\.dll$/i,
  /^Unity\./i,
  /^Google\./i,
  /^Firebase\./i,
  /^Facebook(\..+)?\.dll$/i,
  /^AppsFlyer/i,
  /^Adjust/i,
  /^AppLovin/i,
  /^MaxSdk/i,
  /^IronSource/i,
  /^Newtonsoft\./i,
  /^DOTween/i,
  /^DemiLib/i,
  /^Sirenix\./i,
  /^Photon/i,
  /^PlayFab/i,
  /^Sentry/i,
  /^NSubstitute/i,
  /^TextMeshPro/i,
  /^com\.unity\./i,
  /^__Generated$/i,
];

const PRIORITY_GAME_ASSEMBLIES = [
  /^Assembly-CSharp\.dll$/i,
  /^Scripts\.dll$/i,
  /^Server\.dll$/i,
  /^Shared\.dll$/i,
  /^Game(\..+)?\.dll$/i,
  /^Client(\..+)?\.dll$/i,
  /^Core(\..+)?\.dll$/i,
];

export function isSdkAssemblyName(name = "") {
  if (!name) return false;
  if (PRIORITY_GAME_ASSEMBLIES.some((rx) => rx.test(name))) return false;
  return SDK_ASSEMBLY_PATTERNS.some((rx) => rx.test(name));
}

function readCString(buf, tableOffset, tableSize, index) {
  if (index < 0 || index >= tableSize) return "";
  const start = tableOffset + index;
  const maxEnd = Math.min(buf.length, tableOffset + tableSize);
  let end = buf.indexOf(0, start);
  if (end < 0 || end > maxEnd) end = maxEnd;
  return buf.subarray(start, end).toString("utf8");
}

function readExactFd(fd, length, position) {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = fs.readSync(fd, buf, total, length - total, position + total);
    if (n <= 0) break;
    total += n;
  }
  return total === length ? buf : buf.subarray(0, total);
}

/**
 * global-metadata.dat başlığını ve tablolarını çözümler (v29-v35 ve Unity 6 v38+).
 */
export function parseGlobalMetadataHeader(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 256) {
    return { ok: false, encrypted: false, version: null, reason: "global-metadata.dat çok küçük veya bozuk." };
  }
  const magic = buf.readUInt32LE(0);
  if (magic !== IL2CPP_MAGIC) {
    return {
      ok: false,
      encrypted: true,
      version: null,
      reason: `global-metadata.dat başlığı şifreli veya koruma altına alınmış (magic=0x${magic.toString(16)}).`,
    };
  }
  const version = buf.readInt32LE(4);
  if (version >= 38) {
    if (buf.length < 380) {
      return { ok: false, encrypted: false, version, reason: `v${version} metadata başlığı eksik.` };
    }
    const tables = [];
    for (let i = 0; i < 31; i++) {
      tables.push({
        offset: buf.readUInt32LE(8 + i * 12),
        size: buf.readUInt32LE(8 + i * 12 + 4),
        count: buf.readUInt32LE(8 + i * 12 + 8),
      });
    }
    return { ok: true, encrypted: false, version, layout: "v3", tables };
  }

  if (version >= 24 && version <= 35) {
    const tables = [];
    for (let i = 0; i < 31; i++) {
      tables.push({
        offset: buf.readUInt32LE(8 + i * 8),
        size: buf.readUInt32LE(8 + i * 8 + 4),
        count: null,
      });
    }
    return { ok: true, encrypted: false, version, layout: "v2", tables };
  }

  return {
    ok: false,
    encrypted: false,
    version,
    reason: `Desteklenmeyen global-metadata sürümü: v${version}`,
  };
}

export class Il2CppIndex {
  constructor(metaBuffer) {
    this.meta = metaBuffer;
    const header = parseGlobalMetadataHeader(metaBuffer);
    this.ok = header.ok;
    this.encrypted = header.encrypted;
    this.version = header.version;
    this.layout = header.layout || null;
    this.reason = header.reason || null;
    this.tables = header.tables || [];

    this.images = [];
    this.types = [];
    this.nestedParent = new Map();
    this.nestedChildren = new Map();
    this.typeIndexByFullName = new Map();
    this.stringLiterals = null; // lazy decoded cache

    this.methodRvas = null; // Map<methodIdx, rva>
    this.rvaToMethods = new Map(); // Map<rva, Array<label>>
    this.dynsymByRva = new Map();
    this.usymRecords = null;
    this.usymStrings = null;
    this.hasMethodPointers = false;
    this.hasUsym = false;

    if (this.ok) {
      this._buildCoreIndex();
    }
  }

  _str(idx) {
    const t = this.tables[2];
    if (!t) return "";
    return readCString(this.meta, t.offset, t.size, idx);
  }

  _buildCoreIndex() {
    const m = this.meta;
    const isV3 = this.layout === "v3";
    const tImg = this.tables[20];
    const tType = this.tables[19];
    const tNested = this.tables[15];

    if (!tImg || !tType || tImg.size === 0 || tType.size === 0) {
      this.ok = false;
      this.reason = "global-metadata tip/image tabloları beklenen konumda bulunamadı (eski veya özel sürüm).";
      return;
    }

    const imgStride = isV3 ? (tImg.count ? Math.floor(tImg.size / tImg.count) : 36) : 40;
    const imgCount = isV3 ? (tImg.count || Math.floor(tImg.size / imgStride)) : Math.floor(tImg.size / 40);

    const typeStride = isV3 ? (tType.count ? Math.floor(tType.size / tType.count) : 76) : 88;
    const typeCount = isV3 ? (tType.count || Math.floor(tType.size / typeStride)) : Math.floor(tType.size / 88);

    if (
      (isV3 && (imgStride < 36 || typeStride < 76)) ||
      (!isV3 && (tImg.size % 40 !== 0 || tType.size % 88 !== 0))
    ) {
      this.ok = false;
      this.reason = `global-metadata v${this.version} tablo boyutları uyuşmuyor (typeStride=${typeStride}, imgStride=${imgStride}).`;
      return;
    }

    // 1) Images -> typeStart..typeStart+typeCount mapping
    const typeAssemblyNames = new Array(typeCount).fill("");
    for (let i = 0; i < imgCount; i++) {
      const base = tImg.offset + i * imgStride;
      if (base + imgStride > m.length) break;
      const nameIdx = m.readInt32LE(base);
      const name = this._str(nameIdx);
      const typeStart = isV3 ? m.readUInt16LE(base + 8) : m.readInt32LE(base + 8);
      const imageTypeCount = isV3 ? m.readUInt16LE(base + 10) : m.readInt32LE(base + 12);
      const sdk = isSdkAssemblyName(name);
      this.images.push({
        index: i,
        name,
        typeStart,
        typeCount: imageTypeCount,
        isSdk: sdk,
        priority: PRIORITY_GAME_ASSEMBLIES.some((rx) => rx.test(name)) ? 0 : sdk ? 2 : 1,
      });
      for (let ti = typeStart; ti < typeStart + imageTypeCount && ti < typeCount; ti++) {
        typeAssemblyNames[ti] = name;
      }
    }

    // 2) Types & Nested Types
    for (let i = 0; i < typeCount; i++) {
      const base = tType.offset + i * typeStride;
      if (base + typeStride > m.length) break;
      const nameIdx = m.readInt32LE(base);
      const nsIdx = m.readInt32LE(base + 4);
      const flags = isV3 ? m.readUInt32LE(base + 16) : m.readUInt32LE(base + 28);
      const fieldStart = isV3 ? m.readInt32LE(base + 20) : m.readInt32LE(base + 32);
      const methodStart = isV3 ? m.readInt32LE(base + 24) : m.readInt32LE(base + 36);
      const propStart = isV3 ? m.readInt32LE(base + 32) : m.readInt32LE(base + 44);
      const nestedStart = isV3 ? m.readInt32LE(base + 36) : m.readInt32LE(base + 48);
      const methodCount = isV3 ? m.readUInt16LE(base + 52) : m.readUInt16LE(base + 64);
      const propCount = isV3 ? m.readUInt16LE(base + 54) : m.readUInt16LE(base + 66);
      const fieldCount = isV3 ? m.readUInt16LE(base + 56) : m.readUInt16LE(base + 68);
      const nestedCount = isV3 ? m.readUInt16LE(base + 60) : m.readUInt16LE(base + 72);

      this.types.push({
        index: i,
        name: this._str(nameIdx),
        namespace: this._str(nsIdx),
        assemblyName: typeAssemblyNames[i] || "",
        flags,
        fieldStart,
        fieldCount,
        methodStart,
        methodCount,
        propStart,
        propCount,
        nestedStart,
        nestedCount,
        fullName: "",
        isGenerated: false,
        isSdk: isSdkAssemblyName(typeAssemblyNames[i] || ""),
      });

      if (tNested && nestedStart >= 0 && nestedCount > 0) {
        const children = [];
        for (let k = 0; k < nestedCount; k++) {
          const nOff = tNested.offset + (nestedStart + k) * 4;
          if (nOff + 4 > tNested.offset + tNested.size) break;
          const childIdx = m.readInt32LE(nOff);
          if (childIdx >= 0 && childIdx < typeCount) {
            this.nestedParent.set(childIdx, i);
            children.push(childIdx);
          }
        }
        if (children.length > 0) this.nestedChildren.set(i, children);
      }
    }

    for (let i = 0; i < this.types.length; i++) {
      const parts = [this.types[i].name];
      let cur = i;
      const seen = new Set([i]);
      while (this.nestedParent.has(cur)) {
        cur = this.nestedParent.get(cur);
        if (seen.has(cur) || cur >= this.types.length) break;
        seen.add(cur);
        parts.push(this.types[cur].name);
      }
      const ns = this.types[cur].namespace;
      parts.reverse();
      const joined = parts.join("+");
      const fullName = ns ? `${ns}.${joined}` : joined;
      this.types[i].fullName = fullName;
      this.types[i].isGenerated =
        /^<.*>|^<>/.test(this.types[i].name) ||
        fullName.includes("+<") ||
        fullName.includes("+<>");
      if (!this.typeIndexByFullName.has(fullName)) {
        this.typeIndexByFullName.set(fullName, i);
      }
      // Also allow lookup without namespace collision fallback if unique
      const lower = fullName.toLowerCase();
      if (!this.typeIndexByFullName.has(lower)) {
        this.typeIndexByFullName.set(lower, i);
      }
    }
  }

  _readMethod(mi) {
    const tM = this.tables[5];
    if (!tM || mi < 0) return null;
    const isV3 = this.layout === "v3";
    const stride = isV3 ? (tM.count ? Math.floor(tM.size / tM.count) : 30) : 36;
    const off = tM.offset + mi * stride;
    if (off + stride > tM.offset + tM.size) return null;

    if (isV3) {
      return {
        index: mi,
        name: this._str(this.meta.readInt32LE(off)),
        paramStart: this.meta.readInt32LE(off + 12),
        token: this.meta.readUInt32LE(off + 18),
        flags: this.meta.readUInt16LE(off + 22),
        paramCount: this.meta.readUInt16LE(off + 28),
      };
    }
    return {
      index: mi,
      name: this._str(this.meta.readInt32LE(off)),
      paramStart: this.meta.readInt32LE(off + 16),
      token: this.meta.readUInt32LE(off + 24),
      flags: this.meta.readUInt16LE(off + 28),
      paramCount: this.meta.readUInt16LE(off + 34),
    };
  }

  _readField(fi) {
    const tF = this.tables[11];
    if (!tF || fi < 0) return null;
    const isV3 = this.layout === "v3";
    const stride = isV3 ? (tF.count ? Math.floor(tF.size / tF.count) : 10) : 12;
    const off = tF.offset + fi * stride;
    if (off + stride > tF.offset + tF.size) return null;
    return {
      index: fi,
      name: this._str(this.meta.readInt32LE(off)),
      token: isV3 ? null : this.meta.readUInt32LE(off + 8),
    };
  }

  _readParamName(pi) {
    const tP = this.tables[10];
    if (!tP || pi < 0) return `p${pi}`;
    const isV3 = this.layout === "v3";
    const stride = isV3 ? (tP.count ? Math.floor(tP.size / tP.count) : 10) : 12;
    const off = tP.offset + pi * stride;
    if (off + stride > tP.offset + tP.size) return `p${pi}`;
    return this._str(this.meta.readInt32LE(off)) || `p${pi}`;
  }

  _readProperty(pi) {
    const tProp = this.tables[4];
    if (!tProp || pi < 0) return null;
    const stride = this.layout === "v3" && tProp.count ? Math.floor(tProp.size / tProp.count) : 20;
    const off = tProp.offset + pi * stride;
    if (off + stride > tProp.offset + tProp.size) return null;
    return {
      index: pi,
      name: this._str(this.meta.readInt32LE(off)),
    };
  }

  _ensureStringLiterals() {
    if (this.stringLiterals) return this.stringLiterals;
    const tSL = this.tables[0];
    const tSD = this.tables[1];
    if (!tSL || !tSD) {
      this.stringLiterals = [];
      return this.stringLiterals;
    }

    const out = [];
    if (this.layout === "v3") {
      const count = Math.max(0, (tSL.count || Math.floor(tSL.size / 4)) - 1);
      for (let i = 0; i < count; i++) {
        const o0 = this.meta.readUInt32LE(tSL.offset + i * 4);
        const o1 = this.meta.readUInt32LE(tSL.offset + (i + 1) * 4);
        if (o1 > o0 && tSD.offset + o1 <= this.meta.length) {
          out.push(this.meta.subarray(tSD.offset + o0, tSD.offset + o1).toString("utf8"));
        } else {
          out.push("");
        }
      }
    } else {
      const count = Math.floor(tSL.size / 8);
      for (let i = 0; i < count; i++) {
        const len = this.meta.readUInt32LE(tSL.offset + i * 8);
        const dataOff = this.meta.readUInt32LE(tSL.offset + i * 8 + 4);
        if (len > 0 && tSD.offset + dataOff + len <= this.meta.length) {
          out.push(this.meta.subarray(tSD.offset + dataOff, tSD.offset + dataOff + len).toString("utf8"));
        } else {
          out.push("");
        }
      }
    }
    this.stringLiterals = out;
    return out;
  }

  /**
   * ELF64 (.so) dosya yolundan yalnızca gereken bölümleri (.rodata, .rela.dyn, .dynsym, PT_LOAD)
   * okuyarak tüm IL2CPP metot işaretçilerini çözer.
   */
  attachElfFile(elfPath) {
    if (!this.ok) return { attached: false, mappedCount: 0 };
    const fd = fs.openSync(elfPath, "r");
    try {
      const ehdr = readExactFd(fd, 64, 0);
      if (ehdr.length < 64 || ehdr.subarray(0, 4).toString("latin1") !== "\x7fELF") {
        return { attached: false, mappedCount: 0, reason: "Geçerli ELF başlığı değil." };
      }
      const eiClass = ehdr[4];
      if (eiClass !== 2) {
        return { attached: false, mappedCount: 0, reason: "Yalnızca 64-bit (ARM64/x64) ELF destekleniyor." };
      }

      const ePhoff = Number(ehdr.readBigUInt64LE(32));
      const eShoff = Number(ehdr.readBigUInt64LE(40));
      const ePhentsize = ehdr.readUInt16LE(54);
      const ePhnum = ehdr.readUInt16LE(56);
      const eShentsize = ehdr.readUInt16LE(58);
      const eShnum = ehdr.readUInt16LE(60);
      const eShstrndx = ehdr.readUInt16LE(62);

      const loadSegs = [];
      const phBuf = readExactFd(fd, ePhentsize * ePhnum, ePhoff);
      for (let i = 0; i < ePhnum; i++) {
        const o = i * ePhentsize;
        const pType = phBuf.readUInt32LE(o);
        if (pType === 1) {
          loadSegs.push({
            offset: Number(phBuf.readBigUInt64LE(o + 8)),
            vaddr: Number(phBuf.readBigUInt64LE(o + 16)),
            filesz: Number(phBuf.readBigUInt64LE(o + 32)),
          });
        }
      }
      const vaToFoff = (va) => {
        for (const s of loadSegs) {
          if (va >= s.vaddr && va < s.vaddr + s.filesz) {
            return s.offset + (va - s.vaddr);
          }
        }
        return -1;
      };

      const shBuf = readExactFd(fd, eShentsize * eShnum, eShoff);
      const shstrOff = Number(shBuf.readBigUInt64LE(eShstrndx * eShentsize + 24));
      const shstrSz = Number(shBuf.readBigUInt64LE(eShstrndx * eShentsize + 32));
      const shstr = readExactFd(fd, shstrSz, shstrOff);

      const sections = new Map();
      for (let i = 0; i < eShnum; i++) {
        const o = i * eShentsize;
        const shName = shBuf.readUInt32LE(o);
        const name = readCString(shstr, 0, shstr.length, shName);
        sections.set(name, {
          addr: Number(shBuf.readBigUInt64LE(o + 16)),
          offset: Number(shBuf.readBigUInt64LE(o + 24)),
          size: Number(shBuf.readBigUInt64LE(o + 32)),
          entsize: Number(shBuf.readBigUInt64LE(o + 56)),
        });
      }

      const secRela = sections.get(".rela.dyn");
      const secRodata = sections.get(".rodata");
      if (!secRela || !secRodata) {
        return { attached: false, mappedCount: 0, reason: ".rela.dyn veya .rodata bulunamadı." };
      }

      const relaBuf = readExactFd(fd, secRela.size, secRela.offset);
      const roBuf = readExactFd(fd, secRodata.size, secRodata.offset);

      // Build relocation lookup: r_offset -> r_addend, and addend -> r_offsets[]
      const relaMap = new Map();
      const addendToOffsets = new Map();
      for (let o = 0; o + 24 <= relaBuf.length; o += 24) {
        const rType = Number(relaBuf.readBigUInt64LE(o + 8) & 0xffffffffn);
        // 1027 = R_AARCH64_RELATIVE, 8 = R_X86_64_RELATIVE
        if (rType === 1027 || rType === 8) {
          const rOff = Number(relaBuf.readBigUInt64LE(o));
          const rAdd = Number(relaBuf.readBigInt64LE(o + 16));
          if (rAdd > 0) {
            relaMap.set(rOff, rAdd);
            let list = addendToOffsets.get(rAdd);
            if (!list) {
              list = [];
              addendToOffsets.set(rAdd, list);
            }
            list.push(rOff);
          }
        }
      }

      // Optional .dynsym names for helpful stubs
      const secDynsym = sections.get(".dynsym");
      const secDynstr = sections.get(".dynstr");
      if (secDynsym && secDynstr && secDynsym.size > 0 && secDynstr.size > 0) {
        const symBuf = readExactFd(fd, secDynsym.size, secDynsym.offset);
        const strBuf = readExactFd(fd, secDynstr.size, secDynstr.offset);
        for (let o = 0; o + 24 <= symBuf.length; o += 24) {
          const stName = symBuf.readUInt32LE(o);
          const stValue = Number(symBuf.readBigUInt64LE(o + 8));
          if (stValue > 0) {
            const sname = readCString(strBuf, 0, strBuf.length, stName);
            if (sname) this.dynsymByRva.set(stValue, sname);
          }
        }
      }

      this.methodRvas = new Map();
      const scratch4 = Buffer.allocUnsafe(4);

      for (const img of this.images) {
        const needle = Buffer.from(`\x00${img.name}\x00`, "utf8");
        let pos = roBuf.indexOf(needle);
        if (pos < 0 && roBuf.subarray(0, needle.length - 1).equals(needle.subarray(1))) {
          pos = -1; // starts at byte 0
        }
        let nameVa = pos >= 0 ? secRodata.addr + pos + 1 : -1;
        if (nameVa < 0) {
          const rawNeedle = Buffer.from(`${img.name}\x00`, "utf8");
          const p2 = roBuf.indexOf(rawNeedle);
          if (p2 >= 0) nameVa = secRodata.addr + p2;
        }
        if (nameVa < 0) continue;

        const cands = addendToOffsets.get(nameVa);
        if (!cands) continue;

        let mpVa = -1;
        let mpCnt = 0;
        for (const cVa of cands) {
          const foff = vaToFoff(cVa + 8);
          if (foff < 0) continue;
          fs.readSync(fd, scratch4, 0, 4, foff);
          const cnt = scratch4.readUInt32LE(0);
          const ptrVa = relaMap.get(cVa + 16);
          if (ptrVa !== undefined && cnt >= 0 && cnt < 500_000) {
            mpVa = ptrVa;
            mpCnt = cnt;
            break;
          }
        }
        if (mpVa < 0) continue;

        for (let ti = img.typeStart; ti < img.typeStart + img.typeCount && ti < this.types.length; ti++) {
          const t = this.types[ti];
          if (t.methodStart < 0 || t.methodCount <= 0) continue;
          for (let mi = t.methodStart; mi < t.methodStart + t.methodCount; mi++) {
            const m = this._readMethod(mi);
            if (!m) continue;
            const rid = (m.token & 0xffffff) - 1;
            if (rid >= 0 && rid < mpCnt) {
              const va = relaMap.get(mpVa + rid * 8);
              if (va && va > 0) {
                this.methodRvas.set(mi, va);
                const label = `${t.fullName}::${m.name}`;
                let arr = this.rvaToMethods.get(va);
                if (!arr) {
                  arr = [];
                  this.rvaToMethods.set(va, arr);
                }
                if (arr.length < 6) arr.push(label);
              }
            }
          }
        }
      }

      this.hasMethodPointers = this.methodRvas.size > 0;
      return { attached: true, mappedCount: this.rvaToMethods.size };
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * PE64 (PC Unity GameAssembly.dll) içinden CodeGenModule metot işaretçilerini çözer.
   */
  attachPeFile(pePath) {
    if (!this.ok) return { attached: false, mappedCount: 0 };
    const fd = fs.openSync(pePath, "r");
    try {
      const dos = readExactFd(fd, 64, 0);
      if (dos.length < 64 || dos.readUInt16LE(0) !== 0x5a4d) {
        return { attached: false, mappedCount: 0, reason: "PE/MZ başlığı değil." };
      }
      const peOff = dos.readUInt32LE(60);
      const ntHdr = readExactFd(fd, 264, peOff);
      if (ntHdr.readUInt32LE(0) !== 0x00004550) {
        return { attached: false, mappedCount: 0 };
      }
      const magic = ntHdr.readUInt16LE(24);
      if (magic !== 0x020b) {
        return { attached: false, mappedCount: 0, reason: "Yalnızca 64-bit PE+ desteklenir." };
      }
      const numSections = ntHdr.readUInt16LE(6);
      const optSize = ntHdr.readUInt16LE(20);
      const imageBase = ntHdr.readBigUInt64LE(48);
      const secTable = readExactFd(fd, numSections * 40, peOff + 24 + optSize);

      const sections = [];
      for (let i = 0; i < numSections; i++) {
        const o = i * 40;
        const name = secTable.subarray(o, o + 8).toString("ascii").replace(/\0+$/, "");
        sections.push({
          name,
          vsize: secTable.readUInt32LE(o + 8),
          vaddr: secTable.readUInt32LE(o + 12),
          rawSize: secTable.readUInt32LE(o + 16),
          rawPtr: secTable.readUInt32LE(o + 20),
        });
      }

      const rvaToFoff = (rva) => {
        for (const s of sections) {
          if (rva >= s.vaddr && rva < s.vaddr + s.rawSize) {
            return s.rawPtr + (rva - s.vaddr);
          }
        }
        return -1;
      };

      const dataSections = sections
        .filter((s) => [".rdata", ".data", ".rodata"].includes(s.name) && s.rawSize > 0)
        .map((s) => ({ ...s, buf: readExactFd(fd, s.rawSize, s.rawPtr) }));

      this.methodRvas = new Map();
      const ptrBuf = Buffer.allocUnsafe(8);

      for (const img of this.images) {
        const needle = Buffer.from(`\x00${img.name}\x00`, "utf8");
        let nameRva = -1;
        for (const ds of dataSections) {
          const p = ds.buf.indexOf(needle);
          if (p >= 0) {
            nameRva = ds.vaddr + p + 1;
            break;
          }
        }
        if (nameRva < 0) continue;

        const targetVa = imageBase + BigInt(nameRva);
        let mpRva = -1;
        let mpCnt = 0;
        outer: for (const ds of dataSections) {
          for (let off = 0; off + 24 <= ds.buf.length; off += 8) {
            if (ds.buf.readBigUInt64LE(off) === targetVa) {
              const cnt = ds.buf.readUInt32LE(off + 8);
              const mpVa = ds.buf.readBigUInt64LE(off + 16);
              if (mpVa > imageBase && cnt > 0 && cnt < 500_000) {
                mpRva = Number(mpVa - imageBase);
                mpCnt = cnt;
                break outer;
              }
            }
          }
        }
        if (mpRva < 0) continue;
        const mpFoff = rvaToFoff(mpRva);
        if (mpFoff < 0) continue;

        for (let ti = img.typeStart; ti < img.typeStart + img.typeCount && ti < this.types.length; ti++) {
          const t = this.types[ti];
          if (t.methodStart < 0 || t.methodCount <= 0) continue;
          for (let mi = t.methodStart; mi < t.methodStart + t.methodCount; mi++) {
            const m = this._readMethod(mi);
            if (!m) continue;
            const rid = (m.token & 0xffffff) - 1;
            if (rid >= 0 && rid < mpCnt) {
              fs.readSync(fd, ptrBuf, 0, 8, mpFoff + rid * 8);
              const fnVa = ptrBuf.readBigUInt64LE(0);
              if (fnVa > imageBase) {
                const fnRva = Number(fnVa - imageBase);
                this.methodRvas.set(mi, fnRva);
                const label = `${t.fullName}::${m.name}`;
                let arr = this.rvaToMethods.get(fnRva);
                if (!arr) {
                  arr = [];
                  this.rvaToMethods.set(fnRva, arr);
                }
                if (arr.length < 6) arr.push(label);
              }
            }
          }
        }
      }

      this.hasMethodPointers = this.methodRvas.size > 0;
      return { attached: true, mappedCount: this.rvaToMethods.size };
    } finally {
      fs.closeSync(fd);
    }
  }

  /**
   * Opsiyonel libil2cpp.usym.so dosyasını yükleyip C# dosya/satır bilgisini RVA ile eşler.
   */
  attachUsym(usymBuf) {
    if (!Buffer.isBuffer(usymBuf) || usymBuf.length < 24) return { attached: false };
    if (usymBuf.subarray(0, 4).toString("ascii") !== "sym-") return { attached: false };
    const count = Number(usymBuf.readBigUInt64LE(8));
    const recordsOffset = 24;
    const strOffset = recordsOffset + count * 24;
    if (strOffset > usymBuf.length) return { attached: false };

    const addrs = new Float64Array(count);
    const fileOffs = new Uint32Array(count);
    const lines = new Uint32Array(count);
    for (let i = 0; i < count; i++) {
      const o = recordsOffset + i * 24;
      addrs[i] = Number(usymBuf.readBigUInt64LE(o));
      fileOffs[i] = usymBuf.readUInt32LE(o + 12);
      lines[i] = usymBuf.readUInt32LE(o + 16);
    }

    this.usymRecords = { count, addrs, fileOffs, lines };
    this.usymStrings = usymBuf.subarray(strOffset);
    this.hasUsym = true;
    return { attached: true, count };
  }

  lookupSourceAtRva(rva) {
    if (!this.usymRecords || !this.usymStrings) return null;
    const { count, addrs, fileOffs, lines } = this.usymRecords;
    let lo = 0;
    let hi = count - 1;
    let best = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const v = addrs[mid];
      if (v === rva) {
        best = mid;
        break;
      }
      if (v < rva) {
        best = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    if (best < 0 || rva - addrs[best] > 0x400) return null;
    const foff = fileOffs[best];
    const file = readCString(this.usymStrings, 0, this.usymStrings.length, foff);
    return file ? { file, line: lines[best] } : null;
  }

  resolveAddressLabel(rva) {
    const methods = this.rvaToMethods.get(rva);
    if (methods?.length) return methods[0];
    const dyn = this.dynsymByRva.get(rva);
    if (dyn) return dyn;
    const usym = this.lookupSourceAtRva(rva);
    if (usym) {
      const shortFile = usym.file.split("/").slice(-2).join("/");
      return `${shortFile}:${usym.line}`;
    }
    return null;
  }

  /**
   * Unity 2022.1+ tam generic paylaşımında (generic sharing) aynı native RVA'yı paylaşan
   * tüm C# metot etiketlerini çoktan-çoğa (many-to-many) olarak döndürür.
   */
  resolveAllAddressLabels(rva) {
    const methods = this.rvaToMethods.get(rva);
    if (methods?.length) return [...methods];
    const single = this.resolveAddressLabel(rva);
    return single ? [single] : [];
  }

  getGenericSharingSummary({ sampleLimit = 20 } = {}) {
    let sharedRvaCount = 0;
    let totalSharedMethods = 0;
    const samples = [];
    for (const [rva, methods] of this.rvaToMethods.entries()) {
      if (methods.length > 1) {
        sharedRvaCount++;
        totalSharedMethods += methods.length;
        if (samples.length < sampleLimit) {
          samples.push({ rva: `0x${rva.toString(16)}`, count: methods.length, methods: methods.slice(0, 6) });
        }
      }
    }
    const limitations =
      sharedRvaCount > 0
        ? [
            {
              code: "il2cpp_generic_sharing",
              severity: "info",
              message: `${sharedRvaCount} native RVA birden fazla C# generic metot tarafından paylaşılıyor (${totalSharedMethods} eşleşme).`,
            },
          ]
        : [];
    return {
      mappedRvaCount: this.rvaToMethods.size,
      sharedRvaCount,
      totalSharedMethods,
      samples,
      limitations,
    };
  }

  /**
   * Kenar çubuğu gezgini için öncelikli tip listesi üretir (oyun derlemeleri en üstte).
   */
  getExplorerItems(limit = 5000) {
    if (!this.ok) return [];
    const gameItems = [];
    const otherItems = [];
    for (const t of this.types) {
      if (t.isGenerated || t.name === "<Module>") continue;
      const label = `[${t.assemblyName}] ${t.fullName}`;
      if (!t.isSdk) {
        gameItems.push(label);
      } else {
        otherItems.push(label);
      }
    }
    return [...gameItems, ...otherItems].slice(0, limit);
  }

  searchTypes(query = "", { assembly = "", includeSdk = false, limit = 60 } = {}) {
    if (!this.ok) return { error: this.reason || "IL2CPP indeksi hazır değil.", matches: [] };
    const q = String(query || "").trim().toLowerCase();
    const asmQ = String(assembly || "").trim().toLowerCase();
    const gameMatches = [];
    const sdkMatches = [];

    for (const t of this.types) {
      if (t.name === "<Module>") continue;
      if (asmQ && !t.assemblyName.toLowerCase().includes(asmQ)) continue;
      if (t.isSdk && !includeSdk && !asmQ) continue;
      if (q && !t.fullName.toLowerCase().includes(q) && !t.assemblyName.toLowerCase().includes(q)) {
        continue;
      }
      // Ana sınıf aramalarında anonim lambdaları (>b__...) gizle ama coroutine (<...>d__*) isimleri aranabilir kalsın
      if (q && t.isGenerated && !t.fullName.toLowerCase().includes(q)) continue;

      const row = {
        full_name: t.fullName,
        assembly: t.assemblyName,
        fields: t.fieldCount,
        methods: t.methodCount,
        nested_count: t.nestedCount,
      };
      if (!t.isSdk) gameMatches.push(row);
      else sdkMatches.push(row);
    }

    const combined = [...gameMatches, ...sdkMatches].slice(0, limit);
    return {
      total_indexed_types: this.types.length,
      match_count: gameMatches.length + sdkMatches.length,
      game_match_count: gameMatches.length,
      sdk_match_count: sdkMatches.length,
      matches: combined,
    };
  }

  searchStringLiterals(query = "", limit = 60) {
    if (!this.ok) return { error: this.reason || "IL2CPP indeksi hazır değil.", matches: [] };
    const q = String(query || "").trim().toLowerCase();
    if (!q) return { matches: [] };
    const list = this._ensureStringLiterals();
    const matches = [];
    const seen = new Set();
    for (let i = 0; i < list.length; i++) {
      const s = list[i];
      if (!s || s.length > 500) continue;
      if (s.toLowerCase().includes(q)) {
        if (seen.has(s)) continue;
        seen.add(s);
        if (matches.length < limit) matches.push({ index: i, value: s });
      }
    }
    return {
      total_literals: list.length,
      match_count: seen.size,
      matches,
    };
  }

  _resolveTypeIndex(rawName) {
    if (typeof rawName === "number") return rawName >= 0 && rawName < this.types.length ? rawName : -1;
    let clean = String(rawName || "").trim();
    // "[Scripts.dll] UI.New.Offers.CounterOfferPopup" biçimini de kabul et
    const bracket = /^\[([^\]]+)\]\s+(.+)$/.exec(clean);
    if (bracket) {
      const asm = bracket[1];
      const name = bracket[2];
      const exactAsm = this.types.find(
        (t) => t.assemblyName.toLowerCase() === asm.toLowerCase() && t.fullName === name,
      );
      if (exactAsm) return exactAsm.index;
      clean = name;
    }
    if (this.typeIndexByFullName.has(clean)) return this.typeIndexByFullName.get(clean);
    if (this.typeIndexByFullName.has(clean.toLowerCase())) {
      return this.typeIndexByFullName.get(clean.toLowerCase());
    }
    // Kısmi eşleşme (son çare: oyun derlemelerini öne al)
    const lower = clean.toLowerCase();
    const cand =
      this.types.find((t) => !t.isSdk && t.name.toLowerCase() === lower) ||
      this.types.find((t) => !t.isSdk && t.fullName.toLowerCase().endsWith(`.${lower}`)) ||
      this.types.find((t) => t.name.toLowerCase() === lower);
    return cand ? cand.index : -1;
  }

  inspectType(rawName) {
    if (!this.ok) throw new Error(this.reason || "IL2CPP indeksi hazır değil.");
    const ti = this._resolveTypeIndex(rawName);
    if (ti < 0) {
      throw new Error(`IL2CPP sınıfı bulunamadı: ${rawName}`);
    }
    const t = this.types[ti];

    const collectTypeMembers = (typeObj) => {
      const fields = [];
      if (typeObj.fieldStart >= 0) {
        for (let fi = typeObj.fieldStart; fi < typeObj.fieldStart + typeObj.fieldCount; fi++) {
          const f = this._readField(fi);
          if (f?.name) fields.push(f.name);
        }
      }
      const properties = [];
      if (typeObj.propStart >= 0) {
        for (let pi = typeObj.propStart; pi < typeObj.propStart + typeObj.propCount; pi++) {
          const p = this._readProperty(pi);
          if (p?.name) properties.push(p.name);
        }
      }
      const methods = [];
      if (typeObj.methodStart >= 0) {
        for (let mi = typeObj.methodStart; mi < typeObj.methodStart + typeObj.methodCount; mi++) {
          const m = this._readMethod(mi);
          if (!m) continue;
          const params = [];
          if (m.paramStart >= 0 && m.paramCount > 0) {
            for (let p = 0; p < Math.min(m.paramCount, 12); p++) {
              params.push(this._readParamName(m.paramStart + p));
            }
          }
          const rva = this.methodRvas?.get(mi) ?? null;
          const srcLoc = rva ? this.lookupSourceAtRva(rva) : null;
          methods.push({
            name: m.name,
            params,
            token: `0x${m.token.toString(16)}`,
            rva: rva ? `0x${rva.toString(16)}` : null,
            rvaNum: rva,
            sourceFile: srcLoc?.file || null,
            sourceLine: srcLoc?.line || null,
          });
        }
      }
      return { fields, properties, methods };
    };

    const own = collectTypeMembers(t);
    const childIndices = this.nestedChildren.get(t.index) || [];
    const nestedAsyncAndInner = [];
    for (const ci of childIndices.slice(0, 30)) {
      const ct = this.types[ci];
      if (!ct) continue;
      const cm = collectTypeMembers(ct);
      nestedAsyncAndInner.push({
        full_name: ct.fullName,
        short_name: ct.name,
        fields: cm.fields.slice(0, 25),
        methods: cm.methods.slice(0, 15).map((m) => ({
          name: m.name,
          params: m.params,
          rva: m.rva,
          sourceLine: m.sourceLine,
        })),
      });
    }

    const sourceFiles = [
      ...new Set(own.methods.map((m) => m.sourceFile).filter(Boolean)),
    ];

    const previewLines = [
      `// Assembly: ${t.assemblyName} (IL2CPP metadata v${this.version})`,
      sourceFiles.length ? `// Source: ${sourceFiles[0]}` : `// Tip: ${t.fullName}`,
      `class ${t.fullName} {`,
      ...(own.fields.length
        ? ["    // Alanlar (Fields)", ...own.fields.map((f) => `    var ${f};`)]
        : []),
      ...(own.properties.length
        ? ["", "    // Özellikler (Properties)", ...own.properties.map((p) => `    var ${p} { get; set; }`)]
        : []),
      ...(own.methods.length
        ? [
            "",
            "    // Metotlar (Methods + Native RVA)",
            ...own.methods.map((m) => {
              const rvaTag = m.rva ? ` // RVA: ${m.rva}${m.sourceLine ? ` (${m.sourceFile?.split("/").pop()}:${m.sourceLine})` : ""}` : "";
              return `    func ${m.name}(${m.params.join(", ")});${rvaTag}`;
            }),
          ]
        : []),
      "}",
    ];

    if (nestedAsyncAndInner.length > 0) {
      previewLines.push("", "// İç içe sınıflar / Async State Machine & Lambda'lar:");
      for (const n of nestedAsyncAndInner) {
        previewLines.push(`class ${n.short_name} {`);
        if (n.fields.length) previewLines.push(...n.fields.map((f) => `    var ${f};`));
        for (const nm of n.methods) {
          previewLines.push(
            `    func ${nm.name}(${nm.params.join(", ")});${nm.rva ? ` // RVA: ${nm.rva}` : ""}`,
          );
        }
        previewLines.push("}");
      }
    }

    return {
      full_name: t.fullName,
      assembly: t.assemblyName,
      source_files: sourceFiles,
      fields: own.fields,
      properties: own.properties,
      methods: own.methods.map(({ rvaNum: _ignore, ...rest }) => rest),
      nested: nestedAsyncAndInner,
      previewCSharp: previewLines.join("\n"),
    };
  }
}
