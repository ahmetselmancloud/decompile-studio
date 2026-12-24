// Gerçek REA MCP sunucusuna bağlanır, araç sözleşmesini doğrular.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectEnvironmentDefaults } from "../config/defaults.js";
import { ReaClientManager } from "../backend/reaClient.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const settings = detectEnvironmentDefaults();
const rea = new ReaClientManager(
  (line) => {
    if (!line.includes("stderr")) console.log(line);
  },
  (st) => console.log(`[durum] ${st.status} — ${st.detail || ""}`),
);

const usedTools = new Set();
for (const file of ["backend/reaClient.js", "backend/targetResolver.js", "electron/main.js", ...["agent", "tools"].flatMap((d) => fs.readdirSync(path.join(ROOT, "backend", d)).map((f) => `backend/${d}/${f}`))]) {
  const src = fs.readFileSync(path.join(ROOT, file), "utf8");
  for (const m of src.matchAll(/callTool\([\s\S]{0,120}?"([a-z0-9_]+)"/g)) usedTools.add(m[1]);
}

try {
  console.log("REA bağlanıyor...");
  const client = await rea.ensureConnected(settings);
  const list = await client.listTools();
  const available = new Set((list.tools || []).map((t) => t.name));
  console.log(`\nMCP sürümü: ${client.getServerVersion?.()?.name || "?"} / ${client.getServerVersion?.()?.version || "?"}`);
  console.log(`Araç sayısı: ${available.size}`);
  console.log(`\nAraçlar:\n${[...available].sort().join("\n")}`);

  const reaToolsUsed = [...usedTools].sort();
  const missing = reaToolsUsed.filter((t) => !available.has(t));
  console.log(`\nKodda kullanılan REA araçları (${reaToolsUsed.length}):\n${reaToolsUsed.join("\n")}`);
  console.log(`\nEksik olanlar: ${missing.length ? missing.join(", ") : "yok ✓"}`);

  // Sadece string aramaları için gerçek bir çağrı da deneyelim (hafif araç).
  if (available.has("list_adb_devices")) {
    const res = await rea.callTool(settings, "list_adb_devices", {}, 30_000);
    console.log(`\nlist_adb_devices canlı çağrı: ${JSON.stringify(res.data).slice(0, 300)}`);
  }

  process.exitCode = missing.length ? 1 : 0;
} catch (err) {
  console.error("\nREA BAĞLANTI HATASI:", err?.message || err);
  process.exitCode = 1;
} finally {
  await rea.close();
}
