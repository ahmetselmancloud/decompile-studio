// Arayüzün adres bazlı görünümleri (kod, assembly, hex, XREF, yerel grafik, arama paleti, ad ve notlar)
// tek yerden beslenir. Adres her yerde RVA'dır; .NET'te metot belirteci.
import fs from "node:fs";
import path from "node:path";
import { displayName } from "./annotationStore.js";
import { decompileTargetedWithGhidra, hasGhidraProject } from "./ghidraTargeted.js";
import { disassembleFunction, isReaCoreAvailable } from "./reaCoreBridge.js";
import { crossModule } from "./tools/native.js";

const AUTO_IMPORT_MAX_BYTES = 64 * 1024 ** 2;
const HUB_CALLERS = 12;
const XREF_LIMIT = 300;
const CALLS = new Set(["call_direct", "tail_call", "call_iat", "fn_pointer"]);

const hex = (n) => `0x${Number(n).toString(16)}`;

/** Boş çapraz referans listesinin "bağ yok" değil "desteklenmiyor" anlamına geldiği durumlar. */
const XREF_LIMITS = new Set(["elf_string_xref_missing", "l2_arch_unsupported"]);

export class Workbench {
  #disasm = new Map();
  #abort = null;

  constructor({ targetSession, annotations, appState = null, codeStore = null, getSettings = () => ({}), onProgress = () => {}, onChange = () => {}, decompile = decompileTargetedWithGhidra }) {
    Object.assign(this, { targetSession, annotations, appState, codeStore, getSettings, onProgress, onChange, decompile });
    this.store.annotations = annotations;
  }

  get store() {
    return this.targetSession.binaryIndexStore;
  }

