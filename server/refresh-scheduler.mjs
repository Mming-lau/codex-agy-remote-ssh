import { RemoteError } from "./errors.mjs";

const MAX_REFRESH_QUEUE = 4096;

class RefreshQueue {
  constructor() {
    this.items = [];
    this.head = 0;
  }

  get length() {
    return this.items.length - this.head;
  }

  push(value) {
    this.items.push(value);
  }

  includes(value) {
    for (let index = this.head; index < this.items.length; index += 1) {
      if (this.items[index] === value) return true;
    }
    return false;
  }

  shift() {
    if (this.head >= this.items.length) return undefined;
    const value = this.items[this.head];
    this.items[this.head] = null;
    this.head += 1;
    if (this.head > 512 && this.head * 2 >= this.items.length) {
      this.items = this.items.slice(this.head);
      this.head = 0;
    }
    return value;
  }
}

export class FairRefreshScheduler {
  constructor({ maxQueue = 512 } = {}) {
    const configured = Number(maxQueue);
    this.maxQueue = Number.isFinite(configured)
      ? Math.max(1, Math.min(MAX_REFRESH_QUEUE, Math.floor(configured)))
      : 512;
    this.buckets = new Map();
    this.order = new RefreshQueue();
    this.dedupe = new Map();
    this.running = false;
    this.stats = {
      completed: 0,
      failed: 0,
      cancelled: 0,
      deduplicated: 0,
      rejected: 0,
      maxQueueObserved: 0,
    };
  }

  _size() {
    let size = 0;
    for (const bucket of this.buckets.values()) size += bucket.length;
    return size;
  }

  schedule(workspaceId, signature, operation, { signal } = {}) {
    if (signal?.aborted) {
      return Promise.reject(new RemoteError("CANCELLED", "Change check was cancelled"));
    }
    const key = `${workspaceId}\u0000${signature}`;
    const existing = this.dedupe.get(key);
    if (existing) {
      this.stats.deduplicated += 1;
      return this._wait(existing, signal);
    }
    if (this._size() >= this.maxQueue) {
      this.stats.rejected += 1;
      return Promise.reject(new RemoteError(
        "REFRESH_BACKPRESSURE",
        "Remote change-check queue is full; this check was not started",
        { workspaceId, maxQueue: this.maxQueue },
      ));
    }
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const controller = new AbortController();
    const job = {
      key,
      workspaceId,
      operation,
      promise,
      resolve,
      reject,
      controller,
      signalWaiters: new Set(),
      permanentWaiters: 0,
      settled: false,
    };
    this.dedupe.set(key, job);
    if (!this.buckets.has(workspaceId)) this.buckets.set(workspaceId, new RefreshQueue());
    this.buckets.get(workspaceId).push(job);
    if (!this.order.includes(workspaceId)) this.order.push(workspaceId);
    this.stats.maxQueueObserved = Math.max(this.stats.maxQueueObserved, this._size());
    queueMicrotask(() => this._pump());
    return this._wait(job, signal);
  }

  _wait(job, signal) {
    if (!signal) {
      job.permanentWaiters += 1;
      return job.promise;
    }
    return new Promise((resolve, reject) => {
      let detached = false;
      const cleanup = () => {
        signal.removeEventListener("abort", onAbort);
        job.signalWaiters.delete(onAbort);
      };
      const onAbort = () => {
        if (detached) return;
        detached = true;
        cleanup();
        reject(new RemoteError("CANCELLED", "Change check was cancelled"));
        if (job.signalWaiters.size === 0 && job.permanentWaiters === 0 && !job.settled) {
          job.controller.abort();
        }
      };
      job.signalWaiters.add(onAbort);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) {
        onAbort();
        return;
      }
      job.promise.then(
        (value) => {
          if (detached) return;
          detached = true;
          cleanup();
          resolve(value);
        },
        (error) => {
          if (detached) return;
          detached = true;
          cleanup();
          reject(error);
        },
      );
    });
  }

  async _pump() {
    if (this.running) return;
    this.running = true;
    try {
      while (this.order.length) {
        const workspaceId = this.order.shift();
        const bucket = this.buckets.get(workspaceId);
        if (!bucket || !bucket.length) {
          this.buckets.delete(workspaceId);
          continue;
        }
        const job = bucket.shift();
        if (bucket.length) this.order.push(workspaceId);
        else this.buckets.delete(workspaceId);
        if (job.controller.signal.aborted) {
          job.settled = true;
          this.stats.cancelled += 1;
          job.reject(new RemoteError("CANCELLED", "Change check was cancelled"));
          this.dedupe.delete(job.key);
          continue;
        }
        try {
          const result = await job.operation(job.controller.signal);
          job.settled = true;
          if (job.controller.signal.aborted) this.stats.cancelled += 1;
          else this.stats.completed += 1;
          job.resolve(result);
        } catch (error) {
          job.settled = true;
          if (job.controller.signal.aborted || error?.code === "CANCELLED") {
            this.stats.cancelled += 1;
          } else {
            this.stats.failed += 1;
          }
          job.reject(error);
        } finally {
          this.dedupe.delete(job.key);
        }
      }
    } finally {
      this.running = false;
      if (this.order.length) queueMicrotask(() => this._pump());
    }
  }

  snapshot() {
    return {
      ...this.stats,
      queued: this._size(),
      workspacesQueued: this.order.length,
      running: this.running,
    };
  }
}
