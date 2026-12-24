// Decompile Studio — UI akışı: düğme → handler → servis → ağ ucu zinciri.
//
// REA `analyze_function` çıktısını (çağrılar + baktığı stringler) alır, zinciri
// zincir düğümleriyle kurar ve hem HTML grafiği hem de kopyalanabilir Markdown
// akışı üretir. Uydurma düğüm yoktur; veri yoksa zincir kısa kalır.

import { tr } from "../ui/lib/i18n.js";
import { extractEndpointsFromText } from "./endpointMap.js";

const SERVICE_RE = /service|client|api|manager|repository|repo|gateway|proxy|dispatcher/i;

export function buildUiFlow({ artifact, dossier } = {}) {
  const root = String(artifact?.title || dossier?.procedure || "giriş noktası");
  const nodes = [{ id: "root", label: root, kind: "entry", address: "" }];
  const edges = [];

  const rawCallees = Array.isArray(dossier?.callees) ? dossier.callees : [];
  const callees = rawCallees.slice(0, 8).map((entry) =>
    typeof entry === "string"
      ? { label: entry, address: "" }
      : { label: String(entry?.label || entry?.name || entry), address: entry?.address || "" },
  );

  callees.forEach((callee, index) => {
    const id = `n${index + 1}`;
    const kind = SERVICE_RE.test(callee.label) ? "service" : "handler";
    nodes.push({ id, label: callee.label, kind, address: callee.address });
    edges.push({ from: index === 0 ? "root" : `n${index}`, to: id });
  });

  const endpointSource = (Array.isArray(dossier?.strings) ? dossier.strings : []).join("\n");
  const endpoints = extractEndpointsFromText(endpointSource).slice(0, 5);
  endpoints.forEach((endpoint, index) => {
    const id = `ep${index}`;
    nodes.push({ id, label: endpoint, kind: "network", address: "" });
    edges.push({ from: callees.length ? `n${callees.length}` : "root", to: id });
  });

  return { root, nodes, edges, markdown: flowToMarkdown({ root, nodes, edges }) };
}

export function flowToMarkdown({ root, nodes, edges } = {}) {
  const lines = [tr(`# UI Akışı — ${root}`), ""];
  const byId = new Map((nodes || []).map((node) => [node.id, node]));
  const adjacency = new Map();
  for (const edge of edges || []) {
    if (!adjacency.has(edge.from)) adjacency.set(edge.from, []);
    adjacency.get(edge.from).push(edge.to);
  }
  const visited = new Set();
  const walk = (id, depth) => {
    if (visited.has(id)) return;
    const node = byId.get(id);
    if (!node) return;
    visited.add(id);
    const indent = "  ".repeat(depth);
    const suffix = node.kind === "network" ? " 🌐" : node.kind === "service" ? " ⚙" : "";
    lines.push(`${indent}- ${node.label}${node.address ? ` (${node.address})` : ""}${suffix}`);
    for (const next of adjacency.get(id) || []) walk(next, depth + 1);
  };
  walk("root", 0);
  return lines.join("\n");
}
