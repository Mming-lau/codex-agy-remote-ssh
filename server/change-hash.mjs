import { runBounded } from "./bounded-concurrency.mjs";
import { RemoteError } from "./errors.mjs";

function skippedResult(reasonBytes = 0) {
  return {
    revision: null,
    hashSkipped: true,
    bytesRead: 0,
    reasonBytes,
  };
}

export async function runChangeHashJobs(jobs, state, {
  maxFileBytes,
  concurrency = 4,
  signal = null,
  hashFile,
} = {}) {
  if (!Array.isArray(jobs)) throw new TypeError("jobs must be an array");
  if (!state || !Number.isFinite(state.remainingBytes)) {
    throw new TypeError("state.remainingBytes must be a finite number");
  }
  if (typeof hashFile !== "function") throw new TypeError("hashFile must be a function");

  const results = new Map();
  const stats = {
    hashFiles: 0,
    hashBytes: 0,
    hashSkippedFiles: 0,
  };
  const unique = [];
  const seen = new Set();
  for (const job of jobs) {
    if (!job || typeof job.key !== "string" || seen.has(job.key)) continue;
    seen.add(job.key);
    unique.push(job);
  }

  const oversized = [];
  let pending = [];
  for (const job of unique) {
    if (!Number.isFinite(job.size) || job.size > maxFileBytes) {
      oversized.push(job);
    } else {
      pending.push(job);
    }
  }
  for (const job of oversized) {
    stats.hashSkippedFiles += 1;
    results.set(job.key, skippedResult(0));
  }

  while (pending.length) {
    if (signal?.aborted) {
      throw new RemoteError("CANCELLED", "Change-check hashing was cancelled");
    }
    if (state.remainingBytes <= 0) {
      state.exhausted = true;
      for (const job of pending) {
        stats.hashSkippedFiles += 1;
        results.set(job.key, skippedResult(0));
      }
      break;
    }

    const admitted = [];
    let deferred = [];
    for (let index = 0; index < pending.length; index += 1) {
      const job = pending[index];
      const size = Math.max(0, Math.floor(Number(job.size) || 0));
      const needed = size < maxFileBytes ? size + 1 : maxFileBytes;
      if (state.remainingBytes < needed) {
        deferred = pending.slice(index);
        break;
      }
      state.remainingBytes -= needed;
      admitted.push({ job, reserved: needed, maxBytes: needed });
    }

    if (!admitted.length) {
      const job = deferred.shift();
      const reserved = Math.max(1, Math.floor(state.remainingBytes));
      state.remainingBytes = 0;
      admitted.push({ job, reserved, maxBytes: reserved });
    }

    const outcomes = await runBounded(admitted, { concurrency, signal }, async (item) => {
      stats.hashFiles += 1;
      try {
        const result = await hashFile({
          absolutePath: item.job.key,
          maxBytes: item.maxBytes,
          signal,
        });
        return { item, result };
      } catch (error) {
        return { item, error };
      }
    });

    for (const outcome of outcomes) {
      const { item } = outcome;
      if (outcome.error) {
        results.set(item.job.key, { error: outcome.error });
        continue;
      }
      const bytesRead = Math.max(0, floorFinite(outcome.result?.bytesRead));
      const limitReached = outcome.result?.limitReached === true;
      state.remainingBytes += Math.max(0, item.reserved - bytesRead);
      stats.hashBytes += bytesRead;
      if (limitReached) {
        state.exhausted = true;
        stats.hashSkippedFiles += 1;
      }
      results.set(item.job.key, {
        revision: limitReached ? null : outcome.result?.revision ?? null,
        hashSkipped: limitReached,
        bytesRead,
      });
    }

    pending = deferred;
  }

  return { results, stats };
}

function floorFinite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.max(0, Math.floor(number)) : 0;
}
