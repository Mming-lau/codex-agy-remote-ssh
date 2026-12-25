import { randomUUID } from "node:crypto";
import { StringDecoder } from "node:string_decoder";
import { RemoteError } from "./errors.mjs";
import { normalizeWaitTimeout, waitForPromise } from "./task-wait.mjs";

const terminalStates = new Set(["completed", "failed", "cancelled", "timedOut", "connectionLost"]);
const MAX_JOBS = 50;
const MAX_RUNNING_JOBS = 12;
const DEFAULT_MAX_LOG_BYTES = 2 * 1024 * 1024;
const MIN_MAX_LOG_BYTES = 1024;
const HARD_MAX_LOG_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_LOG_BYTES = 64 * 1024 * 1024;
const HARD_MAX_TOTAL_LOG_BYTES = 256 * 1024 * 1024;
const DEFAULT_READ_BYTES = 64 * 1024;
const MAX_READ_BYTES = 256 * 1024;
const STATUS_TAIL_CHARS = 8 * 1024;

function boundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(number)));
}

function publicError(error) {
  return {
    code: error?.code || "EXEC_JOB_FAILED",
    message: String(error?.message || error || "Remote command job failed").slice(0, 1000),
  };
}

function tailText(value) {
  const text = String(value || "");
  return text.length > STATUS_TAIL_CHARS ? text.slice(-STATUS_TAIL_CHARS) : text;
}

class OutputRing {
  constructor(maxBytes) {
    this.maxBytes = maxBytes;
    this.chunks = [];
    this.chunkHead = 0;
    this.retainedBytes = 0;
    this.totalBytes = 0;
    this.droppedBytes = 0;
  }

