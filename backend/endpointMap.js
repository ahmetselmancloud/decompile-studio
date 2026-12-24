// Decompile Studio — ağ ucu haritası.
//
// Kod artifact'lerindeki string'lerden endpoint listesi çıkarır; hiçbir ağ
// isteği atılmaz. Yalnızca okuma yapılır.

const ENDPOINT_RE = /https?:\/\/[^\s"'`<>)\]]+/g;

function cleanEndpoint(raw) {
  return String(raw || "").replace(/[).,;]+$/u, "").slice(0, 300);
}

export function extractEndpointsFromText(text) {
  const source = String(text ?? "");
  const found = new Set();
  for (const match of source.matchAll(ENDPOINT_RE)) {
    const cleaned = cleanEndpoint(match[0]);
    if (cleaned) found.add(cleaned);
  }
  return [...found];
}

// codeArtifacts: [{ id, title, source, code }] → host'a göre gruplanmış liste.
export function buildEndpointMap(codeArtifacts, { max = 200 } = {}) {
  const byHost = new Map();
  for (const artifact of Array.isArray(codeArtifacts) ? codeArtifacts : []) {
    const endpoints = extractEndpointsFromText(`${artifact?.title ?? ""}\n${artifact?.code ?? ""}`);
    for (const endpoint of endpoints) {
      if (byHost.size >= max) break;
      let host = "";
      try {
        host = new URL(endpoint).hostname.toLowerCase();
      } catch {
        host = "(geçersiz)";
      }
      if (!byHost.has(host)) byHost.set(host, []);
      const list = byHost.get(host);
      if (list.some((entry) => entry.endpoint === endpoint)) continue;
      list.push({
        endpoint,
        artifactId: artifact?.id || null,
        artifactTitle: artifact?.title || "",
      });
    }
  }
  return [...byHost.entries()]
    .map(([host, endpoints]) => ({ host, endpoints, count: endpoints.length }))
    .sort((a, b) => b.count - a.count);
}
