import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { RemoteError, mapSftpError } from "./errors.mjs";
import {
  ensureDirectoryPath,
  entryTypeFromMode,
  resolveSafePath,
} from "./path-guard.mjs";

const posix = path.posix;
const CHUNK_BYTES = 1024 * 1024;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
const MAX_COPY_BYTES = 32 * 1024 * 1024 * 1024;
const DEFAULT_MAX_ENTRIES = 50000;
const MAX_COPY_ENTRIES = 100000;
const MAX_COPY_DEPTH = 50;

export const REMOTE_COPY_LIMITS = Object.freeze({
  defaultMaxBytes: DEFAULT_MAX_BYTES,
  maxBytes: MAX_COPY_BYTES,
  defaultMaxEntries: DEFAULT_MAX_ENTRIES,
  maxEntries: MAX_COPY_ENTRIES,
  maxDepth: MAX_COPY_DEPTH,
  chunkBytes: CHUNK_BYTES,
});

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new RemoteError("CANCELLED", "Remote path copy was cancelled");
  }
}

function boundedInteger(value, fallback, minimum, maximum, name) {
  const number = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new RemoteError("INVALID_ARGUMENT", `${name} must be between ${minimum} and ${maximum}`);
  }
  return number;
}

function statsFingerprint(stats) {
  return {
    size: Number(stats?.size || 0),
    mtime: Number(stats?.mtime || 0),
    mode: Number(stats?.mode || 0),
  };
}

async function hashRemoteFile(api, remotePath, signal) {
  const handle = await api.open(remotePath, "r");
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let position = 0;
  let size = 0;
  try {
    for (;;) {
      throwIfAborted(signal);
      const bytesRead = await api.read(handle, buffer, 0, buffer.length, position);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead));
      position += bytesRead;
      size += bytesRead;
    }
    return { sha256: hash.digest("hex"), size };
  } finally {
    await api.close(handle).catch(() => {});
  }
}

async function cleanupCreatedEntries(api, createdFiles, createdDirectories) {
  for (let index = createdFiles.length - 1; index >= 0; index -= 1) {
    const entry = createdFiles[index];
    try {
      const stats = await api.lstat(entry.path);
      if (Number(stats.size || 0) !== entry.bytes) continue;
      const current = await hashRemoteFile(api, entry.path, null).catch(() => null);
      if (current?.size === entry.bytes && current.sha256 === entry.sha256) {
        await api.unlink(entry.path).catch(() => {});
      }
    } catch {
      // A concurrently removed or replaced entry is left untouched.
    }
  }
  for (let index = createdDirectories.length - 1; index >= 0; index -= 1) {
    await api.rmdir(createdDirectories[index]).catch(() => {});
  }
}