  push(stream, input) {
    const data = Buffer.isBuffer(input) ? Buffer.from(input) : Buffer.from(input);
    if (!data.length) return 0;
    const absoluteOffset = this.totalBytes;
    this.totalBytes += data.length;
    if (data.length >= this.maxBytes) {
      const dropped = this.retainedBytes + data.length - this.maxBytes;
      this.droppedBytes += dropped;
      const keep = this.maxBytes;
      this.chunks = [{
        stream,
        offset: absoluteOffset + data.length - keep,
        data: data.subarray(data.length - keep),
      }];
      this.chunkHead = 0;
      this.retainedBytes = keep;
      return dropped;
    }
    this.chunks.push({ stream, offset: absoluteOffset, data });
    this.retainedBytes += data.length;
    let dropped = 0;
    while (this.retainedBytes > this.maxBytes && this.chunkHead < this.chunks.length) {
      const first = this.chunks[this.chunkHead];
      const excess = this.retainedBytes - this.maxBytes;
      if (first.data.length <= excess) {
        this.chunks[this.chunkHead] = null;
        this.chunkHead += 1;
        this.retainedBytes -= first.data.length;
        dropped += first.data.length;
      } else {
        first.data = first.data.subarray(excess);
        first.offset += excess;
        this.retainedBytes -= excess;
        dropped += excess;
      }
    }
    if (this.chunkHead > 2048 && this.chunkHead * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.chunkHead);
      this.chunkHead = 0;
    }
    this.droppedBytes += dropped;
    return dropped;
  }

  startOffset() {
    return this.chunkHead < this.chunks.length
      ? this.chunks[this.chunkHead].offset
      : this.totalBytes;
  }

  view() {
    const startOffset = this.startOffset();
    return {
      maxBytes: this.maxBytes,
      retainedBytes: this.retainedBytes,
      totalBytes: this.totalBytes,
      startOffset,
      endOffset: this.totalBytes,
      droppedBytes: this.droppedBytes,
      truncated: this.droppedBytes > 0,
    };
  }

  read({ afterOffset, maxBytes, encoding, terminal }) {
    if (afterOffset > this.totalBytes) {
      throw new RemoteError(
        "EXEC_LOG_OFFSET_OUT_OF_RANGE",
        "Requested log offset is beyond the current end of the command output",
        {
          afterOffset,
          startOffset: this.startOffset(),
          endOffset: this.totalBytes,
        },
      );
    }
    const startOffset = this.startOffset();
    const effectiveOffset = Math.max(afterOffset, startOffset);
    const missedBytes = Math.max(0, startOffset - afterOffset);
    const entries = [];
    // A cursor is shared by stdout and stderr. Advance only to a byte where
    // both stream decoders are clear, including across interleaved SSH packets.
    const decoders = encoding === "utf8" ? { stdout: new StringDecoder(), stderr: new StringDecoder() } : null;
    let safe = effectiveOffset;
    let cursor = effectiveOffset;
    let consumed = 0;
    for (let index = this.chunkHead; index < this.chunks.length; index += 1) {
      const chunk = this.chunks[index];
      const chunkEnd = chunk.offset + chunk.data.length;
      if (chunkEnd <= cursor) continue;
      const available = maxBytes - consumed;
      if (available <= 0) break;
      const sliceStart = Math.max(0, cursor - chunk.offset);
      const take = Math.min(chunk.data.length - sliceStart, available);
      if (take <= 0) continue;
      const slice = chunk.data.subarray(sliceStart, sliceStart + take);
      entries.push({
        stream: chunk.stream,
        offset: cursor,
        bytes: slice.length,
        data: decoders ? decoders[chunk.stream].write(slice) : slice.toString("base64"),
      });
      cursor += take;
      consumed += take;
      if (decoders) {
        const current = decoders[chunk.stream];
        const other = chunk.stream === "stdout" ? decoders.stderr : decoders.stdout;
        const pending = current.lastNeed ? current.lastTotal - current.lastNeed : 0;
        if (!other.lastNeed && pending <= take) safe = cursor - pending;
      }
    }
    const pendingUtf8 = decoders && safe < cursor && cursor === this.totalBytes && !terminal;
    if (decoders && safe < cursor) {
      if (terminal && cursor === this.totalBytes) {
        for (const stream of ["stdout", "stderr"]) {
          const suffix = decoders[stream].end();
          if (suffix) entries.findLast(item => item.stream === stream).data += suffix;
        }
      } else {
        if (safe === effectiveOffset && !pendingUtf8) {
          throw new RemoteError("UTF8_WINDOW_TOO_SMALL", "Increase maxBytes or use base64 for split streams");
        }
        while (entries.length && entries.at(-1).offset >= safe) entries.pop();
        if (entries.length) entries.at(-1).bytes = safe - entries.at(-1).offset;
        cursor = safe;
      }
    }
    return {
      entries,
      nextOffset: cursor,
      ...(pendingUtf8 ? { pendingUtf8: true } : {}),
      hasMore: !pendingUtf8 && cursor < this.totalBytes,
      missedBytes,
      truncated: missedBytes > 0,
      log: this.view(),
    };
  }
}

export class ExecJobService {
  constructor({
    manager,
    maxJobs = MAX_JOBS,
    maxRunning = MAX_RUNNING_JOBS,
    maxLogBytes = DEFAULT_MAX_LOG_BYTES,
    maxTotalLogBytes = DEFAULT_MAX_TOTAL_LOG_BYTES,
    now = () => Date.now(),
    idFactory = () => `exec-${randomUUID()}`,
  } = {}) {
    this.manager = manager;
    this.maxJobs = boundedInteger(maxJobs, MAX_JOBS, 1, MAX_JOBS);
    this.maxRunning = boundedInteger(maxRunning, MAX_RUNNING_JOBS, 1, MAX_RUNNING_JOBS);
    this.maxLogBytes = boundedInteger(
      maxLogBytes,
      DEFAULT_MAX_LOG_BYTES,
      MIN_MAX_LOG_BYTES,
      HARD_MAX_LOG_BYTES,
    );
    this.maxTotalLogBytes = Math.max(
      this.maxLogBytes * this.maxRunning,
      boundedInteger(
        maxTotalLogBytes,
        DEFAULT_MAX_TOTAL_LOG_BYTES,
        this.maxLogBytes * this.maxRunning,
        HARD_MAX_TOTAL_LOG_BYTES,
      ),
    );
    this.now = now;
    this.idFactory = idFactory;
    this.jobs = new Map();
    this.running = new Set();
    this.totalRetainedLogBytes = 0;
  }

