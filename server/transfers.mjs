import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { RemoteError, mapSftpError } from "./errors.mjs";
import { entryTypeFromMode, isDirectoryMode, resolveSafePath } from "./path-guard.mjs";

const posix = path.posix;
const DEFAULT_MAX_TRANSFER_BYTES = 256 * 1024 * 1024;
const MAX_TRANSFER_BYTES = 32 * 1024 * 1024 * 1024;
const MAX_CHUNK_BYTES = 1024 * 1024;
const MAX_JOBS = 100;
const MAX_ACTIVE_JOBS = 32;
const MAX_ACTIVE_PER_WORKSPACE = 8;
const MAX_PENDING_OPERATIONS = 64;

function boundedMax(value) {
  if (value === undefined || value === null) return DEFAULT_MAX_TRANSFER_BYTES;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > MAX_TRANSFER_BYTES) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `Transfer limit must be between 1 and ${MAX_TRANSFER_BYTES} bytes`,
    );
  }
  return number;
}

function decodeBase64(value) {
  if (typeof value !== "string") {
    throw new RemoteError("INVALID_ARGUMENT", "Transfer data must be base64 text");
  }
  const compact = value.replace(/\s+/gu, "");
  if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(compact) || compact.length % 4 !== 0) {
    throw new RemoteError("INVALID_ARGUMENT", "Transfer data is not valid base64");
  }
  const bytes = Buffer.from(compact, "base64");
  if (bytes.length > MAX_CHUNK_BYTES) {
    throw new RemoteError(
      "TRANSFER_CHUNK_TOO_LARGE",
      `A transfer chunk may not exceed ${MAX_CHUNK_BYTES} bytes`,
    );
  }
  return bytes;
}

function transferView(job) {
  const sha256 = job.sha256
    || (job.state === "active" && job.hash ? job.hash.copy().digest("hex") : null);
  return {
    transferId: job.id,
    kind: job.kind,
    connectionId: job.connectionId,
    workspaceId: job.workspaceId,
    path: job.path,
    state: job.state,
    bytes: job.offset,
    totalBytes: job.totalBytes,
    chunkBytes: job.bytesThisCall || 0,
    revision: job.targetRevision || null,
    sha256,
    result: job.result || null,
    error: job.error || null,
    cleanupPending: job.cleanupPending === true,
  };
}

export class TransferService {
  constructor({ manager, maxTransferBytes = DEFAULT_MAX_TRANSFER_BYTES }) {
    this.manager = manager;
    this.maxTransferBytes = boundedMax(maxTransferBytes);
    this.jobs = new Map();
    this.queued = Promise.resolve();
    this.pendingOperations = 0;
  }

  _runSerial(operation, { allowWhenFull = false } = {}) {
    if (!allowWhenFull && this.pendingOperations >= MAX_PENDING_OPERATIONS) {
      return Promise.reject(new RemoteError(
        "TRANSFER_BACKPRESSURE",
        "The transfer operation queue is full; retry after an active operation completes",
        { maxPendingOperations: MAX_PENDING_OPERATIONS },
      ));
    }
    if (!allowWhenFull) this.pendingOperations += 1;
    const run = this.queued.then(operation, operation);
    this.queued = run.catch(() => {}).finally(() => {
      if (!allowWhenFull) this.pendingOperations = Math.max(0, this.pendingOperations - 1);
    });
    return run;
  }

  _pruneFinished() {
    if (this.jobs.size < MAX_JOBS) return;
    const finished = [...this.jobs.values()]
      .filter((job) => job.state !== "active" && job.cleanupPending !== true)
      .sort((left, right) => (left.finishedAt || left.createdAt || 0) - (right.finishedAt || right.createdAt || 0));
    while (this.jobs.size >= MAX_JOBS && finished.length) {
      const oldest = finished.shift();
      this.jobs.delete(oldest.id);
    }
  }

