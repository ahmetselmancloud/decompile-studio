export function escapeHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

// Markdown is produced by the local model, so raw HTML it emits must never be
// trusted: strip active content and unsafe URL schemes before injecting it.
const BLOCKED_TAGS = new Set([
  "SCRIPT", "STYLE", "IFRAME", "FRAME", "FRAMESET", "OBJECT", "EMBED",
  "APPLET", "LINK", "META", "BASE", "FORM", "INPUT", "BUTTON", "TEXTAREA",
  "SELECT", "OPTION", "TEMPLATE", "SVG", "MATH",
]);

export function sanitizeMarkdownHtml(html) {
  const tpl = document.createElement("template");
  tpl.innerHTML = html;
  const walker = document.createTreeWalker(tpl.content, NodeFilter.SHOW_ELEMENT);
  const doomed = [];
  while (walker.nextNode()) {
    const el = walker.currentNode;
    const tag = el.tagName.toUpperCase();
    if (BLOCKED_TAGS.has(tag)) {
      doomed.push(el);
      continue;
    }
    for (const attr of [...el.attributes]) {
      const name = attr.name.toLowerCase();
      const value = attr.value.trim();
      if (name.startsWith("on") || name === "style" || name === "srcdoc") {
        el.removeAttribute(attr.name);
        continue;
      }
      if (name === "href" || name === "src" || name === "xlink:href") {
        const compact = value.replace(/[\s\u0000-\u001f]/g, "").toLowerCase();
        const isSafeDataImage = /^data:image\/(png|jpeg|jpg|webp|gif);base64,/.test(compact);
        if (/^(javascript|vbscript|file):/.test(compact) || (compact.startsWith("data:") && !isSafeDataImage)) {
          el.removeAttribute(attr.name);
        }
      }
    }
    if (tag === "A" && el.hasAttribute("href")) {
      el.setAttribute("target", "_blank");
      el.setAttribute("rel", "noopener noreferrer");
    }
  }
  for (const el of doomed) el.remove();
  return tpl.innerHTML;
}

export function renderMarkdown(text) {
  if (!window.marked) return escapeHtml(text);
  try {
    return sanitizeMarkdownHtml(window.marked.parse(text || ""));
  } catch {
    return escapeHtml(text);
  }
}

/** Çalışma alanındaki görsel; ana süreç yolu denetler ve yalnızca o klasörü okur. */
export function assetUrl(filePath) {
  return `rea-asset://local/${encodeURIComponent(String(filePath || ""))}`;
}
