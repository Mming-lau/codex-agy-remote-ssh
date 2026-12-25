const MARKDOWN_EXTENSIONS = new Set(["md", "markdown", "mdown", "mkd"]);
const IMAGE_MIME_BY_EXTENSION = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  ico: "image/x-icon",
  avif: "image/avif",
};
function imagePreviewMime(path) {
  const name = basename(path).toLowerCase();
  const extension = name.includes(".") ? name.split(".").pop() : "";
  return IMAGE_MIME_BY_EXTENSION[extension] || null;
}
const LANGUAGE_BY_EXTENSION = {
  js: "javascript", mjs: "javascript", cjs: "javascript", jsx: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  json: "json", jsonc: "json",
  css: "css", scss: "scss", less: "less",
  html: "markup", htm: "markup", xml: "markup", svg: "markup", vue: "markup",
  py: "python", pyw: "python",
  sh: "shell", bash: "shell", zsh: "shell",
  yml: "yaml", yaml: "yaml", toml: "toml",
  sql: "sql",
  java: "java", c: "c", h: "c", cc: "cpp", cpp: "cpp", hpp: "cpp",
  go: "go", rs: "rust", php: "php", rb: "ruby", swift: "swift", kt: "kotlin",
  v: "verilog", vh: "verilog", veo: "verilog",
  sv: "systemverilog", svh: "systemverilog", svi: "systemverilog", svp: "systemverilog",
};
const LANGUAGE_ALIASES = {
  js: "javascript", jsx: "javascript", javascript: "javascript",
  ts: "typescript", tsx: "typescript", typescript: "typescript",
  html: "markup", htm: "markup", xml: "markup", svg: "markup", vue: "markup", markup: "markup",
  sh: "shell", bash: "shell", zsh: "shell", shell: "shell",
  py: "python", python: "python",
  yml: "yaml", yaml: "yaml",
  json: "json", jsonc: "json",
  css: "css", scss: "scss", less: "less",
  toml: "toml", sql: "sql",
  java: "java", go: "go", rs: "rust", rust: "rust",
  php: "php", rb: "ruby", ruby: "ruby", swift: "swift", kt: "kotlin", kotlin: "kotlin",
  c: "c", cc: "cpp", cpp: "cpp", "c++": "cpp", cxx: "cpp",
  v: "verilog", verilog: "verilog",
  sv: "systemverilog", svh: "systemverilog", systemverilog: "systemverilog", "system-verilog": "systemverilog",
  md: "markdown", markdown: "markdown",
};
const HIGHLIGHT_LANGUAGE_BY_NAME = {
  javascript: "javascript", typescript: "typescript", json: "json",
  css: "css", scss: "scss", less: "less", markup: "xml",
  python: "python", shell: "bash", yaml: "yaml", toml: "ini",
  sql: "sql", c: "c", cpp: "cpp", java: "java", go: "go",
  rust: "rust", php: "php", ruby: "ruby", swift: "swift", kotlin: "kotlin",
  markdown: "markdown", verilog: "verilog", systemverilog: "verilog",
};

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}

function safeLinkUrl(raw) {
  const url = String(raw || "").trim();
  if (!url) return null;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) {
    return /^(https?:|mailto:)/i.test(url) ? url : null;
  }
  return url;
}