  _assertCapacity(workspaceId) {
    this._pruneFinished();
    const active = [...this.jobs.values()].filter((job) => job.state === "active");
    const workspaceActive = active.filter((job) => job.workspaceId === workspaceId).length;
    if (active.length >= MAX_ACTIVE_JOBS || workspaceActive >= MAX_ACTIVE_PER_WORKSPACE || this.jobs.size >= MAX_JOBS) {
      throw new RemoteError(
        "TRANSFER_BACKPRESSURE",
        "The transfer job limit is full; finish or cancel an active transfer before starting another",
        {
          maxActiveJobs: MAX_ACTIVE_JOBS,
          maxActivePerWorkspace: MAX_ACTIVE_PER_WORKSPACE,
          maxJobs: MAX_JOBS,
          activeJobs: active.length,
          workspaceActiveJobs: workspaceActive,
        },
      );
    }
  }

  snapshot() {
    const jobs = [...this.jobs.values()];
    return {
      total: jobs.length,
      active: jobs.filter((job) => job.state === "active").length,
      pendingOperations: this.pendingOperations,
      maxJobs: MAX_JOBS,
      maxActiveJobs: MAX_ACTIVE_JOBS,
      maxActivePerWorkspace: MAX_ACTIVE_PER_WORKSPACE,
      maxPendingOperations: MAX_PENDING_OPERATIONS,
      maxTransferBytes: this.maxTransferBytes,
    };
  }

  async _remoteRevision(session, absolutePath) {
    const handle = await session.api.open(absolutePath, "r");
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(256 * 1024);
    try {
      let position = 0;
      for (;;) {
        const bytesRead = await session.api.read(handle, buffer, 0, buffer.length, position);
        if (!bytesRead) break;
        hash.update(buffer.subarray(0, bytesRead));
        position += bytesRead;
      }
      return hash.digest("hex");
    } finally {
      await session.api.close(handle).catch(() => {});
    }
  }

  async _inspectTarget(session, remotePath, { mustExist = false } = {}) {
    const target = await resolveSafePath(session.api, session.rootReal, remotePath, {
      followFinal: true,
      mustExist,
      allowRoot: false,
    });
    let stats = null;
    try {
      stats = await session.api.stat(target.opPath);
    } catch (error) {
      const mapped = mapSftpError(error, target.abs);
      if (mapped.code !== "NOT_FOUND") throw mapped;
    }
    if (stats && isDirectoryMode(stats.mode)) {
      throw new RemoteError("IS_DIRECTORY", "Transfer target is a directory", { path: target.rel });
    }
    return { target, stats };
  }

  async _cleanupTemp(job, { reuseTransport = null } = {}) {
    if (!job.tempOpPath) return;
    const operation = async (session) => {
      await session.api.unlink(job.tempOpPath).catch(() => {});
    };
    try {
      if (reuseTransport) await operation(reuseTransport);
      else {
        const current = this.manager.sessions.get(job.connectionId);
        if (!current) {
          job.cleanupPending = true;
          return;
        }
        await this.manager._withWorkspace(job.workspaceId, operation);
      }
      job.cleanupPending = false;
      job.tempOpPath = null;
    } catch {
      job.cleanupPending = true;
    }
  }

  async uploadStart(connectionId, remotePath, {
    expectedRevision,
    overwrite = false,
    size = null,
    maxBytes,
    signal,
  } = {}) {
    return this._runSerial(async () => this.manager._withWorkspaceWrite(connectionId, async (session) => {
      const limit = boundedMax(maxBytes ?? this.maxTransferBytes);
      if (size !== null && size !== undefined) {
        if (!Number.isInteger(size) || size < 0 || size > limit) {
          throw new RemoteError("FILE_TOO_LARGE", "Upload exceeds the configured transfer limit", {
            size,
            maxBytes: limit,
          });
        }
      }
      this._assertCapacity(session.workspaceId);
      const { target, stats } = await this._inspectTarget(session, remotePath);
      const existing = Boolean(stats);
      const currentRevision = existing ? await this._remoteRevision(session, target.opPath) : null;
      if (expectedRevision === null) {
        if (existing) {
          throw new RemoteError("REVISION_CONFLICT", "Upload target already exists", {
            path: target.rel,
            currentRevision,
          });
        }
      } else if (expectedRevision !== undefined) {
        if (!existing || currentRevision !== expectedRevision) {
          throw new RemoteError("REVISION_CONFLICT", "Remote file changed before upload started", {
            path: target.rel,
            expectedRevision,
            currentRevision,
          });
        }
      } else if (existing && overwrite !== true) {
        throw new RemoteError("CONFIRMATION_REQUIRED", "Overwriting an existing remote file requires overwrite=true or expectedRevision", {
          path: target.rel,
          currentRevision,
        });
      }
      if (signal?.aborted) throw new RemoteError("CANCELLED", "Upload was cancelled");
      const id = randomUUID();
      const directory = posix.dirname(target.opPath);
      const tempOpPath = posix.join(directory, `.${posix.basename(target.opPath)}.remote-ssh-${id}.tmp`);
      const handle = await session.api.open(tempOpPath, "w");
      const job = {
        id,
        kind: "upload",
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: target.rel,
        targetOpPath: target.opPath,
        tempOpPath,
        handle,
        transport: session.transport,
        state: "active",
        createdAt: Date.now(),
        finishedAt: null,
        offset: 0,
        totalBytes: Number.isInteger(size) ? size : null,
        maxBytes: limit,
        expectedRevision: expectedRevision === undefined ? null : expectedRevision,
        expectedExplicit: expectedRevision !== undefined,
        overwrite: overwrite === true,
        initialRevision: currentRevision,
        targetRevision: null,
        hash: createHash("sha256"),
        bytesThisCall: 0,
        error: null,
        cleanupPending: false,
        result: null,
        sha256: null,
      };
      this.jobs.set(id, job);
      return transferView(job);
    }));
  }

