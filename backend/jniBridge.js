// DEX native metot okuma ve ELF JNI eşleştirme
import { decodeUleb128, descriptorToClassName } from "./dexFastPass.js";

const ACC_STATIC = 0x8, ACC_NATIVE = 0x100;

export function readDexNativeMethods(dexBuf, { maxMethods = 200_000 } = {}) {
  const methods = [], limitations = [];
  const limit = (code, message) => {
    if (!limitations.some((l) => l.code === code)) limitations.push({ code, severity: "warning", message });
  };
  const result = { methods, limitations };
  if (!Buffer.isBuffer(dexBuf) || dexBuf.length < 112 || dexBuf.toString("latin1", 0, 4) !== "dex\n") {
    limit("dex_invalid", "DEX başlığı okunamadı.");
    return result;
  }
  const u16 = (o) => dexBuf.readUInt16LE(o), u32 = (o) => dexBuf.readUInt32LE(o);
  // Okuyucular sınır dışında RangeError atar; hata sınıf başına yakalanır
  const table = (at, size) => {
    const count = u32(at), off = u32(at + 4);
    return (i) => {
      if (!(i < count)) throw new RangeError("dizin");
      return off + i * size;
    };
  };
  const strings = table(56, 4), types = table(64, 4), protos = table(72, 12), methodIds = table(88, 8), classes = table(96, 32);
  const classCount = Math.min(u32(96), Math.floor(dexBuf.length / 32));
  const string = (i) => {
    const { nextOffset } = decodeUleb128(dexBuf, u32(strings(i)));
    const end = dexBuf.indexOf(0, nextOffset);
    if (end < 0 || end - nextOffset > 65_535) throw new RangeError("dizge");
    return dexBuf.toString("utf8", nextOffset, end);
  };
  const type = (i) => string(u32(types(i)));
  const signature = (i) => {
    const at = protos(i), list = u32(at + 8);
    let args = "";
    if (list) {
      const n = u32(list);
      if (n > 255) throw new RangeError("parametre");
      for (let k = 0; k < n; k++) args += type(u16(list + 4 + 2 * k));
    }
    return `(${args})${type(u32(at + 4))}`;
  };

  for (let c = 0; c < classCount; c++) {
    try {
      const def = classes(c), data = u32(def + 24);
      if (!data) continue;
      let p = data;
      const next = () => {
        const v = decodeUleb128(dexBuf, p);
        p = v.nextOffset;
        return v.value;
      };
      const [staticFields, instanceFields, direct, virtual] = [next(), next(), next(), next()];
      for (let i = 0; i < staticFields + instanceFields; i++) { next(); next(); }
      const className = descriptorToClassName(type(u32(def)));
      for (const count of [direct, virtual]) {
        for (let i = 0, methodIdx = 0; i < count; i++) {
          methodIdx += next();
          const flags = next();
          next();
          if (!(flags & ACC_NATIVE)) continue;
          if (methods.length >= maxMethods) {
            limit("dex_native_capped", `Native metot listesi ${maxMethods} kayıtta kesildi.`);
            return result;
          }
          const id = methodIds(methodIdx);
          methods.push({ className, methodName: string(u32(id + 4)), signature: signature(u16(id + 2)), methodIdx, isStatic: (flags & ACC_STATIC) !== 0 });
        }
      }
    } catch {
      limit("dex_class_damaged", "Bazı DEX sınıfları bozuk; native metotları okunamadı.");
    }
  }
  return result;
}

const argsOf = (signature) => signature.slice(1, signature.indexOf(")"));
const push = (map, key, value) => (map.has(key) ? map.get(key).push(value) : map.set(key, [value]));

export function linkJniMethods({ dexMethods, elf }) {
  const links = [], linked = new Set(), orphanNatives = [];
  const byFullName = new Map(), byNative = new Map();
  for (const m of dexMethods) {
    push(byFullName, `${m.className}\0${m.methodName}`, m);
    push(byNative, `${m.methodName}\0${m.signature}`, m);
  }
  const link = (method, rva, kind, confidence, evidence) => {
    linked.add(method);
    links.push({ method, rva, kind, confidence, evidence: { ...evidence, name: method.methodName, signature: method.signature } });
  };

  for (const e of elf.jniExports) {
    const overloads = byFullName.get(`${e.className}\0${e.methodName}`) ?? [];
    const matches = e.signature === null ? overloads : overloads.filter((m) => argsOf(m.signature) === e.signature);
    for (const m of matches) link(m, e.rva, "jni_export", matches.length > 1 ? 0.6 : 1, { symbol: e.symbol });
  }

  // Bitişik JNINativeMethod dizileri tek RegisterNatives çağrısına (tek sınıfa) aittir
  const stride = elf.is64 === false ? 12 : 24;
  const tables = [];
  for (const n of [...elf.registeredNatives].sort((a, b) => a.entryRva - b.entryRva)) {
    const last = tables.at(-1);
    if (last && n.entryRva - last.at(-1).entryRva === stride) last.push(n);
    else tables.push([n]);
  }
  for (const entries of tables) {
    const votes = new Map();
    const found = entries.map((n) => byNative.get(`${n.name}\0${n.signature}`) ?? []);
    for (const list of found) for (const c of new Set(list.map((m) => m.className))) votes.set(c, (votes.get(c) ?? 0) + 1);
    entries.forEach((n, i) => {
      const list = found[i], evidence = { entryRva: n.entryRva };
      if (list.length === 1) return link(list[0], n.rva, "jni_static", 0.95, evidence);
      const top = Math.max(...list.map((m) => votes.get(m.className)));
      const best = list.filter((m) => votes.get(m.className) === top);
      if (best.length === 1) link(best[0], n.rva, "jni_static", 0.8, evidence);
      else orphanNatives.push(n);
    });
  }
  const unmatched = dexMethods.filter((m) => !linked.has(m)).map((m) => ({ ...m, dynamicQueue: true }));
  return { links, unmatched, orphanNatives };
}
