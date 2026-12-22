import { randomUUID } from "node:crypto";
import { RemoteError } from "./errors.mjs";

const MAX_JOBS = 50;
const MAX_RUNNING_JOBS = 2;
const MAX_RUNNING_PER_WORKSPACE = 1;

function sanitizedError(error) {
  const source = error instanceof RemoteError ? error : new RemoteError(
    "SEARCH_FAILED",
    "Remote search failed",
    { cause: String(error?.message || error).slice(0, 300) },
  );
  return {
    code: source.code || "SEARCH_FAILED",
    message: source.message || "Remote search failed",
  };
}

function publicProgress(value) {
  if (!value || typeof value !== "object") return null;
  return {
    phase: String(value.phase || "queued"),
    matches: Number(value.matches || 0),
    returned: Number(value.returned || 0),
    offset: Number(value.offset || 0),
    scanned: value.scanned && typeof value.scanned === "object"
      ? {
          directories: Number(value.scanned.directories || 0),
          files: Number(value.scanned.files || 0),
          contentBytes: Number(value.scanned.contentBytes || 0),
          entries: Number(value.scanned.entries || 0),
          ignored: Number(value.scanned.ignored || 0),
          unreadableFiles: Number(value.scanned.unreadableFiles || 0),
          unreadableDirectories: Number(value.scanned.unreadableDirectories || 0),
        }
      : {
          directories: 0,
          files: 0,
          contentBytes: 0,
          entries: 0,
          ignored: 0,
          unreadableFiles: 0,
          unreadableDirectories: 0,
        },
    truncatedReasons: Array.isArray(value.truncatedReasons) ? value.truncatedReasons : [],
    durationMs: Number(value.durationMs || 0),
  };
}

export class SearchJobService {
  constructor({ manager, maxJobs = MAX_JOBS, maxRunning = MAX_RUNNING_JOBS } = {}) {
    this.manager = manager;
    this.maxJobs = Math.max(1, Math.min(MAX_JOBS, Number(maxJobs) || MAX_JOBS));
    this.maxRunning = Math.max(1, Math.min(MAX_RUNNING_JOBS, Number(maxRunning) || MAX_RUNNING_JOBS));
    this.jobs = new Map();
    this.queue = [];
    this.running = new Map();
  }

  start(targetId, query, options = {}) {
    this._cancelWorkspaceRunning(targetId);
    this._prune();
    if (this.jobs.size >= this.maxJobs) {
      throw new RemoteError(
        "SEARCH_BACKPRESSURE",
        "The remote search job limit is full; cancel an existing search before starting another",
        { maxJobs: this.maxJobs },
      );
    }
    const id = `search-${randomUUID()}`;
    const job = {
      id,
      workspaceId: targetId,
      query: String(query || ""),
      options: { ...options },
      controller: new AbortController(),
      state: "queued",
      progress: publicProgress({
        phase: "queued",
        truncatedReasons: [],
      }),
      partialMatches: [],
      result: null,
      error: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      promise: null,
    };
    this.jobs.set(id, job);
    this.queue.push(id);
    queueMicrotask(() => this._pump());
    return this._view(job);
  }

  _cancelWorkspaceRunning(targetId) {
    for (const job of this.jobs.values()) {
      if (job.workspaceId !== targetId || !["queued", "running"].includes(job.state)) continue;
      job.controller.abort();
      job.state = "cancelling";
    }
  }

  _prune() {
    if (this.jobs.size < this.maxJobs) return;
    const finished = [...this.jobs.values()]
      .filter((job) => ["completed", "failed", "cancelled"].includes(job.state))
      .sort((left, right) => String(left.finishedAt || left.createdAt).localeCompare(String(right.finishedAt || right.createdAt)));
    while (this.jobs.size >= this.maxJobs && finished.length) {
      const oldest = finished.shift();
      this.jobs.delete(oldest.id);
    }
  }

