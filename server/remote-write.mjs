import { randomUUID } from "node:crypto";
import path from "node:path";
import { RemoteError, mapSftpError } from "./errors.mjs";

const posix = path.posix;

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new RemoteError("CANCELLED", "Remote file write was cancelled");
  }
}

async function statOrMissing(api, remotePath) {
  try {
    return await api.stat(remotePath);
  } catch (error) {
    const mapped = mapSftpError(error, remotePath);
    if (mapped.code === "NOT_FOUND") return null;
    throw mapped;
  }
}

function conflict(remotePath, expected, current) {
  return new RemoteError(
    "REVISION_CONFLICT",
    "The remote file changed while saving; reload and compare before retrying",
    {
      path: remotePath,
      expectedSize: expected?.size ?? null,
      currentSize: current?.size ?? null,
      expectedMtime: expected?.mtime ?? null,
      currentMtime: current?.mtime ?? null,
    },
  );
}

function sameMetadata(left, right) {
  if (!left || !right) return left === right;
  return (
    Number(left.size ?? 0) === Number(right.size ?? 0) &&
    Number(left.mtime ?? 0) === Number(right.mtime ?? 0)
  );
}

async function readBounded(api, remotePath, length) {
  if (typeof api.readPartial === "function") {
    return api.readPartial(remotePath, 0, length);
  }
  const bytes = await api.readFile(remotePath);
  return bytes.subarray(0, length);
}

export async function atomicReplaceRemoteFile(
  api,
  remotePath,
  snapshot,
  content,
  { signal } = {},
) {
  if (!Buffer.isBuffer(content)) {
    throw new RemoteError("INVALID_ARGUMENT", "Atomic remote content must be a Buffer");
  }
  if (!remotePath || !posix.dirname(remotePath)) {
    throw new RemoteError("INVALID_PATH", "Atomic remote write requires a file path");
  }
  if (typeof api.renameOverwrite !== "function") {
    throw new RemoteError(
      "CAPABILITY_UNSUPPORTED",
      "The selected SFTP backend cannot replace files atomically",
      { backend: "sftp", capability: "atomicRename" },
    );
  }

  const expectedStat = snapshot?.stats || null;
  const expectedBytes = snapshot?.bytes || null;
  const temporary = `${remotePath}.remote-ssh-write-${randomUUID()}.tmp`;
  const mode = typeof expectedStat?.mode === "number"
    ? expectedStat.mode & 0o777
    : 0o666;

  try {
    throwIfAborted(signal);
    await api.writeFile(temporary, content, { mode });
    if (typeof api.setstat === "function" && typeof expectedStat?.mode === "number") {
      await api.setstat(temporary, { mode });
    }

    throwIfAborted(signal);
    const current = await statOrMissing(api, remotePath);
    if (!sameMetadata(expectedStat, current)) {
      throw conflict(remotePath, expectedStat, current);
    }
    if (expectedStat && expectedBytes) {
      const latest = await readBounded(api, remotePath, expectedBytes.length + 1);
      if (!latest.equals(expectedBytes)) {
        throw conflict(remotePath, expectedStat, current);
      }
    }

    throwIfAborted(signal);
    if (expectedStat) {
      await api.renameOverwrite(temporary, remotePath);
    } else {
      await api.rename(temporary, remotePath);
    }
  } finally {
    try {
      await api.unlink(temporary);
    } catch {
      // The temporary file may already be absent after a successful rename.
    }
  }
}
