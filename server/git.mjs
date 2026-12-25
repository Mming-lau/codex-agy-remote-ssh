import path from "node:path";
import { RemoteError } from "./errors.mjs";
import { isWithinRoot, relativeRemotePath } from "./util.mjs";

const posix = path.posix;

const DEFAULT_GIT_TIMEOUT_MS = 15000;
const MAX_GIT_TIMEOUT_MS = 60000;
const DEFAULT_GIT_OUTPUT_BYTES = 1024 * 1024;
const MAX_GIT_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_LOG_LIMIT = 30;
const MAX_LOG_LIMIT = 100;
const MAX_LOG_SKIP = 10000;
const MAX_DIFF_LINE_CHARS = 2000;
const MAX_DIFF_LINES = 5000;
const MAX_SHOW_LINES = 5000;
const MAX_BLAME_LINES = 500;

const GIT_READ_ENV = Object.freeze({
  GIT_OPTIONAL_LOCKS: "0",
  GIT_LITERAL_PATHSPECS: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  GIT_NO_LAZY_FETCH: "1",
  LC_ALL: "C",
});

function parseGitVersion(stdout) {
  const match = /\b(\d+)\.(\d+)(?:\.(\d+))?(?:\.(\d+))?/u.exec(String(stdout || ""));
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3] ?? 0),
    raw: match[0],
  };
}

function versionAtLeast(version, major, minor, patch = 0) {
  if (!version) return false;
  if (version.major !== major) return version.major > major;
  if (version.minor !== minor) return version.minor > minor;
  return (version.patch || 0) >= patch;
}

function gitCapabilitiesForVersion(version) {
  const atLeast = (major, minor, patch = 0) => versionAtLeast(version, major, minor, patch);
  return Object.freeze({
    version: version || null,
    literalPathspecs: atLeast(1, 9, 0),
    noOptionalLocks: atLeast(2, 15, 0),
    porcelainV2: atLeast(2, 11, 0),
    logNoShowSignature: atLeast(2, 10, 0),
    logIsoStrict: atLeast(2, 2, 0),
    logRefsBare: atLeast(2, 2, 0),
    branchFormat: atLeast(2, 13, 0),
    worktreePorcelain: atLeast(2, 7, 0),
    worktreePorcelainZ: atLeast(2, 36, 0),
  });
}

function boundedInteger(value, fallback, minimum, maximum, name) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RemoteError("INVALID_ARGUMENT", `${name} must be between ${minimum} and ${maximum}`);
  }
  return value;
}

function cleanRelativePath(remotePath) {
  if (remotePath === undefined || remotePath === null || remotePath === "") return null;
  if (typeof remotePath !== "string" || remotePath.length > 4096 || remotePath.includes("\0")) {
    throw new RemoteError("INVALID_PATH", "Git path must be a non-empty string without NUL bytes");
  }
  if (remotePath.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(remotePath) || remotePath.startsWith("~")) {
    throw new RemoteError("INVALID_PATH", "Git path must be relative to the active remote workspace");
  }
  const slashPath = remotePath.replaceAll("\\", "/");
  const normalized = posix.normalize(slashPath);
  if (
    normalized === "." ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.split("/").some((segment) => segment === "..")
  ) {
    throw new RemoteError("INVALID_PATH", "Git path must stay inside the active remote workspace");
  }
  return normalized.replace(/^\.\//u, "");
}

function cleanCheckoutPath(remotePath) {
  if (remotePath === undefined || remotePath === null || remotePath === "" || remotePath === ".") {
    return ".";
  }
  return cleanRelativePath(remotePath);
}

function cleanRevision(value) {
  if (typeof value !== "string" || !value || value.length > 200 || value.includes("\0")) {
    throw new RemoteError("INVALID_ARGUMENT", "Git revision must be a non-empty string up to 200 characters");
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._/@~^-]*$/u.test(value) ||
    value.includes("..") ||
    value.includes("@{") ||
    value.includes("//") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock")
  ) {
    throw new RemoteError("INVALID_ARGUMENT", "Git revision contains unsupported or unsafe syntax", {
      revision: value.slice(0, 80),
    });
  }
  return value;
}

function absoluteRemotePath(value) {
  return posix.normalize(String(value || "").replaceAll("\\", "/")).replace(/\/+$/u, "") || "/";
}

function repositoryObjectPath(repository, relativePath) {
  const root = absoluteRemotePath(repository.repositoryRoot);
  const workspace = absoluteRemotePath(repository.cwd || repository.workspaceRoot);
  const absolute = posix.normalize(posix.join(workspace, relativePath));
  const objectPath = posix.relative(root, absolute);
  if (
    !objectPath ||
    objectPath === ".." ||
    objectPath.startsWith("../") ||
    objectPath.startsWith("/") ||
    objectPath.split("/").includes("..")
  ) {
    throw new RemoteError("INVALID_PATH", "Git object path must remain inside the repository", {
      path: relativePath,
    });
  }
  return objectPath;
}

function splitTextLinesPreservingEndings(value) {
  if (!value) return [];
  return value.match(/[^\n]*\n|[^\n]+$/gu) || [];
}

function parseBlamePorcelain(stdout, limit) {
  const entries = [];
  let current = null;
  let truncated = false;
  for (const line of String(stdout || "").split(/\r?\n/u)) {
    // Only the first line of a contiguous group carries the group length.
    const header = /^([0-9a-fA-F]{40,64})\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/u.exec(line);
    if (header) {
      current = {
        commit: header[1],
        originalLine: Number(header[2]),
        line: Number(header[3]),
        groupLines: Number(header[4] ?? 1),
        author: null,
        authorTime: null,
        summary: null,
        boundary: false,
        content: "",
      };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("\t")) {
      current.content = line.slice(1).slice(0, MAX_DIFF_LINE_CHARS);
      if (entries.length < limit) entries.push(current);
      else truncated = true;
      current = null;
    } else if (line === "boundary") current.boundary = true;
    else if (line.startsWith("author ")) current.author = line.slice(7).slice(0, 300);
    else if (line.startsWith("author-time ")) current.authorTime = Number(line.slice(12)) || null;
    else if (line.startsWith("summary ")) current.summary = line.slice(8).slice(0, 500);
  }
  return { entries, truncated };
}

function normalizeAbsoluteForComparison(value) {
  const text = String(value || "").replaceAll("\\", "/").replace(/\/+$/u, "");
  return /^[A-Za-z]:\//u.test(text) ? text.toLowerCase() : text;
}

function safeTruncatedLine(value) {
  const text = String(value ?? "").replace(/\r$/u, "");
  if (text.length <= MAX_DIFF_LINE_CHARS) return { text, truncated: false };
  let end = MAX_DIFF_LINE_CHARS;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return { text: `${text.slice(0, end)}…`, truncated: true };
}

function statusName(character) {
  return {
    M: "modified",
    A: "added",
    D: "deleted",
    R: "renamed",
    C: "copied",
    T: "type-changed",
    U: "unmerged",
    "?": "untracked",
    "!": "ignored",
  }[character] || "unknown";
}

