import { RemoteError } from "./errors.mjs";

const MAX_WORKERS = 64;

export function boundedConcurrency(value, fallback = 4, maximum = MAX_WORKERS) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(number)));
}

export async function runBounded(items, {
  concurrency = 4,
  signal = null,
} = {}, worker) {
  if (!Array.isArray(items)) throw new TypeError("items must be an array");
  if (typeof worker !== "function") throw new TypeError("worker must be a function");
  const limit = boundedConcurrency(concurrency, 4, MAX_WORKERS);
  const results = new Array(items.length);
  let nextIndex = 0;
  let failure = null;

  async function runWorker() {
    while (!failure) {
      if (signal?.aborted) {
        failure = new RemoteError("CANCELLED", "Operation was cancelled");
        return;
      }
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        failure = error;
      }
    }
  }

  const workers = Array.from(
    { length: Math.min(limit, items.length) },
    () => runWorker(),
  );
  await Promise.all(workers);
  if (failure) throw failure;
  return results;
}