  #module() {
    const target = this.targetSession.activeTarget;
    const mod = target?.indexModuleId && this.store.getModuleById(target.indexModuleId);
    if (!mod) throw new Error("Bu hedefin adres indeksi yok.");
    return { target, mod, id: mod.id, fp: mod.quickFingerprint };
  }

  #rva(id, address) {
    const rva = typeof address === "number" ? address : this.store.resolveRva(id, address);
    if (!Number.isSafeInteger(rva) || rva < 0) throw new Error(`${address} bu hedefte bulunamadı.`);
    return rva;
  }

  #owner(mod, rva) {
    return mod.addrKind === "il_token" ? rva : (this.store.findContainingFunctionRva(mod.id, rva) ?? rva);
  }

  /** Dosya değiştiyse (yeni sürüm) eski notları aynı gövdeyi taşıyan fonksiyonlara taşır. */
  relocate() {
    const target = this.targetSession.activeTarget;
    const none = { moved: 0, conflicts: 0 };
    if (!target?.indexModuleId || !this.appState) return none;
    const { mod, fp } = this.#module();
    if (mod.stageL2 !== 1 || !fp) return none;
    if (this.annotations.list(fp).length) this.store.ensureBodyIndex();
    this.annotations.refreshAnchors(fp, (rva) => this.store.bodyAnchor(mod.id, rva));
    const key = `annotations:${target.path}`;
    const old = this.appState.getAppState(key);
    if (old === fp) return none;
    const hashes = old ? this.annotations.list(old).map((a) => a.bodyHash?.split("+")[0]) : [];
    const result = hashes.length ? this.annotations.relocate(fp, old, this.store.rvasByBodyHash(mod.id, hashes)) : none;
    this.appState.setAppState(key, fp);
    return result;
  }

  /** Adresin ait olduğu fonksiyonun kimliği, adı, notları ve onay bekleyen önerileri. */
  info({ address }) {
    const { target, mod, id, fp } = this.#module();
    const rva = this.#rva(id, address);
    const fnRva = this.#owner(mod, rva);
    const fn = this.store.getFunction(id, fnRva);
    const ann = this.annotations.get(fp, fnRva);
    const shown = displayName({
      rva: fnRva, indexName: fn?.indexName, nameSource: fn?.nameSource,
      annotation: ann.name && { name: ann.name.value, author: ann.name.author, status: ann.name.status },
    });
    const end = Math.max(fn?.endRva ?? 0, fnRva + 1);
    return {
      address: rva, fnRva, isFunction: Boolean(fn), name: fn ? shown.name : hex(rva), origin: shown.origin, indexName: fn?.indexName ?? "",
      size: fn?.size ?? 0, endRva: fn?.endRva ?? 0, isExternal: Boolean(fn?.isExternal), lib: fn?.lib ?? null,
      module: target.displayName, arch: mod.arch, addrKind: mod.addrKind,
      notes: this.annotations.list(fp).filter((a) => a.kind === "note" && a.rva >= fnRva && a.rva < end),
      proposals: ann.proposals,
    };
  }

  /** Metindeki aday sözcüklerden bu hedefte karşılığı olanlar: { sözcük: rva }. */
  resolveMany({ tokens = [] }) {
    const target = this.targetSession.activeTarget;
    if (!target?.indexModuleId) return {};
    const { mod, id } = this.#module();
    const out = {};
    const given = new Map(this.annotations.list(mod.quickFingerprint).filter((a) => a.kind === "name" && a.status === "confirmed").map((a) => [a.value, a.rva]));
    for (const token of tokens.slice(0, 400).map(String)) {
      const rva = /^(?:0x|sub_)[0-9a-f]+$/i.test(token) ? this.store.resolveRva(id, token) : (given.get(token) ?? this.store.findByName(id, token));
      if (rva == null) continue;
      const known = this.store.hasFunctionRva(id, rva) || (rva >= 0x1000 && (this.#owner(mod, rva) !== rva || this.store.isKnownData(id, rva)));
      if (known) out[token] = rva;
    }
    return out;
  }

  /** Sözde kod. Ghidra yoksa veya dosya ilk kez içe aktarılacak kadar büyükse nedenini döner; `force` yine de başlatır. */
  async code({ address, force = false }) {
    const { target, mod, id } = this.#module();
    const fnRva = this.#owner(mod, this.#rva(id, address));
    const settings = this.getSettings();
    if (mod.addrKind === "il_token") return { ok: false, reason: "il" };
    if (!this.store.hasFunctionRva(id, fnRva)) return { ok: false, reason: "data" };
    if (!settings.ghidraInstallDir || !fs.existsSync(settings.ghidraInstallDir)) return { ok: false, reason: "no_ghidra" };
    if (!force && fs.statSync(target.path).size > AUTO_IMPORT_MAX_BYTES && !(await hasGhidraProject(target.path))) return { ok: false, reason: "large" };

    this.#abort?.abort();
    const controller = (this.#abort = new AbortController());
    const [item] = await this.decompile({
      settings, binaryPath: target.path, rvas: [fnRva], il2cppIndex: this.#names(target, id), indexStore: this.store,
      needLineMap: true, forceOversized: force, signal: controller.signal, onProgress: this.onProgress, timeoutMs: force ? 600_000 : 150_000,
    });
    if (controller.signal.aborted) return { ok: false, reason: "cancelled" };
    this.onProgress("");
    if (item.limitations?.length) return { ok: false, reason: item.deferred ? "large" : "error", message: item.limitations[0].message };
    const result = { ok: true, fnRva, code: item.code, language: "c", lineMap: item.lineMap ?? [], referenced: item.referenced ?? [] };
    const name = this.info({ address: fnRva }).name;
    const artifact = this.codeStore?.addArtifact({
      title: name, source: `${target.displayName} · ${hex(fnRva)}`, language: "c", code: item.code,
      meta: { rvas: [hex(fnRva)], origin: "viewer", module: mod.quickFingerprint, referenced: result.referenced },
    });
    return { ...result, artifactId: artifact?.id ?? null };
  }

  /** Ham koddaki FUN_… çağrılarına indeksteki ve kullanıcının verdiği adları koyar. */
  #names(target, id) {
    const il2cpp = target.il2cppIndex?.ok ? target.il2cppIndex : null;
    return {
      resolveAddressLabel: (rva) => {
        const fn = this.store.getFunction(id, rva);
        if (fn && !fn.name.startsWith("sub_")) return fn.name;
        return il2cpp?.resolveAddressLabel?.(rva) || (fn ? fn.name : null);
      },
      lookupSourceAtRva: (rva) => il2cpp?.lookupSourceAtRva?.(rva),
    };
  }

  async disasm({ address }) {
    const { target, mod, id } = this.#module();
    const fnRva = this.#owner(mod, this.#rva(id, address));
    if (mod.format !== "pe" || !/^x(?:64|86)/i.test(mod.arch) || !isReaCoreAvailable()) {
      return { ok: false, fnRva, reason: "Assembly görünümü bu dosyada desteklenmiyor; yalnızca x86 ve x64 Windows dosyalarında çalışır." };
    }
    const key = `${mod.quickFingerprint}:${fnRva}`;
    let res = this.#disasm.get(key);
    if (!res) {
      res = await disassembleFunction(target.path, fnRva, { size: this.store.getFunction(id, fnRva)?.size || null });
      if (!res.ok) return { ok: false, fnRva, reason: res.reason || "Assembly üretilemedi." };
      if (this.#disasm.size >= 16) this.#disasm.delete(this.#disasm.keys().next().value);
      this.#disasm.set(key, res);
    }
    const num = (v) => (v == null ? null : Number(v));
    return {
      ok: true, fnRva,
      rows: res.instructions.map((i) => {
        const to = num(i.call_target);
        const name = to == null ? "" : (this.store.getFunction(id, to)?.name ?? "");
        return { rva: num(i.rva), size: i.bytes_hex.length / 2, text: `${i.mnemonic} ${i.operands}`.trimEnd(), to: to ?? num(i.branch_target), name };
      }),
      blocks: res.blocks.map((b) => ({ start: num(b.start_rva), end: num(b.end_rva), next: b.successors.map(num) })),
    };
  }

  /** Dosyadan parça okur; adres hem RVA hem dosya konumu olarak döner. */
  hex({ address, length = 512 }) {
    const { target, mod, id } = this.#module();
    if (mod.addrKind === "il_token") return { ok: false, reason: "Metot belirtecinin hex karşılığı yok." };
    const rva = this.#rva(id, address);
    const sections = (target.peInfo?.sections ?? target.overview?.elf?.sections ?? []).map((s) => ({
      name: s.name, rva: s.virtualAddress ?? s.rva, offset: s.rawPointer ?? s.offset, size: Math.min(s.rawSize ?? s.size, s.virtualSize || Infinity),
    }));
    const section = sections.find((s) => s.rva > 0 && rva >= s.rva && rva < s.rva + s.size);
    if (!section) return { ok: false, reason: `${hex(rva)} dosyada yer kaplamıyor (başlık dışı veya sıfırlanmış alan).` };
    const start = Math.max(section.rva, rva - (rva % 16) - 64);
    const buf = Buffer.alloc(Math.min(Math.max(16, Number(length) || 512), 4096, section.rva + section.size - start));
    const fd = fs.openSync(target.path, "r");
    try {
      const read = fs.readSync(fd, buf, 0, buf.length, section.offset + start - section.rva);
      return { ok: true, rva, start, fileOffset: section.offset + start - section.rva, section: section.name, bytes: buf.toString("hex", 0, read) };
    } finally {
      fs.closeSync(fd);
    }
  }

  xrefs({ address }) {
    const { mod, id } = this.#module();
    const rva = this.#rva(id, address);
    const fnRva = this.#owner(mod, rva);
    const row = (e, key) => ({ rva: e[key], name: e.name || `sub_${e[key].toString(16)}`, kind: e.kind, confidence: e.confidence, site: e.siteRva });
    // Veri veya metin adresinde yalnızca o adresi kullananlar anlamlıdır.
    const incoming = this.store.listEdges(id, rva, { limit: XREF_LIMIT }).concat(rva === fnRva ? [] : this.store.listEdges(id, fnRva, { limit: XREF_LIMIT }));
    const outgoing = this.store.listEdges(id, fnRva, { direction: "from", limit: 1000 });
    const callers = unique(incoming.map((e) => row(e, "srcRva")));
    const libs = this.store.getLibMatches(id, [...callers.map((c) => c.rva), ...outgoing.map((e) => e.dstRva)]);
    const tag = (list) => list.map((x) => ({ ...x, lib: libs.get(x.rva)?.lib ?? null }));
    const links = this.store.getFunction(id, fnRva)?.isExternal ? {} : crossModule(this.store, id, fnRva);
    return {
      address: rva, fnRva, name: this.info({ address: fnRva }).name,
      callers: tag(callers), callerTotal: Math.max(callers.length, this.store.countCallers(id, rva)),
      callees: tag(unique(outgoing.filter((e) => e.kind === "call_direct" || e.kind === "tail_call" || e.kind === "fn_pointer").map((e) => row(e, "dstRva")))),
      imports: unique(outgoing.filter((e) => e.kind === "call_iat").map((e) => row(e, "dstRva"))),
      strings: this.store.getFunctionStrings(id, fnRva, 200).map((s) => ({ rva: s.rva, name: s.value, kind: "string_xref", confidence: 1 })),
      cross: links.cross_module ?? [],
      coverage: this.store.getModuleCoverage(id).summaryText,
      limitations: mod.limitations.filter((l) => XREF_LIMITS.has(l.code)).map((l) => l.message),
    };
  }

  /** Odak fonksiyonun 1–2 adımlık çevresi. Kalabalık taraf tek düğümde toplanır; kütüphane düğümleri açılmaz. */
  graph({ address, hops = 2, maxNodes = 60 }) {
    const { mod, id } = this.#module();
    const focus = this.#owner(mod, this.#rva(id, address));
    const cap = Math.min(200, Math.max(10, Number(maxNodes) || 60));
    const nodes = new Map([[focus, { id: focus, rva: focus, level: 0, kind: "focus" }]]);
    const edges = new Map();
    const link = (from, to) => edges.set(`${from}>${to}`, { from, to });
    const around = (rva, direction) => {
      const key = direction === "to" ? "srcRva" : "dstRva";
      return unique(this.store.listEdges(id, rva, { direction, limit: 400 }).filter((e) => CALLS.has(e.kind)).map((e) => ({ rva: e[key], kind: e.kind, name: e.name }))).filter((x) => x.rva !== rva);
    };
    let frontier = [focus];
    for (let hop = 1; hop <= Math.min(2, Math.max(1, hops)) && frontier.length; hop++) {
      const next = [];
      for (const cur of frontier) {
        const level = nodes.get(cur).level;
        for (const [direction, sign] of [["to", -1], ["from", 1]]) {
          // İkinci adım yalnızca uzaklaşan yönde açılır; aksi hâlde kardeş fonksiyonlar grafiği doldurur.
          if (level && Math.sign(level) !== sign) continue;
          const list = around(cur, direction);
          const total = direction === "to" ? Math.max(list.length, this.store.countCallers(id, cur)) : list.length;
          const room = Math.max(0, Math.min(HUB_CALLERS, cap - nodes.size - 1));
          const shown = list.slice(0, room);
          for (const x of shown) {
            const isNew = !nodes.has(x.rva);
            if (isNew) nodes.set(x.rva, { id: x.rva, rva: x.rva, level: level + sign, kind: x.kind === "call_iat" ? "import" : "function", name: x.name });
            link(direction === "to" ? x.rva : cur, direction === "to" ? cur : x.rva);
            if (isNew && x.kind !== "call_iat") next.push(x.rva);
          }
          const hidden = total - shown.length;
          if (hidden > 0 && nodes.size < cap) {
            const fold = `${direction}:${cur}`;
            nodes.set(fold, { id: fold, rva: cur, level: level + sign, kind: "fold", count: hidden, direction });
            link(direction === "to" ? fold : cur, direction === "to" ? cur : fold);
          }
        }
      }
      const libs = this.store.getLibMatches(id, next);
      for (const [rva, m] of libs) nodes.get(rva).lib = m.lib;
      frontier = next.filter((rva) => !libs.has(rva));
    }
    for (const n of nodes.values()) if (n.kind !== "fold") n.name ||= this.store.getFunction(id, n.rva)?.name || hex(n.rva);
    return { focus, nodes: [...nodes.values()], edges: [...edges.values()] };
  }

  /** Ctrl+P: adres, fonksiyon, metin ve notlarda birlikte arar. */
  palette({ query = "" }) {
    const q = String(query).trim();
    const target = this.targetSession.activeTarget;
    if (!q || !target) return [];
    if (target.kind !== "native" || !target.indexModuleId) {
      const items = this.targetSession.queryExplorerItems({ query: q, limit: 30 }).labels ?? [];
      return items.map((label) => ({ type: "item", label }));
    }
    const { id, fp } = this.#module();
    const out = [];
    const direct = /^(?:0x|sub_)[0-9a-f]+$/i.test(q) ? this.store.resolveRva(id, q) : null;
    if (direct != null) out.push({ type: "address", rva: direct, label: this.info({ address: direct }).name });
    for (const f of this.store.queryExplorerItems({ moduleId: id, query: q, limit: 20 }).items) {
      if (f.rva !== direct) out.push({ type: f.isExternal ? "import" : "function", rva: f.rva, label: f.name, lib: f.lib?.lib ?? null });
    }
    for (const a of this.annotations.search(fp, q, 10)) if (a.kind === "note") out.push({ type: "note", rva: a.rva, label: a.value });
    if (q.length >= 3) for (const s of this.store.searchStrings({ moduleId: id, query: q, limit: 12 }).items) if (s.rva) out.push({ type: "string", rva: s.rva, label: s.value });
    return out;
  }

  /** Ad veya not yazar. Boş değer kullanıcının kaydını kaldırır. */
  annotate({ address, kind, value }) {
    const { mod, id, fp } = this.#module();
    const rva = kind === "name" ? this.#owner(mod, this.#rva(id, address)) : this.#rva(id, address);
    const fn = this.store.getFunction(id, this.#owner(mod, rva));
    if (kind === "name" && !fn) throw new Error("Yalnızca fonksiyonlara ad verilebilir.");
    const text = String(value ?? "");
    if (text.trim()) this.annotations.set({ fingerprint: fp, rva, bodyHash: this.store.bodyAnchor(id, rva), kind, value: text, author: "user" });
    else for (const a of this.annotations.list(fp)) if (a.rva === rva && a.kind === kind && a.status === "confirmed") this.annotations.remove(a.id);
    return this.#changed(kind === "name" ? rva : null);
  }

  confirm({ id }) {
    const row = this.annotations.confirm(id);
    return this.#changed(row.kind === "name" ? row.rva : null);
  }

  reject({ id }) {
    this.annotations.remove(id);
    return this.#changed(null);
  }

  /** Ad değişince yalnızca fonksiyonun kendisi ve kodunda onu anan fonksiyonlar yenilenir (ham kod önbellekte kalır). */
  async #changed(renamed) {
    this.onChange();
    if (renamed == null || !this.codeStore) return { refreshed: 0 };
    const { target, mod, id } = this.#module();
    const stale = this.codeStore.items.filter(
      (i) => i.meta?.origin === "viewer" && i.meta.module === mod.quickFingerprint && (Number(i.meta.rvas[0]) === renamed || i.meta.referenced?.includes(renamed)),
    );
    for (const item of stale) {
      const rva = Number(item.meta.rvas[0]);
      const [fresh] = await this.decompile({ settings: this.getSettings(), binaryPath: target.path, rvas: [rva], il2cppIndex: this.#names(target, id), indexStore: this.store, needLineMap: true });
      if (fresh?.code) this.codeStore.updateArtifact(item.id, { title: this.info({ address: rva }).name, source: item.source, language: item.language, code: fresh.code });
    }
    return { refreshed: stale.length };
  }

  exportNotes({ format = "json", dir }) {
    const { target, fp } = this.#module();
    const base = path.basename(target.displayName).replace(/[^\w.-]+/g, "_");
    const file = path.join(dir, format === "ghidra" ? `${base}-ghidra-names.py` : `${base}-notes.json`);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, format === "ghidra" ? this.annotations.exportGhidraScript(fp) : this.annotations.exportJson(fp), "utf8");
    return { path: file };
  }

  importNotes({ file }) {
    const { id, fp } = this.#module();
    const res = this.annotations.importJson(fp, fs.readFileSync(file, "utf8"));
    this.annotations.refreshAnchors(fp, (rva) => this.store.bodyAnchor(id, rva));
    this.onChange();
    return res;
  }
}

function unique(rows) {
  const seen = new Map();
  for (const r of rows) if (!seen.has(r.rva)) seen.set(r.rva, r);
  return [...seen.values()];
}

/** Arayüzün çağırabildiği yöntemler; başka ad kabul edilmez. */
export const WORKBENCH_METHODS = new Set(["info", "resolveMany", "code", "disasm", "hex", "xrefs", "graph", "palette", "annotate", "confirm", "reject"]);
