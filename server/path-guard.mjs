import path from "node:path";
import { RemoteError, mapSftpError } from "./errors.mjs";
import { isWithinRoot, relativeRemotePath } from "./util.mjs";

const posix = path.posix;

function wrapOperation(api, operation, remotePath) {
  return api[operation](remotePath).catch((error) => {
    throw mapSftpError(error, remotePath);
  });
}

async function lstatMaybe(api, remotePath) {
  try {
    return await api.lstat(remotePath);
  } catch (error) {
    const mapped = mapSftpError(error, remotePath);
    if (mapped.code === "NOT_FOUND") return null;
    throw mapped;
  }
}

export function normalizeRemoteInput(root, input, { allowRoot = true } = {}) {
  if (typeof input !== "string" || input.length === 0 || input.length > 4096) {
    throw new RemoteError("INVALID_PATH", "路径必须是非空字符串且不超过 4096 个字符");
  }
  if (input.includes("\0")) {
    throw new RemoteError("INVALID_PATH", "路径包含非法空字符");
  }

  const normalizedInput = input.replaceAll("\\", "/");
  const candidate = normalizedInput.startsWith("/")
    ? posix.resolve(normalizedInput)
    : posix.resolve(root, normalizedInput);

  if (!isWithinRoot(root, candidate)) {
    throw new RemoteError("OUTSIDE_ROOT", "路径超出该连接允许访问的远程根目录", {
      requestedPath: input,
      root,
    });
  }
  if (!allowRoot && candidate === root) {
    throw new RemoteError("ROOT_PROTECTED", "不能对远程根目录执行该操作");
  }
  return candidate;
}

/**
 * Resolves a user path inside the configured root.
 *
 * Parent directories are always canonicalized so a symlinked ancestor cannot
 * escape the root. With followFinal=true, the final target is also resolved
 * and must remain in the root. With followFinal=false, operations such as
 * delete or rename act on the directory entry itself (including symlinks).
 */
export async function resolveSafePath(
  api,
  rootReal,
  input,
  { followFinal = false, mustExist = false, allowRoot = true } = {},
) {
  const lexical = normalizeRemoteInput(rootReal, input, { allowRoot });
  if (lexical === rootReal) {
    if (mustExist) {
      const rootStat = await wrapOperation(api, "stat", rootReal);
      if (!isDirectoryMode(rootStat.mode)) {
        throw new RemoteError("NOT_A_DIRECTORY", "配置的工作区根目录不是目录");
      }
    }
    return { abs: rootReal, opPath: rootReal, rel: "." };
  }

  let ancestor = posix.dirname(lexical);
  const missingSegments = [];
  let canonicalAncestor = null;

  while (true) {
    if (!isWithinRoot(rootReal, ancestor)) {
      throw new RemoteError("OUTSIDE_ROOT", "路径的上级目录超出允许的远程根目录", {
        requestedPath: input,
        root: rootReal,
      });
    }

    try {
      const realAncestor = await api.realpath(ancestor);
      if (!isWithinRoot(rootReal, realAncestor)) {
        throw new RemoteError("SYMLINK_ESCAPE", "路径通过符号链接指向允许的根目录之外", {
          requestedPath: input,
          resolvedPath: realAncestor,
          root: rootReal,
        });
      }
      const ancestorStat = await api.stat(realAncestor);
      if (!isDirectoryMode(ancestorStat.mode)) {
        throw new RemoteError("NOT_A_DIRECTORY", "路径的上级不是目录", {
          requestedPath: input,
          parent: realAncestor,
        });
      }
      canonicalAncestor = realAncestor;
      break;
    } catch (error) {
      const mapped = mapSftpError(error, ancestor);
      if (mapped.code !== "NOT_FOUND" || ancestor === rootReal) throw mapped;
      missingSegments.unshift(posix.basename(ancestor));
      ancestor = posix.dirname(ancestor);
    }
  }

  const safeParent = posix.join(canonicalAncestor, ...missingSegments);
  const abs = posix.join(safeParent, posix.basename(lexical));
  if (!isWithinRoot(rootReal, abs)) {
    throw new RemoteError("OUTSIDE_ROOT", "解析后的路径超出允许的远程根目录", {
      requestedPath: input,
      root: rootReal,
    });
  }

  const entryStats = await lstatMaybe(api, abs);
  let opPath = abs;

  if (followFinal && entryStats) {
    let realTarget;
    try {
      realTarget = await api.realpath(abs);
    } catch (error) {
      const mapped = mapSftpError(error, abs);
      if (mapped.code === "NOT_FOUND") {
        throw new RemoteError("DANGLING_SYMLINK", "远程符号链接指向不存在的目标", {
          requestedPath: input,
          path: abs,
        });
      }
      throw mapped;
    }

    if (!isWithinRoot(rootReal, realTarget)) {
      throw new RemoteError("SYMLINK_ESCAPE", "符号链接目标位于允许的根目录之外", {
        requestedPath: input,
        resolvedPath: realTarget,
        root: rootReal,
      });
    }
    opPath = realTarget;
  } else if (!entryStats && mustExist) {
    throw new RemoteError("NOT_FOUND", "远程路径不存在", {
      requestedPath: input,
      path: abs,
    });
  }

  return {
    abs,
    opPath,
    rel: relativeRemotePath(rootReal, abs),
    entryStats,
  };
}

