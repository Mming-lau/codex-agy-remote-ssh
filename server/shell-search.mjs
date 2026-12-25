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

// Only files already selected by the SFTP traversal are operands. GNU find
// rechecks type and size without following links. The inventory lets us reject
// stale or unsupported output instead of silently reporting zero matches.
export function buildGrepArgs(batch, query, caseSensitive, maxFileBytes, limit) {
  if (query.includes("{}") || [";", "+"].includes(query) ||
      (!caseSensitive && /[^\x00-\x7f]/u.test(query))) return null;
  return [...batch.map(item => "./" + item.name), "-maxdepth", "0", "-type", "f",
    "-size", "-" + (maxFileBytes + 1) + "c", "-printf", "%p:%s\\n",
    "-exec", "grep", "-nHIF", ...(caseSensitive ? [] : ["-i"]),
    "-m", String(limit), "-e", query, "--", "{}", "+"];
}

export function parseGrepBatch(result, batch, matcher, limit) {
  if (result.timedOut || result.outputTruncated || result.stderr ||
      ![0, 1].includes(result.exitCode)) return null;
  const files = new Map(batch.map(task => [task.name, { task, result: { matches: [] } }]));
  const inventory = new Set();
  let count = 0;
  for (const row of result.stdout.split("\n")) {
    if (!row) continue;
    const parsed = /^\.\/([a-zA-Z0-9_.-]+):(\d+)(?::(.*))?$/su.exec(row);
    if (!parsed) return null;
    const [, name, number, text] = parsed;
    const file = files.get(name);
    if (!file) return null;
    const line = Number(number);
    if (text === undefined) {
      if (inventory.has(name) || line !== file.task.size) return null;
      inventory.add(name);
      continue;
    }
    const hits = file.result.matches;
    if (!Number.isSafeInteger(line) || line <= (hits.at(-1)?.line ?? 0) ||
        hits.length >= limit || !matcher.test(text)) return null;
    hits.push({ line, snippet: text.slice(0, MAX_SNIPPET_CHARS).trim(), context: false });
    count++;
  }
  // GNU find -exec ... {} + inherits a nonzero result for grep's no-match exit.
  if (inventory.size !== files.size || (count > 0 && result.exitCode !== 0)) return null;
  return [...files.values()];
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
  let bytesSearched;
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
    if (message.type === "summary") bytesSearched = message.data?.stats?.bytes_searched;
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
  return { valid: valid && events > 0, events, matches, bytesSearched };
}
