import { RemoteError } from "./errors.mjs";

export const DEFAULT_SFTP_REQUEST_TIMEOUT_MS = 60000;
export const MIN_SFTP_REQUEST_TIMEOUT_MS = 250;
export const MAX_SFTP_REQUEST_TIMEOUT_MS = 600000;

export function normalizeSftpRequestTimeout(value, fallback = DEFAULT_SFTP_REQUEST_TIMEOUT_MS) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return fallback;
  return Math.max(
    MIN_SFTP_REQUEST_TIMEOUT_MS,
    Math.min(MAX_SFTP_REQUEST_TIMEOUT_MS, Math.round(numeric)),
  );
}

export function sftpRequestTimeoutForHeartbeat(heartbeat = {}) {
  const interval = Number(heartbeat.intervalMs);
  const scaled = Number.isFinite(interval) ? interval * 4 : DEFAULT_SFTP_REQUEST_TIMEOUT_MS;
  return normalizeSftpRequestTimeout(scaled);
}

export function sftpRequestTimeoutError({ operation, timeoutMs, activeRequests, pendingRequests }) {
  return new RemoteError(
    "SFTP_REQUEST_TIMEOUT",
    `SFTP ${operation || "request"} did not complete within ${timeoutMs} ms; the SFTP channel was reset`,
    {
      operation: operation || "request",
      timeoutMs,
      activeRequests,
      pendingRequests,
      channelReset: true,
    },
  );
}

export function sftpChannelResetError() {
  return new RemoteError(
    "SFTP_CHANNEL_RESET",
    "The SFTP channel was reset after another request timed out",
    { channelReset: true },
  );
}