const UNMERGED_PORCELAIN_V1 = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function parsePorcelainV1Branch(line) {
  const branch = {
    head: null,
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
  };
  const body = String(line || "").replace(/\r$/u, "").slice(3).trim();
  if (!body) return branch;
  if (/^HEAD \(no branch\)/u.test(body)) {
    branch.detached = true;
    return branch;
  }
  const unborn = /^(?:Initial commit on|No commits yet on)\s+(.+)$/u.exec(body);
  if (unborn) {
    branch.branch = unborn[1].trim() || null;
    return branch;
  }
  let mainPart = body;
  const trackingMatch = /\s+\[([^\]]+)\]$/u.exec(body);
  if (trackingMatch) {
    mainPart = body.slice(0, trackingMatch.index);
    const ahead = /\bahead\s+(\d+)/u.exec(trackingMatch[1]);
    const behind = /\bbehind\s+(\d+)/u.exec(trackingMatch[1]);
    if (ahead) branch.ahead = Number(ahead[1]) || 0;
    if (behind) branch.behind = Number(behind[1]) || 0;
  }
  const dots = mainPart.indexOf("...");
  if (dots >= 0) {
    branch.branch = mainPart.slice(0, dots) || null;
    branch.upstream = mainPart.slice(dots + 3) || null;
  } else {
    branch.branch = mainPart || null;
  }
  return branch;
}

function parsePorcelainV1(stdout) {
  let branch = {
    head: null,
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
  };
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const conflicted = [];
  let pendingOriginal = null;
  const segments = String(stdout || "").split("\0");
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    let remaining = segments[segmentIndex];
    if (pendingOriginal !== null) {
      const targets = pendingOriginal;
      pendingOriginal = null;
      const originalPath = cleanRelativePath(remaining);
      for (const target of targets) target.originalPath = originalPath;
      continue;
    }
    if (remaining.startsWith("## ")) {
      const newline = remaining.indexOf("\n");
      const branchLine = newline < 0 ? remaining : remaining.slice(0, newline);
      branch = parsePorcelainV1Branch(branchLine);
      remaining = newline < 0 ? "" : remaining.slice(newline + 1);
    }
    if (!remaining || remaining.length < 4 || remaining[2] !== " ") continue;
    const x = remaining[0];
    const y = remaining[1];
    const xy = `${x}${y}`;
    const remotePath = cleanRelativePath(remaining.slice(3));
    if (!remotePath) continue;
    if (xy === "??") {
      untracked.push({
        path: remotePath,
        originalPath: null,
        status: "untracked",
        staged: false,
        unmerged: false,
        modeChanged: false,
        submodule: false,
      });
      continue;
    }
    if (xy === "!!") continue;
    if (UNMERGED_PORCELAIN_V1.has(xy)) {
      conflicted.push({
        path: remotePath,
        originalPath: null,
        status: "unmerged",
        staged: false,
        unmerged: true,
        modeChanged: false,
        submodule: false,
      });
      continue;
    }
    const base = {
      path: remotePath,
      originalPath: null,
      similarity: null,
      modeChanged: false,
      submodule: false,
      unmerged: false,
    };
    const entries = [];
    if (x !== " " && x !== "?" && x !== "!") {
      const entry = { ...base, status: statusName(x), staged: true };
      staged.push(entry);
      entries.push(entry);
    }
    if (y !== " " && y !== "?" && y !== "!") {
      const entry = { ...base, status: statusName(y), staged: false };
      unstaged.push(entry);
      entries.push(entry);
    }
    if ((x === "R" || x === "C" || y === "R" || y === "C") && entries.length) {
      pendingOriginal = entries;
    }
  }
  const changes = [...staged, ...unstaged, ...untracked, ...conflicted];
  return {
    branch,
    staged,
    unstaged,
    untracked,
    conflicted,
    changes,
    clean: changes.length === 0,
  };
}

function normalizeGitIsoDate(value) {
  const text = String(value || "").trim();
  const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) ([+-]\d{2})(\d{2})$/u.exec(text);
  if (!match) return text;
  return `${match[1]}T${match[2]}${match[3]}:${match[4]}`;
}

function parsePorcelainV2(stdout) {
  const branch = {
    head: null,
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
  };
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const conflicted = [];
  let pendingOriginal = null;
  const segments = String(stdout || "").split("\0");
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    let remaining = segments[segmentIndex];
    if (pendingOriginal !== null) {
      const targets = pendingOriginal;
      pendingOriginal = null;
      const originalPath = cleanRelativePath(remaining);
      for (const target of targets) target.originalPath = originalPath;
      continue;
    }
    while (remaining.startsWith("# ")) {
      const newline = remaining.indexOf("\n");
      const line = (newline < 0 ? remaining : remaining.slice(0, newline)).replace(/\r$/u, "");
      remaining = newline < 0 ? "" : remaining.slice(newline + 1);
      if (line.startsWith("# branch.oid ")) {
        const value = line.slice("# branch.oid ".length).trim();
        branch.head = value === "(initial)" ? null : value;
      } else if (line.startsWith("# branch.head ")) {
        const value = line.slice("# branch.head ".length).trim();
        branch.branch = value === "(detached)" ? null : value;
        branch.detached = value === "(detached)";
      } else if (line.startsWith("# branch.upstream ")) {
        branch.upstream = line.slice("# branch.upstream ".length).trim() || null;
      } else if (line.startsWith("# branch.ab ")) {
        const values = /\+(-?\d+)\s+-(-?\d+)/u.exec(line);
        if (values) {
          branch.ahead = Math.max(0, Number(values[1]) || 0);
          branch.behind = Math.max(0, Number(values[2]) || 0);
        }
      }
    }
    if (!remaining) continue;
    const type = remaining[0];
    if (type === "?") {
      const remotePath = cleanRelativePath(remaining.slice(2));
      if (remotePath) {
        untracked.push({
          path: remotePath,
          originalPath: null,
          status: "untracked",
          staged: false,
          unmerged: false,
          modeChanged: false,
          submodule: false,
        });
      }
      continue;
    }
    if (type === "1" || type === "2") {
      const fields = remaining.split(" ");
      const xy = fields[1] || "..";
      const sub = fields[2] || "N...";
      const pathIndex = type === "1" ? 8 : 9;
      const remotePath = cleanRelativePath(fields.slice(pathIndex).join(" "));
      if (!remotePath) continue;
      const base = {
        path: remotePath,
        originalPath: null,
        similarity: type === "2" && fields[8] ? Number(fields[8].replace(/^[RC]/u, "")) || null : null,
        modeChanged: sub.includes("M"),
        submodule: sub.startsWith("S"),
        unmerged: false,
      };
      const entries = [];
      if (xy[0] && xy[0] !== ".") {
        const entry = { ...base, status: statusName(xy[0]), staged: true };
        staged.push(entry);
        entries.push(entry);
      }
      if (xy[1] && xy[1] !== ".") {
        const entry = { ...base, status: statusName(xy[1]), staged: false };
        unstaged.push(entry);
        entries.push(entry);
      }
      if (type === "2" && entries.length) pendingOriginal = entries;
      continue;
    }
    if (type === "u") {
      const fields = remaining.split(" ");
      const remotePath = cleanRelativePath(fields.slice(10).join(" "));
      if (!remotePath) continue;
      conflicted.push({
        path: remotePath,
        originalPath: null,
        status: "unmerged",
        staged: false,
        unmerged: true,
        modeChanged: (fields[2] || "").includes("M"),
        submodule: (fields[2] || "").startsWith("S"),
      });
    }
  }
  const changes = [...staged, ...unstaged, ...untracked, ...conflicted];
  return {
    branch,
    staged,
    unstaged,
    untracked,
    conflicted,
    changes,
    clean: changes.length === 0,
  };
}

