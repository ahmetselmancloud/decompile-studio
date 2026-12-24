// Sınırlı Itanium demangler + JNI export çözücü. Kuşkuda girdi aynen döner.
const MAX_IN = 2000, MAX_DEPTH = 64, MAX_OUT = 8192;
const BUILTIN = {
  v: "void", w: "wchar_t", b: "bool", c: "char", a: "signed char", h: "unsigned char",
  s: "short", t: "unsigned short", i: "int", j: "unsigned int", l: "long", m: "unsigned long",
  x: "long long", y: "unsigned long long", n: "__int128", o: "unsigned __int128",
  f: "float", d: "double", e: "long double", g: "__float128", z: "..."
};
const OPS = {
  nw: " new", dl: " delete", eq: "==", ne: "!=", pl: "+", mi: "-", aS: "=", cl: "()",
  ix: "[]", lt: "<", gt: ">", ls: "<<", rs: ">>", pp: "++", mm: "--", eo: "^"
};
const ABBR = { a: "allocator", b: "basic_string", s: "string", i: "istream", o: "ostream", d: "iostream" };
const SPECIAL = { I: "typeinfo for ", S: "typeinfo name for ", V: "vtable for ", T: "VTT for " };

// Kurucu/yıkıcı için şablonsuz son bileşen
function baseName(full) {
  let depth = 0, start = 0, end = full.length;
  for (let i = 0; i < full.length; i++) {
    if (full[i] === "<") { if (!depth) end = i; depth++; }
    else if (full[i] === ">") depth--;
    else if (!depth && full[i] === ":" && full[i + 1] === ":") { start = i + 2; end = full.length; i++; }
  }
  return full.slice(start, end);
}

function parser(s) {
  let p = 0, depth = 0;
  const subs = [];
  const fail = () => { throw new Error("demangle"); };
  const eat = (c) => s[p] === c && (p++, true);
  const cap = (x) => (x.length > MAX_OUT ? fail() : x);
  const add = (x) => { subs.push(cap(x)); return x; };
  const enter = () => { if (++depth > MAX_DEPTH) fail(); };

  function source() {
    let n = 0;
    while (s[p] >= "0" && s[p] <= "9") { n = n * 10 + Number(s[p++]); if (n > MAX_IN) fail(); }
    if (!n || p + n > s.length) fail();
    const id = s.slice(p, (p += n));
    return id.startsWith("_GLOBAL__N") ? "(anonymous namespace)" : id;
  }
  function unqualified(prefix) {
    eat("L");
    if (s[p] >= "0" && s[p] <= "9") return source();
    const two = s.slice(p, p + 2);
    if (/^(C[123]|D[012])$/.test(two) && prefix) {
      p += 2;
      return (two[0] === "D" ? "~" : "") + baseName(prefix);
    }
    if (!Object.hasOwn(OPS, two)) fail();
    p += 2;
    return "operator" + OPS[two];
  }
  function substitution() {
    if (!eat("S")) fail();
    const c = s[p];
    if (c === "t") { p++; return "std"; }
    if (Object.hasOwn(ABBR, c)) { p++; return "std::" + ABBR[c]; }
    let id = 0;
    if (!eat("_")) {
      while (/[0-9A-Z]/.test(s[p] ?? "")) { id = id * 36 + parseInt(s[p++], 36); if (id > MAX_IN) fail(); }
      if (!eat("_")) fail();
      id++;
    }
    return id < subs.length ? subs[id] : fail();
  }
  function literal() {
    const code = s[p++];
    if (!Object.hasOwn(BUILTIN, code) || "vz".includes(code)) fail();
    const neg = eat("n");
    let num = "";
    while (s[p] >= "0" && s[p] <= "9") num += s[p++];
    if (!num || !eat("E")) fail();
    if (code === "b") return num === "1" ? "true" : num === "0" ? "false" : fail();
    const v = (neg ? "-" : "") + num;
    const suffix = { i: "", j: "u", l: "l", m: "ul", x: "ll", y: "ull" };
    return Object.hasOwn(suffix, code) ? v + suffix[code] : `(${BUILTIN[code]})${v}`;
  }
  function templ(name) {
    enter();
    if (!eat("I")) fail();
    const args = [];
    let len = 0;
    while (!eat("E")) {
      const a = eat("L") ? literal() : type();
      if ((len += a.length) > MAX_OUT) fail();
      args.push(a);
    }
    if (!args.length) fail();
    depth--;
    return cap(`${name}${name.endsWith("<") ? " " : ""}<${args.join(", ")}>`);
  }
  function nested() {
    enter();
    if (!eat("N")) fail();
    eat("r"); eat("V"); eat("K");
    let name = "", parts = 0, templated = false;
    while (!eat("E")) {
      let fresh = true;
      if (s[p] === "I") {
        if (!name || templated) fail();
        name = templ(name);
        templated = true;
      } else {
        templated = false;
        if (s[p] === "S" && !name) { name = substitution(); fresh = false; }
        else {
          const u = unqualified(name);
          name = cap(name ? `${name}::${u}` : u);
        }
      }
      parts++;
      if (fresh && s[p] !== "E") add(name);
    }
    if (!parts || name === "std") fail();
    depth--;
    return name;
  }
  function type() {
    enter();
    let out;
    const c = s[p];
    if (c === "r" || c === "V" || c === "K") {
      const r = eat("r"), v = eat("V"), k = eat("K");
      out = add(type() + (k ? " const" : "") + (v ? " volatile" : "") + (r ? " restrict" : ""));
    } else if (c === "P" || c === "R" || c === "O") {
      p++;
      out = add(type() + (c === "P" ? "*" : c === "R" ? "&" : "&&"));
    } else if (Object.hasOwn(BUILTIN, c)) {
      p++;
      out = BUILTIN[c];
    } else if (c === "N") out = add(nested());
    else if (c === "S") {
      out = substitution();
      if (out === "std") out = add("std::" + source());
      if (s[p] === "I") out = add(templ(out));
    } else {
      out = add(source());
      if (s[p] === "I") out = add(templ(out));
    }
    depth--;
    return out;
  }
  function encoding() {
    if (s[p] === "N") return nested();
    let name;
    if (s.startsWith("St", p)) {
      p += 2;
      name = "std::" + unqualified("");
    } else name = unqualified("");
    if (s[p] === "I") { add(name); name = templ(name); }
    return name;
  }
  return { type, encoding, done: () => p === s.length };
}

