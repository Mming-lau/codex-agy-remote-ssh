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