  async start(targetId, command, options = {}) {
    this._prune();
    if (this.jobs.size >= this.maxJobs) {
      throw new RemoteError(
        "EXEC_JOB_BACKPRESSURE",
        "The background command job limit is full; cancel or clear an existing command first",
        { maxJobs: this.maxJobs },
      );
    }
    if (this.running.size >= this.maxRunning) {
      throw new RemoteError(
        "EXEC_JOB_BACKPRESSURE",
        "The background command concurrency limit is full",
        { maxRunning: this.maxRunning, active: this.running.size },
      );
    }

    const job = {
      id: this.idFactory(),
      connectionId: null,
      workspaceId: targetId,
      command: String(command),
      label: options.label?.trim() || "",
      canRepeat: !Object.keys(options.env || {}).length,
      args: Array.isArray(options.args) ? [...options.args] : [],
      mode: options.mode || "shell",
      pty: options.pty === true,
      requestedCwd: options.cwd || ".",
      cwd: null,
      remoteCwd: null,
      controller: new AbortController(),
      state: "starting",
      createdAt: this.now(),
      startedAt: null,
      finishedAt: null,
      durationMs: 0,
      exitCode: null,
      signal: null,
      timedOut: false,
      cancelled: false,
      connectionLost: false,
      ok: false,
      failureCode: null,
      failureReason: null,
      cancelRequested: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      stdoutTruncated: false,
      stderrTruncated: false,
      outputTruncated: false,
      stdoutTail: "",
      stderrTail: "",
      timeoutMs: options.timeoutMs ?? null,
      log: new OutputRing(this.maxLogBytes),
      promise: null,
    };
    this.jobs.set(job.id, job);
    this.running.add(job.id);

    let handle;
    try {
      handle = await this.manager.startExec(targetId, command, {
        mode: options.mode || "shell",
        args: options.args || [],
        cwd: options.cwd || ".",
        timeoutMs: options.timeoutMs,
        maxOutputBytes: options.maxOutputBytes,
        env: options.env || {},
        pty: options.pty === true,
        signal: job.controller.signal,
        onOutput: (stream, chunk) => {
          this._recordOutput(job, stream, chunk);
        },
      });
    } catch (error) {
      this.jobs.delete(job.id);
      this.running.delete(job.id);
      throw error;
    }
    if (!this.jobs.has(job.id)) {
      handle.cancel();
      throw new RemoteError("CANCELLED", "The background command was cancelled while starting");
    }

    job.connectionId = handle.connectionId;
    job.workspaceId = handle.workspaceId;
    job.cwd = handle.cwd;
    job.remoteCwd = handle.remoteCwd;
    job.startedAt = handle.startedAt;
    job.timeoutMs = handle.timeoutMs;
    job.state = job.cancelRequested ? "cancelling" : "running";
    job.promise = Promise.resolve(handle.promise).then(
      (result) => this._finish(job, result),
      (error) => this._fail(job, error),
    ).finally(() => {
      this.running.delete(job.id);
    });
    return this._view(job);
  }

  status(targetId, jobId) {
    const job = this._job(targetId, jobId);
    return this._view(job);
  }

  async wait(targetId, jobId, {
    timeoutMs,
    signal,
  } = {}) {
    const timeout = normalizeWaitTimeout(timeoutMs);
    const job = this._job(targetId, jobId);
    if (terminalStates.has(job.state) || !job.promise) {
      return {
        job: this._view(job),
        terminal: terminalStates.has(job.state),
        timedOut: false,
        waitedMs: 0,
      };
    }
    const outcome = await waitForPromise(job.promise, {
      timeoutMs: timeout,
      signal,
    });
    return {
      job: this._view(job),
      terminal: terminalStates.has(job.state),
      timedOut: outcome.timedOut,
      waitedMs: outcome.waitedMs,
    };
  }