  async uploadChunk(transferId, data) {
    const job = this._job(transferId, "upload");
    if (job.state !== "active") {
      throw new RemoteError("TRANSFER_NOT_ACTIVE", "Upload is not active", { state: job.state });
    }
    const bytes = decodeBase64(data);
    if (job.offset + bytes.length > job.maxBytes) {
      throw new RemoteError("FILE_TOO_LARGE", "Upload exceeded the configured transfer limit", {
        bytes: job.offset + bytes.length,
        maxBytes: job.maxBytes,
      });
    }
    if (job.totalBytes !== null && job.offset + bytes.length > job.totalBytes) {
      throw new RemoteError("TRANSFER_SIZE_MISMATCH", "Upload chunk exceeds the declared file size");
    }
    try {
      await this._runSerial(async () => {
        if (job.state !== "active" || !job.handle) {
          throw new RemoteError("TRANSFER_NOT_ACTIVE", "Upload is not active", { state: job.state });
        }
        if (this.manager.sessions.get(job.connectionId) !== job.transport) {
          throw new RemoteError("TRANSFER_DISCONNECTED", "Upload connection changed; the transfer must be restarted");
        }
        let written = 0;
        while (written < bytes.length) {
          const part = bytes.subarray(written);
          await job.transport.api.write(job.handle, part, 0, part.length, job.offset);
          written += part.length;
          job.offset += part.length;
        }
        if (job.state !== "active") {
          throw new RemoteError("TRANSFER_NOT_ACTIVE", "Upload is not active", { state: job.state });
        }
        job.hash.update(bytes);
      });
      job.bytesThisCall = bytes.length;
      return transferView(job);
    } catch (error) {
      if (!["cancelled", "cancelling"].includes(job.state)) {
        job.state = "failed";
        job.finishedAt = Date.now();
        job.error = { code: error.code || "TRANSFER_FAILED", message: error.message || String(error) };
        await this._cleanupTemp(job);
      }
      throw error;
    }
  }

