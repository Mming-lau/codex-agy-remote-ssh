import path from "node:path";

const posix = path.posix;
const MAX_SNIPPET_CHARS = 240;

export const DEFAULT_SHELL_IGNORE_PATTERNS = Object.freeze([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "target",
  ".next",
  ".cache",
  ".npm",
  ".local",
  ".cargo",
  ".rustup",
  ".gradle",
  ".m2",
  ".pnpm-store",
  ".yarn",
  ".conda",
  ".docker",
  ".nvm",
  ".pyenv",
  "AppData",
  "Library",
  "Caches",
]);

export const PROTECTED_SEARCH_ROOTS = Object.freeze([
  "/proc",
  "/sys",
  "/dev",
  "/run",
  "/boot",
  "/var/lib/docker",
  "/var/lib/kubelet",
]);

export function isProtectedSearchPath(absolutePath) {
  const normalized = posix.normalize(String(absolutePath || "/"));
  return PROTECTED_SEARCH_ROOTS.some(
    (protectedPath) => normalized === protectedPath || normalized.startsWith(`${protectedPath}/`),
  );
}

export function buildRipgrepArgs({
  query,
  patternSyntax = "literal",
  caseSensitive = false,
  glob = null,
  includeHidden = false,
  ignorePatterns = [],
  useDefaultIgnores = true,
  maxFileBytes,
  maxResults,
}) {
  const args = ["--json", "--color=never", "--no-ignore"];
  if (includeHidden) args.push("--hidden");
  if (!caseSensitive) args.push("--ignore-case");
  if (patternSyntax === "literal") args.push("--fixed-strings");
  if (glob) args.push("--glob", glob);
  const ignores = [
    ...(useDefaultIgnores ? DEFAULT_SHELL_IGNORE_PATTERNS : []),
    ...ignorePatterns,
  ];
  for (const pattern of [...new Set(ignores)]) {
    args.push("--glob", `!${String(pattern).replace(/^!/u, "")}`);
  }
  args.push("--max-filesize", String(maxFileBytes));
  args.push("--max-count", String(Math.max(2, maxResults + 1)));
  args.push("--regexp", query, "--", ".");
  return args;
}

function safeRelativePath(relative, startRelative) {
  if (typeof relative !== "string" || !relative || relative.includes("\0")) return null;
  const normalized = posix.normalize(relative.replaceAll("\\", "/")).replace(/^\.\//u, "");
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.startsWith("/") ||
    /^[A-Za-z]:\//u.test(normalized)
  ) {
    return null;
  }
  return startRelative === "." ? normalized : posix.join(startRelative, normalized);
}

export function parseRipgrepJsonLines(text, startRelative = ".", { allowPartial = false } = {}) {
  const matches = [];
  let events = 0;
  let valid = true;
  const lines = String(text || "").split(/\r?\n/u);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      if (allowPartial && index === lines.length - 1) break;
      valid = false;
      break;
    }
    if (!message || typeof message !== "object" || typeof message.type !== "string") {
      valid = false;
      break;
    }
    events += 1;
    if (message.type !== "match") continue;
    const data = message.data || {};
    const relative = data.path?.text;
    const lineNumber = Number(data.line_number);
    const lineText = String(data.lines?.text ?? "").replace(/\r?\n$/u, "");
    const resultPath = safeRelativePath(relative, startRelative);
    if (!resultPath || !Number.isInteger(lineNumber) || lineNumber < 1) continue;
    matches.push({
      path: resultPath,
      type: "content",
      line: lineNumber,
      snippet: lineText.trim().slice(0, MAX_SNIPPET_CHARS),
      context: false,
    });
  }
  return { valid: valid && events > 0, events, matches };
}

export function shellSearchResult({
  connectionId,
  workspaceId,
  query,
  patternSyntax,
  glob,
  path: searchPath,
  matches,
  maxResults,
  durationMs,
  partial = false,
  truncatedReasons = [],
  stderr = "",
}) {
  const selected = matches.slice(0, maxResults);
  const truncated = partial || selected.length < matches.length;
  return {
    connectionId,
    workspaceId,
    query,
    patternSyntax,
    glob,
    contextLines: 0,
    path: searchPath,
    matches: selected,
    count: selected.length,
    truncated,
    partial,
    hasMore: truncated,
    matchedCount: matches.length,
    offset: 0,
    truncatedReasons,
    durationMs,
    backend: "ripgrep",
    scanned: {
      directories: 0,
      files: 0,
      contentBytes: 0,
      entries: 0,
      ignored: 0,
      unreadableFiles: 0,
      unreadableDirectories: 0,
    },
    notice: stderr ? String(stderr).slice(0, 500) : null,
  };
}
