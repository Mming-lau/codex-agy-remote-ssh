import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { RemoteError, mapSftpError } from "./errors.mjs";
import { entryTypeFromMode, resolveSafePath } from "./path-guard.mjs";
import { boundedConcurrency, runBounded } from "./bounded-concurrency.mjs";
import {
  mirrorRelativeSegments,
  safeMirrorDirectory,
  safeMirrorLocalPath,
} from "./mirror-path.mjs";
import { MirrorHashCache } from "./mirror-hash-cache.mjs";

const posix = path.posix;
const MAX_MIRROR_FILES = 50000;
const MAX_PREVIEW_BYTES = 512 * 1024;
const DEFAULT_IGNORES = Object.freeze([
  ".git",
  "node_modules",
  ".remote-ssh-*",
  "*.remote-ssh-*.tmp",
  ".DS_Store",
  "*.swp",
  "*~",
]);

function globMatcher(pattern) {
  const normalized = String(pattern).replaceAll("\\", "/").replace(/^\.\//u, "");
  let expression = "";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index];
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        expression += ".*";
        index += 1;
      } else {
        expression += "[^/]*";
      }
    } else if (char === "?") expression += "[^/]";
    else if ("\\.^$+{}()|[]".includes(char)) expression += `\\${char}`;
    else expression += char;
  }
  const regex = new RegExp(`^${expression}$`, "iu");
  return (relativePath, name) => regex.test(normalized.includes("/") ? relativePath : name);
}