  log(targetId, jobId, {
    afterOffset = 0,
    maxBytes = DEFAULT_READ_BYTES,
    encoding = "utf8",
  } = {}) {
    const job = this._job(targetId, jobId);
    if (!Number.isSafeInteger(afterOffset) || afterOffset < 0) {
      throw new RemoteError("INVALID_ARGUMENT", "afterOffset must be a non-negative integer");
    }
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_READ_BYTES) {
      throw new RemoteError("INVALID_ARGUMENT", `maxBytes must be between 1 and ${MAX_READ_BYTES}`);
    }
    if (!["utf8", "base64"].includes(encoding)) {
      throw new RemoteError("INVALID_ARGUMENT", "encoding must be utf8 or base64");
    }
    const page = job.log.read({ afterOffset, maxBytes, encoding, terminal: terminalStates.has(job.state) });
    return {
      execId: job.id,
      workspaceId: job.workspaceId,
      connectionId: job.connectionId,
      state: job.state,
      encoding,
      afterOffset,
      ...page,
    };
  }

  cancel(targetId, jobId) {
    const job = this._job(targetId, jobId);
    this._cancel(job);
    return this._view(job);
  }

  _cancel(job) {
    if (["starting", "running", "cancelling"].includes(job.state)) {
      job.cancelRequested = true;
      job.state = "cancelling";
      job.controller.abort();
    }
  }

  forget(targetId, jobId) {
    const job = this._job(targetId, jobId);
    if (job.workspaceId !== targetId || this.running.has(jobId) || job.finishedAt == null) {
      throw new RemoteError("INVALID_ARGUMENT", "Only finished jobs in this workspace can be removed");
    }
    this._remove(job);
    return { workspaceId: targetId, execId: jobId, removed: true };
  }

  list(targetId) {
    const jobs = [...this.jobs.values()]
      .filter((job) =>
        job.workspaceId === targetId,
      )
      .sort((left, right) => right.createdAt - left.createdAt)
      .map((job) => this._view(job));
    return {
      ...(targetId ? { targetId } : {}),
      jobs,
      count: jobs.length,
      snapshot: this.snapshot(),
    };
  }

  abortWorkspace(workspaceId) {
    for (const job of [...this.jobs.values()]) {
      if (job.workspaceId !== workspaceId) continue;
      this._cancel(job);
      this._remove(job);
    }
  }

  close() {
    for (const job of this.jobs.values()) this._cancel(job);
    this.jobs.clear();
    this.running.clear();
    this.totalRetainedLogBytes = 0;
  }

  snapshot() {
    const states = {};
    let active = 0;
    for (const job of this.jobs.values()) {
      states[job.state] = (states[job.state] || 0) + 1;
      if (["starting", "running", "cancelling"].includes(job.state)) active += 1;
    }
    return {
      total: this.jobs.size,
      active,
      maxJobs: this.maxJobs,
      maxRunning: this.maxRunning,
      maxLogBytes: this.maxLogBytes,
      retainedLogBytes: this.totalRetainedLogBytes,
      maxTotalLogBytes: this.maxTotalLogBytes,
      states,
    };
  }

  _recordOutput(job, stream, chunk) {
    if (!this.jobs.has(job.id)) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (!data.length) return;
    if (stream === "stderr") job.stderrBytes += data.length;
    else job.stdoutBytes += data.length;
    const dropped = job.log.push(stream === "stderr" ? "stderr" : "stdout", data);
    this.totalRetainedLogBytes += data.length - dropped;
  }

  _finish(job, result) {
    job.durationMs = Number(result?.durationMs || 0);
    job.finishedAt = this.now();
    job.exitCode = result?.exitCode ?? null;
    job.signal = result?.signal || null;
    job.timedOut = result?.timedOut === true;
    job.cancelled = result?.cancelled === true;
    job.connectionLost = result?.connectionLost === true;
    job.ok = result?.ok === true;
    job.failureCode = result?.failureCode || null;
    job.failureReason = result?.failureReason || null;
    job.stdoutBytes = Number(result?.stdoutBytes || job.stdoutBytes || 0);
    job.stderrBytes = Number(result?.stderrBytes || job.stderrBytes || 0);
    job.outputTruncated = result?.outputTruncated === true;
    job.stdoutTruncated = result?.stdoutTruncated === true;
    job.stderrTruncated = result?.stderrTruncated === true;
    job.stdoutTail = tailText(result?.stdout);
    job.stderrTail = tailText(result?.stderr);
    if (job.timedOut) job.state = "timedOut";
    else if (job.cancelled || job.cancelRequested) job.state = "cancelled";
    else if (job.connectionLost) job.state = "connectionLost";
    else if (job.ok) job.state = "completed";
    else job.state = "failed";
    return this._view(job);
  }

  _fail(job, error) {
    const failure = publicError(error);
    job.failureCode = failure.code;
    job.failureReason = failure.message;
    job.ok = false;
    job.finishedAt = this.now();
    job.durationMs = Math.max(0, job.finishedAt - (job.startedAt || job.createdAt));
    job.state = job.cancelRequested ? "cancelled" : "failed";
    return this._view(job);
  }

  _job(targetId, jobId) {
    const job = this.jobs.get(jobId);
    if (!job) throw new RemoteError("EXEC_JOB_NOT_FOUND", "Remote command job was not found", {
      execId: jobId,
    });
    if (targetId && job.workspaceId !== targetId) {
      throw new RemoteError(
        "EXEC_JOB_WORKSPACE_MISMATCH",
        "The remote command job belongs to a different workspace or connection",
        {
          execId: jobId,
          workspaceId: targetId,
          actualWorkspaceId: job.workspaceId,
          actualConnectionId: job.connectionId,
        },
      );
    }
    return job;
  }

  _view(job) {
    return {
      execId: job.id,
      connectionId: job.connectionId,
      workspaceId: job.workspaceId,
      label: job.label,
      canRepeat: job.canRepeat,
      command: job.command,
      args: [...job.args],
      mode: job.mode,
      pty: job.pty,
      cwdRequested: job.requestedCwd,
      cwd: job.cwd,
      remoteCwd: job.remoteCwd,
      state: job.state,
      createdAt: job.createdAt,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      durationMs: job.finishedAt != null
        ? job.durationMs
        : Math.max(0, this.now() - (job.startedAt || job.createdAt)),
      timeoutMs: job.timeoutMs,
      exitCode: job.exitCode,
      signal: job.signal,
      timedOut: job.timedOut,
      cancelled: job.cancelled,
      connectionLost: job.connectionLost,
      cancelRequested: job.cancelRequested,
      ok: job.ok,
      failureCode: job.failureCode,
      failureReason: job.failureReason,
      stdoutBytes: job.stdoutBytes,
      stderrBytes: job.stderrBytes,
      outputTruncated: job.outputTruncated || job.log.droppedBytes > 0,
      stdoutTruncated: job.stdoutTruncated,
      stderrTruncated: job.stderrTruncated,
      stdoutTail: job.stdoutTail,
      stderrTail: job.stderrTail,
      log: job.log.view(),
    };
  }

  _prune() {
    if (this.jobs.size >= this.maxJobs) {
      const terminal = [...this.jobs.values()]
        .filter((job) => !this.running.has(job.id))
        .sort((left, right) =>
          Number(left.finishedAt || left.createdAt) - Number(right.finishedAt || right.createdAt),
        );
      while (this.jobs.size >= this.maxJobs && terminal.length) {
        this._remove(terminal.shift());
      }
    }
    if (this.totalRetainedLogBytes <= this.maxTotalLogBytes) return;
    const terminal = [...this.jobs.values()]
      .filter((job) => !this.running.has(job.id))
      .sort((left, right) =>
        Number(left.finishedAt || left.createdAt) - Number(right.finishedAt || right.createdAt),
      );
    while (this.totalRetainedLogBytes > this.maxTotalLogBytes && terminal.length) {
      this._remove(terminal.shift());
    }
  }

  _remove(job) {
    if (!job) return;
    this.jobs.delete(job.id);
    this.running.delete(job.id);
    this.totalRetainedLogBytes = Math.max(
      0,
      this.totalRetainedLogBytes - job.log.retainedBytes,
    );
  }
}

export const EXEC_JOBS_FOR_TEST = {
  OutputRing,
  MAX_JOBS,
  MAX_RUNNING_JOBS,
  DEFAULT_MAX_LOG_BYTES,
};
