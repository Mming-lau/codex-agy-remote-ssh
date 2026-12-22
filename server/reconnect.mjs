export const DEFAULT_HEARTBEAT = Object.freeze({
  intervalMs: 15000,
  countMax: 3,
});

export const DEFAULT_RECONNECT = Object.freeze({
  baseDelayMs: 500,
  maxDelayMs: 30000,
  maxAttempts: 8,
  jitterRatio: 0.2,
});

function boundedNumber(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.round(number)));
}

export function normalizeHeartbeatOptions(options = {}) {
  return {
    intervalMs: boundedNumber(options.intervalMs, DEFAULT_HEARTBEAT.intervalMs, 10, 300000),
    countMax: boundedNumber(options.countMax, DEFAULT_HEARTBEAT.countMax, 1, 20),
  };
}

export function normalizeReconnectOptions(options = {}) {
  return {
    baseDelayMs: boundedNumber(options.baseDelayMs, DEFAULT_RECONNECT.baseDelayMs, 1, 60000),
    maxDelayMs: boundedNumber(options.maxDelayMs, DEFAULT_RECONNECT.maxDelayMs, 1, 600000),
    maxAttempts: boundedNumber(options.maxAttempts, DEFAULT_RECONNECT.maxAttempts, 1, 50),
    jitterRatio: Math.max(
      0,
      Math.min(1, Number.isFinite(Number(options.jitterRatio))
        ? Number(options.jitterRatio)
        : DEFAULT_RECONNECT.jitterRatio),
    ),
  };
}

export function reconnectDelayMs(attempt, options = {}, random = Math.random) {
  const config = normalizeReconnectOptions(options);
  const exponent = Math.max(0, Math.min(30, Number(attempt) - 1));
  const exponential = Math.min(config.maxDelayMs, config.baseDelayMs * (2 ** exponent));
  const sample = Math.max(0, Math.min(1, Number(random()) || 0));
  const jitter = exponential * config.jitterRatio * sample;
  return Math.max(1, Math.min(config.maxDelayMs, Math.round(exponential + jitter)));
}

export function isConnectionFailure(error) {
  if (!error) return false;
  if (["CANCELLED", "REVISION_CONFLICT", "INVALID_ARGUMENT", "CONFIRMATION_REQUIRED"].includes(error.code)) {
    return false;
  }
  const text = [
    error.code,
    error.message,
    error.details?.cause,
  ].filter(Boolean).join(" ").toLowerCase();
  return /not connected|no response from server|channel closed|channel open failure|open failed|session termination|connection lost|socket closed|econnreset|econnaborted|epipe|broken pipe|closed sftp|no sftp/.test(text);
}
