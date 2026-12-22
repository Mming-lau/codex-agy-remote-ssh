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
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  GIT_EXTERNAL_DIFF: "",
  GIT_NO_LAZY_FETCH: "1",
  LC_ALL: "C",
});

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
    const header = /^([0-9a-fA-F]{40,64})\s+(\d+)\s+(\d+)\s+(\d+)$/u.exec(line);
    if (header) {
      current = {
        commit: header[1],
        originalLine: Number(header[2]),
        line: Number(header[3]),
        groupLines: Number(header[4]),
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
    const fields = segment.split("\0");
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
    const refs = fields[4]
      .split(",")
      .map((item) => item.trim().replace(/^HEAD -> /u, ""))
      .filter(Boolean);
    commits.push({
      hash,
      shortHash: hash.slice(0, 8),
      parents,
      author: fields[2],
      date: fields[3],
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
  }

  _commonArguments(args) {
    return [
      "--no-pager",
      "--no-optional-locks",
      "--literal-pathspecs",
      "-c", "core.pager=cat",
      "-c", "core.fsmonitor=false",
      "-c", "core.quotePath=false",
      "-c", "diff.external=",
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
  } = {}) {
    const timeout = boundedInteger(timeoutMs, DEFAULT_GIT_TIMEOUT_MS, 1, MAX_GIT_TIMEOUT_MS, "timeoutMs");
    const maxBytes = boundedInteger(
      maxOutputBytes,
      DEFAULT_GIT_OUTPUT_BYTES,
      1024,
      MAX_GIT_OUTPUT_BYTES,
      "maxOutputBytes",
    );
    return this.executor(connectionId, "git", {
      mode: "argv",
      args: this._commonArguments(args),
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

  async _workspaceRoot(connectionId) {
    if (!this.manager?.connectionStatus) return null;
    const status = await this.manager.connectionStatus(connectionId);
    return status?.rootReal || null;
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

  async status(connectionId, { timeoutMs, maxOutputBytes, signal, checkoutPath } = {}) {
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) return { connectionId, ...repository };
    const result = await this._requireSuccess(
      connectionId,
      ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
      options,
      { operation: "status" },
    );
    const parsed = parsePorcelainV2(result.stdout);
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
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath };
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
      const statusResult = await this._requireSuccess(
        connectionId,
        ["status", "--porcelain=v2", "-z", "--untracked-files=all", "--", cleanPath],
        options,
        { operation: "diff-untracked-status", path: cleanPath },
      );
      const isUntracked = String(statusResult.stdout || "")
        .split("\0")
        .some((record) => record.startsWith("? "));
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
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) return { connectionId, ...repository, commits: [] };
    const result = await this._exec(
      connectionId,
      [
        "log",
        "--topo-order",
        "--graph",
        "--decorate=short",
        "--no-color",
        "--no-show-signature",
        `--skip=${offset}`,
        `--max-count=${count + 1}`,
        "--pretty=format:%H%x00%P%x00%an%x00%aI%x00%D%x00%s%x1e",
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
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) return { connectionId, ...repository, branches: [] };
    const result = await this._requireSuccess(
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
    const branches = String(result.stdout || "")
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
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath };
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
      "--no-progress",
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

  async compare(connectionId, {
    from,
    to,
    path: remotePath,
    timeoutMs,
    maxOutputBytes,
    signal,
    checkoutPath,
  } = {}) {
    const fromClean = cleanRevision(from);
    const toClean = cleanRevision(to);
    const cleanPath = cleanRelativePath(remotePath);
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) {
      return {
        connectionId,
        ...repository,
        from: null,
        to: null,
        path: cleanPath,
        files: [],
        clean: true,
        truncated: false,
      };
    }
    const fromRevision = await this._resolveCommit(connectionId, fromClean, options, "compare-resolve-from");
    const toRevision = await this._resolveCommit(connectionId, toClean, options, "compare-resolve-to");
    const args = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--find-renames",
      "--unified=3",
      fromRevision,
      toRevision,
    ];
    if (cleanPath) args.push("--", cleanPath);
    const result = await this._requireSuccess(
      connectionId,
      args,
      options,
      { operation: "compare", from: fromRevision, to: toRevision, path: cleanPath },
    );
    const parsed = parseUnifiedDiff(result.stdout, {
      fallbackPath: cleanPath,
      truncated: result.outputTruncated || result.stdoutTruncated,
    });
    const truncated = Boolean(parsed.truncated || result.outputTruncated || result.stdoutTruncated);
    return {
      connectionId,
      ...repository,
      from: fromRevision,
      to: toRevision,
      requestedFrom: fromClean,
      requestedTo: toClean,
      path: cleanPath,
      clean: parsed.files.length === 0,
      files: parsed.files,
      truncated,
      omittedLines: parsed.omittedLines || 0,
      notice: truncated
        ? "Git comparison output exceeded the configured limit; retained content is incomplete."
        : null,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdoutBytes: result.stdoutBytes,
      stderr: result.stderr || "",
    };
  }

  async checkouts(connectionId, { timeoutMs, maxOutputBytes, signal, checkoutPath } = {}) {
    const options = { timeoutMs, maxOutputBytes, signal, checkoutPath };
    const repository = await this.discoverRepository(connectionId, options);
    if (!repository.isRepository) {
      return {
        connectionId,
        ...repository,
        checkouts: [],
      };
    }
    const result = await this._requireSuccess(
      connectionId,
      ["worktree", "list", "--porcelain", "-z"],
      options,
      { operation: "checkouts" },
    );
    const worktrees = parseWorktrees(result.stdout);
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

export const GIT_PARSERS_FOR_TEST = {
  cleanRelativePath,
  parsePorcelainV2,
  parseUnifiedDiff,
  parseLog,
  parseWorktrees,
};