  async uploadFinish(transferId, { sha256 = null } = {}) {
    const job = this._job(transferId, "upload");
    if (job.state !== "active") {
      throw new RemoteError("TRANSFER_NOT_ACTIVE", "Upload is not active", { state: job.state });
    }
    try {
      await this._runSerial(async () => {
        if (job.state !== "active" || !job.handle) {
          throw new RemoteError("TRANSFER_NOT_ACTIVE", "Upload is not active", { state: job.state });
        }
        await job.transport.api.close(job.handle).catch(() => {});
        job.handle = null;
        if (job.totalBytes !== null && job.offset !== job.totalBytes) {
          throw new RemoteError("TRANSFER_SIZE_MISMATCH", "Uploaded byte count does not match the declared size", {
            received: job.offset,
            expected: job.totalBytes,
          });
        }
        const actualSha256 = job.hash.copy().digest("hex");
        job.sha256 = actualSha256;
        if (sha256 !== null && sha256 !== undefined && (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/iu.test(sha256))) {
          throw new RemoteError("INVALID_ARGUMENT", "Upload checksum must be a 64-character SHA-256 hex digest");
        }
        if (sha256 && sha256.toLowerCase() !== actualSha256) {
          throw new RemoteError("TRANSFER_CHECKSUM_MISMATCH", "Uploaded content does not match the supplied SHA-256", {
            expected: sha256.toLowerCase(),
            actual: actualSha256,
          });
        }
        await this.manager._withWorkspaceWrite(job.workspaceId, async (session) => {
        if (job.state !== "active") {
          throw new RemoteError("TRANSFER_NOT_ACTIVE", "Upload is not active", { state: job.state });
        }
        if (session.transport !== job.transport) {
          throw new RemoteError("TRANSFER_DISCONNECTED", "Upload connection changed before atomic replacement");
        }
        const { target, stats } = await this._inspectTarget(session, job.path);
        const currentRevision = stats ? await this._remoteRevision(session, target.opPath) : null;
        const changed = stats
          ? currentRevision !== job.initialRevision
          : job.initialRevision !== null;
        if (changed) {
          throw new RemoteError("REVISION_CONFLICT", "Remote file changed while the upload was in progress", {
            path: job.path,
            initialRevision: job.initialRevision,
            currentRevision,
          });
        }
        await session.api.rename(job.tempOpPath, target.opPath);
        job.tempOpPath = null;
        job.targetRevision = actualSha256;
        job.result = {
          path: job.path,
          size: job.offset,
          sha256: actualSha256,
        };
        });
        job.state = "finished";
        job.finishedAt = Date.now();
        job.bytesThisCall = 0;
      });
      return transferView(job);
    } catch (error) {
      if (!["cancelled", "cancelling"].includes(job.state)) {
        job.state = "failed";
        job.finishedAt = Date.now();
        job.error = { code: error.code || "TRANSFER_FAILED", message: error.message || String(error) };
        await this._cleanupTemp(job);
      }
      throw error;
    }
  }

  async downloadStart(connectionId, remotePath, { maxBytes, signal } = {}) {
    return this._runSerial(() => this.manager._withWorkspace(connectionId, async (session) => {
      if (signal?.aborted) throw new RemoteError("CANCELLED", "Download was cancelled");
      const limit = boundedMax(maxBytes ?? this.maxTransferBytes);
      this._assertCapacity(session.workspaceId);
      const { target, stats } = await this._inspectTarget(session, remotePath, { mustExist: true });
      if (!stats) {
        throw new RemoteError("NOT_FOUND", "Remote file was not found", { path: target.rel });
      }
      if (entryTypeFromMode(stats.mode) !== "file") {
        throw new RemoteError("NOT_A_FILE", "Only regular remote files can be downloaded", { path: target.rel });
      }
      const size = Number(stats.size || 0);
      if (size > limit) {
        throw new RemoteError("FILE_TOO_LARGE", "Download exceeds the configured transfer limit", {
          size,
          maxBytes: limit,
        });
      }
      const id = randomUUID();
      const handle = await session.api.open(target.opPath, "r");
      const job = {
        id,
        kind: "download",
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: target.rel,
        targetOpPath: target.opPath,
        handle,
        transport: session.transport,
        state: "active",
        createdAt: Date.now(),
        finishedAt: null,
        offset: 0,
        totalBytes: size,
        maxBytes: limit,
        hash: createHash("sha256"),
        bytesThisCall: 0,
        error: null,
        result: null,
        sha256: null,
      };
      this.jobs.set(id, job);
      return transferView(job);
    }));
  }

