// rea-asset:// — arayüzün çalışma alanındaki görselleri okuduğu tek yol (file: CSP'de kapalı).

import fs from "node:fs";
import path from "node:path";

export const ASSET_SCHEME = "rea-asset";

const IMAGE_TYPES = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
};

/**
 * `rea-asset://local/<mutlak yol>` çalışma alanından, `rea-asset://ui/<ad>` arayüz görsellerinden okur.
 * İzinli kök dışı, `..`, bağlantı ile kaçış ve görsel olmayan dosyalar için null döner.
 */
export function resolveAsset(url, { workspaceDir, uiAssetsDir }) {
  try {
    const { protocol, host, pathname } = new URL(url);
    if (protocol !== `${ASSET_SCHEME}:` || !["local", "ui"].includes(host)) return null;
    const root = host === "ui" ? uiAssetsDir : workspaceDir;
    const name = decodeURIComponent(pathname.slice(1));
    if (path.isAbsolute(name) !== (host === "local") || name.split(/[\\/]/).includes("..")) return null;
    const requested = path.resolve(root, name);
    const file = fs.realpathSync.native(requested);
    const relative = path.relative(fs.realpathSync.native(root), file);
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) return null;
    return IMAGE_TYPES[path.extname(file).toLowerCase()] ? file : null;
  } catch {
    return null;
  }
}

export async function serveAsset(url, roots) {
  const file = resolveAsset(url, roots);
  if (!file) return new Response(null, { status: 404 });
  return new Response(await fs.promises.readFile(file), {
    headers: {
      "Content-Type": IMAGE_TYPES[path.extname(file).toLowerCase()],
      "X-Content-Type-Options": "nosniff",
      // İşaretleme tuvali görseli dışa aktarabilsin.
      "Access-Control-Allow-Origin": "*",
    },
  });
}
