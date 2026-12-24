// Decompile Studio — XREF: "bu metodu kim çağırıyor, hangi sabitleri okuyor?".
//
// REA MCP `xrefs` aracının döndürdüğü ham kayıtları ayıklar (import stub'ları
// öne alır), kopyaları atar ve hem metin listesi hem de basit HTML ağaç grafiği
// üretir. Graf görüntü istemci tarafında çizilir; bu modül veri + şablon üretir.

const ADDRESS_RE = /0[xX][0-9a-fA-F]{2,}/g;

export function addressOf(value) {
  const match = String(value ?? "").match(ADDRESS_RE);
  return match ? match[0].toLowerCase() : "";
}

export function extractRvas(artifact) {
  const fromMeta = (Array.isArray(artifact?.meta?.rvas) ? artifact.meta.rvas.map(addressOf) : []).filter(Boolean);
  const fromSource = String(artifact?.source || "").match(ADDRESS_RE) || [];
  const merged = [...fromMeta, ...fromSource.map((token) => token.toLowerCase())];
  return [...new Set(merged)];
}

function callerLabel(entry, index) {
  if (!entry) return `ref_${index}`;
  return (
    entry.name ||
    entry.procedure?.name ||
    entry.function?.name ||
    entry.ref ||
    entry.value ||
    addressOf(entry.address) ||
    addressOf(entry) ||
    `ref_${index}`
  );
}

function looksExternal(entry) {
  const text = JSON.stringify(entry ?? "").toLowerCase();
  return (
    text.includes("external") ||
    text.includes("import") ||
    text.includes("dll") ||
    addressOf(text).startsWith("0x0")
  );
}

// Girdi: REA'dan gelen ham xref kayıtları ({ list, items, results, ... } biçimlerini tolere eder).
export function normalizeXrefs(payload, { max = 40 } = {}) {
  const raw = Array.isArray(payload)
    ? payload
    : payload?.xrefs || payload?.items || payload?.results || payload?.data || [];
  const seen = new Set();
  const callers = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    const address =
      addressOf(entry?.address) ||
      addressOf(entry?.ref) ||
      addressOf(entry?.from) ||
      addressOf(entry) ||
      "";
    const key = `${address}::${callerLabel(entry, callers.length)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    callers.push({
      label: callerLabel(entry, callers.length),
      address,
      external: looksExternal(entry),
      raw: entry,
    });
  }
  // Uygulama içi çağrılar önce, dış (import) çağrılar sonra.
  callers.sort((a, b) => Number(a.external) - Number(b.external) || a.label.localeCompare(b.label));
  return callers.slice(0, max);
}

export function buildCallGraph({ root, callers = [] }) {
  const rootLabel = String(root || "metot");
  const nodes = [{ id: "root", label: rootLabel, kind: "root" }];
  const edges = [];
  callers.forEach((caller, index) => {
    const id = `c${index}`;
    nodes.push({ id, label: caller.label, address: caller.address, kind: caller.external ? "external" : "internal" });
    edges.push({ from: id, to: "root" });
  });
  return { root: rootLabel, nodes, edges };
}

// 'Bu metot şu stringlere / şu metotlara bakıyor' — analiz dosyası ham çıktısından okunur.
export function referencedStrings(dossier) {
  const strings = dossier?.referenced_strings || dossier?.referencedStrings || [];
  return (Array.isArray(strings) ? strings : [])
    .map((item) => (typeof item === "string" ? item : item?.value ?? item?.string ?? ""))
    .map((text) => String(text).slice(0, 300))
    .filter(Boolean)
    .slice(0, 40);
}

export function callees(dossier) {
  const list = dossier?.callees || dossier?.calls || [];
  return (Array.isArray(list) ? list : [])
    .map((entry) =>
      typeof entry === "string"
        ? { label: entry, address: addressOf(entry) }
        : {
            label: entry?.name || entry?.label || String(entry),
            address: addressOf(entry?.address || entry?.rva || entry),
          },
    )
    .slice(0, 40);
}