  async downloadRead(transferId, { length = 1024 * 1024, offset } = {}) {
    const job = this._job(transferId, "download");
    const requested = Number(length);
    if (!Number.isInteger(requested) || requested < 1 || requested > MAX_CHUNK_BYTES) {
      throw new RemoteError("INVALID_ARGUMENT", `Download length must be between 1 and ${MAX_CHUNK_BYTES}`);
    }
    return this._runSerial(async () => {
      if (job.state !== "active" || !job.handle) {
        throw new RemoteError("TRANSFER_NOT_ACTIVE", "Download is not active", { state: job.state });
      }
      const position = offset === undefined ? job.offset : Number(offset);
      if (!Number.isInteger(position) || position < 0 || position > job.offset) {
        throw new RemoteError("TRANSFER_OUT_OF_ORDER", "Download chunks must be requested in sequential order");
      }
      const actualLength = Math.min(requested, Math.max(0, job.totalBytes - position));
      const buffer = Buffer.allocUnsafe(actualLength);
      try {
        const bytesRead = actualLength === 0
          ? 0
          : await job.transport.api.read(job.handle, buffer, 0, actualLength, position);
        if (job.state !== "active") {
          throw new RemoteError("TRANSFER_NOT_ACTIVE", "Download is not active", { state: job.state });
        }
        const data = bytesRead === actualLength ? buffer : buffer.subarray(0, bytesRead);
        if (position === job.offset && bytesRead) {
          job.hash.update(data);
          job.offset += bytesRead;
        }
        job.bytesThisCall = bytesRead;
        return {
          ...transferView(job),
          data: data.toString("base64"),
          eof: job.offset >= job.totalBytes || bytesRead === 0,
        };
      } catch (error) {
        const mapped = error instanceof RemoteError ? error : mapSftpError(error, "download");
        if (job.state === "active") {
          job.state = "failed";
          job.finishedAt = Date.now();
          job.error = { code: mapped.code, message: mapped.message };
          if (job.handle) await job.transport?.api?.close(job.handle).catch(() => {});
          job.handle = null;
          job.bytesThisCall = 0;
        }
        throw mapped;
      }
    });
  }

  async downloadFinish(transferId) {
    const job = this._job(transferId, "download");
    await this._runSerial(async () => {
      if (job.state !== "active" || !job.handle) {
        throw new RemoteError("TRANSFER_NOT_ACTIVE", "Download is not active", { state: job.state });
      }
      if (job.offset !== job.totalBytes) {
        throw new RemoteError("TRANSFER_INCOMPLETE", "Download has not delivered every remote byte", {
          delivered: job.offset,
          totalBytes: job.totalBytes,
        });
      }
      await job.transport.api.close(job.handle).catch(() => {});
      job.handle = null;
      job.state = "finished";
      job.finishedAt = Date.now();
      job.bytesThisCall = 0;
      job.result = {
        path: job.path,
        size: job.offset,
        sha256: job.hash.copy().digest("hex"),
      };
      job.sha256 = job.result.sha256;
    });
    return transferView(job);
  }

  async cancel(transferId, { alreadyFailed = false } = {}) {
    const job = this.jobs.get(transferId);
    if (!job) throw new RemoteError("TRANSFER_NOT_FOUND", "Transfer was not found");
    if (["finished", "failed", "cancelled"].includes(job.state)) return transferView(job);
    if (!alreadyFailed) job.state = "cancelling";
    await this._runSerial(async () => {
      if (job.handle) await job.transport?.api?.close(job.handle).catch(() => {});
      job.handle = null;
      if (job.kind === "upload") await this._cleanupTemp(job);
      if (!alreadyFailed) {
        job.state = "cancelled";
        job.finishedAt = Date.now();
        job.bytesThisCall = 0;
      }
    }, { allowWhenFull: true });
    return transferView(job);
  }

  async abortWorkspace(workspaceId) {
    for (const job of this.jobs.values()) {
      if (job.workspaceId === workspaceId && job.state === "active") {
        await this.cancel(job.id).catch(() => {});
      }
    }
  }

  status(transferId) {
    return transferView(this._job(transferId));
  }

  list({ connectionId = null, workspaceId = null } = {}) {
    return [...this.jobs.values()]
      .filter((job) =>
        (!connectionId || job.connectionId === connectionId) &&
        (!workspaceId || job.workspaceId === workspaceId))
      .map(transferView);
  }

  async cleanupPending(connectionId) {
    const pending = [...this.jobs.values()].filter(
      (job) => job.connectionId === connectionId && job.cleanupPending && job.tempOpPath,
    );
    for (const job of pending) await this._cleanupTemp(job);
    return { cleaned: pending.filter((job) => !job.cleanupPending).length };
  }

  _job(id, kind = null) {
    const job = this.jobs.get(id);
    if (!job) throw new RemoteError("TRANSFER_NOT_FOUND", "Transfer was not found");
    if (kind && job.kind !== kind) {
      throw new RemoteError("TRANSFER_KIND_MISMATCH", `Transfer is not a ${kind} operation`);
    }
    return job;
  }
}