function renderInline(source) {
  const stash = [];
  const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;
  let text = String(source);
  text = text.replace(/(`+)([\s\S]*?)\1/g, (_, _ticks, code) => keep(`<code>${escapeHtml(code.trim())}</code>`));
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, alt, url, title) => {
    const safe = safeLinkUrl(url);
    if (!safe) return keep(escapeHtml(alt));
    return keep(`<img src="${escapeHtml(safe)}" alt="${escapeHtml(alt)}"${title ? ` title="${escapeHtml(title)}"` : ""} loading="lazy">`);
  });
  text = text.replace(/\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (_, label, url, title) => {
    const rendered = renderInline(label);
    const safe = safeLinkUrl(url);
    if (!safe) return keep(rendered);
    return keep(`<a href="${escapeHtml(safe)}"${title ? ` title="${escapeHtml(title)}"` : ""} target="_blank" rel="noopener noreferrer">${rendered}</a>`);
  });
  text = escapeHtml(text);
  text = text.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/__([^_\n]+)__/g, "<strong>$1</strong>");
  text = text.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  text = text.replace(/(^|[^_\w])_([^_\n]+)_(?![\w_])/g, "$1<em>$2</em>");
  for (let pass = 0; pass < 4; pass += 1) {
    text = text.replace(/\u0000(\d+)\u0000/g, (_, index) => stash[Number(index)] ?? "");
  }
  return text;
}

function normalizeLanguage(hint = "", path = "") {
  const clean = String(hint).trim().toLowerCase().replace(/^language-/, "");
  if (clean) {
    if (clean === "text" || clean === "plaintext" || clean === "txt") return "text";
    if (LANGUAGE_ALIASES[clean]) return LANGUAGE_ALIASES[clean];
    return clean;
  }
  const name = String(path).split("/").pop() || "";
  const ext = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  return LANGUAGE_BY_EXTENSION[ext] || (MARKDOWN_EXTENSIONS.has(ext) ? "markdown" : "text");
}

function escapeRegexLiteral(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function highlightLanguage(languageHint = "") {
  const language = normalizeLanguage(languageHint);
  return HIGHLIGHT_LANGUAGE_BY_NAME[language] || "text";
}

function highlightCode(source, languageHint = "") {
  const language = highlightLanguage(languageHint);
  const highlighter = globalThis.hljs;
  if (
    language === "text"
    || !highlighter
    || typeof highlighter.highlight !== "function"
    || typeof highlighter.getLanguage !== "function"
    || !highlighter.getLanguage(language)
  ) {
    return escapeHtml(source);
  }
  try {
    const result = highlighter.highlight(source, { language, ignoreIllegals: true });
    return typeof result?.value === "string" ? result.value : escapeHtml(source);
  } catch {
    return escapeHtml(source);
  }
}

function highlightedCodeElement(source, languageHint = "") {
  const language = highlightLanguage(languageHint);
  const className = language === "text" ? "" : ` class="hljs language-${language}"`;
  return `<code${className}>${highlightCode(source, languageHint)}</code>`;
}

function renderMarkdown(source) {
  const lines = String(source).replace(/\r\n?/g, "\n").split("\n");
  const html = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const fence = line.match(/^\s*(```+|~~~+)\s*([\w+.#-]*)\s*$/);
    if (fence) {
      const marker = fence[1][0];
      const minLength = fence[1].length;
      const language = fence[2] || "text";
      index += 1;
      const code = [];
      const closing = new RegExp(`^\\s*${escapeRegexLiteral(marker)}{${minLength},}\\s*$`);
      while (index < lines.length && !closing.test(lines[index])) {
        code.push(lines[index]);
        index += 1;
      }
      if (index < lines.length) index += 1;
      html.push(`<pre>${highlightedCodeElement(code.join("\n"), language)}</pre>`);
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      const level = heading[1].length;
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }
    if (/^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line)) {
      html.push("<hr>");
      index += 1;
      continue;
    }
    if (/^\s{0,3}>/.test(line)) {
      const quote = [];
      while (index < lines.length && /^\s{0,3}>/.test(lines[index])) {
        quote.push(lines[index].replace(/^\s{0,3}>\s?/, ""));
        index += 1;
      }
      html.push(`<blockquote>${renderMarkdown(quote.join("\n"))}</blockquote>`);
      continue;
    }
    if (/^\s*(?:[-*+]|\d+\.)\s+/.test(line)) {
      const ordered = /^\s*\d+\.\s+/.test(line);
      const items = [];
      while (index < lines.length && /^\s*(?:[-*+]|\d+\.)\s+/.test(lines[index])) {
        const item = lines[index].match(/^\s*(?:[-*+]|\d+\.)\s+(.*)$/);
        let text = item ? item[1] : "";
        index += 1;
        while (index < lines.length && /^\s{2,}\S/.test(lines[index]) && !/^\s*(?:[-*+]|\d+\.)\s+/.test(lines[index])) {
          text += ` ${lines[index].trim()}`;
          index += 1;
        }
        items.push(`<li>${renderInline(text)}</li>`);
      }
      const tag = ordered ? "ol" : "ul";
      html.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }
    if (
      line.includes("|") &&
      index + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[index + 1])
    ) {
      const splitRow = (row) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());
      const header = splitRow(line);
      index += 2;
      const rows = [];
      while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
        rows.push(splitRow(lines[index]));
        index += 1;
      }
      html.push(
        `<table><thead><tr>${header.map((cell) => `<th>${renderInline(cell)}</th>`).join("")}</tr></thead>` +
        `<tbody>${rows.map((row) => `<tr>${header.map((_, cell) => `<td>${renderInline(row[cell] || "")}</td>`).join("")}</tr>`).join("")}</tbody></table>`,
      );
      continue;
    }
    const paragraph = [line.trim()];
    index += 1;
    while (
      index < lines.length &&
      lines[index].trim() &&
      !/^\s{0,3}(?:#{1,6}\s|```|~~~|>|(?:[-*_])(?:\s*\1){2,}\s*$|(?:[-*+]|\d+\.)\s+)/.test(lines[index])
    ) {
      paragraph.push(lines[index].trim());
      index += 1;
    }
    html.push(`<p>${renderInline(paragraph.join(" "))}</p>`);
  }
  return html.join("\n");
}