async function scanDirectory(api, absoluteRoot, {
  maxEntries,
  maxDepth,
  maxBytes,
  skipSymlinks,
  signal,
}) {
  const directories = [];
  const files = [];
  const skippedSymlinks = [];
  let totalBytes = 0;
  let entries = 0;

  const visit = async (absolutePath, relativePath, depth) => {
    throwIfAborted(signal);
    if (depth > maxDepth) {
      throw new RemoteError(
        "COPY_RESOURCE_LIMIT",
        "Remote directory copy exceeds the configured depth limit",
        { path: relativePath, maxDepth },
      );
    }
    const listing = await api.readdir(absolutePath);
    for (const item of listing) {
      if (!item?.filename || item.filename === "." || item.filename === "..") continue;
      if (item.filename.includes("/") || item.filename.includes("\\") || item.filename.includes("\0")) {
        throw new RemoteError("INVALID_PATH", "Remote directory contains an unsafe entry name", {
          path: relativePath,
        });
      }
      entries += 1;
      if (entries > maxEntries) {
        throw new RemoteError(
          "COPY_RESOURCE_LIMIT",
          "Remote directory copy exceeds the configured entry limit",
          { maxEntries },
        );
      }
      const childAbsolute = posix.join(absolutePath, item.filename);
      const childRelative = relativePath === "." ? item.filename : posix.join(relativePath, item.filename);
      const type = entryTypeFromMode(item.attrs?.mode, item.longname);
      if (type === "symlink") {
        if (!skipSymlinks) {
          throw new RemoteError(
            "COPY_SYMLINK_UNSUPPORTED",
            "Remote directory contains a symbolic link; pass skipSymlinks=true to omit links explicitly",
            { path: childRelative },
          );
        }
        skippedSymlinks.push(childRelative);
        continue;
      }
      if (type === "directory") {
        directories.push({ source: childAbsolute, relative: childRelative });
        await visit(childAbsolute, childRelative, depth + 1);
        continue;
      }
      if (type !== "file") {
        throw new RemoteError(
          "COPY_SPECIAL_FILE_UNSUPPORTED",
          "Remote directory contains a non-file entry that cannot be copied safely",
          { path: childRelative, type },
        );
      }
      const size = Number(item.attrs?.size || 0);
      totalBytes += size;
      if (totalBytes > maxBytes) {
        throw new RemoteError(
          "COPY_RESOURCE_LIMIT",
          "Remote directory copy exceeds the configured byte limit",
          { maxBytes, totalBytes },
        );
      }
      files.push({
        source: childAbsolute,
        relative: childRelative,
        size,
        stats: item.attrs,
      });
    }
  };

  await visit(absoluteRoot, ".", 0);
  return {
    directories,
    files,
    skippedSymlinks,
    totalBytes,
    entries,
  };
}

async function copyFile(session, source, target, {
  maxBytes,
  verifySource,
  expectedTargetRevision,
  overwrite,
  signal,
}) {
  const statsBefore = statsFingerprint(source.entryStats);
  if (statsBefore.size > maxBytes) {
    throw new RemoteError("FILE_TOO_LARGE", "Remote copy source exceeds the configured byte limit", {
      path: source.rel,
      size: statsBefore.size,
      maxBytes,
    });
  }

  let replacedRevision = null;
  if (target.entryStats) {
    if (!overwrite) {
      throw new RemoteError("ALREADY_EXISTS", "Copy target already exists", {
        path: target.rel,
      });
    }
    if (entryTypeFromMode(target.entryStats.mode) !== "file") {
      throw new RemoteError("INVALID_COPY", "Only an existing regular file can be replaced", {
        path: target.rel,
      });
    }
    if (typeof expectedTargetRevision !== "string" || !expectedTargetRevision) {
      throw new RemoteError(
        "CONFIRMATION_REQUIRED",
        "Overwriting an existing file requires expectedTargetRevision and confirm=true",
        { path: target.rel },
      );
    }
    const current = await hashRemoteFile(session.api, target.opPath, signal);
    if (current.sha256 !== expectedTargetRevision) {
      throw new RemoteError("REVISION_CONFLICT", "Copy target changed before overwrite", {
        path: target.rel,
        expectedRevision: expectedTargetRevision,
        currentRevision: current.sha256,
      });
    }
    replacedRevision = current.sha256;
  }

  const directory = posix.dirname(target.opPath);
  const temporary = posix.join(
    directory,
    `.${posix.basename(target.opPath)}.copy-${randomUUID().slice(0, 12)}.tmp`,
  );
  let sourceHandle = null;
  let targetHandle = null;
  let copiedBytes = 0;
  const copyHash = createHash("sha256");
  try {
    sourceHandle = await session.api.open(source.opPath, "r");
    targetHandle = await session.api.open(temporary, "w");
    const buffer = Buffer.allocUnsafe(CHUNK_BYTES);
    while (copiedBytes < statsBefore.size) {
      throwIfAborted(signal);
      const bytesRead = await session.api.read(
        sourceHandle,
        buffer,
        0,
        Math.min(buffer.length, statsBefore.size - copiedBytes),
        copiedBytes,
      );
      if (!bytesRead) break;
      await session.api.write(targetHandle, buffer, 0, bytesRead, copiedBytes);
      copyHash.update(buffer.subarray(0, bytesRead));
      copiedBytes += bytesRead;
    }
    await session.api.close(sourceHandle);
    sourceHandle = null;
    await session.api.close(targetHandle);
    targetHandle = null;
    if (copiedBytes !== statsBefore.size) {
      throw new RemoteError("COPY_SOURCE_CHANGED", "Copy source changed while it was being read", {
        path: source.rel,
        expectedBytes: statsBefore.size,
        copiedBytes,
      });
    }
    const copiedSha256 = copyHash.digest("hex");
    if (verifySource) {
      const current = await hashRemoteFile(session.api, source.opPath, signal);
      if (current.size !== copiedBytes || current.sha256 !== copiedSha256) {
        throw new RemoteError("COPY_SOURCE_CHANGED", "Copy source changed while it was being read", {
          path: source.rel,
          expectedRevision: copiedSha256,
          currentRevision: current.sha256,
        });
      }
    } else {
      const after = statsFingerprint(await session.api.stat(source.opPath));
      if (
        after.size !== statsBefore.size ||
        after.mtime !== statsBefore.mtime ||
        after.mode !== statsBefore.mode
      ) {
        throw new RemoteError("COPY_SOURCE_CHANGED", "Copy source metadata changed while it was being read", {
          path: source.rel,
        });
      }
    }
    if (Number.isInteger(source.entryStats?.mode) && typeof session.api.setstat === "function") {
      await session.api.setstat(temporary, { mode: source.entryStats.mode & 0o777 }).catch(() => {});
    }
    if (target.entryStats) {
      if (typeof session.api.renameOverwrite === "function") {
        await session.api.renameOverwrite(temporary, target.opPath);
      } else {
        await session.api.rename(temporary, target.opPath);
      }
    } else {
      const appeared = await session.api.lstat(target.opPath).catch(() => null);
      if (appeared) {
        throw new RemoteError("ALREADY_EXISTS", "Copy target appeared while the file was being copied", {
          path: target.rel,
        });
      }
      await session.api.rename(temporary, target.opPath);
    }
    return {
      bytes: copiedBytes,
      sha256: copiedSha256,
      sourceVerified: verifySource === true,
      sourceMetadataVerified: true,
      replacedRevision,
    };
  } catch (error) {
    if (sourceHandle !== null) await session.api.close(sourceHandle).catch(() => {});
    if (targetHandle !== null) await session.api.close(targetHandle).catch(() => {});
    await session.api.unlink(temporary).catch(() => {});
    if (error instanceof RemoteError) throw error;
    throw mapSftpError(error, source.opPath);
  }
}