export function isDirectoryMode(mode) {
  return typeof mode === "number" && (mode & 0o170000) === 0o040000;
}

export function isSymlinkMode(mode) {
  return typeof mode === "number" && (mode & 0o170000) === 0o120000;
}

export function isRegularFileMode(mode) {
  return typeof mode === "number" && (mode & 0o170000) === 0o100000;
}

export function entryTypeFromMode(mode, longname = "") {
  if (isSymlinkMode(mode)) return "symlink";
  if (isDirectoryMode(mode)) return "directory";
  if (isRegularFileMode(mode)) return "file";
  if (longname.startsWith("d")) return "directory";
  if (longname.startsWith("l")) return "symlink";
  if (longname.startsWith("-")) return "file";
  return "other";
}

export async function ensureDirectoryPath(api, rootReal, relativePath) {
  const normalized = posix.normalize((relativePath || ".").replaceAll("\\", "/"));
  if (normalized === ".") return rootReal;
  if (normalized.startsWith("/") || normalized === ".." || normalized.startsWith("../")) {
    throw new RemoteError("INVALID_PATH", "创建目录时只接受根目录内的相对路径");
  }

  let current = rootReal;
  for (const segment of normalized.split("/").filter(Boolean)) {
    const next = posix.join(current, segment);
    let entryStats = await lstatMaybe(api, next);
    if (!entryStats) {
      try {
        await api.mkdir(next);
      } catch (error) {
        const mapped = mapSftpError(error, next);
        if (mapped.code !== "ALREADY_EXISTS" && !(await lstatMaybe(api, next))) throw mapped;
      }
      entryStats = await lstatMaybe(api, next);
    }
    if (!entryStats) {
      throw new RemoteError("IO_ERROR", "无法创建远程目录", { remotePath: next });
    }

    const realCurrent = await api.realpath(next);
    if (!isWithinRoot(rootReal, realCurrent)) {
      throw new RemoteError("SYMLINK_ESCAPE", "目录路径通过符号链接指向允许的根目录之外", {
        resolvedPath: realCurrent,
        root: rootReal,
      });
    }
    const targetStats = await api.stat(realCurrent);
    if (!isDirectoryMode(targetStats.mode)) {
      throw new RemoteError("NOT_A_DIRECTORY", "路径的上级不是目录", { remotePath: next });
    }
    current = realCurrent;
  }
  return current;
}
