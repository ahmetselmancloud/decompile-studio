import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createPackage } from "@electron/asar";
import { isCompatible, jadxWarning, preferCompatible, requiredTool } from "../../backend/toolCompatibility.js";
import { checkToolUpdates } from "../../backend/toolManager.js";
import { handlers as android } from "../../backend/tools/android.js";
import { handlers as web } from "../../backend/tools/web.js";
import { ReaClientManager } from "../../backend/reaClient.js";
import { searchAlternatives } from "../../backend/tools/registry.js";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "ds-tools-"));
const jadx = requiredTool("jadx");
const ghidra = requiredTool("ghidra");

test("gereken sürümler kurulu rea-agents'tan okunur", () => {
  // rea-agents yükseltilince dosya yolu ya da adı değişirse burada görülür.
  assert.match(jadx.version, /^\d+\.\d+\.\d+$/);
  assert.ok(jadx.url.startsWith("https://github.com/") && jadx.url.includes(jadx.version));
  assert.equal(isCompatible("jadx", jadx.version), true);
  assert.equal(isCompatible("jadx", "99.0.0"), false);
  assert.equal(isCompatible("ghidra", ghidra.version), true);
  assert.equal(isCompatible("ghidra", "99.0"), false);
  assert.equal(isCompatible("adb", "1.0.41"), null);
  assert.equal(isCompatible("jadx", ""), null);
});

test("otomatik seçim en yeni yerine uyumlu dosyayı öne alır, bilinmeyeni elemez", () => {
  const good = `C:\\t\\jadx-headless-mcp-${jadx.version}-all.jar`;
  const newer = "C:\\t\\jadx-headless-mcp-99.0.0-all.jar";
  assert.deepEqual(preferCompatible("jadx", [newer, good]), [good, newer]);
  assert.deepEqual(preferCompatible("jadx", ["C:\\t\\ozel.jar", good]), ["C:\\t\\ozel.jar", good]);
});

test("güncelleme denetimi desteklenmeyen sürümü önermez, uyumsuz kurulumu doğru sürüme yollar", async () => {
  const dir = tmp();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) =>
    new Response(JSON.stringify(String(url).includes("jadx") ? { tag_name: "v99.0.0", assets: [{ name: "jadx-headless-mcp-99.0.0-all.jar", browser_download_url: "https://x/new.jar" }] } : {}));
  const check = async (version) => {
    const jadxMcpJar = path.join(dir, `jadx-headless-mcp-${version}-all.jar`);
    fs.writeFileSync(jadxMcpJar, "");
    const { tools } = await checkToolUpdates({ jadxMcpJar });
    return tools.find((t) => t.id === "jadx");
  };
  try {
    const ok = await check(jadx.version);
    assert.deepEqual([ok.status, ok.updateAvailable, ok.latestSupported, ok.downloadUrl], ["up-to-date", false, false, jadx.url]);
    const old = await check("0.0.1");
    // Bu makinede uyumlu bir JAR varsa algılama onu seçer; yoksa kurulu olan uyumsuz görünür.
    if (old.installedVersion !== jadx.version) assert.deepEqual([old.status, old.updateAvailable, old.downloadUrl], ["incompatible", false, jadx.url]);
  } finally {
    globalThis.fetch = realFetch;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("JADX uyarısı sürüm uyuşmazlığını, eksik dosyayı ve zaman aşımını ayırır", () => {
  const here = process.execPath;
  // REA 7.2'nin gerçek yanıtı: neden yalnızca details.reason içinde.
  const structuredContent = { error: { message: "This analysis is unavailable for the current target.", details: { reason: `Expected engine ${jadx.version}; JAR reported 0.7.1.` } } };
  let reaError;
  try {
    ReaClientManager.prototype.parseToolResult({ isError: true, structuredContent });
  } catch (err) {
    reaError = err;
  }
  const wrong = jadxWarning(reaError, here);
  assert.equal(wrong.code, "apk_jadx_incompatible");
  assert.match(wrong.title, /v0\.7\.1 uyumsuz/);
  assert.equal(wrong.downloadUrl, jadx.url);
  const env = process.env.REA_JADX_MCP_JAR;
  delete process.env.REA_JADX_MCP_JAR;
  assert.equal(jadxWarning(new Error("x"), "").code, "apk_jadx_missing");
  if (env !== undefined) process.env.REA_JADX_MCP_JAR = env;
  assert.equal(jadxWarning(new Error("Request timed out"), here).code, "apk_jadx_pkg_timeout");
  assert.equal(jadxWarning(new Error("heap"), here).code, "apk_jadx_failed");
});

test("APK metinleri ve manifest JADX olmadan apktool sonucundan okunur, çözüm bir kez yapılır", async () => {
  let calls = 0;
  const manifest = `<manifest>${"a".repeat(13_000)}</manifest>`;
  const strings = Array.from({ length: 80 }, (_, i) => ({ name: `s${i}`, value: `Bağlan ${i}` }));
  const o = { rea: { callTool: async () => (calls++, { data: { manifest, strings } }) } };
  const ctx = { o, settings: {}, target: { path: "a.apk" }, emit() {}, recordArtifact() {} };
  const found = await android.search_apk_strings({ ...ctx, args: { query: "bağlan" } });
  assert.deepEqual([found.total_cached, found.match_count, found.matches.length], [80, 80, 60]);
  const first = await android.read_manifest({ ...ctx, args: {} });
  const second = await android.read_manifest({ ...ctx, args: { offset: first.next_offset } });
  assert.equal(first.text + second.text, manifest);
  assert.equal(second.next_offset, null);
  assert.equal(calls, 1);
});

test("search_code dosyaların içinde arar: klasör ve asar", async () => {
  const dir = tmp();
  try {
    const src = path.join(dir, "app");
    fs.mkdirSync(path.join(src, "config"), { recursive: true });
    fs.writeFileSync(path.join(src, "config", "defaults.js"), `const a = 1;\n${"x".repeat(5000)} embeddedPort: 18432 ${"y".repeat(5000)}\n`);
    fs.writeFileSync(path.join(src, "icon.png"), "embeddedPort");
    await createPackage(src, path.join(dir, "app.asar"));
    const files = ["config/defaults.js", "icon.png", "yok.js"];
    for (const target of [{ format: "directory", path: src, files }, { format: "asar", path: path.join(dir, "app.asar"), files }]) {
      const run = (args) => web.search_code({ target, args });
      const r = await searchAlternatives("search_code", { query: "EMBEDDEDPORT" }, run);
      assert.deepEqual([r.searched_files, r.unreadable_files, r.match_count, r.matches[0].file, r.matches[0].line], [1, 1, 1, "config/defaults.js", 2]);
      assert.ok(r.matches[0].code.includes("18432") && r.matches[0].code.length <= 200);
      const either = await searchAlternatives("search_code", { query: "yokboyle|embeddedPort" }, run);
      assert.deepEqual(either.counts, { yokboyle: 0, embeddedPort: 1 });
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
