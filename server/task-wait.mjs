import { RemoteError } from "./errors.mjs";

export const DEFAULT_WAIT_TIMEOUT_MS = 30000;
export const MAX_WAIT_TIMEOUT_MS = 600000;

export function normalizeWaitTimeout(value, fallback = DEFAULT_WAIT_TIMEOUT_MS) {
  const timeoutMs = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_WAIT_TIMEOUT_MS) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `timeoutMs must be between 1 and ${MAX_WAIT_TIMEOUT_MS}`,
    );
  }
  return timeoutMs;
}

function cancelledError() {
  return new RemoteError("CANCELLED", "Waiting for the remote task was cancelled");
}

function abortableDelay(delayMs, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(cancelledError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, delayMs);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      reject(cancelledError());
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
  });
}

export async function waitForPromise(promise, {
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  signal = null,
  now = () => Date.now(),
} = {}) {
  const timeout = normalizeWaitTimeout(timeoutMs);
  if (signal?.aborted) throw cancelledError();
  const startedAt = now();
  let timer = null;
  let onAbort = null;
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const finish = (value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        resolve(value);
      };
      const fail = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        reject(error);
      };
      Promise.resolve(promise).then(
        (value) => finish({
          value,
          timedOut: false,
          waitedMs: Math.max(0, now() - startedAt),
        }),
        fail,
      );
      timer = setTimeout(() => finish({
        value: null,
        timedOut: true,
        waitedMs: Math.max(0, now() - startedAt),
      }), timeout);
      timer.unref?.();
      if (signal) {
        onAbort = () => fail(cancelledError());
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  } finally {
    if (timer) clearTimeout(timer);
    signal?.removeEventListener?.("abort", onAbort);
  }
}

export async function waitForPoll({
  poll,
  isTerminal,
  timeoutMs = DEFAULT_WAIT_TIMEOUT_MS,
  pollMs = 750,
  signal = null,
  now = () => Date.now(),
} = {}) {
  const timeout = normalizeWaitTimeout(timeoutMs);
  if (!Number.isInteger(pollMs) || pollMs < 100 || pollMs > 5000) {
    throw new RemoteError("INVALID_ARGUMENT", "pollMs must be between 100 and 5000");
  }
  if (typeof poll !== "function" || typeof isTerminal !== "function") {
    throw new RemoteError("INVALID_ARGUMENT", "A poll function and terminal predicate are required");
  }
  if (signal?.aborted) throw cancelledError();
  const startedAt = now();
  const deadline = startedAt + timeout;
  let polls = 0;
  let value = await poll();
  polls += 1;
  while (!isTerminal(value)) {
    const remaining = deadline - now();
    if (remaining <= 0) {
      return {
        value,
        timedOut: true,
        waitedMs: Math.max(0, now() - startedAt),
        polls,
      };
    }
    await abortableDelay(Math.min(pollMs, remaining), signal);
    value = await poll();
    polls += 1;
  }
  return {
    value,
    timedOut: false,
    waitedMs: Math.max(0, now() - startedAt),
    polls,
  };
}