function parseUnifiedDiff(stdout, options = {}) {
  const files = [];
  let current = null;
  let currentHunk = null;
  let oldLine = 0;
  let newLine = 0;
  let omittedLines = 0;
  let keptLines = 0;
  let binaryMention = false;
  const startFile = () => {
    current = {
      path: options.fallbackPath || null,
      oldPath: null,
      status: "modified",
      binary: false,
      modeChanged: false,
      oldMode: null,
      newMode: null,
      similarity: null,
      submodule: false,
      truncated: false,
      lineTruncated: false,
      hunks: [],
    };
    files.push(current);
    currentHunk = null;
  };
  const stripPrefix = (value, prefix) => {
    const text = String(value || "").replace(/\r$/u, "");
    return text.startsWith(prefix) ? text.slice(prefix.length) : text;
  };
  for (const rawLine of String(stdout || "").split("\n")) {
    const line = rawLine.replace(/\r$/u, "");
    if (line.startsWith("diff --git ") || line.startsWith("diff --cc ")) {
      startFile();
      continue;
    }
    if (!current) {
      if (!line.trim()) continue;
      if (options.fallbackPath) startFile();
      else continue;
    }
    if (line.startsWith("new file mode ")) {
      current.status = "added";
      current.newMode = line.slice("new file mode ".length).trim();
      current.modeChanged = true;
      continue;
    }
    if (line.startsWith("deleted file mode ")) {
      current.status = "deleted";
      current.oldMode = line.slice("deleted file mode ".length).trim();
      current.modeChanged = true;
      continue;
    }
    if (line.startsWith("old mode ")) {
      current.oldMode = line.slice("old mode ".length).trim();
      current.modeChanged = true;
      continue;
    }
    if (line.startsWith("new mode ")) {
      current.newMode = line.slice("new mode ".length).trim();
      current.modeChanged = true;
      continue;
    }
    if (line.startsWith("similarity index ")) {
      current.similarity = Number(line.slice("similarity index ".length).replace("%", "")) || null;
      continue;
    }
    if (line.startsWith("rename from ")) {
      current.oldPath = line.slice("rename from ".length);
      current.status = "renamed";
      continue;
    }
    if (line.startsWith("rename to ")) {
      current.path = line.slice("rename to ".length);
      current.status = "renamed";
      continue;
    }
    if (line.startsWith("copy from ")) {
      current.oldPath = line.slice("copy from ".length);
      current.status = "copied";
      continue;
    }
    if (line.startsWith("copy to ")) {
      current.path = line.slice("copy to ".length);
      current.status = "copied";
      continue;
    }
    if (line.startsWith("--- ")) {
      const file = stripPrefix(line.slice(4), "a/");
      if (file !== "/dev/null") current.oldPath = current.oldPath || file;
      continue;
    }
    if (line.startsWith("+++ ")) {
      const file = stripPrefix(line.slice(4), "b/");
      if (file !== "/dev/null") current.path = file;
      continue;
    }
    if (line.startsWith("index ")) {
      const match = /^index [^\s]+\s+([0-7]{6})(?:\s|$)/u.exec(line);
      if (match?.[1] === "160000") current.submodule = true;
      continue;
    }
    if (line.startsWith("Binary files ")) {
      const match = /^Binary files (.+?) and (.+?) differ$/u.exec(line);
      if (match) {
        current.oldPath = current.oldPath || stripPrefix(match[1], "a/");
        current.path = current.path || stripPrefix(match[2], "b/");
      }
      current.binary = true;
      currentHunk = null;
      binaryMention = true;
      continue;
    }
    if (line.startsWith("GIT binary patch")) {
      current.binary = true;
      currentHunk = null;
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/u.exec(line);
    if (hunk) {
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[3]);
      currentHunk = {
        oldStart: oldLine,
        oldLines: Number(hunk[2] ?? 1),
        newStart: newLine,
        newLines: Number(hunk[4] ?? 1),
        header: hunk[5].trim(),
        lines: [],
      };
      current.hunks.push(currentHunk);
      continue;
    }
    if (!currentHunk || line.startsWith("\\ No newline")) continue;
    if (!line.startsWith("+") && !line.startsWith("-") && !line.startsWith(" ")) continue;
    if (keptLines >= MAX_DIFF_LINES) {
      omittedLines += 1;
      current.truncated = true;
      continue;
    }
    keptLines += 1;
    const type = line[0];
    const clipped = safeTruncatedLine(line.slice(1));
    if (clipped.truncated) current.lineTruncated = true;
    currentHunk.lines.push({
      type: type === "+" ? "add" : type === "-" ? "del" : "context",
      oldLine: type === "+" ? null : oldLine,
      newLine: type === "-" ? null : newLine,
      text: clipped.text,
      lineTruncated: clipped.truncated,
    });
    if (type !== "+") oldLine += 1;
    if (type !== "-") newLine += 1;
  }
  return {
    files,
    truncated: omittedLines > 0 || Boolean(options.truncated),
    omittedLines,
    binaryMention,
  };
}

function parseLog(stdout, limit) {
  const commits = [];
  let malformed = false;
  for (const segment of String(stdout || "").split("\x1e")) {
    if (!segment.trim()) continue;
    const fields = segment.split(segment.includes("\0") ? "\0" : "\x1f");
    if (fields.length < 6) {
      malformed = true;
      continue;
    }
    const match = /([0-9a-f]{7,64})\s*$/u.exec(fields[0]);
    if (!match) {
      malformed = true;
      continue;
    }
    const graph = fields[0].slice(0, match.index).replace(/^\r?\n/u, "").replace(/\r$/u, "");
    const hash = match[1];
    const parents = fields[1].split(/\s+/u).filter(Boolean);
    const refsRaw = fields[4].trim().replace(/^\((.*)\)$/u, "$1");
    const refs = refsRaw
      .split(",")
      .map((item) => item.trim().replace(/^HEAD -> /u, ""))
      .filter(Boolean);
    commits.push({
      hash,
      shortHash: hash.slice(0, 8),
      parents,
      author: fields[2],
      date: normalizeGitIsoDate(fields[3]),
      refs,
      subject: fields[5].replace(/\r$/u, ""),
      graph,
    });
    if (commits.length >= limit) break;
  }
  return { commits, malformed };
}

export class GitService {
  constructor({ manager, executor } = {}) {
    if (!manager && !executor) throw new Error("GitService requires a manager or executor");
    this.manager = manager;
    this.executor = executor || ((connectionId, command, options) =>
      manager.exec(connectionId, command, options));
    this._capabilitiesCache = new Map();
  }

  async _capabilitiesKey(connectionId) {
    if (this.manager?.connectionStatus) {
      try {
        const status = await this.manager.connectionStatus(connectionId);
        if (status?.connectionId) {
          return `${status.connectionId}\0${status.resolvedHost || status.host || ""}\0${status.connectedAt || ""}`;
        }
      } catch {
        // Fall back to the provided id when connection status is unavailable.
      }
    }
    return connectionId;
  }