export function demangleItanium(name) {
  if (typeof name !== "string" || name.length > MAX_IN || !name.startsWith("_Z")) return name;
  const dot = name.indexOf(".");
  const suffix = dot < 0 ? "" : name.slice(dot);
  if (suffix && !/^\.[a-z_]+(\.(\d+|[a-z_]+))*$/.test(suffix)) return name;
  const body = name.slice(2, dot < 0 ? name.length : dot);
  try {
    let out;
    if (body[0] === "T") {
      if (!Object.hasOwn(SPECIAL, body[1])) return name;
      const ps = parser(body.slice(2));
      out = SPECIAL[body[1]] + ps.type();
      if (!ps.done()) return name;
    } else out = parser(body).encoding();
    return suffix ? `${out} [clone ${suffix}]` : out;
  } catch {
    return name;
  }
}

// Düz "_" parçaları ayırır; kaçışlar çözülür
function jniSegments(text) {
  const parts = [""];
  for (let i = 0; i < text.length; i++) {
    let ch = text[i];
    if (ch === "_") {
      const n = text[i + 1];
      if (n === "1" || n === "2" || n === "3") { ch = "_;["[n - 1]; i++; }
      else if (n === "0") {
        const hex = text.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
        ch = String.fromCharCode(parseInt(hex, 16));
        i += 5;
      } else if (n >= "4" && n <= "9") return null;
      else { parts.push(""); continue; }
    }
    parts[parts.length - 1] += ch;
  }
  return parts;
}

export function parseJniExport(symbol) {
  if (typeof symbol !== "string" || symbol.length > MAX_IN || !symbol.startsWith("Java_")) return null;
  const rest = symbol.slice(5);
  // "__1" ayırıcı değil: "_" ile başlayan metot adıdır
  const cut = rest.search(/__(?![012])/);
  const parts = jniSegments(cut < 0 ? rest : rest.slice(0, cut));
  if (!parts || parts.length < 2 || parts.some((x) => !x)) return null;
  let signature = null;
  if (cut >= 0) {
    const sig = jniSegments(rest.slice(cut + 2));
    signature = sig && sig.join("/");
    if (signature === null || !/^(\[*([ZBCSIJFD]|L[^;[]+;))*$/.test(signature)) return null;
  }
  const methodName = parts.pop();
  return { className: parts.join("."), methodName, signature };
}
