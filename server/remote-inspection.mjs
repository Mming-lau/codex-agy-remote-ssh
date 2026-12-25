import path from "node:path";
import { RemoteError, mapSftpError } from "./errors.mjs";
import {
  entryTypeFromMode,
  resolveSafePath,
} from "./path-guard.mjs";

const posix = path.posix;
const DEFAULT_USAGE_DEPTH = 4;
const MAX_USAGE_DEPTH = 8;
const DEFAULT_USAGE_ENTRIES = 5000;
const MAX_USAGE_ENTRIES = 100000;
const DEFAULT_TOP_ITEMS = 20;
const MAX_TOP_ITEMS = 100;

function throwIfAborted(signal, message = "Remote operation was cancelled") {
  if (signal?.aborted) throw new RemoteError("CANCELLED", message);
}

function boundedInteger(value, fallback, minimum, maximum, name) {
  const number = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new RemoteError("INVALID_ARGUMENT", `${name} must be between ${minimum} and ${maximum}`);
  }
  return number;
}

function trackTop(list, item, limit, compare) {
  let index = list.length;
  while (index > 0 && compare(item, list[index - 1]) < 0) index -= 1;
  if (index < limit) {
    list.splice(index, 0, item);
    if (list.length > limit) list.pop();
  }
}

export async function directoryUsage(session, remotePath, {
  maxDepth = DEFAULT_USAGE_DEPTH,
  maxEntries = DEFAULT_USAGE_ENTRIES,
  maxTop = DEFAULT_TOP_ITEMS,
  signal,
} = {}) {
  const depthLimit = boundedInteger(maxDepth, DEFAULT_USAGE_DEPTH, 0, MAX_USAGE_DEPTH, "maxDepth");
  const entryLimit = boundedInteger(maxEntries, DEFAULT_USAGE_ENTRIES, 1, MAX_USAGE_ENTRIES, "maxEntries");
  const topLimit = boundedInteger(maxTop, DEFAULT_TOP_ITEMS, 1, MAX_TOP_ITEMS, "maxTop");
  throwIfAborted(signal, "Remote directory usage calculation was cancelled");
  const startedAt = Date.now();
  const target = await resolveSafePath(session.api, session.rootReal, remotePath || ".", {
    followFinal: true,
    mustExist: true,
    allowRoot: true,
  });
  const rootStats = await session.api.stat(target.opPath);
  if (entryTypeFromMode(rootStats.mode) !== "directory") {
    throw new RemoteError("NOT_A_DIRECTORY", "Directory usage requires a directory path", {
      path: target.rel,
    });
  }
  const topFiles = [];
  const topDirectories = [];
  const warnings = [];
  const truncationReasons = new Set();
  let totalBytes = 0;
  let totalFiles = 0;
  let totalDirectories = 0;
  let entriesVisited = 0;
  let symlinksSkipped = 0;
  let specialSkipped = 0;
  let truncated = false;

  const displayPath = (scanRelative) => {
    if (target.rel === ".") return scanRelative;
    return scanRelative === "." ? target.rel : posix.join(target.rel, scanRelative);
  };
  const visit = async (absoluteDirectory, scanRelative, depth) => {
    if (entriesVisited >= entryLimit) {
      truncated = true;
      truncationReasons.add("max-entries");
      return { bytes: 0, files: 0 };
    }
    let listing;
    try {
      listing = await session.api.readdir(absoluteDirectory);
    } catch (error) {
      const mapped = mapSftpError(error, absoluteDirectory);
      if (depth === 0) throw mapped;
      warnings.push({
        path: displayPath(scanRelative),
        code: mapped.code,
        message: String(mapped.message || "Could not list directory").slice(0, 300),
      });
      return { bytes: 0, files: 0 };
    }
    let bytes = 0;
    let files = 0;
    for (const item of listing) {
      throwIfAborted(signal, "Remote directory usage calculation was cancelled");
      const name = item?.filename;
      if (!name || name === "." || name === "..") continue;
      const childRelative = scanRelative === "." ? name : posix.join(scanRelative, name);
      if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
        warnings.push({
          path: displayPath(scanRelative),
          code: "INVALID_PATH",
          message: "Skipped an unsafe remote entry name",
        });
        continue;
      }
      if (entriesVisited >= entryLimit) {
        truncated = true;
        truncationReasons.add("max-entries");
        break;
      }
      entriesVisited += 1;
      const childAbsolute = posix.join(absoluteDirectory, name);
      let attrs = item.attrs;
      if (!attrs || typeof attrs.mode !== "number") {
        try {
          attrs = await session.api.lstat(childAbsolute);
        } catch (error) {
          const mapped = mapSftpError(error, childAbsolute);
          warnings.push({
            path: displayPath(childRelative),
            code: mapped.code,
            message: String(mapped.message || "Could not inspect entry").slice(0, 300),
          });
          continue;
        }
      }
      const type = entryTypeFromMode(attrs.mode, item.longname || "");
      if (type === "symlink") {
        symlinksSkipped += 1;
        continue;
      }
      if (type === "directory") {
        totalDirectories += 1;
        if (depth >= depthLimit) {
          truncated = true;
          truncationReasons.add("max-depth");
          continue;
        }
        if (entriesVisited >= entryLimit) {
          truncated = true;
          truncationReasons.add("max-entries");
          break;
        }
        const sub = await visit(childAbsolute, childRelative, depth + 1);
        bytes += sub.bytes;
        files += sub.files;
        trackTop(
          topDirectories,
          { path: displayPath(childRelative), bytes: sub.bytes, files: sub.files },
          topLimit,
          (left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path),
        );
        continue;
      }
      if (type !== "file") {
        specialSkipped += 1;
        continue;
      }
      const rawSize = Number(attrs.size);
      const size = Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : 0;
      totalBytes += size;
      totalFiles += 1;
      bytes += size;
      files += 1;
      trackTop(
        topFiles,
        { path: displayPath(childRelative), bytes: size },
        topLimit,
        (left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path),
      );
    }
    return { bytes, files };
  };

  await visit(target.opPath, ".", 0);
  const reasons = [...truncationReasons];
  return {
    connectionId: session.connectionId,
    workspaceId: session.workspaceId,
    path: target.rel,
    totalBytes,
    totalFiles,
    totalDirectories,
    entriesVisited,
    symlinksSkipped,
    specialFilesSkipped: specialSkipped,
    topFiles,
    topDirectories,
    warnings,
    warningCount: warnings.length,
    truncated: truncated || warnings.length > 0,
    truncationReasons: reasons,
    partial: warnings.length > 0,
    limits: { maxDepth: depthLimit, maxEntries: entryLimit, maxTop: topLimit },
    notice: truncated
      ? "Directory usage stopped at a configured limit; totals cover only the inspected portion."
      : warnings.length > 0
        ? "Some remote entries could not be inspected; totals are partial."
        : null,
    durationMs: Date.now() - startedAt,
  };
}