  async _getCapabilities(connectionId, options = {}) {
    const key = await this._capabilitiesKey(connectionId);
    const cached = this._capabilitiesCache.get(key);
    if (cached) return cached;
    const timeout = boundedInteger(
      options.timeoutMs,
      DEFAULT_GIT_TIMEOUT_MS,
      1,
      MAX_GIT_TIMEOUT_MS,
      "timeoutMs",
    );
    const result = await this.executor(connectionId, "git", {
      mode: "argv",
      args: ["--version"],
      cwd: ".",
      timeoutMs: Math.min(timeout, 5000),
      maxOutputBytes: 4096,
      env: { ...GIT_READ_ENV },
      signal: options.signal,
    });
    if (!result || result.ok !== true || result.exitCode !== 0) {
      throw this._failureToError(result, { operation: "version" });
    }
    const capabilities = gitCapabilitiesForVersion(parseGitVersion(result.stdout));
    if (this._capabilitiesCache.size >= 64) {
      const oldestKey = this._capabilitiesCache.keys().next().value;
      if (oldestKey !== undefined) this._capabilitiesCache.delete(oldestKey);
    }
    this._capabilitiesCache.set(key, capabilities);
    return capabilities;
  }

  _commonArguments(args, capabilities = null) {
    return [
      "--no-pager",
      ...(capabilities?.noOptionalLocks ? ["--no-optional-locks"] : []),
      ...(capabilities?.literalPathspecs ? ["--literal-pathspecs"] : []),
      "-c", "core.pager=cat",
      "-c", "core.fsmonitor=false",
      "-c", "core.quotePath=false",
      "-c", "protocol.ext.allow=never",
      ...args,
    ];
  }

  async _exec(connectionId, args, {
    cwd = ".",
    timeoutMs,
    maxOutputBytes,
    signal,
    checkoutPath,
    capabilities,
  } = {}) {
    const timeout = boundedInteger(timeoutMs, DEFAULT_GIT_TIMEOUT_MS, 1, MAX_GIT_TIMEOUT_MS, "timeoutMs");
    const maxBytes = boundedInteger(
      maxOutputBytes,
      DEFAULT_GIT_OUTPUT_BYTES,
      1024,
      MAX_GIT_OUTPUT_BYTES,
      "maxOutputBytes",
    );
    const resolvedCapabilities = capabilities || await this._getCapabilities(connectionId, { timeoutMs: timeout, signal });
    return this.executor(connectionId, "git", {
      mode: "argv",
      args: this._commonArguments(args, resolvedCapabilities),
      cwd: cwd === "." ? cleanCheckoutPath(checkoutPath) : cwd,
      timeoutMs: timeout,
      maxOutputBytes: maxBytes,
      env: { ...GIT_READ_ENV },
      signal,
    });
  }

  _failureToError(result, context = {}) {
    const stderr = String(result?.stderr || "");
    const lower = stderr.toLowerCase();
    const details = {
      ...context,
      exitCode: result?.exitCode ?? null,
      signal: result?.signal ?? null,
      durationMs: result?.durationMs ?? null,
      stderr: stderr.slice(-4000) || undefined,
      stdout: String(result?.stdout || "").slice(-1000) || undefined,
      stdoutTruncated: Boolean(result?.stdoutTruncated),
      stderrTruncated: Boolean(result?.stderrTruncated),
    };
    if (result?.cancelled) {
      return new RemoteError("CANCELLED", "Git command was cancelled", details);
    }
    if (result?.timedOut) {
      return new RemoteError("GIT_TIMEOUT", "Git command timed out", details);
    }
    if (result?.connectionLost) {
      return new RemoteError("SSH_CONNECTION_LOST", "SSH connection was lost while running Git", details);
    }
    if (
      result?.exitCode === 127 ||
      result?.exitCode === 126 ||
      /git(?:\s*:\s*)?(?:command )?not found|'git' is not recognized|git: not found/u.test(lower)
    ) {
      return new RemoteError("GIT_UNAVAILABLE", "Git is not installed or not executable on the remote server", details);
    }
    if (/dubious ownership|unsafe repository/u.test(lower)) {
      return new RemoteError(
        "GIT_REPOSITORY_UNSAFE",
        "Git refuses this repository because of remote ownership or safe.directory policy",
        details,
      );
    }
    if (/not a git repository|does not appear to be a git repository/u.test(lower)) {
      return new RemoteError("GIT_NOT_REPOSITORY", "The active remote workspace is not a Git repository", details);
    }
    if (
      context.operation?.startsWith("show-") &&
      /path .* does not exist|exists on disk, but not in|does not exist in .* revision|not a valid object name/iu.test(lower)
    ) {
      return new RemoteError("GIT_PATH_NOT_FOUND", "The requested path does not exist in the selected Git revision", details);
    }
    if (/bad object|corrupt|error: object file|invalid gitfile|fatal: loose object/u.test(lower)) {
      return new RemoteError("GIT_REPOSITORY_CORRUPT", "The remote Git repository appears to be damaged", details);
    }
    return new RemoteError(
      "GIT_COMMAND_FAILED",
      `Git command failed${result?.exitCode === null || result?.exitCode === undefined ? "" : ` with exit code ${result.exitCode}`}`,
      details,
    );
  }

  async _requireSuccess(connectionId, args, options, context = {}) {
    const result = await this._exec(connectionId, args, options);
    if (!result || result.ok !== true || result.exitCode !== 0) {
      throw this._failureToError(result, context);
    }
    return result;
  }

  async _renamePathspecs(connectionId, cleanPath, scope, options) {
    if (!cleanPath || scope !== "staged") return cleanPath ? [cleanPath] : [];
    const result = await this._requireSuccess(
      connectionId,
      [
        "diff",
        "--cached",
        "--name-status",
        "--find-renames",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
      ],
      options,
      { operation: "diff-rename-pathspecs", path: cleanPath },
    );
    if (result.outputTruncated || result.stdoutTruncated) return [cleanPath];
    const tokens = String(result.stdout || "").split("\0");
    for (let index = 0; index + 2 < tokens.length; index += 1) {
      if (!/^R\d+$/u.test(tokens[index])) continue;
      const oldPath = cleanRelativePath(tokens[index + 1]);
      const newPath = cleanRelativePath(tokens[index + 2]);
      if (oldPath === cleanPath || newPath === cleanPath) {
        return [...new Set([oldPath, newPath].filter(Boolean))];
      }
      index += 2;
    }
    return [cleanPath];
  }

  async _context(targetId, status = null) {
    if (!this.manager?.connectionStatus) return { connectionId: targetId };
    const current = status || await this.manager.connectionStatus(targetId);
    const context = {
      connectionId: current?.connectionId || targetId,
      workspaceId: current?.workspaceId || targetId,
    };
    const cwd = current?.rootReal || null;
    if (cwd) context.cwd = cwd;
    return context;
  }

