// Synced from apps/legacy-current/skool-bulk-downloader/export/markdown-exporter.js by factory/tools/sync-course-family.mjs.
// Do not edit here; change the source (or the replacements in the sync tool) and re-sync.
const EPHEMERAL_QUERY_KEYS = /^(token|sig|signature|expires?|policy|key-pair-id|x-amz-|auth|jwt)/i;

export function redactEphemeralUrl(rawUrl) {
  try {
    const url = new URL(String(rawUrl || ""), location.href);
    for (const key of [...url.searchParams.keys()]) if (EPHEMERAL_QUERY_KEYS.test(key)) url.searchParams.delete(key);
    url.hash = "";
    return url.href;
  } catch (_) {
    return "";
  }
}

function escapeMarkdown(value) {
  return String(value || "").replace(/([\\`*_[\]<>])/g, "\\$1");
}

function inlineMarkdown(node) {
  if (node.nodeType === Node.TEXT_NODE) return escapeMarkdown(node.textContent);
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const tag = node.tagName.toLowerCase();
  const children = [...node.childNodes].map(inlineMarkdown).join("");
  if (tag === "br") return "\n";
  if (tag === "strong" || tag === "b") return `**${children}**`;
  if (tag === "em" || tag === "i") return `*${children}*`;
  if (tag === "code") return `\`${children}\``;
  if (tag === "a") {
    const href = redactEphemeralUrl(node.getAttribute("href"));
    return href ? `[${children || href}](${href})` : children;
  }
  if (/^h[1-6]$/.test(tag)) return `\n${"#".repeat(Number(tag[1]))} ${children}\n`;
  if (tag === "li") return `\n- ${children}`;
  if (["p", "div", "section", "article", "ul", "ol", "blockquote"].includes(tag)) return `\n${children}\n`;
  return children;
}

export function elementToMarkdown(element, title = "Lesson notes") {
  if (!element) return `# ${escapeMarkdown(title)}\n`;
  const clone = element.cloneNode(true);
  clone.querySelectorAll("script, style, button, input, video, iframe, nav").forEach((node) => node.remove());
  const body = inlineMarkdown(clone).replace(/\n{3,}/g, "\n\n").trim();
  return `# ${escapeMarkdown(title)}\n\n${body}\n`;
}