function renderPreview(path, content, doc = null) {
  if (doc?.image?.mime && typeof doc.image.data === "string") {
    return `<div class="preview-meta"><span class="preview-badge">${escapeHtml(t("Image preview"))} · ${escapeHtml(doc.image.mime.replace("image/", "").toUpperCase())}</span><span>${escapeHtml(t("Read-only inline preview"))}</span></div><div class="image-preview"><img alt="${escapeHtml(basename(path))}" src="data:${escapeHtml(doc.image.mime)};base64,${doc.image.data}"></div>`;
  }
  const name = basename(path);
  const extension = name.includes(".") ? name.split(".").pop().toLowerCase() : "";
  const isMarkdown = MARKDOWN_EXTENSIONS.has(extension);
  if (String(content).length > 250000) {
    return `<div class="preview-meta"><span class="preview-badge">${escapeHtml(t("Plain text preview"))}</span><span>${escapeHtml(t("File is too large to preview safely. Switch to source view to inspect it."))}</span></div><pre class="plain-preview">${escapeHtml(String(content).slice(0, 200000))}</pre>`;
  }
  if (isMarkdown) {
    return `<div class="preview-meta"><span class="preview-badge">${escapeHtml(t("Markdown preview"))}</span><span>${escapeHtml(t("Rendered preview · saved as source"))}</span></div><article class="markdown">${renderMarkdown(content)}</article>`;
  }
  const language = normalizeLanguage("", path);
  if (language !== "text") {
    return `<div class="preview-meta"><span class="preview-badge">${escapeHtml(t("Code preview"))} · ${escapeHtml(language)}</span><span>${escapeHtml(t("Switch to source mode to edit this file."))}</span></div><pre class="code-preview">${highlightedCodeElement(content, language)}</pre>`;
  }
  return `<div class="preview-meta"><span class="preview-badge">${escapeHtml(t("Plain text preview"))}</span><span>${escapeHtml(t("Switch to source mode to edit this file."))}</span></div><pre class="plain-preview">${escapeHtml(content)}</pre>`;
}