  async discoverRepository(connectionId, options = {}) {
    const result = await this._exec(
      connectionId,
      ["rev-parse", "--show-toplevel", "--git-dir", "--is-inside-work-tree"],
      options,
    );
    if (!result || result.exitCode !== 0) {
      const mapped = this._failureToError(result);
      if (mapped.code === "GIT_NOT_REPOSITORY") {
        return {
          ...(await this._context(connectionId)),
          isRepository: false,
          reason: "not_repository",
          exitCode: result?.exitCode ?? null,
          durationMs: result?.durationMs ?? null,
        };
      }
      throw mapped;
    }
    const lines = String(result.stdout || "").replace(/\r/gu, "").split("\n");
    const gitRoot = normalizeAbsoluteForComparison(lines[0]);
    const gitDir = String(lines[1] || "").trim();
    const insideWorkTree = String(lines[2] || "").trim() === "true";
    if (!gitRoot || !insideWorkTree) {
      throw new RemoteError(
        "GIT_BARE_REPOSITORY",
        "The active workspace does not point to a Git work tree",
        { repositoryRoot: lines[0] || null, gitDir },
      );
    }
    const status = this.manager?.connectionStatus
      ? await this.manager.connectionStatus(connectionId)
      : null;
    const workspaceRootRaw = status?.rootReal || null;
    const metadata = await this._context(connectionId, status);
    const workspaceRoot = normalizeAbsoluteForComparison(workspaceRootRaw);
    if (workspaceRoot && !isWithinRoot(workspaceRoot, gitRoot)) {
      throw new RemoteError(
        "GIT_REPOSITORY_OUTSIDE_WORKSPACE",
        "The Git repository root is outside the active remote workspace, so Git was not invoked there",
        { workspaceRoot: workspaceRootRaw, repositoryRoot: lines[0] },
      );
    }
    return {
      ...metadata,
      isRepository: true,
      repositoryRoot: lines[0],
      gitDir,
      workspaceRoot: workspaceRootRaw || null,
      cwd: workspaceRootRaw || metadata.cwd || null,
      relativeRoot: workspaceRootRaw ? relativeRemotePath(workspaceRootRaw, lines[0]) : ".",
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      truncated: result.outputTruncated,
      checkoutPath: cleanCheckoutPath(options.checkoutPath),
    };
  }

  async _readHeadOid(connectionId, options) {
    const result = await this._exec(connectionId, ["rev-parse", "--verify", "--quiet", "HEAD"], options);
    if (!result || result.ok !== true || result.exitCode !== 0) return null;
    const hash = String(result.stdout || "").trim().split(/\r?\n/u).pop() || "";
    return /^[0-9a-fA-F]{40,64}$/u.test(hash) ? hash.toLowerCase() : null;
  }

  async _readSymbolicHead(connectionId, options) {
    const result = await this._exec(connectionId, ["symbolic-ref", "-q", "HEAD"], options);
    if (!result || result.ok !== true || result.exitCode !== 0) return null;
    return String(result.stdout || "").trim().split(/\r?\n/u).pop() || null;
  }