function hashBytes(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

async function hashLocalFile(filePath) {
  const hash = createHash("sha256");
  const handle = await fs.open(filePath, "r");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let size = 0;
  try {
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    await handle.close();
  }
}

async function hashRemoteFile(api, absolutePath) {
  const handle = await api.open(absolutePath, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(256 * 1024);
  let size = 0;
  try {
    for (;;) {
      const bytesRead = await api.read(handle, buffer, 0, buffer.length, size);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    await api.close(handle).catch(() => {});
  }
}

function localFileMetadata(stats) {
  if (!stats || !Number.isFinite(Number(stats.size))) return null;
  return {
    size: Number(stats.size),
    mtimeMs: Number(stats.mtimeMs),
    ctimeMs: Number(stats.ctimeMs),
    ino: String(stats.ino ?? ""),
  };
}

function remoteFileMetadata(attrs) {
  if (!attrs || !Number.isFinite(Number(attrs.size)) || !Number.isFinite(Number(attrs.mtime))) return null;
  return {
    size: Number(attrs.size),
    mtimeMs: Number(attrs.mtime) * 1000,
  };
}

function pathForced(relativePath, forcedPaths) {
  if (!forcedPaths?.size) return false;
  if (forcedPaths.has(relativePath)) return true;
  for (const forced of forcedPaths) {
    if (forced && relativePath.startsWith(`${forced.replaceAll("\\", "/").replace(/\/+$/u, "")}/`)) return true;
  }
  return false;
}

function stateForFile(snapshot) {
  return snapshot.exists
    ? { type: snapshot.type || "file", sha256: snapshot.sha256, size: snapshot.size }
    : null;
}

function sameState(left, right) {
  if (!left || !right) return !left && !right;
  return left.sha256 === right.sha256 && left.size === right.size && left.type === right.type;
}

function pairRenameOperations(operations) {
  const paired = new Set();
  const renames = [];
  for (const operation of operations) {
    if (paired.has(operation)) continue;
    let match = null;
    let kind = null;
    if (operation.kind === "push-delete" && operation.remote?.type === "file") {
      match = operations.find((candidate) =>
        candidate !== operation &&
        !paired.has(candidate) &&
        candidate.kind === "push-create" &&
        candidate.local?.type === "file" &&
        candidate.remote === null &&
        sameState(operation.remote, candidate.local),
      );
      if (match) kind = "push-rename";
    } else if (operation.kind === "pull-create" && operation.remote?.type === "file") {
      match = operations.find((candidate) =>
        candidate !== operation &&
        !paired.has(candidate) &&
        candidate.kind === "pull-delete" &&
        candidate.local?.type === "file" &&
        candidate.remote === null &&
        sameState(operation.remote, candidate.local),
      );
      if (match) kind = "pull-rename";
    }
    if (!match) continue;
    paired.add(operation);
    paired.add(match);
    const from = kind === "push-rename" ? operation.path : match.path;
    const to = kind === "push-rename" ? match.path : operation.path;
    renames.push({
      kind,
      from,
      path: to,
      local: kind === "push-rename" ? match.local : match.local,
      remote: kind === "push-rename" ? operation.remote : operation.remote,
      base: kind === "push-rename" ? operation.remote : match.local,
    });
  }
  const result = [...operations.filter((operation) => !paired.has(operation)), ...renames];
  return result.sort((left, right) =>
    `${left.from || ""}\u0000${left.path}`.localeCompare(`${right.from || ""}\u0000${right.path}`));
}

function simplePreview(localText, remoteText) {
  const localLines = localText.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").split("\n");
  const remoteLines = remoteText.replace(/^\uFEFF/u, "").replace(/\r\n?/gu, "\n").split("\n");
  let prefix = 0;
  while (prefix < localLines.length && prefix < remoteLines.length &&
    localLines[prefix] === remoteLines[prefix]) prefix += 1;
  let localEnd = localLines.length - 1;
  let remoteEnd = remoteLines.length - 1;
  while (localEnd >= prefix && remoteEnd >= prefix && localLines[localEnd] === remoteLines[remoteEnd]) {
    localEnd -= 1;
    remoteEnd -= 1;
  }
  const lines = [];
  for (let index = Math.max(0, prefix - 3); index < prefix; index += 1) {
    lines.push(` ${localLines[index]}`);
  }
  for (let index = prefix; index <= localEnd && lines.length < 3000; index += 1) {
    lines.push(`-${localLines[index]}`);
  }
  for (let index = prefix; index <= remoteEnd && lines.length < 3000; index += 1) {
    lines.push(`+${remoteLines[index]}`);
  }
  const suffixStart = Math.max(localEnd + 1, remoteEnd + 1);
  for (let index = suffixStart; index < localLines.length && index < suffixStart + 3; index += 1) {
    lines.push(` ${localLines[index]}`);
  }
  return {
    text: lines.join("\n").slice(0, MAX_PREVIEW_BYTES),
    truncated: lines.length >= 3000 || lines.join("\n").length > MAX_PREVIEW_BYTES,
  };
}

export class MirrorService {
  constructor({
    manager,
    store,
    transfers,
    audit = null,
    maxFiles = MAX_MIRROR_FILES,
    hashConcurrency = 4,
    hashRevalidateMs = 5_000,
  }) {
    this.manager = manager;
    this.store = store || manager.store;
    this.transfers = transfers;
    this.audit = audit;
    const configuredMaxFiles = Number(maxFiles);
    this.maxFiles = Number.isFinite(configuredMaxFiles)
      ? Math.max(1, Math.min(MAX_MIRROR_FILES, Math.trunc(configuredMaxFiles)))
      : MAX_MIRROR_FILES;
    this.dataDir = this.store.dataDirectory;
    this.filePath = path.join(this.dataDir, "mirrors.json");
    this.data = null;
    this.locks = new Map();
    this.watchers = new Map();
    this.hashCaches = new Map();
    this.hashConcurrency = boundedConcurrency(hashConcurrency, 4, 8);
    this.hashRevalidateMs = Math.max(0, Math.min(60_000, Number(hashRevalidateMs) || 0));
    this.closed = false;
    this.watchFactory = null;
  }

  setWatchFactory(factory) {
    if (typeof factory !== "function" && factory !== null) {
      throw new RemoteError("INVALID_ARGUMENT", "The mirror watch factory must be a function or null");
    }
    this.watchFactory = factory;
    return this;
  }

  async _load() {
    if (this.data) return this.data;
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      this.data = parsed && typeof parsed === "object" && parsed.mirrors && typeof parsed.mirrors === "object"
        ? parsed
        : { version: 1, mirrors: {} };
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw new RemoteError("MIRROR_CONFIG_READ_FAILED", "Could not read mirror configuration", {
          cause: String(error?.message || error).slice(0, 200),
        });
      }
      this.data = { version: 1, mirrors: {} };
    }
    return this.data;
  }

  async _save() {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.filePath);
  }

  _lock(workspaceId, operation) {
    const previous = this.locks.get(workspaceId) || Promise.resolve();
    const run = previous.then(operation, operation);
    this.locks.set(workspaceId, run.catch(() => {}));
    return run;
  }

  async _mirror(workspaceId) {
    const data = await this._load();
    const mirror = data.mirrors[workspaceId];
    if (!mirror) {
      throw new RemoteError("MIRROR_NOT_CONFIGURED", "This remote workspace has no local mirror", {
        workspaceId,
      });
    }
    return mirror;
  }

  _ignores(mirror) {
    const patterns = Array.isArray(mirror.ignorePatterns) ? mirror.ignorePatterns : DEFAULT_IGNORES;
    return patterns.map(globMatcher);
  }

  async _remoteSnapshot(workspaceId, mirror, {
    cache,
    fresh = false,
    forcedPaths = new Set(),
  } = {}) {
    return this.manager._withWorkspace(workspaceId, async (session) => {
      const files = {};
      const matchers = this._ignores(mirror);
      let count = 0;
      let queue = [{ abs: session.rootReal, rel: "." }];
      let queueHead = 0;
      const pendingFiles = [];
      while (queueHead < queue.length) {
        const directory = queue[queueHead];
        queueHead += 1;
        queue[queueHead - 1] = null;
        if (queueHead > 2048 && queueHead * 2 >= queue.length) {
          queue = queue.slice(queueHead);
          queueHead = 0;
        }
        const listing = await session.api.readdir(directory.abs);
        for (const item of listing) {
          const name = item.filename;
          if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) continue;
          const rel = directory.rel === "." ? name : posix.join(directory.rel, name);
          mirrorRelativeSegments(rel);
          if (matchers.some((matcher) => matcher(rel, name))) continue;
          const type = entryTypeFromMode(item.attrs?.mode, item.longname);
          if (type === "symlink") continue;
          if (type === "directory") {
            queue.push({ abs: posix.join(directory.abs, name), rel });
            continue;
          }
          if (type !== "file") continue;
          count += 1;
          if (count > this.maxFiles) {
            throw new RemoteError("MIRROR_FILE_LIMIT", "Mirror exceeds the configured file-count limit", {
              maxFiles: this.maxFiles,
            });
          }
          const abs = posix.join(directory.abs, name);
          pendingFiles.push({ abs, rel, metadata: remoteFileMetadata(item.attrs) });
        }
      }
      await runBounded(pendingFiles, { concurrency: this.hashConcurrency }, async (file) => {
        const force = fresh || pathForced(file.rel, forcedPaths);
        let state = cache.lookup("remote", file.rel, file.metadata, { force });
        if (!state) {
          const hashed = await hashRemoteFile(session.api, file.abs);
          cache.recordHash("remote", hashed.size);
          cache.remember("remote", file.rel, file.metadata, hashed);
          state = { type: "file", ...hashed };
        }
        files[file.rel] = {
          exists: true,
          path: file.rel,
          type: "file",
          size: state.size,
          sha256: state.sha256,
          revision: state.sha256,
        };
      });
      cache.retain("remote", new Set(Object.keys(files)));
      return { files, count, scan: cache.snapshot().remote };
    });
  }

  async _localSnapshot(mirror, {
    cache,
    fresh = false,
    forcedPaths = new Set(),
  } = {}) {
    const files = {};
    const matchers = this._ignores(mirror);
    let count = 0;
    const mirrorRoot = await safeMirrorDirectory(mirror.localPath, ".");
    let queue = [{ abs: mirrorRoot, rel: "." }];
    let queueHead = 0;
    const pendingFiles = [];
    while (queueHead < queue.length) {
      const directory = queue[queueHead];
      queueHead += 1;
      queue[queueHead - 1] = null;
      if (queueHead > 2048 && queueHead * 2 >= queue.length) {
        queue = queue.slice(queueHead);
        queueHead = 0;
      }
      let listing;
      try {
        listing = await fs.readdir(directory.abs, { withFileTypes: true });
      } catch (error) {
        if (error.code === "ENOENT" && directory.rel === ".") {
          await fs.mkdir(directory.abs, { recursive: true });
          listing = [];
        } else throw error;
      }
      for (const item of listing) {
        const rel = directory.rel === "." ? item.name : posix.join(directory.rel.replaceAll("\\", "/"), item.name);
        mirrorRelativeSegments(rel);
        if (matchers.some((matcher) => matcher(rel, item.name))) continue;
        const entryPath = path.join(directory.abs, item.name);
        const info = await fs.lstat(entryPath);
        if (info.isSymbolicLink()) {
          throw new RemoteError(
            "MIRROR_LOCAL_SYMLINK",
            "Local mirror trees cannot contain symbolic links; mirror operations will not follow or remove their targets",
            { path: rel, localPath: entryPath },
          );
        }
        if (info.isDirectory()) {
          queue.push({ abs: entryPath, rel });
          continue;
        }
        if (!info.isFile()) continue;
        count += 1;
        if (count > this.maxFiles) {
          throw new RemoteError("MIRROR_FILE_LIMIT", "Local mirror exceeds the configured file-count limit", {
            maxFiles: this.maxFiles,
          });
        }
        pendingFiles.push({
          abs: entryPath,
          rel,
          metadata: localFileMetadata(info),
        });
      }
    }
    await runBounded(pendingFiles, { concurrency: this.hashConcurrency }, async (file) => {
      const force = fresh || pathForced(file.rel, forcedPaths);
      let state = cache.lookup("local", file.rel, file.metadata, { force });
      if (!state) {
        const hashed = await hashLocalFile(file.abs);
        let metadata = file.metadata;
        const after = await fs.lstat(file.abs).catch(() => null);
        const afterMetadata = after ? localFileMetadata(after) : null;
        if (file.metadata && afterMetadata && JSON.stringify(file.metadata) !== JSON.stringify(afterMetadata)) {
          const retried = await hashLocalFile(file.abs);
          const settled = await fs.lstat(file.abs).catch(() => null);
          const settledMetadata = settled ? localFileMetadata(settled) : null;
          if (settledMetadata) metadata = settledMetadata;
          cache.recordHash("local", retried.size);
          cache.remember("local", file.rel, metadata, retried);
          state = { type: "file", ...retried };
        } else {
          if (afterMetadata) metadata = afterMetadata;
          cache.recordHash("local", hashed.size);
          cache.remember("local", file.rel, metadata, hashed);
          state = { type: "file", ...hashed };
        }
      }
      files[file.rel] = { exists: true, path: file.rel, ...state };
    });
    cache.retain("local", new Set(Object.keys(files)));
    return { files, count, scan: cache.snapshot().local };
  }

  _cacheFor(workspaceId) {
    let cache = this.hashCaches.get(workspaceId);
    if (!cache) {
      cache = new MirrorHashCache({ ttlMs: this.hashRevalidateMs });
      this.hashCaches.set(workspaceId, cache);
    }
    return cache;
  }

  async _analyze(workspaceId, mirror = null, {
    fresh = true,
    forcedPaths = [],
  } = {}) {
    const target = mirror || await this._mirror(workspaceId);
    const cache = this._cacheFor(workspaceId);
    cache.resetStats();
    const normalizedForcedPaths = new Set();
    for (const rawPath of forcedPaths) {
      try {
        const normalized = mirrorRelativeSegments(String(rawPath).replaceAll("\\", "/")).join("/");
        if (normalized) normalizedForcedPaths.add(normalized);
      } catch {}
    }
    const [remote, local] = await Promise.all([
      this._remoteSnapshot(workspaceId, target, {
        cache,
        fresh,
        forcedPaths: new Set(),
      }),
      this._localSnapshot(target, {
        cache,
        fresh: false,
        forcedPaths: normalizedForcedPaths,
      }),
    ]);
    const base = target.base?.files || {};
    const paths = new Set([...Object.keys(base), ...Object.keys(local.files), ...Object.keys(remote.files)]);
    const operations = [];
    const conflicts = [];
    for (const rel of [...paths].sort()) {
      const baseState = base[rel] || null;
      const localState = stateForFile(local.files[rel] || { exists: false });
      const remoteState = stateForFile(remote.files[rel] || { exists: false });
      if (baseState && sameState(baseState, localState) && sameState(baseState, remoteState)) continue;
      if (!baseState && sameState(localState, remoteState)) {
        operations.push({
          kind: "adopt",
          path: rel,
          local: localState,
          remote: remoteState,
        });
        continue;
      }
      const localChanged = baseState ? !sameState(baseState, localState) : Boolean(localState);
      const remoteChanged = baseState ? !sameState(baseState, remoteState) : Boolean(remoteState);
      if (localChanged && remoteChanged) {
        if (!sameState(localState, remoteState)) {
          conflicts.push({
            path: rel,
            local: localState,
            remote: remoteState,
            base: baseState,
          });
        }
        continue;
      }
      if (remoteChanged && !localChanged) {
        operations.push({
          kind: remoteState ? (localState ? "pull-update" : "pull-create") : "pull-delete",
          path: rel,
          local: localState,
          remote: remoteState,
        });
      } else if (localChanged && !remoteChanged) {
        operations.push({
          kind: localState ? (remoteState ? "push-update" : "push-create") : "push-delete",
          path: rel,
          local: localState,
          remote: remoteState,
        });
      }
    }
    return {
      remote,
      local,
      base,
      operations: pairRenameOperations(operations),
      conflicts,
      scan: {
        fresh: fresh === true,
        local: local.scan,
        remote: remote.scan,
      },
    };
  }

  _summary(analysis) {
    const pendingPull = analysis.operations.filter((item) => item.kind.startsWith("pull")).length;
    const pendingPush = analysis.operations.filter((item) => item.kind.startsWith("push")).length;
    return {
      inSync: pendingPull === 0 && pendingPush === 0 && analysis.conflicts.length === 0,
      pendingPull,
      pendingPush,
      conflicts: analysis.conflicts.length,
      operations: analysis.operations,
      conflictItems: analysis.conflicts,
      scan: analysis.scan,
    };
  }

  async create(workspaceId, {
    localPath,
    ignorePatterns = [...DEFAULT_IGNORES],
    confirm = false,
  } = {}) {
    if (confirm !== true) throw new RemoteError("CONFIRMATION_REQUIRED", "Creating a local mirror requires confirm=true");
    if (typeof localPath !== "string" || !path.isAbsolute(localPath) || localPath.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "Mirror path must be an absolute local directory without NUL bytes");
    }
    const resolved = path.resolve(localPath);
    const data = await this._load();
    if (data.mirrors[workspaceId]) {
      throw new RemoteError("MIRROR_ALREADY_EXISTS", "This workspace already has a local mirror", { workspaceId });
    }
    const normalized = resolved.toLowerCase();
    for (const [id, mirror] of Object.entries(data.mirrors)) {
      const other = path.resolve(mirror.localPath).toLowerCase();
      if (normalized === other || normalized.startsWith(`${other}${path.sep}`) || other.startsWith(`${normalized}${path.sep}`)) {
        throw new RemoteError("MIRROR_PATH_OVERLAP", "Mirror directory overlaps another registered mirror", {
          workspaceId: id,
          localPath: mirror.localPath,
        });
      }
    }
    let rootInfo = null;
    try {
      rootInfo = await fs.lstat(resolved);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (rootInfo && (rootInfo.isSymbolicLink() || !rootInfo.isDirectory())) {
      throw new RemoteError(
        "MIRROR_LOCAL_ROOT_UNSAFE",
        "A mirror root must be a real directory, not a symbolic link or file",
        { localPath: resolved },
      );
    }
    await fs.mkdir(resolved, { recursive: true });
    rootInfo = await fs.lstat(resolved);
    if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
      throw new RemoteError(
        "MIRROR_LOCAL_ROOT_UNSAFE",
        "A mirror root must be a real directory, not a symbolic link or file",
        { localPath: resolved },
      );
    }
    const existing = await fs.readdir(resolved);
    if (existing.length) {
      throw new RemoteError("MIRROR_NOT_EMPTY", "A new mirror requires an empty dedicated directory", {
        localPath: resolved,
      });
    }
    const binding = await this.manager._binding(workspaceId);
    const mirror = {
      workspaceId,
      connectionId: binding.connectionId,
      localPath: resolved,
      ignorePatterns,
      createdAt: new Date().toISOString(),
      lastSyncAt: null,
      base: { files: {} },
    };
    data.mirrors[workspaceId] = mirror;
    await this._save();
    await this.audit?.record("mirror.create", {
      workspaceId,
      connectionId: binding.connectionId,
      localPath: resolved,
    });
    return this.status(workspaceId);
  }

  async status(workspaceId) {
    const data = await this._load();
    if (!data.mirrors[workspaceId]) {
      return { workspaceId, configured: false, inSync: null };
    }
    return this._lock(workspaceId, async () => {
      const mirror = data.mirrors[workspaceId];
      const analysis = await this._analyze(workspaceId, mirror);
      return {
        workspaceId,
        configured: true,
        connectionId: mirror.connectionId,
        localPath: mirror.localPath,
        ignorePatterns: mirror.ignorePatterns || DEFAULT_IGNORES,
        createdAt: mirror.createdAt,
        lastSyncAt: mirror.lastSyncAt,
        watched: this.watchers.get(workspaceId)?.active === true,
        ...this._summary(analysis),
      };
    });
  }

  async pull(workspaceId, { dryRun = false, maxFiles } = {}) {
    const fileLimit = maxFiles === undefined
      ? this.maxFiles
      : Math.min(
          this.maxFiles,
          Math.max(1, Number.isFinite(Number(maxFiles)) ? Math.floor(Number(maxFiles)) : this.maxFiles),
        );
    return this._lock(workspaceId, async () => {
      const mirror = await this._mirror(workspaceId);
      const analysis = await this._analyze(workspaceId, mirror);
      const applicable = analysis.operations.filter((item) => item.kind === "adopt" || item.kind.startsWith("pull"));
      const selected = applicable.slice(0, fileLimit);
      const applied = [];
      const failed = [];
      for (const operation of dryRun ? [] : selected) {
        try {
          if (operation.kind === "adopt" || operation.kind === "pull-create" || operation.kind === "pull-update") {
            await this._pullFile(workspaceId, mirror, operation);
          } else if (operation.kind === "pull-delete") {
            const target = await safeMirrorLocalPath(mirror.localPath, operation.path);
            await fs.rm(target, { force: true });
          } else if (operation.kind === "pull-rename") {
            await this._pullRename(workspaceId, mirror, operation);
          }
          if (operation.from) delete mirror.base.files[operation.from];
          mirror.base.files[operation.path] = operation.remote;
          applied.push({
            path: operation.path,
            ...(operation.from ? { from: operation.from } : {}),
            operation: operation.kind,
          });
        } catch (error) {
          failed.push({ path: operation.path, code: error.code || "MIRROR_PULL_FAILED" });
        }
      }
      if (dryRun) {
        const summary = this._summary(analysis);
        return {
          workspaceId,
          direction: "pull",
          dryRun: true,
          applied,
          failed,
          failedCount: 0,
          wouldApply: selected.map((operation) => ({
            path: operation.path,
            ...(operation.from ? { from: operation.from } : {}),
            operation: operation.kind,
          })),
          truncated: applicable.length > fileLimit,
          maxFiles: fileLimit,
          ...summary,
          localPath: mirror.localPath,
        };
      }
      const remaining = await this._analyze(workspaceId, mirror, { fresh: false });
      const summary = this._summary(remaining);
      if (summary.inSync) mirror.lastSyncAt = new Date().toISOString();
      await this._save();
      await this.audit?.record("mirror.pull", {
        workspaceId,
        applied: applied.length,
        failed: failed.length,
      });
      return {
        workspaceId,
        direction: "pull",
        dryRun: false,
        applied,
        failed,
        failedCount: failed.length,
        truncated: applicable.length > fileLimit,
        maxFiles: fileLimit,
        ...summary,
        localPath: mirror.localPath,
      };
    });
  }

  async push(
    workspaceId,
    { fresh = true, forcedPaths = [], dryRun = false, maxFiles } = {},
  ) {
    const fileLimit = maxFiles === undefined
      ? this.maxFiles
      : Math.min(
          this.maxFiles,
          Math.max(1, Number.isFinite(Number(maxFiles)) ? Math.floor(Number(maxFiles)) : this.maxFiles),
        );
    return this._lock(workspaceId, async () => {
      const mirror = await this._mirror(workspaceId);
      const analysis = await this._analyze(workspaceId, mirror, { fresh, forcedPaths });
      const applicable = analysis.operations.filter((item) => item.kind === "adopt" || item.kind.startsWith("push"));
      const selected = applicable.slice(0, fileLimit);
      const applied = [];
      const failed = [];
      for (const operation of dryRun ? [] : selected) {
        try {
          if (operation.kind === "adopt") {
            // Nothing to transfer; both ends already match.
          } else if (operation.kind === "push-create" || operation.kind === "push-update") {
            await this._pushFile(workspaceId, mirror, operation);
          } else if (operation.kind === "push-rename") {
            await this._pushRename(workspaceId, mirror, operation);
          } else if (operation.kind === "push-delete") {
            if (operation.remote) {
              const current = await this._remoteRevision(workspaceId, operation.path);
              if (current !== operation.remote.sha256) {
                throw new RemoteError("REVISION_CONFLICT", "Remote file changed before mirror deletion", {
                  path: operation.path,
                });
              }
            }
            await this.manager.deletePath(workspaceId, operation.path, { confirm: true, recursive: false });
          }
          if (operation.from) delete mirror.base.files[operation.from];
          mirror.base.files[operation.path] = operation.local;
          applied.push({
            path: operation.path,
            ...(operation.from ? { from: operation.from } : {}),
            operation: operation.kind,
          });
        } catch (error) {
          failed.push({ path: operation.path, code: error.code || "MIRROR_PUSH_FAILED" });
        }
      }
      if (dryRun) {
        const summary = this._summary(analysis);
        return {
          workspaceId,
          direction: "push",
          dryRun: true,
          applied,
          failed,
          failedCount: 0,
          wouldApply: selected.map((operation) => ({
            path: operation.path,
            ...(operation.from ? { from: operation.from } : {}),
            operation: operation.kind,
          })),
          truncated: applicable.length > fileLimit,
          maxFiles: fileLimit,
          ...summary,
          localPath: mirror.localPath,
        };
      }
      const remaining = await this._analyze(workspaceId, mirror, { fresh: false });
      const summary = this._summary(remaining);
      if (summary.inSync) mirror.lastSyncAt = new Date().toISOString();
      await this._save();
      await this.audit?.record("mirror.push", {
        workspaceId,
        applied: applied.length,
        failed: failed.length,
        conflictCount: summary.conflicts || 0,
      });
      return {
        workspaceId,
        direction: "push",
        dryRun: false,
        applied,
        failed,
        failedCount: failed.length,
        truncated: applicable.length > fileLimit,
        maxFiles: fileLimit,
        ...summary,
        localPath: mirror.localPath,
      };
    });
  }

  async _pullFile(workspaceId, mirror, operation) {
    let destination = await safeMirrorLocalPath(mirror.localPath, operation.path);
    try {
      const current = await hashLocalFile(destination);
      if (!operation.local || current.sha256 !== operation.local.sha256 || current.size !== operation.local.size) {
        throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local mirror file changed after conflict analysis", {
          path: operation.path,
        });
      }
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      if (operation.local) {
        throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local mirror file disappeared after conflict analysis", {
          path: operation.path,
        });
      }
    }
    const transfer = await this.transfers.downloadStart(workspaceId, operation.path);
    destination = await safeMirrorLocalPath(mirror.localPath, operation.path, {
      createParents: true,
    });
    const temporary = `${destination}.remote-ssh-${randomBytes(5).toString("hex")}.tmp`;
    const handle = await fs.open(temporary, "w");
    const hash = createHash("sha256");
    let size = 0;
    try {
      for (;;) {
        const chunk = await this.transfers.downloadRead(transfer.transferId);
        const bytes = Buffer.from(chunk.data, "base64");
        if (bytes.length) {
          await handle.write(bytes);
          hash.update(bytes);
          size += bytes.length;
        }
        if (chunk.eof) break;
      }
      if (hash.digest("hex") !== operation.remote.sha256 || size !== operation.remote.size) {
        throw new RemoteError("MIRROR_CHECKSUM_MISMATCH", "Pulled local file failed checksum verification", {
          path: operation.path,
        });
      }
      await handle.close();
      this._markSelfWrite(mirror.localPath);
      destination = await safeMirrorLocalPath(mirror.localPath, operation.path, {
        createParents: true,
      });
      await fs.rename(temporary, destination);
      await this.transfers.downloadFinish(transfer.transferId);
    } catch (error) {
      await handle.close().catch(() => {});
      await fs.rm(temporary, { force: true }).catch(() => {});
      await this.transfers.cancel(transfer.transferId).catch(() => {});
      throw error;
    }
  }

  async _pullRename(workspaceId, mirror, operation) {
    const source = await safeMirrorLocalPath(mirror.localPath, operation.from);
    let destination = await safeMirrorLocalPath(mirror.localPath, operation.path);
    let destinationExists = true;
    try {
      await fs.lstat(destination);
    } catch (error) {
      if (error.code === "ENOENT") destinationExists = false;
      else throw error;
    }
    if (destinationExists) {
      throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local mirror destination appeared after analysis", {
        path: operation.path,
        from: operation.from,
      });
    }
    let sourceState;
    try {
      sourceState = await hashLocalFile(source);
    } catch (error) {
      if (error.code === "ENOENT") {
        throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local mirror rename source disappeared after analysis", {
          path: operation.from,
          to: operation.path,
        });
      }
      throw error;
    }
    if (!sameState(operation.local, { type: "file", ...sourceState })) {
      throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local mirror rename source changed after analysis", {
        path: operation.from,
        to: operation.path,
      });
    }
    let remoteHash;
    try {
      remoteHash = await this._remoteRevision(workspaceId, operation.path);
    } catch (error) {
      throw new RemoteError("MIRROR_REMOTE_CHANGED", "Remote mirror rename source changed or disappeared", {
        path: operation.path,
        from: operation.from,
        cause: error.code || "REMOTE_READ_FAILED",
      });
    }
    if (remoteHash !== operation.remote.sha256) {
      throw new RemoteError("REVISION_CONFLICT", "Remote file changed before mirror rename", {
        path: operation.path,
        from: operation.from,
      });
    }
    destination = await safeMirrorLocalPath(mirror.localPath, operation.path, {
      createParents: true,
    });
    await fs.lstat(destination).then(() => {
      throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local mirror destination appeared after analysis", {
        path: operation.path,
        from: operation.from,
      });
    }, (error) => {
      if (error.code !== "ENOENT") throw error;
    });
    await fs.rename(source, destination);
  }

  async _pushFile(workspaceId, mirror, operation) {
    const source = await safeMirrorLocalPath(mirror.localPath, operation.path, {
      requireKind: "file",
    });
    const handle = await fs.open(source, "r");
    try {
      const stat = await handle.stat();
      if (stat.size !== operation.local.size) {
        throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local file changed after mirror analysis", { path: operation.path });
      }
      const parent = posix.dirname(operation.path);
      if (parent !== ".") {
        await this.manager.createDirectory(workspaceId, parent, { createParents: true });
      }
      const transfer = await this.transfers.uploadStart(workspaceId, operation.path, {
        expectedRevision: operation.remote ? operation.remote.sha256 : null,
        size: stat.size,
      });
      try {
        const buffer = Buffer.allocUnsafe(1024 * 1024);
        for (;;) {
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
          if (!bytesRead) break;
          await this.transfers.uploadChunk(
            transfer.transferId,
            buffer.subarray(0, bytesRead).toString("base64"),
          );
        }
        const finished = await this.transfers.uploadFinish(
          transfer.transferId,
          { sha256: operation.local.sha256 },
        );
        if (finished.sha256 !== operation.local.sha256) {
          throw new RemoteError("MIRROR_CHECKSUM_MISMATCH", "Pushed remote file failed checksum verification", {
            path: operation.path,
          });
        }
      } catch (error) {
        await this.transfers.cancel(transfer.transferId).catch(() => {});
        throw error;
      }
    } finally {
      await handle.close();
    }
  }

  async _pushRename(workspaceId, mirror, operation) {
    const source = await safeMirrorLocalPath(mirror.localPath, operation.path, {
      requireKind: "file",
    });
    const local = await hashLocalFile(source).catch((error) => {
      if (error.code === "ENOENT") {
        throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local mirror renamed file disappeared after analysis", {
          path: operation.path,
          from: operation.from,
        });
      }
      throw error;
    });
    if (!sameState(operation.local, { type: "file", ...local })) {
      throw new RemoteError("MIRROR_LOCAL_CHANGED", "Local mirror renamed file changed after analysis", {
        path: operation.path,
        from: operation.from,
      });
    }
    let remoteHash;
    try {
      remoteHash = await this._remoteRevision(workspaceId, operation.from);
    } catch (error) {
      throw new RemoteError("MIRROR_REMOTE_CHANGED", "Remote mirror rename source changed or disappeared", {
        path: operation.from,
        to: operation.path,
        cause: error.code || "REMOTE_READ_FAILED",
      });
    }
    if (remoteHash !== operation.remote.sha256) {
      throw new RemoteError("REVISION_CONFLICT", "Remote source changed before mirror rename", {
        path: operation.from,
        to: operation.path,
      });
    }
    const parent = posix.dirname(operation.path);
    if (parent !== ".") {
      await this.manager.createDirectory(workspaceId, parent, { createParents: true });
    }
    await this.manager.movePath(workspaceId, operation.from, operation.path, {
      overwrite: false,
    });
  }

  async _remoteRevision(workspaceId, remotePath) {
    const job = await this.transfers.downloadStart(workspaceId, remotePath);
    try {
      for (;;) {
        const chunk = await this.transfers.downloadRead(job.transferId);
        if (chunk.eof) break;
      }
      return (await this.transfers.downloadFinish(job.transferId)).sha256;
    } catch (error) {
      await this.transfers.cancel(job.transferId).catch(() => {});
      throw error;
    }
  }

  async previewConflict(workspaceId, remotePath) {
    const mirror = await this._mirror(workspaceId);
    const localPath = await safeMirrorLocalPath(mirror.localPath, remotePath);
    let localText = null;
    let remoteText = null;
    let binary = false;
    try {
      const local = await fs.readFile(localPath);
      if (local.includes(0)) binary = true;
      else localText = local.subarray(0, MAX_PREVIEW_BYTES).toString("utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    try {
      const remote = await this.manager.readFile(workspaceId, remotePath, {
        encoding: "utf8",
        maxBytes: MAX_PREVIEW_BYTES,
      });
      remoteText = remote.content;
    } catch (error) {
      if (!["NOT_FOUND", "BINARY_FILE"].includes(error.code)) throw error;
      if (error.code === "BINARY_FILE") binary = true;
    }
    return {
      workspaceId,
      path: remotePath,
      localExists: localText !== null,
      remoteExists: remoteText !== null,
      binary,
      preview: binary ? null : simplePreview(localText || "", remoteText || ""),
    };
  }

  async resolve(workspaceId, remotePath, { action, confirm = false } = {}) {
    if (confirm !== true) throw new RemoteError("CONFIRMATION_REQUIRED", "Resolving a mirror conflict requires confirm=true");
    if (!["use_remote", "push_local"].includes(action)) {
      throw new RemoteError("INVALID_ARGUMENT", "Mirror conflict action must be use_remote or push_local");
    }
    return this._lock(workspaceId, async () => {
      const mirror = await this._mirror(workspaceId);
      const analysis = await this._analyze(workspaceId, mirror);
      const conflict = analysis.conflicts.find((item) => item.path === remotePath);
      if (!conflict) {
        throw new RemoteError("MIRROR_CONFLICT_NOT_FOUND", "No unresolved mirror conflict exists for this path", {
          path: remotePath,
        });
      }
      if (action === "use_remote") {
        if (conflict.remote) {
          await this._pullFile(workspaceId, mirror, {
            path: remotePath,
            local: conflict.local,
            remote: conflict.remote,
          });
        }
        else {
          const target = await safeMirrorLocalPath(mirror.localPath, remotePath);
          await fs.rm(target, { force: true });
        }
        mirror.base.files[remotePath] = conflict.remote;
      } else {
        if (conflict.local) await this._pushFile(workspaceId, mirror, {
          path: remotePath,
          local: conflict.local,
          remote: conflict.remote,
        });
        else {
          if (conflict.remote) {
            const current = await this._remoteRevision(workspaceId, remotePath);
            if (current !== conflict.remote.sha256) {
              throw new RemoteError("REVISION_CONFLICT", "Remote file changed before conflict resolution", {
                path: remotePath,
              });
            }
          }
          await this.manager.deletePath(workspaceId, remotePath, { confirm: true, recursive: false });
        }
        mirror.base.files[remotePath] = conflict.local;
        this._markSelfWrite(mirror.localPath);
      }
      const remaining = await this._analyze(workspaceId, mirror, { fresh: false });
      const summary = this._summary(remaining);
      if (summary.inSync) mirror.lastSyncAt = new Date().toISOString();
      await this._save();
      await this.audit?.record("mirror.conflict_resolve", {
        workspaceId,
        path: remotePath,
        action,
      });
      return { workspaceId, path: remotePath, action, ...summary };
    });
  }

  async remove(workspaceId, { confirm = false, deleteLocal = false } = {}) {
    if (confirm !== true) throw new RemoteError("CONFIRMATION_REQUIRED", "Removing a mirror requires confirm=true");
    this.watchStop(workspaceId);
    const data = await this._load();
    const mirror = data.mirrors[workspaceId];
    if (!mirror) {
      throw new RemoteError("MIRROR_NOT_CONFIGURED", "This remote workspace has no local mirror");
    }
    if (deleteLocal) {
      const registered = path.resolve(mirror.localPath);
      await fs.rm(registered, { recursive: true, force: true });
    }
    delete data.mirrors[workspaceId];
    this.hashCaches.delete(workspaceId);
    await this._save();
    await this.audit?.record("mirror.remove", {
      workspaceId,
      localDeleted: deleteLocal === true,
    });
    return { workspaceId, removed: true, localDeleted: deleteLocal === true };
  }

  _markSelfWrite() {
    // Mirror operations are serialized by the per-workspace lock. The watcher
    // always re-analyzes against the updated base, so its own writes become a
    // no-op without suppressing unrelated user edits during a time window.
  }

  watchStart(workspaceId, { debounceMs = 900, autoPush = true } = {}) {
    const interval = Math.max(200, Math.min(10000, Number(debounceMs) || 900));
    return this._lock(workspaceId, async () => {
      const mirror = await this._mirror(workspaceId);
      const mirrorRoot = await safeMirrorDirectory(mirror.localPath, ".");
      if (this.watchers.has(workspaceId)) throw new RemoteError("MIRROR_WATCH_ACTIVE", "Mirror watcher is already running");
      const watcher = {
        workspaceId,
        localPath: mirrorRoot,
        active: true,
        paused: false,
        autoPush: autoPush === true,
        debounceMs: interval,
        lastEventAt: null,
        lastPushAt: null,
        lastError: null,
        timer: null,
        pushInFlight: false,
        currentPush: null,
        pendingChange: false,
        pendingPaths: new Set(),
        pendingFullRevalidate: false,
        lastScan: null,
        watchMode: "native",
        pollTimer: null,
        pollSignature: null,
        handle: null,
      };
      const schedulePush = () => {
        if (!watcher.active || watcher.paused || this.closed || !watcher.autoPush) return;
        if (watcher.pushInFlight) {
          watcher.pendingChange = true;
          return;
        }
        if (watcher.timer) clearTimeout(watcher.timer);
        watcher.timer = setTimeout(async () => {
          watcher.timer = null;
          if (!watcher.active || watcher.paused || this.closed || watcher.pushInFlight) return;
          watcher.pushInFlight = true;
          let finishPush;
          watcher.currentPush = new Promise((resolve) => {
            finishPush = resolve;
          });
          watcher.pendingChange = false;
          const forcedPaths = [...watcher.pendingPaths];
          const fresh = watcher.pendingFullRevalidate;
          watcher.pendingPaths.clear();
          watcher.pendingFullRevalidate = false;
          try {
            const result = await this.push(workspaceId, { fresh, forcedPaths });
            watcher.lastPushAt = new Date().toISOString();
            watcher.lastError = null;
            watcher.lastScan = result.scan || null;
            if (result.conflicts > 0) {
              watcher.paused = true;
              watcher.pendingChange = false;
            }
          } catch (error) {
            watcher.lastError = { code: error.code || "MIRROR_PUSH_FAILED", message: error.message };
          } finally {
            watcher.pushInFlight = false;
            watcher.currentPush = null;
            finishPush();
            if (watcher.pendingChange && watcher.active && !watcher.paused) schedulePush();
          }
        }, watcher.debounceMs);
        watcher.timer.unref?.();
      };
      const onChange = (eventType = null, filename = null) => {
        if (!watcher.active || watcher.paused || this.closed) return;
        watcher.lastEventAt = new Date().toISOString();
        if (typeof filename === "string" && filename) {
          try {
            const normalized = mirrorRelativeSegments(filename.replaceAll("\\", "/")).join("/");
            if (normalized) watcher.pendingPaths.add(normalized);
          } catch {
            watcher.pendingFullRevalidate = true;
          }
        } else if (eventType !== "__poll__") {
          watcher.pendingFullRevalidate = true;
        }
        schedulePush();
      };
      try {
        const watch = this.watchFactory || (await import("node:fs")).watch;
        watcher.handle = watch(mirrorRoot, {
          recursive: true,
          persistent: false,
        }, onChange);
      } catch (error) {
        watcher.watchMode = "polling";
        const pollInterval = Math.max(500, watcher.debounceMs);
        const snapshotSignature = (snapshot) => Object.entries(snapshot.files)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([name, file]) => `${name}\u0000${file.size}\u0000${file.sha256}`)
          .join("\n");
        const poll = async () => {
          if (!watcher.active || this.closed) return;
          try {
            const signature = snapshotSignature(await this._localSnapshot(mirror, {
              cache: this._cacheFor(workspaceId),
              fresh: false,
            }));
            if (watcher.pollSignature !== null && watcher.pollSignature !== signature) {
              onChange("__poll__", null);
            }
            watcher.pollSignature = signature;
          } catch (pollError) {
            watcher.lastError = {
              code: pollError?.code || "MIRROR_WATCH_FAILED",
              message: String(pollError?.message || pollError).slice(0, 300),
            };
          }
          if (watcher.active && !this.closed) {
            watcher.pollTimer = setTimeout(() => void poll(), pollInterval);
            watcher.pollTimer.unref?.();
          }
        };
        void poll();
      }
      watcher.handle?.on?.("error", (error) => {
        watcher.lastError = { code: "MIRROR_WATCH_FAILED", message: String(error?.message || error) };
      });
      this.watchers.set(workspaceId, watcher);
      await this.audit?.record("mirror.watch", {
        workspaceId,
        action: "start",
        autoPush: watcher.autoPush,
        debounceMs: watcher.debounceMs,
      });
      return this.watchStatus(workspaceId);
    });
  }

  watchControl(workspaceId, { action } = {}) {
    const watcher = this.watchers.get(workspaceId);
    if (!watcher) return { workspaceId, active: false, reason: "not_started" };
    if (!["pause", "resume", "stop"].includes(action)) {
      throw new RemoteError("INVALID_ARGUMENT", "Watcher action must be pause, resume, or stop");
    }
    if (action === "pause") watcher.paused = true;
    if (action === "resume") {
      watcher.paused = false;
      watcher.lastError = null;
    }
    if (action === "stop") this.watchStop(workspaceId);
    void this.audit?.record("mirror.watch", { workspaceId, action });
    return this.watchStatus(workspaceId);
  }

  watchStop(workspaceId) {
    const watcher = this.watchers.get(workspaceId);
    if (!watcher) return;
    watcher.active = false;
    if (watcher.timer) clearTimeout(watcher.timer);
    if (watcher.pollTimer) clearTimeout(watcher.pollTimer);
    watcher.handle?.close?.();
    this.watchers.delete(workspaceId);
  }

  watchStatus(workspaceId) {
    const watcher = this.watchers.get(workspaceId);
    if (!watcher) return { workspaceId, active: false };
    return {
      workspaceId,
      active: watcher.active,
      paused: watcher.paused,
      autoPush: watcher.autoPush,
      debounceMs: watcher.debounceMs,
      lastEventAt: watcher.lastEventAt,
      lastPushAt: watcher.lastPushAt,
      lastError: watcher.lastError,
      pushInFlight: watcher.pushInFlight,
      watchMode: watcher.watchMode,
      lastScan: watcher.lastScan,
    };
  }

  async close() {
    this.closed = true;
    const pending = [];
    for (const watcher of this.watchers.values()) {
      if (watcher.currentPush) pending.push(watcher.currentPush);
    }
    for (const workspaceId of [...this.watchers.keys()]) this.watchStop(workspaceId);
    this.hashCaches.clear();
    await Promise.allSettled(pending);
  }
}

export const MIRROR_FOR_TEST = {
  simplePreview,
  globMatcher,
};