export async function copyRemotePath(session, sourcePath, targetPath, {
  recursive = false,
  createParents = true,
  overwrite = false,
  skipSymlinks = false,
  expectedTargetRevision,
  confirm = false,
  maxBytes = DEFAULT_MAX_BYTES,
  maxEntries = DEFAULT_MAX_ENTRIES,
  maxDepth = 20,
  verifySource = true,
  signal,
} = {}) {
  const byteLimit = boundedInteger(maxBytes, DEFAULT_MAX_BYTES, 1, MAX_COPY_BYTES, "maxBytes");
  const entryLimit = boundedInteger(maxEntries, DEFAULT_MAX_ENTRIES, 1, MAX_COPY_ENTRIES, "maxEntries");
  const depthLimit = boundedInteger(maxDepth, 20, 0, MAX_COPY_DEPTH, "maxDepth");
  if (overwrite && confirm !== true) {
    throw new RemoteError("CONFIRMATION_REQUIRED", "Overwriting a copy target requires confirm=true");
  }
  throwIfAborted(signal);
  const source = await resolveSafePath(session.api, session.rootReal, sourcePath, {
    followFinal: false,
    mustExist: true,
    allowRoot: false,
  });
  let target = await resolveSafePath(session.api, session.rootReal, targetPath, {
    followFinal: false,
    mustExist: false,
    allowRoot: false,
  });
  if (source.abs === target.abs) {
    throw new RemoteError("SAME_PATH", "Source and target are the same path");
  }
  if (target.abs.startsWith(`${source.abs}/`)) {
    throw new RemoteError("INVALID_COPY", "Cannot copy a directory into itself");
  }
  if (createParents && !target.entryStats) {
    const parent = posix.dirname(target.rel);
    await ensureDirectoryPath(session.api, session.rootReal, parent === "." ? "." : parent);
    target = await resolveSafePath(session.api, session.rootReal, targetPath, {
      followFinal: false,
      mustExist: false,
      allowRoot: false,
    });
  }
  const sourceType = entryTypeFromMode(source.entryStats.mode);
  if (sourceType === "directory") {
    if (!recursive) {
      throw new RemoteError("IS_DIRECTORY", "Copying a directory requires recursive=true", {
        path: source.rel,
      });
    }
    if (target.entryStats) {
      throw new RemoteError("ALREADY_EXISTS", "Directory copy requires a target that does not exist", {
        path: target.rel,
      });
    }
    const scan = await scanDirectory(session.api, source.abs, {
      maxEntries: entryLimit,
      maxDepth: depthLimit,
      maxBytes: byteLimit,
      skipSymlinks,
      signal,
    });
    const createdDirectories = [];
    const createdFiles = [];
    let copiedFiles = 0;
    let copiedBytes = 0;
    try {
      throwIfAborted(signal);
      await session.api.mkdir(target.abs);
      createdDirectories.push(target.abs);
      for (const directory of scan.directories) {
        throwIfAborted(signal);
        const createdDirectory = posix.join(target.abs, directory.relative);
        await session.api.mkdir(createdDirectory);
        createdDirectories.push(createdDirectory);
      }
      for (const file of scan.files) {
        const fileTarget = {
          abs: posix.join(target.abs, file.relative),
          opPath: posix.join(target.abs, file.relative),
          rel: target.rel === "." ? file.relative : posix.join(target.rel, file.relative),
          entryStats: null,
        };
        const copied = await copyFile(
          session,
          {
            abs: file.source,
            opPath: file.source,
            rel: source.rel === "." ? file.relative : posix.join(source.rel, file.relative),
            entryStats: file.stats,
          },
          fileTarget,
          {
            maxBytes: byteLimit,
            verifySource,
            expectedTargetRevision: null,
            overwrite: false,
            signal,
          },
        );
        copiedFiles += 1;
        copiedBytes += copied.bytes;
        createdFiles.push({
          path: fileTarget.abs,
          bytes: copied.bytes,
          sha256: copied.sha256,
        });
      }
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        source: source.rel,
        target: target.rel,
        kind: "directory",
        copied: true,
        recursive: true,
        filesCopied: copiedFiles,
        directoriesCreated: scan.directories.length + 1,
        skippedSymlinks: scan.skippedSymlinks,
        skippedSymlinkCount: scan.skippedSymlinks.length,
        bytesCopied: copiedBytes,
        entriesScanned: scan.entries,
        sourceVerified: verifySource,
        limits: {
          maxBytes: byteLimit,
          maxEntries: entryLimit,
          maxDepth: depthLimit,
        },
      };
    } catch (error) {
      await cleanupCreatedEntries(session.api, createdFiles, createdDirectories);
      throw error;
    }
  }
  if (sourceType !== "file") {
    throw new RemoteError(
      "COPY_SPECIAL_FILE_UNSUPPORTED",
      "Only regular files and directories can be copied",
      { path: source.rel, type: sourceType },
    );
  }
  if (!target.entryStats && createParents) {
    // The parent was created above; resolveSafePath returned the final target.
  }
  const copied = await copyFile(session, source, target, {
    maxBytes: byteLimit,
    verifySource,
    expectedTargetRevision,
    overwrite,
    signal,
  });
  return {
    connectionId: session.connectionId,
    workspaceId: session.workspaceId,
    source: source.rel,
    target: target.rel,
    kind: "file",
    copied: true,
    recursive: false,
    filesCopied: 1,
    directoriesCreated: 0,
    skippedSymlinks: [],
    skippedSymlinkCount: 0,
    bytesCopied: copied.bytes,
    sha256: copied.sha256,
    replacedRevision: copied.replacedRevision,
    sourceVerified: copied.sourceVerified,
    limits: {
      maxBytes: byteLimit,
      maxEntries: entryLimit,
      maxDepth: depthLimit,
    },
  };
}