  async _readLegacyBranchInfo(connectionId, options) {
    const [head, symbolicRef] = await Promise.all([
      this._readHeadOid(connectionId, options),
      this._readSymbolicHead(connectionId, options),
    ]);
    const branchName = symbolicRef ? symbolicRef.replace(/^refs\/heads\//u, "") : null;
    const branch = {
      head,
      branch: branchName,
      detached: Boolean(head && !branchName),
      upstream: null,
      ahead: 0,
      behind: 0,
    };
    if (!branchName) return branch;
    const upstreamResult = await this._exec(
      connectionId,
      ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"],
      options,
    );
    if (!upstreamResult || upstreamResult.ok !== true || upstreamResult.exitCode !== 0) {
      return branch;
    }
    const upstream = String(upstreamResult.stdout || "").trim().split(/\r?\n/u).pop() || "";
    if (!upstream || upstream === "@{u}") return branch;
    branch.upstream = upstream;
    const countResult = await this._exec(
      connectionId,
      ["rev-list", "--left-right", "--count", `${upstream}...HEAD`],
      options,
    );
    if (countResult && countResult.ok === true && countResult.exitCode === 0) {
      const parts = String(countResult.stdout || "").trim().split(/\s+/u);
      if (parts.length >= 2) {
        branch.behind = Math.max(0, Number(parts[0]) || 0);
        branch.ahead = Math.max(0, Number(parts[1]) || 0);
      }
    }
    return branch;
  }

  async status(connectionId, { timeoutMs, maxOutputBytes, signal, checkoutPath } = {}) {
    const capabilities = await this._getCapabilities(connectionId, { timeoutMs, signal });
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath, capabilities };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) return { connectionId, ...repository };
    let result;
    let parsed;
    if (capabilities.porcelainV2) {
      result = await this._requireSuccess(
        connectionId,
        ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
        options,
        { operation: "status" },
      );
      parsed = parsePorcelainV2(result.stdout);
    } else {
      const [statusResult, branch] = await Promise.all([
        this._requireSuccess(
          connectionId,
          ["status", "--porcelain", "-z", "--untracked-files=all"],
          options,
          { operation: "status" },
        ),
        this._readLegacyBranchInfo(connectionId, options),
      ]);
      result = statusResult;
      parsed = parsePorcelainV1(result.stdout);
      parsed.branch = branch;
    }
    return {
      connectionId,
      ...repository,
      ...parsed,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      truncated: Boolean(repository.truncated || result.outputTruncated || result.stdoutTruncated),
      notice: result.outputTruncated || result.stdoutTruncated
        ? "Git status output exceeded the configured limit; the listing is incomplete."
        : null,
      stderr: result.stderr || "",
    };
  }

  async diff(connectionId, {
    path: remotePath,
    scope = "worktree",
    timeoutMs,
    maxOutputBytes,
    signal,
    checkoutPath,
  } = {}) {
    if (!["worktree", "staged"].includes(scope)) {
      throw new RemoteError("INVALID_ARGUMENT", "Git diff scope must be worktree or staged");
    }
    const cleanPath = cleanRelativePath(remotePath);
    const capabilities = await this._getCapabilities(connectionId, { timeoutMs, signal });
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath, capabilities };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) return { connectionId, ...repository, files: [] };
    const pathspecs = await this._renamePathspecs(connectionId, cleanPath, scope, options);
    const args = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--find-renames",
      "--unified=3",
      ...(scope === "staged" ? ["--cached"] : []),
    ];
    if (pathspecs.length) args.push("--", ...pathspecs);
    let result;
    try {
      result = await this._requireSuccess(connectionId, args, options, { operation: "diff", scope, path: cleanPath });
    } catch (error) {
      if (error.code === "GIT_COMMAND_FAILED" && /ambiguous argument|unknown revision|bad revision/u.test(String(error.details?.stderr || "").toLowerCase())) {
        throw new RemoteError("GIT_DIFF_FAILED", "Git could not resolve the requested diff", error.details);
      }
      throw error;
    }
    let parsed = parseUnifiedDiff(result.stdout, {
      fallbackPath: cleanPath,
      truncated: result.outputTruncated || result.stdoutTruncated,
    });
    let untrackedBinary = false;
    if (scope === "worktree" && cleanPath && parsed.files.length === 0) {
      const statusArgs = capabilities.porcelainV2
        ? ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--", cleanPath]
        : ["status", "--porcelain", "-z", "--untracked-files=all", "--", cleanPath];
      const statusResult = await this._requireSuccess(
        connectionId,
        statusArgs,
        options,
        { operation: "diff-untracked-status", path: cleanPath },
      );
      const untrackedPrefix = capabilities.porcelainV2 ? "? " : "?? ";
      const isUntracked = String(statusResult.stdout || "")
        .split("\0")
        .some((record) => record.startsWith(untrackedPrefix));
      if (isUntracked) {
        parsed = await this._untrackedDiff(connectionId, cleanPath, options);
        untrackedBinary = parsed.files[0]?.binary === true;
      }
    }
    return {
      connectionId,
      ...repository,
      scope,
      path: cleanPath,
      clean: parsed.files.length === 0,
      files: parsed.files,
      truncated: Boolean(parsed.truncated || result.outputTruncated || result.stdoutTruncated),
      omittedLines: parsed.omittedLines || 0,
      notice: parsed.truncated || result.outputTruncated || result.stdoutTruncated
        ? "Git diff output exceeded the configured limit; retained content is incomplete."
        : null,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdoutBytes: result.stdoutBytes,
      stderr: result.stderr || "",
      untrackedBinary,
    };
  }

  async _untrackedDiff(connectionId, remotePath, options) {
    if (!this.manager?.readFile) {
      return { files: [], truncated: false, omittedLines: 0 };
    }
    try {
      const checkoutPath = cleanCheckoutPath(options.checkoutPath);
      const workspacePath = checkoutPath === "." ? remotePath : posix.join(checkoutPath, remotePath);
      const file = await this.manager.readFile(connectionId, workspacePath, {
        encoding: "utf8",
        maxBytes: Math.min(options.maxOutputBytes || DEFAULT_GIT_OUTPUT_BYTES, 1024 * 1024),
        signal: options.signal,
      });
      const contentLines = file.content.split(/\r?\n/u);
      const retained = contentLines.slice(0, MAX_DIFF_LINES);
      const truncated = retained.length < contentLines.length;
      const lines = retained.map((line, index) => {
        const clipped = safeTruncatedLine(line);
        return {
          type: "add",
          oldLine: null,
          newLine: index + 1,
          text: clipped.text,
          lineTruncated: clipped.truncated,
        };
      });
      return {
        files: [{
          path: remotePath,
          oldPath: null,
          status: "untracked",
          binary: false,
          modeChanged: false,
          submodule: false,
          truncated,
          lineTruncated: lines.some((line) => line.lineTruncated),
          hunks: [{
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: retained.length,
            header: "untracked file",
            lines,
          }],
        }],
        truncated,
        omittedLines: Math.max(0, contentLines.length - retained.length),
      };
    } catch (error) {
      if (error.code === "BINARY_FILE") {
        return {
          files: [{
            path: remotePath,
            oldPath: null,
            status: "untracked",
            binary: true,
            modeChanged: false,
            submodule: false,
            truncated: false,
            hunks: [],
          }],
          truncated: false,
          omittedLines: 0,
        };
      }
      if (error.code === "FILE_TOO_LARGE") {
        return {
          files: [{
            path: remotePath,
            oldPath: null,
            status: "untracked",
            binary: null,
            modeChanged: false,
            submodule: false,
            truncated: true,
            hunks: [],
          }],
          truncated: true,
          omittedLines: 0,
        };
      }
      throw error;
    }
  }

  async log(connectionId, {
    limit = DEFAULT_LOG_LIMIT,
    skip = 0,
    timeoutMs,
    maxOutputBytes,
    signal,
    checkoutPath,
  } = {}) {
    const count = boundedInteger(limit, DEFAULT_LOG_LIMIT, 1, MAX_LOG_LIMIT, "limit");
    const offset = boundedInteger(skip, 0, 0, MAX_LOG_SKIP, "skip");
    const capabilities = await this._getCapabilities(connectionId, { timeoutMs, signal });
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath, capabilities };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) return { connectionId, ...repository, commits: [] };
    const fieldSep = capabilities.logIsoStrict ? "%x00" : "%x1f";
    const dateToken = capabilities.logIsoStrict ? "%aI" : "%ai";
    const refsToken = capabilities.logRefsBare ? "%D" : "%d";
    const result = await this._exec(
      connectionId,
      [
        "log",
        "--topo-order",
        "--graph",
        "--decorate=short",
        "--no-color",
        ...(capabilities.logNoShowSignature ? ["--no-show-signature"] : []),
        `--skip=${offset}`,
        `--max-count=${count + 1}`,
        `--pretty=format:%H${fieldSep}%P${fieldSep}%an${fieldSep}${dateToken}${fieldSep}${refsToken}${fieldSep}%s%x1e`,
      ],
      options,
    );
    if (result?.exitCode !== 0) {
      const mapped = this._failureToError(result);
      if (
        /does not have any commits yet|bad default revision|unknown revision|your current branch .* does not have any commits/u.test(
          String(result?.stderr || "").toLowerCase(),
        )
      ) {
        return {
          connectionId,
          ...repository,
          commits: [],
          skip: offset,
          hasMore: false,
          nextSkip: null,
          empty: true,
          truncated: false,
          exitCode: result?.exitCode ?? null,
          durationMs: result?.durationMs ?? null,
        };
      }
      throw mapped;
    }
    const parsed = parseLog(result.stdout, count + 1);
    const commits = parsed.commits.slice(0, count);
    const hasMore = parsed.commits.length > count;
    const truncated = Boolean(result.outputTruncated || result.stdoutTruncated || parsed.malformed);
    return {
      connectionId,
      ...repository,
      commits,
      skip: offset,
      hasMore,
      nextSkip: hasMore ? offset + commits.length : null,
      empty: commits.length === 0,
      truncated,
      notice: truncated
        ? "Git history output was truncated or contained an incomplete trailing record."
        : null,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stderr: result.stderr || "",
    };
  }

  async branches(connectionId, { timeoutMs, maxOutputBytes, signal, checkoutPath } = {}) {
    const capabilities = await this._getCapabilities(connectionId, { timeoutMs, signal });
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath, capabilities };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) return { connectionId, ...repository, branches: [] };
    let result;
    let branches;
    if (capabilities.branchFormat) {
      result = await this._requireSuccess(
        connectionId,
        [
          "branch",
          "--all",
          "--no-color",
          "--format=%(refname)%09%(objectname)%09%(HEAD)%09%(upstream:short)",
        ],
        options,
        { operation: "branches" },
      );
      branches = String(result.stdout || "")
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((line) => {
          const fields = line.split("\t");
          const refname = fields[0] || "";
          return {
            name: refname.replace(/^refs\/heads\//u, "").replace(/^refs\/remotes\//u, ""),
            refname,
            commit: fields[1] || null,
            current: fields[2] === "*",
            remote: refname.startsWith("refs/remotes/"),
            upstream: fields[3] || null,
          };
        });
    } else {
      const [refsResult, currentHeadRef] = await Promise.all([
        this._requireSuccess(
          connectionId,
          [
            "for-each-ref",
            "--format=%(refname)%09%(objectname)%09%(upstream:short)",
            "refs/heads",
            "refs/remotes",
          ],
          options,
          { operation: "branches" },
        ),
        this._readSymbolicHead(connectionId, options),
      ]);
      result = refsResult;
      branches = String(result.stdout || "")
        .split(/\r?\n/u)
        .filter(Boolean)
        .map((line) => {
          const fields = line.split("\t");
          const refname = fields[0] || "";
          return {
            name: refname.replace(/^refs\/heads\//u, "").replace(/^refs\/remotes\//u, ""),
            refname,
            commit: fields[1] || null,
            current: Boolean(currentHeadRef) && refname === currentHeadRef,
            remote: refname.startsWith("refs/remotes/"),
            upstream: fields[2] || null,
          };
        });
    }
    return {
      connectionId,
      ...repository,
      branches,
      truncated: Boolean(result.outputTruncated || result.stdoutTruncated),
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stderr: result.stderr || "",
    };
  }

  async _resolveCommit(connectionId, revision, options, operation) {
    const clean = cleanRevision(revision);
    const result = await this._requireSuccess(
      connectionId,
      ["rev-parse", "--verify", `${clean}^{commit}`],
      options,
      { operation, revision: clean },
    );
    const resolved = String(result.stdout || "").trim().split(/\r?\n/u).pop() || "";
    if (!/^[0-9a-fA-F]{40,64}$/u.test(resolved)) {
      throw new RemoteError("GIT_REVISION_NOT_FOUND", "Git did not resolve the requested revision", {
        revision: clean,
        stdout: String(result.stdout || "").slice(0, 300),
      });
    }
    return resolved.toLowerCase();
  }

  async show(connectionId, {
    revision = "HEAD",
    path: remotePath,
    startLine,
    endLine,
    timeoutMs,
    maxOutputBytes,
    signal,
    checkoutPath,
  } = {}) {
    const cleanPath = cleanRelativePath(remotePath);
    if (!cleanPath) {
      throw new RemoteError("INVALID_PATH", "Git show requires a file path relative to the workspace");
    }
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) {
      return {
        connectionId,
        ...repository,
        revision: null,
        path: cleanPath,
        found: false,
        reason: "not_repository",
        content: null,
      };
    }
    const resolved = await this._resolveCommit(connectionId, revision, options, "show-resolve-revision");
    const objectPath = repositoryObjectPath(repository, cleanPath);
    const spec = `${resolved}:${objectPath}`;
    const typeResult = await this._requireSuccess(
      connectionId,
      ["cat-file", "-t", spec],
      options,
      { operation: "show-type", path: cleanPath, revision: resolved },
    );
    const objectType = String(typeResult.stdout || "").trim();
    if (objectType !== "blob") {
      throw new RemoteError("GIT_NOT_FILE", "The requested revision path is not a file blob", {
        path: cleanPath,
        revision: resolved,
        objectType,
      });
    }
    const sizeResult = await this._requireSuccess(
      connectionId,
      ["cat-file", "-s", spec],
      options,
      { operation: "show-size", path: cleanPath, revision: resolved },
    );
    const size = Number(String(sizeResult.stdout || "").trim());
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new RemoteError("GIT_SHOW_FAILED", "Git returned an invalid blob size", {
        path: cleanPath,
        revision: resolved,
      });
    }
    const outputLimit = boundedInteger(
      maxOutputBytes,
      DEFAULT_GIT_OUTPUT_BYTES,
      1024,
      MAX_GIT_OUTPUT_BYTES,
      "maxOutputBytes",
    );
    const base = {
      connectionId,
      ...repository,
      revision: resolved,
      requestedRevision: revision,
      path: cleanPath,
      objectPath,
      found: true,
      size,
      objectType,
    };
    if (size > outputLimit) {
      return {
        ...base,
        text: null,
        encoding: null,
        binary: null,
        truncated: true,
        reason: "blob-size-limit",
        limits: { maxOutputBytes: outputLimit },
      };
    }
    const result = await this._requireSuccess(
      connectionId,
      ["cat-file", "blob", spec],
      { ...options, maxOutputBytes: outputLimit },
      { operation: "show-blob", path: cleanPath, revision: resolved },
    );
    const stdout = String(result.stdout || "");
    const bytesRoundTrip = Buffer.byteLength(stdout, "utf8") === size;
    const binary = stdout.includes("\0") || !bytesRoundTrip;
    if (binary) {
      return {
        ...base,
        text: null,
        encoding: null,
        binary: true,
        truncated: false,
        reason: "binary-or-non-utf8",
      };
    }
    const lines = splitTextLinesPreservingEndings(stdout);
    const totalLines = lines.length;
    if (startLine !== undefined || endLine !== undefined) {
      const start = startLine === undefined ? 1 : startLine;
      const end = endLine === undefined ? Math.min(totalLines, start + 499) : endLine;
      if (!Number.isInteger(start) || start < 1 || start > Math.max(totalLines, 1)) {
        throw new RemoteError("INVALID_ARGUMENT", "startLine is outside the selected file", {
          startLine: start,
          totalLines,
        });
      }
      if (!Number.isInteger(end) || end < start || end - start + 1 > MAX_SHOW_LINES) {
        throw new RemoteError(
          "INVALID_ARGUMENT",
          `endLine must be at least startLine and select at most ${MAX_SHOW_LINES} lines`,
        );
      }
      const selectedEnd = Math.min(end, totalLines);
      return {
        ...base,
        text: lines.slice(start - 1, selectedEnd).join(""),
        encoding: "utf8",
        binary: false,
        truncated: false,
        lineStart: start,
        lineEnd: selectedEnd,
        totalLines,
        lineRangeClamped: selectedEnd !== end,
      };
    }
    return {
      ...base,
      text: stdout,
      encoding: "utf8",
      binary: false,
      truncated: false,
      lineStart: totalLines ? 1 : null,
      lineEnd: totalLines || null,
      totalLines,
    };
  }

  async blame(connectionId, {
    path: remotePath,
    revision,
    startLine = 1,
    maxLines = 100,
    timeoutMs,
    maxOutputBytes,
    signal,
    checkoutPath,
  } = {}) {
    const cleanPath = cleanRelativePath(remotePath);
    if (!cleanPath) {
      throw new RemoteError("INVALID_PATH", "Git blame requires a file path relative to the workspace");
    }
    if (!Number.isInteger(startLine) || startLine < 1 || startLine > 10000000) {
      throw new RemoteError("INVALID_ARGUMENT", "startLine must be between 1 and 10000000");
    }
    const lineCount = boundedInteger(maxLines, 100, 1, MAX_BLAME_LINES, "maxLines");
    const capabilities = await this._getCapabilities(connectionId, { timeoutMs, signal });
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath, capabilities };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) {
      return { connectionId, ...repository, path: cleanPath, entries: [], count: 0, truncated: false };
    }
    let resolvedRevision = null;
    if (revision !== undefined && revision !== null && revision !== "") {
      resolvedRevision = await this._resolveCommit(connectionId, revision, options, "blame-resolve-revision");
    }
    const endLine = startLine + lineCount - 1;
    const args = [
      "-c", "blame.ignoreRevsFile=",
      "blame",
      "--line-porcelain",
      "--no-textconv",
      "-L",
      `${startLine},${endLine}`,
      ...(resolvedRevision ? [resolvedRevision] : []),
      "--",
      cleanPath,
    ];
    const result = await this._exec(connectionId, args, options);
    if (!result || result.ok !== true || result.exitCode !== 0) {
      if (/binary file|binary.*cannot be blamed/iu.test(String(result?.stderr || ""))) {
        throw new RemoteError("GIT_BINARY_FILE", "Git blame is unavailable for this binary file", {
          path: cleanPath,
        });
      }
      throw this._failureToError(result, { operation: "blame", path: cleanPath });
    }
    if (String(result.stdout || "").includes("\0")) {
      throw new RemoteError("GIT_BINARY_FILE", "Git blame is unavailable for this binary file", {
        path: cleanPath,
      });
    }
    const parsed = parseBlamePorcelain(result.stdout, lineCount);
    const outputTruncated = Boolean(result.outputTruncated || result.stdoutTruncated);
    return {
      connectionId,
      ...repository,
      path: cleanPath,
      revision: resolvedRevision,
      requestedStartLine: startLine,
      requestedEndLine: endLine,
      entries: parsed.entries,
      count: parsed.entries.length,
      truncated: parsed.truncated || outputTruncated,
      notice: parsed.truncated || outputTruncated
        ? "Git blame output was limited; the revision list is incomplete."
        : null,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stderr: result.stderr || "",
    };
  }

  async checkouts(connectionId, { timeoutMs, maxOutputBytes, signal, checkoutPath } = {}) {
    const capabilities = await this._getCapabilities(connectionId, { timeoutMs, signal });
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath, capabilities };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) {
      return {
        connectionId,
        ...repository,
        checkouts: [],
      };
    }
    let result = { exitCode: 0, durationMs: repository.durationMs ?? 0, outputTruncated: false, stdoutTruncated: false };
    let worktrees;
    if (capabilities.worktreePorcelainZ) {
      result = await this._requireSuccess(
        connectionId,
        ["worktree", "list", "--porcelain", "-z"],
        options,
        { operation: "checkouts" },
      );
      worktrees = parseWorktrees(result.stdout);
    } else if (capabilities.worktreePorcelain) {
      result = await this._requireSuccess(
        connectionId,
        ["worktree", "list", "--porcelain"],
        options,
        { operation: "checkouts" },
      );
      worktrees = parseWorktreesPorcelainLines(result.stdout);
    } else {
      const [head, branch] = await Promise.all([
        this._readHeadOid(connectionId, options),
        this._readSymbolicHead(connectionId, options),
      ]);
      worktrees = [{
        path: repository.repositoryRoot,
        head,
        branch,
        detached: Boolean(head && !branch),
        bare: false,
      }];
    }
    const workspaceRecords = this.manager?.store?.listWorkspaces
      ? await this.manager.store.listWorkspaces()
      : [];
    const authorized = workspaceRecords
      .filter((workspace) => workspace.connectionId === repository.connectionId)
      .map((workspace) => ({
        workspaceId: workspace.id || workspace.workspaceId,
        connectionId: workspace.connectionId,
        name: workspace.name || workspace.root,
        root: normalizeAbsoluteForComparison(workspace.root || "/"),
        displayRoot: workspace.root || "/",
      }))
      .sort((left, right) => right.root.length - left.root.length);
    const checkouts = [];
    const seen = new Set();
    for (const worktree of worktrees) {
      const normalizedPath = normalizeAbsoluteForComparison(worktree.path);
      seen.add(normalizedPath);
      const owner = authorized.find((workspace) => isWithinRoot(workspace.root, normalizedPath));
      checkouts.push({
        kind: worktree.bare ? "bare" : "worktree",
        path: worktree.path,
        head: worktree.head || null,
        branch: worktree.branch
          ? worktree.branch.replace(/^refs\/heads\//u, "")
          : null,
        detached: worktree.detached === true,
        bare: worktree.bare === true,
        locked: worktree.locked || null,
        prunable: worktree.prunable || null,
        current: normalizedPath === normalizeAbsoluteForComparison(repository.repositoryRoot),
        authorized: Boolean(owner) && !worktree.bare,
        workspaceId: owner?.workspaceId || null,
        workspaceName: owner?.name || null,
        relativePath: owner ? relativeRemotePath(owner.displayRoot.replaceAll("\\", "/"), worktree.path) : null,
        reason: !owner && !worktree.bare ? "outside_saved_workspace" : null,
      });
    }
    for (const workspace of authorized) {
      if (seen.has(workspace.root)) continue;
      seen.add(workspace.root);
      checkouts.push({
        kind: "configured-workspace",
        path: workspace.displayRoot,
        head: null,
        branch: null,
        detached: false,
        bare: false,
        current: workspace.workspaceId === repository.workspaceId,
        authorized: true,
        workspaceId: workspace.workspaceId,
        workspaceName: workspace.name,
        relativePath: ".",
        repository: "discover_on_select",
      });
    }
    return {
      connectionId,
      ...repository,
      checkouts,
      truncated: Boolean(result.outputTruncated || result.stdoutTruncated),
      notice: result.outputTruncated || result.stdoutTruncated
        ? "Git worktree output was truncated; the checkout list is incomplete."
        : null,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
    };
  }
}

