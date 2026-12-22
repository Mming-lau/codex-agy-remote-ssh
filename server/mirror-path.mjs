import fs from "node:fs/promises";
import path from "node:path";
import { RemoteError } from "./errors.mjs";

const posix = path.posix;
const MAX_RELATIVE_PATH_LENGTH = 4096;

function unsafePath(message, details) {
  return new RemoteError("MIRROR_UNSAFE_PATH", message, details);
}

function isWithinDirectory(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === "" || (
    relative !== ".." &&
    !relative.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(relative)
  );
}

export function mirrorRelativeSegments(remoteRelativePath) {
  if (
    typeof remoteRelativePath !== "string" ||
    !remoteRelativePath ||
    remoteRelativePath.length > MAX_RELATIVE_PATH_LENGTH ||
    remoteRelativePath.includes("\0")
  ) {
    throw unsafePath("Mirror paths must be non-empty relative paths without NUL bytes", {
      path: String(remoteRelativePath || "").slice(0, 300),
    });
  }
  if (
    remoteRelativePath.includes("\\") ||
    remoteRelativePath.startsWith("/") ||
    posix.isAbsolute(remoteRelativePath) ||
    path.win32.isAbsolute(remoteRelativePath) ||
    /^[A-Za-z]:/u.test(remoteRelativePath)
  ) {
    throw unsafePath("Mirror paths cannot be absolute paths or contain backslashes", {
      path: remoteRelativePath,
    });
  }
  const segments = remoteRelativePath.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw unsafePath("Mirror paths must not contain empty segments, dot segments, or parent traversal", {
      path: remoteRelativePath,
    });
  }
  return segments;
}

export function mirrorLocalPath(root, remoteRelativePath) {
  const resolvedRoot = path.resolve(root);
  const segments = mirrorRelativeSegments(remoteRelativePath);
  const candidate = path.resolve(resolvedRoot, ...segments);
  if (!isWithinDirectory(resolvedRoot, candidate)) {
    throw unsafePath("Resolved mirror path escapes the local mirror directory", {
      path: remoteRelativePath,
      localPath: candidate,
      mirrorRoot: resolvedRoot,
    });
  }
  return candidate;
}

async function lstatMaybe(filePath) {
  try {
    return await fs.lstat(filePath);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") return null;
    throw error;
  }
}

async function ensureMirrorRoot(root) {
  const resolvedRoot = path.resolve(root);
  let stats;
  try {
    stats = await fs.lstat(resolvedRoot);
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new RemoteError("MIRROR_LOCAL_ROOT_MISSING", "The local mirror directory does not exist", {
        mirrorRoot: resolvedRoot,
      });
    }
    throw error;
  }
  if (stats.isSymbolicLink() || !stats.isDirectory()) {
    throw new RemoteError(
      "MIRROR_LOCAL_ROOT_UNSAFE",
      "The local mirror root must be a real directory, not a symbolic link",
      { mirrorRoot: resolvedRoot },
    );
  }
  return { resolvedRoot, realRoot: await fs.realpath(resolvedRoot) };
}

export async function safeMirrorLocalPath(
  root,
  remoteRelativePath,
  {
    createParents = false,
    requireKind = null,
    allowMissing = true,
  } = {},
) {
  const target = mirrorLocalPath(root, remoteRelativePath);
  const segments = mirrorRelativeSegments(remoteRelativePath);
  const { resolvedRoot, realRoot } = await ensureMirrorRoot(root);
  let current = resolvedRoot;

  for (const segment of segments.slice(0, -1)) {
    current = path.join(current, segment);
    let stats = await lstatMaybe(current);
    if (!stats) {
      if (!createParents) return target;
      try {
        await fs.mkdir(current);
      } catch (error) {
        if (error?.code !== "EEXIST") throw error;
      }
      stats = await fs.lstat(current);
    }
    if (stats.isSymbolicLink()) {
      throw new RemoteError(
        "MIRROR_LOCAL_SYMLINK",
        "Mirror operations refuse to traverse a symbolic link inside the local mirror",
        { path: remoteRelativePath, localPath: current },
      );
    }
    if (!stats.isDirectory()) {
      throw new RemoteError(
        "MIRROR_LOCAL_NOT_DIRECTORY",
        "A parent of the mirror file is not a real directory",
        { path: remoteRelativePath, localPath: current },
      );
    }
    const realCurrent = await fs.realpath(current);
    if (!isWithinDirectory(realRoot, realCurrent)) {
      throw unsafePath("A local mirror parent resolves outside the mirror directory", {
        path: remoteRelativePath,
        localPath: realCurrent,
        mirrorRoot: realRoot,
      });
    }
  }

  const stats = await lstatMaybe(target);
  if (stats?.isSymbolicLink()) {
    throw new RemoteError(
      "MIRROR_LOCAL_SYMLINK",
      "Mirror operations refuse to use a symbolic link as a mirrored file",
      { path: remoteRelativePath, localPath: target },
    );
  }
  if (stats) {
    const realTarget = await fs.realpath(target);
    if (!isWithinDirectory(realRoot, realTarget)) {
      throw unsafePath("A local mirror file resolves outside the mirror directory", {
        path: remoteRelativePath,
        localPath: realTarget,
        mirrorRoot: realRoot,
      });
    }
    if (requireKind === "file" && !stats.isFile()) {
      throw new RemoteError("MIRROR_LOCAL_NOT_FILE", "The mirror path is not a regular file", {
        path: remoteRelativePath,
        localPath: target,
      });
    }
    if (requireKind === "directory" && !stats.isDirectory()) {
      throw new RemoteError("MIRROR_LOCAL_NOT_DIRECTORY", "The mirror path is not a real directory", {
        path: remoteRelativePath,
        localPath: target,
      });
    }
  } else if (!allowMissing) {
    throw new RemoteError("MIRROR_LOCAL_MISSING", "The local mirror path does not exist", {
      path: remoteRelativePath,
      localPath: target,
    });
  }
  return target;
}

export async function safeMirrorDirectory(root, remoteRelativePath = ".", { create = false } = {}) {
  if (remoteRelativePath === ".") {
    const rootInfo = await ensureMirrorRoot(root);
    return rootInfo.resolvedRoot;
  }
  return safeMirrorLocalPath(root, remoteRelativePath, {
    createParents: create,
    requireKind: "directory",
    allowMissing: true,
  });
}