  _pump() {
    while (this.running.size < this.maxRunning) {
      let selectedIndex = -1;
      for (let index = 0; index < this.queue.length; index += 1) {
        const candidate = this.jobs.get(this.queue[index]);
        if (!candidate || candidate.state !== "queued") continue;
        const workspaceRunning = [...this.running.values()]
          .filter((job) => job.workspaceId === candidate.workspaceId).length;
        if (workspaceRunning < MAX_RUNNING_PER_WORKSPACE) {
          selectedIndex = index;
          break;
        }
      }
      if (selectedIndex < 0) return;
      const [id] = this.queue.splice(selectedIndex, 1);
      const job = this.jobs.get(id);
      if (!job || job.state !== "queued") continue;
      this.running.set(job.id, job);
      job.state = "running";
      job.startedAt = new Date().toISOString();
      const connection = this.manager;
      job.promise = connection.search(job.workspaceId, job.query, {
        ...job.options,
        signal: job.controller.signal,
        onProgress: (progress) => {
          job.progress = publicProgress(progress);
          if (Array.isArray(progress.partialMatches)) {
            job.partialMatches = progress.partialMatches;
          }
        },
      }).then((result) => {
        job.result = result;
        job.partialMatches = result.matches || [];
        job.state = "completed";
        job.progress = publicProgress({
          ...job.progress,
          phase: "complete",
          matches: result.matchedCount,
          returned: result.matches.length,
          truncatedReasons: result.truncatedReasons || [],
          durationMs: result.durationMs,
          scanned: result.scanned,
        });
      }).catch((error) => {
        job.error = sanitizedError(error);
        job.state = error?.code === "CANCELLED" ? "cancelled" : "failed";
      }).finally(() => {
        job.finishedAt = new Date().toISOString();
        this.running.delete(id);
        queueMicrotask(() => this._pump());
      });
    }
  }

  status(id, { offset = 0, limit = 50 } = {}) {
    const job = this._job(id);
    if (!Number.isInteger(offset) || offset < 0 || offset > 200) {
      throw new RemoteError("INVALID_ARGUMENT", "Search result offset must be between 0 and 200");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new RemoteError("INVALID_ARGUMENT", "Search result page size must be between 1 and 200");
    }
    return this._view(job, { offset, limit });
  }

  cancel(id) {
    const job = this._job(id);
    if (["queued", "running"].includes(job.state)) {
      job.state = "cancelling";
      job.controller.abort();
      const index = this.queue.indexOf(id);
      if (index >= 0) this.queue.splice(index, 1);
      if (!job.promise) {
        job.state = "cancelled";
        job.finishedAt = new Date().toISOString();
      }
    }
    return this._view(job);
  }

  retry(id) {
    const previous = this._job(id);
    return this.start(previous.workspaceId, previous.query, previous.options);
  }

  list(targetId = null) {
    return [...this.jobs.values()]
      .filter((job) => !targetId || job.workspaceId === targetId)
      .map((job) => this._view(job));
  }

  close() {
    for (const job of this.jobs.values()) {
      if (["queued", "running"].includes(job.state)) job.controller.abort();
    }
    this.queue = [];
  }

  snapshot() {
    const active = [...this.running.values()];
    return {
      total: this.jobs.size,
      maxJobs: this.maxJobs,
      queued: this.queue.length,
      running: active.length,
      maxRunning: this.maxRunning,
      activeWorkspaces: [...new Set(active.map((job) => job.workspaceId))],
    };
  }

  _job(id) {
    const job = this.jobs.get(id);
    if (!job) throw new RemoteError("SEARCH_JOB_NOT_FOUND", "Search job was not found");
    return job;
  }

  _view(job, { offset = 0, limit = 50 } = {}) {
    const source = job.result?.matches || job.partialMatches || [];
    const page = source.slice(offset, offset + limit);
    const total = job.result?.matchedCount ?? Math.max(source.length, job.progress?.matches || 0);
    return {
      searchId: job.id,
      workspaceId: job.workspaceId,
      query: job.query,
      state: job.state,
      progress: job.progress,
      matches: page,
      offset,
      limit,
      available: source.length,
      totalMatched: total,
      hasMore: Boolean(job.result?.hasMore) || offset + page.length < source.length,
      partial: job.state === "running" ? true : Boolean(job.result?.partial),
      truncated: Boolean(job.result?.truncated),
      truncatedReasons: job.result?.truncatedReasons || job.progress?.truncatedReasons || [],
      durationMs: job.result?.durationMs ?? job.progress?.durationMs ?? 0,
      contentConcurrency: job.result?.contentConcurrency ?? job.options.contentConcurrency ?? null,
      error: job.error,
    };
  }
}