function parseWorktrees(stdout) {
  const worktrees = [];
  let current = null;
  for (const field of String(stdout || "").split("\0")) {
    if (!field) {
      if (current?.path) worktrees.push(current);
      current = null;
      continue;
    }
    if (field.startsWith("worktree ")) {
      if (current?.path) worktrees.push(current);
      current = { path: field.slice("worktree ".length) };
      continue;
    }
    if (!current) continue;
    if (field.startsWith("HEAD ")) current.head = field.slice(5);
    else if (field.startsWith("branch ")) current.branch = field.slice(7);
    else if (field === "detached") current.detached = true;
    else if (field === "bare") current.bare = true;
    else if (field.startsWith("locked") && !current.locked) current.locked = field.slice(6).trim() || "locked";
    else if (field.startsWith("prunable") && !current.prunable) current.prunable = field.slice(8).trim() || "prunable";
  }
  if (current?.path) worktrees.push(current);
  return worktrees;
}

function parseWorktreesPorcelainLines(stdout) {
  const worktrees = [];
  let current = null;
  for (const rawLine of String(stdout || "").split(/\r?\n/u)) {
    const line = rawLine.replace(/\r$/u, "");
    if (!line) {
      if (current?.path) worktrees.push(current);
      current = null;
      continue;
    }
    if (line.startsWith("worktree ")) {
      if (current?.path) worktrees.push(current);
      current = { path: line.slice("worktree ".length) };
      continue;
    }
    if (!current) continue;
    if (line.startsWith("HEAD ")) current.head = line.slice(5);
    else if (line.startsWith("branch ")) current.branch = line.slice(7);
    else if (line === "detached") current.detached = true;
    else if (line === "bare") current.bare = true;
    else if (line.startsWith("locked") && !current.locked) current.locked = line.slice(6).trim() || "locked";
    else if (line.startsWith("prunable") && !current.prunable) current.prunable = line.slice(8).trim() || "prunable";
  }
  if (current?.path) worktrees.push(current);
  return worktrees;
}

export const GIT_PARSERS_FOR_TEST = {
  cleanRelativePath,
  parseGitVersion,
  gitCapabilitiesForVersion,
  parsePorcelainV1,
  parsePorcelainV2,
  parseUnifiedDiff,
  parseLog,
  parseWorktrees,
  parseWorktreesPorcelainLines,
};
