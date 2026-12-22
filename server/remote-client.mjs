import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { Duplex } from "node:stream";
import { createHash, randomUUID } from "node:crypto";
import { RemoteError, mapSftpError } from "./errors.mjs";
import {
  defaultKnownHostsFiles,
  hostKeyFor,
  verifyHostKey,
} from "./known-hosts.mjs";
import {
  entryTypeFromMode,
  ensureDirectoryPath,
  isDirectoryMode,
  resolveSafePath,
} from "./path-guard.mjs";
import { resolveSshConfig } from "./ssh-config.mjs";
import {
  createPreferredKeyAgent,
  readIdentityMaterial,
} from "./ssh-identities.mjs";
import { expandHome, fingerprintFromHex, isWithinRoot, relativeRemotePath, sha256Hex } from "./util.mjs";
import {
  isConnectionFailure,
  normalizeHeartbeatOptions,
  normalizeReconnectOptions,
  reconnectDelayMs,
} from "./reconnect.mjs";
import { buildExecCommandPlan, posixShellQuote, TailBuffer } from "./exec-utils.mjs";
import { detectPlatform, toGitBashPath } from "./platform-detect.mjs";
import { PersistentPowerShellSession } from "./powershell-session.mjs";
import { openOpenSshBackend } from "./openssh-backend.mjs";
import { detectTextFormat } from "./text-format.mjs";
import { FairRefreshScheduler } from "./refresh-scheduler.mjs";
import { ChangeTracker } from "./change-detector.mjs";
import { runChangeHashJobs } from "./change-hash.mjs";
import { boundedConcurrency, runBounded } from "./bounded-concurrency.mjs";
import { atomicReplaceRemoteFile } from "./remote-write.mjs";
import { copyRemotePath } from "./path-copy.mjs";
import { applyLiteralEdits } from "./batch-edit.mjs";
import { directoryUsage } from "./remote-inspection.mjs";
import {
  DEFAULT_SFTP_REQUEST_TIMEOUT_MS,
  normalizeSftpRequestTimeout,
  sftpChannelResetError,
  sftpRequestTimeoutError,
  sftpRequestTimeoutForHeartbeat,
} from "./sftp-watchdog.mjs";
import {
  compileNameGlob,
  compileSearchMatcher,
  searchFileContent,
} from "./search-file.mjs";
import {
  DEFAULT_SHELL_IGNORE_PATTERNS,
  buildRipgrepArgs,
  isProtectedSearchPath,
  parseRipgrepJsonLines,
  shellSearchResult,
} from "./shell-search.mjs";
import {
  decodeTextBytes,
  encodeTextBytes,
  normalizeTextEncoding,
} from "./text-encoding.mjs";
import {
  summarizeBufferChange,
  summarizeTextChange,
} from "./text-diff.mjs";

const require = createRequire(import.meta.url);
const ssh2 = require("../vendor/node_modules/ssh2");
const { Client } = ssh2;

const posix = path.posix;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const DEFAULT_READ_BYTES = 2 * 1024 * 1024;
const DEFAULT_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_SEARCH_CONTENT_BYTES = 32 * 1024 * 1024;
const MAX_SEARCH_CONTENT_BYTES = 256 * 1024 * 1024;
const DEFAULT_SEARCH_ENTRIES = 5000;
const MAX_SEARCH_ENTRIES = 100000;
const SEARCH_READ_CHUNK_BYTES = 64 * 1024;
const MAX_SEARCH_SNIPPET_CHARS = 240;
const MAX_SEARCH_IGNORE_PATTERNS = 100;
const DEFAULT_SEARCH_IGNORE_PATTERNS = Object.freeze([
  ...DEFAULT_SHELL_IGNORE_PATTERNS,
]);
const DEFAULT_EXEC_TIMEOUT_MS = 30000;
const MAX_EXEC_TIMEOUT_MS = 600000;
const DEFAULT_BACKGROUND_EXEC_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const MAX_BACKGROUND_EXEC_TIMEOUT_MS = DEFAULT_BACKGROUND_EXEC_TIMEOUT_MS;
const DEFAULT_EXEC_OUTPUT_BYTES = 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_TERMINAL_BUFFER_BYTES = 512 * 1024;
const MAX_TERMINAL_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TERMINALS = 64;
const HARD_MAX_TERMINALS = 256;
const DEFAULT_MAX_TERMINALS_PER_WORKSPACE = 16;
const HARD_MAX_TERMINALS_PER_WORKSPACE = 64;
const DEFAULT_MAX_ACTIVE_EXEC = 32;
const HARD_MAX_ACTIVE_EXEC = 128;
const DEFAULT_CHANGE_CONTENT_BYTES = 32 * 1024 * 1024;
const MAX_CHANGE_CONTENT_BYTES = 256 * 1024 * 1024;
const DEFAULT_CHANGE_HASH_WINDOW_MS = 5000;
const MAX_CHANGE_HASH_WINDOW_MS = 60 * 1000;
const MAX_PROXY_HOPS = 8;
const MAX_PROXY_STDERR_BYTES = 32 * 1024;
const INTERACTIVE_AUTH_TIMEOUT_MS = 13 * 60 * 1000;
const MAX_SFTP_ACTIVE_REQUESTS = 32;
const MAX_SFTP_PENDING_REQUESTS = 64;
const CHANGE_HASH_CHUNK_BYTES = 64 * 1024;
const CHANGE_HASH_CONCURRENCY = 4;
const DEFAULT_SEARCH_CONCURRENCY = 4;
const HARD_MAX_SEARCH_CONCURRENCY = 8;

function boundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(number)));
}

function normalizeExecRequest(
  command,
  args,
  {
    mode = "shell",
    cwd = ".",
    timeoutMs,
    maxOutputBytes = DEFAULT_EXEC_OUTPUT_BYTES,
    env = {},
    pty = false,
  } = {},
  {
    defaultTimeoutMs = DEFAULT_EXEC_TIMEOUT_MS,
    maxTimeoutMs = MAX_EXEC_TIMEOUT_MS,
  } = {},
) {
  if (typeof command !== "string" || !command.trim() || command.length > 16384 || command.includes("\0")) {
    throw new RemoteError("INVALID_ARGUMENT", "Remote command must be a non-empty string without NUL bytes");
  }
  if (!Array.isArray(args) || args.length > 256) {
    throw new RemoteError("INVALID_ARGUMENT", "Command args must be an array with at most 256 entries");
  }
  if (args.some((value) => typeof value !== "string" || value.length > 16384 || value.includes("\0"))) {
    throw new RemoteError("INVALID_ARGUMENT", "Every command argument must be a string without NUL bytes");
  }
  const resolvedMode = mode || (args.length ? "argv" : "shell");
  if (!["shell", "argv"].includes(resolvedMode)) {
    throw new RemoteError("INVALID_ARGUMENT", "Execution mode must be shell or argv");
  }
  if (resolvedMode === "shell" && args.length) {
    throw new RemoteError("INVALID_ARGUMENT", "Shell mode does not accept args; use argv mode or include arguments in command");
  }
  const resolvedTimeout = timeoutMs === undefined ? defaultTimeoutMs : timeoutMs;
  if (!Number.isInteger(resolvedTimeout) || resolvedTimeout < 1 || resolvedTimeout > maxTimeoutMs) {
    throw new RemoteError("INVALID_ARGUMENT", `timeoutMs must be between 1 and ${maxTimeoutMs}`);
  }
  if (!Number.isInteger(maxOutputBytes) || maxOutputBytes < 1 || maxOutputBytes > MAX_EXEC_OUTPUT_BYTES) {
    throw new RemoteError("INVALID_ARGUMENT", `maxOutputBytes must be between 1 and ${MAX_EXEC_OUTPUT_BYTES}`);
  }
  if (typeof pty !== "boolean") {
    throw new RemoteError("INVALID_ARGUMENT", "pty must be a boolean");
  }
  return {
    command,
    args: [...args],
    mode: resolvedMode,
    cwd,
    timeoutMs: resolvedTimeout,
    maxOutputBytes,
    env,
    pty,
  };
}

export function createSftpApi(sftp, {
  timeoutMs = DEFAULT_SFTP_REQUEST_TIMEOUT_MS,
  onTimeout = null,
} = {}) {
  const requestTimeoutMs = normalizeSftpRequestTimeout(timeoutMs);
  const active = new Set();
  const pending = [];
  let closed = false;
  let timedOut = false;
  let timeoutEvents = 0;
  let timeoutObserver = typeof onTimeout === "function" ? onTimeout : null;

  const closedError = () => new RemoteError(
    "SSH_CONNECTION_LOST",
    "The SFTP channel was closed",
    { reason: "sftp-channel-closed" },
  );
  const unavailableError = () => (timedOut ? sftpChannelResetError() : closedError());
  const clearTimer = (task) => {
    if (task?.timer) {
      clearTimeout(task.timer);
      task.timer = null;
    }
  };
  const settle = (task, error, value) => {
    if (task.settled) return;
    task.settled = true;
    clearTimer(task);
    active.delete(task);
    if (error) task.reject(error);
    else task.resolve(value);
    drain();
  };
  const start = (task) => {
    active.add(task);
    task.timer = setTimeout(() => {
      if (task.settled || closed) return;
      timedOut = true;
      timeoutEvents += 1;
      const activeRequests = active.size;
      const pendingRequests = pending.length;
      const timeoutError = sftpRequestTimeoutError({
        operation: task.operationName,
        timeoutMs: requestTimeoutMs,
        activeRequests,
        pendingRequests,
      });
      const resetError = sftpChannelResetError();
      closed = true;
      for (const current of [...active]) {
        clearTimer(current);
        if (current.settled) continue;
        current.settled = true;
        current.reject(current === task ? timeoutError : resetError);
      }
      active.clear();
      for (const current of pending.splice(0)) {
        clearTimer(current);
        if (current.settled) continue;
        current.settled = true;
        current.reject(resetError);
      }
      try {
        if (typeof sftp?.end === "function") sftp.end();
        else if (typeof sftp?.close === "function") sftp.close();
      } catch {
        // The channel may already be gone; the timeout error still stands.
      }
      if (typeof timeoutObserver === "function") {
        try {
          timeoutObserver({
            operation: task.operationName,
            timeoutMs: requestTimeoutMs,
            activeRequests,
            pendingRequests,
            error: timeoutError,
          });
        } catch {
          // Observers must not prevent the channel reset.
        }
      }
    }, requestTimeoutMs);
    Promise.resolve()
      .then(() => task.operation(task))
      .then((value) => settle(task, null, value), (error) => settle(task, error));
  };
  const drain = () => {
    while (!closed && active.size < MAX_SFTP_ACTIVE_REQUESTS && pending.length) {
      const next = pending.shift();
      start(next);
    }
  };
  const failAll = () => {
    if (closed) return;
    closed = true;
    const failure = closedError();
    for (const task of [...active]) {
      clearTimer(task);
      if (task.settled) continue;
      task.settled = true;
      task.reject(failure);
    }
    active.clear();
    for (const task of pending.splice(0)) {
      clearTimer(task);
      if (task.settled) continue;
      task.settled = true;
      task.reject(failure);
    }
  };
  if (typeof sftp?.once === "function") {
    sftp.once("close", failAll);
    sftp.once("end", failAll);
  }
  const schedule = (operation, operationName = "request") => {
    if (closed) return Promise.reject(unavailableError());
    if (active.size >= MAX_SFTP_ACTIVE_REQUESTS) {
      if (pending.length >= MAX_SFTP_PENDING_REQUESTS) {
        return Promise.reject(new RemoteError(
          "SFTP_BACKPRESSURE",
          "The SFTP request queue is full; retry after an active request completes",
          {
            maxActiveRequests: MAX_SFTP_ACTIVE_REQUESTS,
            maxPendingRequests: MAX_SFTP_PENDING_REQUESTS,
            activeRequests: active.size,
          },
        ));
      }
    } else {
      let resolvePromise;
      let rejectPromise;
      const promise = new Promise((resolve, reject) => {
        resolvePromise = resolve;
        rejectPromise = reject;
      });
      const task = {
        operation,
        operationName,
        resolve: resolvePromise,
        reject: rejectPromise,
        settled: false,
        timer: null,
      };
      if (active.size < MAX_SFTP_ACTIVE_REQUESTS) start(task);
      else pending.push(task);
      return promise;
    }
    return new Promise((resolve, reject) => {
      pending.push({ operation, operationName, resolve, reject, settled: false, timer: null });
    });
  };
  const call = (method, ...args) => schedule(() =>
    new Promise((resolve, reject) => {
      sftp[method](...args, (error, ...values) => {
        if (error) {
          reject(mapSftpError(error, String(args[0] ?? "")));
          return;
        }
        resolve(values.length <= 1 ? values[0] : values);
      });
    }), method);

  const result = {
    readFile: (remotePath) => call("readFile", remotePath),
    writeFile: (remotePath, data, options) => options === undefined
      ? call("writeFile", remotePath, data)
      : call("writeFile", remotePath, data, options),
    open: (remotePath, flags, mode = 0o600) => schedule((task) => new Promise((resolve, reject) => {
      sftp.open(remotePath, flags, { mode }, (error, handle) => {
        if (task.settled) {
          if (!error && handle) {
            try {
              sftp.close(handle, () => {});
            } catch {
              // A timed-out or reset channel may already have released it.
            }
          }
          return;
        }
        if (error) reject(mapSftpError(error, remotePath));
        else resolve(handle);
      });
    }), "open"),
    close: (handle) => call("close", handle),
    read: (handle, buffer, offset, length, position) => schedule(() =>
      new Promise((resolve, reject) => {
        sftp.read(handle, buffer, offset, length, position, (error, bytesRead) => {
          if (error) reject(mapSftpError(error, "read"));
          else resolve(bytesRead);
        });
      }), "read"),
    write: (handle, buffer, offset, length, position) => schedule(() =>
      new Promise((resolve, reject) => {
        sftp.write(handle, buffer, offset, length, position, (error) => {
          if (error) reject(mapSftpError(error, "write"));
          else resolve();
        });
      }), "write"),
    readdir: (remotePath) => call("readdir", remotePath),
    stat: (remotePath) => call("stat", remotePath),
    lstat: (remotePath) => call("lstat", remotePath),
    realpath: (remotePath) => call("realpath", remotePath),
    mkdir: (remotePath) => call("mkdir", remotePath),
    rmdir: (remotePath) => call("rmdir", remotePath),
    unlink: (remotePath) => call("unlink", remotePath),
    rename: (oldPath, newPath) => call("rename", oldPath, newPath),
    setstat: (remotePath, attrs) => call("setstat", remotePath, attrs),
    readPartial: async (remotePath, offset, length) => {
      if (!Number.isSafeInteger(offset) || offset < 0) {
        throw new RemoteError("INVALID_ARGUMENT", "readPartial offset must be non-negative");
      }
      if (!Number.isSafeInteger(length) || length < 0) {
        throw new RemoteError("INVALID_ARGUMENT", "readPartial length must be non-negative");
      }
      if (!length) return Buffer.alloc(0);
      const handle = await result.open(remotePath, "r");
      const buffer = Buffer.allocUnsafe(length);
      let total = 0;
      try {
        while (total < length) {
          const bytesRead = await result.read(handle, buffer, total, length - total, offset + total);
          if (!bytesRead) break;
          total += bytesRead;
        }
        return buffer.subarray(0, total);
      } finally {
        await result.close(handle).catch(() => {});
      }
    },
    renameOverwrite: async (oldPath, newPath) => {
      const extension = sftp?._extensions?.["posix-rename@openssh.com"];
      if (extension === "1" && typeof sftp.ext_openssh_rename === "function") {
        return schedule(() => new Promise((resolve, reject) => {
          sftp.ext_openssh_rename(oldPath, newPath, (error) => {
            if (error) reject(mapSftpError(error, newPath));
            else resolve();
          });
        }), "ext_openssh_rename");
      }

      const backup = `${newPath}.remote-ssh-bak-${randomUUID()}.tmp`;
      try {
        await result.rename(newPath, backup);
      } catch (error) {
        if (error?.code === "NOT_FOUND") return result.rename(oldPath, newPath);
        throw error;
      }
      try {
        await result.rename(oldPath, newPath);
      } catch (error) {
        try {
          await result.rename(backup, newPath);
        } catch (rollbackError) {
          throw new RemoteError(
            "SFTP_ATOMIC_REPLACE_FAILED",
            "Atomic remote replacement failed and the previous file could not be restored",
            {
              path: newPath,
              backupPath: backup,
              cause: String(error?.message || error).slice(0, 400),
              rollbackCause: String(rollbackError?.message || rollbackError).slice(0, 400),
            },
          );
        }
        throw error;
      }
      await result.unlink(backup).catch(() => {});
    },
    snapshot: () => ({
      activeRequests: active.size,
      pendingRequests: pending.length,
      maxActiveRequests: MAX_SFTP_ACTIVE_REQUESTS,
      maxPendingRequests: MAX_SFTP_PENDING_REQUESTS,
      timeoutMs: requestTimeoutMs,
      timedOut,
      timeoutEvents,
      closed,
    }),
    setTimeoutHandler: (handler) => {
      timeoutObserver = typeof handler === "function" ? handler : null;
    },
  };
  return result;
}

function pickFirst(config, key) {
  const value = config?.[key];
  return Array.isArray(value) ? value[0] : value;
}

function defaultAgentPath(environment, home, platform) {
  if (environment.SSH_AUTH_SOCK) return environment.SSH_AUTH_SOCK;
  if (platform === "win32") return "\\\\.\\pipe\\openssh-ssh-agent";
  return undefined;
}

function defaultUsername(environment) {
  for (const key of ["USER", "USERNAME", "LOGNAME"]) {
    const value = environment?.[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  try {
    return os.userInfo().username || undefined;
  } catch {
    return undefined;
  }
}

function parseProxyJumpSpecs(value) {
  if (value === undefined || value === null) return [];
  const text = String(value).trim();
  if (!text || text.toLowerCase() === "none") return [];
  const specs = text.split(",").map((item) => item.trim());
  if (!specs.length || specs.length > MAX_PROXY_HOPS || specs.some((item) => !item)) {
    throw new RemoteError(
      "INVALID_CONNECTION",
      `ProxyJump must contain between 1 and ${MAX_PROXY_HOPS} valid hops`,
    );
  }
  return specs;
}

function parseProxyHopSpec(spec) {
  if (typeof spec !== "string" || !spec.trim() || spec.length > 1024 || /[\s\0]/u.test(spec)) {
    throw new RemoteError("INVALID_CONNECTION", "ProxyJump contains an invalid hop specification");
  }
  let rest = spec.trim();
  let username;
  const at = rest.lastIndexOf("@");
  if (at >= 0) {
    username = rest.slice(0, at);
    rest = rest.slice(at + 1);
    if (!username || /[\s\0]/u.test(username)) {
      throw new RemoteError("INVALID_CONNECTION", "ProxyJump contains an invalid user name");
    }
  }
  let host;
  let port;
  if (rest.startsWith("[")) {
    const close = rest.indexOf("]");
    if (close < 2) throw new RemoteError("INVALID_CONNECTION", "ProxyJump contains an invalid bracketed host");
    host = rest.slice(1, close);
    const suffix = rest.slice(close + 1);
    if (suffix) {
      if (!/^:\d+$/u.test(suffix)) {
        throw new RemoteError("INVALID_CONNECTION", "ProxyJump contains an invalid hop port");
      }
      port = Number(suffix.slice(1));
    }
  } else {
    const colonCount = (rest.match(/:/gu) || []).length;
    if (colonCount === 1) {
      const split = rest.lastIndexOf(":");
      host = rest.slice(0, split);
      port = Number(rest.slice(split + 1));
    } else {
      host = rest;
    }
  }
  if (!host || host.startsWith("-") || /[\s\0]/u.test(host)) {
    throw new RemoteError("INVALID_CONNECTION", "ProxyJump contains an invalid hop host");
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new RemoteError("INVALID_CONNECTION", "ProxyJump contains an invalid hop port");
  }
  return { username, host, port };
}

function tokenizeProxyCommand(input) {
  if (typeof input !== "string" || !input.trim() || input.length > 8192 || /[\0\r\n]/u.test(input)) {
    throw new RemoteError("INVALID_PROXY_COMMAND", "ProxyCommand is empty or contains invalid control characters");
  }
  const tokens = [];
  let current = "";
  let quote = null;
  let hasToken = false;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quote === "'") {
      if (character === "'") quote = null;
      else current += character;
      continue;
    }
    if (quote === '"') {
      if (character === '"') {
        quote = null;
      } else if (character === "\\" && index + 1 < input.length && ['"', "\\"].includes(input[index + 1])) {
        current += input[++index];
      } else {
        if ("`$".includes(character)) {
          throw new RemoteError(
            "UNSAFE_PROXY_COMMAND",
            "ProxyCommand contains shell expansion characters; use a direct executable and static arguments",
          );
        }
        current += character;
      }
      continue;
    }
    if (/\s/u.test(character)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      hasToken = true;
      continue;
    }
    if ("|&;<>()`$".includes(character)) {
      throw new RemoteError(
        "UNSAFE_PROXY_COMMAND",
        "ProxyCommand uses shell operators; configure a single executable and arguments instead",
      );
    }
    if (character === "\\" && index + 1 < input.length && /[\s'"\\]/u.test(input[index + 1])) {
      current += input[++index];
      hasToken = true;
      continue;
    }
    current += character;
    hasToken = true;
  }
  if (quote) throw new RemoteError("INVALID_PROXY_COMMAND", "ProxyCommand has an unterminated quote");
  if (hasToken) tokens.push(current);
  if (!tokens.length || !tokens[0]) {
    throw new RemoteError("INVALID_PROXY_COMMAND", "ProxyCommand has no executable");
  }
  return tokens;
}

function expandProxyCommandArguments(tokens, target) {
  const values = {
    h: target.host,
    p: String(target.port),
    r: target.username || "",
    n: target.alias || target.host,
    "%": "%",
  };
  return tokens.map((token) => {
    let output = "";
    for (let index = 0; index < token.length; index += 1) {
      if (token[index] !== "%") {
        output += token[index];
        continue;
      }
      const next = token[index + 1];
      if (!next || !Object.prototype.hasOwnProperty.call(values, next)) {
        throw new RemoteError(
          "INVALID_PROXY_COMMAND",
          `ProxyCommand contains an unsupported token: %${next || ""}`,
        );
      }
      output += values[next];
      index += 1;
    }
    return output;
  });
}

function prepareProxyCommand(target) {
  const tokens = tokenizeProxyCommand(target.proxyCommand);
  const expanded = expandProxyCommandArguments(tokens, target);
  const executable = expanded[0];
  const basename = path.basename(executable).toLowerCase().replace(/\.exe$/u, "");
  const shellExecutables = new Set([
    "sh", "bash", "zsh", "dash", "fish", "ksh", "csh", "tcsh",
    "cmd", "powershell", "pwsh", "wscript", "cscript", "mshta",
  ]);
  if (shellExecutables.has(basename)) {
    throw new RemoteError(
      "UNSAFE_PROXY_COMMAND",
      "ProxyCommand must not invoke a command shell",
      { executable: basename },
    );
  }
  let args = expanded.slice(1);
  if (basename === "ssh") {
    const unsafeOptions = new Set([
      "stricthostkeychecking=no",
      "stricthostkeychecking=off",
      "stricthostkeychecking=accept-new",
      "userknownhostsfile=/dev/null",
      "userknownhostsfile=nul",
      "userknownhostsfile=none",
      "globalknownhostsfile=/dev/null",
      "globalknownhostsfile=nul",
      "globalknownhostsfile=none",
      "batchmode=no",
    ]);
    for (let index = 0; index < args.length; index += 1) {
      const value = String(args[index] || "").toLowerCase();
      let option = value === "-o" ? String(args[index + 1] || "").toLowerCase() : null;
      if (option === null && value.startsWith("-o") && value.length > 2) option = value.slice(2);
      if (!option) continue;
      const compact = option
        .trim()
        .replace(/\s*=\s*/u, "=")
        .replace(/\s+/gu, "=")
        .toLowerCase();
      if (unsafeOptions.has(compact)) {
        throw new RemoteError(
          "UNSAFE_PROXY_COMMAND",
          "ProxyCommand attempts to disable OpenSSH host key verification or non-interactive authentication",
          { option },
        );
      }
    }
    args = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", ...args];
  }
  return { executable, args, display: `${executable} ${args.join(" ")}`.trim().slice(0, 500) };
}

function proxyHopDetails(hop, index, totalHops) {
  return {
    hopIndex: index,
    hopNumber: index + 1,
    totalHops,
    hopAlias: hop.alias,
    hopHost: hop.host,
    hopPort: hop.port,
    hopRole: index === totalHops - 1 ? "target" : "proxy-jump",
  };
}

export async function resolveConnectionTarget(
  connection,
  {
    resolveConfig = resolveSshConfig,
    env = process.env,
    platform = process.platform,
    home = os.homedir(),
    configFile = null,
  } = {},
) {
  let config = {};
  let selectedConfigFile = null;
  if (connection.useSshConfig !== false) {
    selectedConfigFile = configFile;
    if (!selectedConfigFile) {
      const candidate = path.join(home, ".ssh", "config");
      try {
        await fs.access(candidate);
        selectedConfigFile = candidate;
      } catch {
        selectedConfigFile = null;
      }
    }
    config = await resolveConfig(connection.host, {
      env,
      home,
      platform,
      configFile: selectedConfigFile,
    });
  }

  const host = pickFirst(config, "hostname") || connection.host;
  const configPort = Number(pickFirst(config, "port"));
  const port = connection.port || (Number.isInteger(configPort) ? configPort : 22);
  const username = connection.username || pickFirst(config, "user") || defaultUsername(env);
  if (!host || /[\s\0]/u.test(host) || String(host).startsWith("-")) {
    throw new RemoteError("INVALID_CONNECTION", "Resolved SSH host name is invalid");
  }
  if (!username || !Number.isInteger(Number(port)) || Number(port) < 1 || Number(port) > 65535) {
    throw new RemoteError("INVALID_CONNECTION", "Resolved SSH user or port is invalid");
  }

  const proxyCommand = pickFirst(config, "proxycommand");
  const normalizedProxyCommand = proxyCommand && String(proxyCommand).trim().toLowerCase() !== "none"
    ? String(proxyCommand).trim()
    : null;
  const proxyJump = pickFirst(config, "proxyjump");
  const proxyJumpSpecs = parseProxyJumpSpecs(proxyJump);
  const gssapiAuthentication = String(pickFirst(config, "gssapiauthentication") || "").toLowerCase() === "yes";
  const pkcs11ProviderValue = String(pickFirst(config, "pkcs11provider") || "").trim();
  const pkcs11Provider = pkcs11ProviderValue && pkcs11ProviderValue.toLowerCase() !== "none"
    ? pkcs11ProviderValue
    : null;

  const identityFiles = [];
  if (connection.identityFile) identityFiles.push(expandHome(connection.identityFile, home));
  for (const file of config.identityfile || []) {
    const expanded = expandHome(file, home);
    if (!identityFiles.includes(expanded)) identityFiles.push(expanded);
  }

  const configAgent = pickFirst(config, "identityagent");
  let agent;
  const normalizedAgent = String(configAgent || "").toLowerCase();
  if (normalizedAgent === "none") {
    agent = undefined;
  } else if (normalizedAgent && normalizedAgent !== "ssh_auth_sock") {
    agent = expandHome(configAgent, home);
  } else {
    agent = defaultAgentPath(env, home, platform);
  }
  const configIdentitiesOnly = String(pickFirst(config, "identitiesonly") || "").trim().toLowerCase();
  const identitiesOnly = connection.identitiesOnly === true ||
    ["yes", "true", "1"].includes(configIdentitiesOnly);

  return {
    alias: connection.host,
    configFile: connection.useSshConfig !== false ? selectedConfigFile : null,
    host: String(host),
    port: Number(port),
    username: String(username),
    identityFiles,
    agent,
    identitiesOnly,
    proxyCommand: normalizedProxyCommand,
    proxyJump: proxyJumpSpecs,
    gssapiAuthentication,
    pkcs11Provider,
    useSshConfig: connection.useSshConfig !== false,
  };
}

export async function resolveConnectionChain(connection, options = {}) {
  const target = await resolveConnectionTarget(connection, options);
  if (target.proxyCommand && target.proxyJump.length) {
    throw new RemoteError(
      "SSH_PROXY_CONFLICT",
      "Both ProxyCommand and ProxyJump are configured for this host; keep only one transport",
      { host: target.host },
    );
  }
  if (target.proxyCommand) {
    if (target.useSshConfig && (target.gssapiAuthentication || target.pkcs11Provider)) {
      return {
        target,
        hops: [{ ...target, proxyJump: [] }],
        proxyCommand: null,
        backend: "openssh",
      };
    }
    try {
      return {
        target,
        hops: [{ ...target, proxyJump: [] }],
        proxyCommand: prepareProxyCommand(target),
      };
    } catch (error) {
      if (!target.useSshConfig || !target.alias) throw error;
      return {
        target,
        hops: [{ ...target, proxyJump: [] }],
        proxyCommand: null,
        backend: "openssh",
      };
    }
  }
  if (target.useSshConfig && (target.gssapiAuthentication || target.pkcs11Provider)) {
    return {
      target,
      hops: [{ ...target, proxyJump: [] }],
      proxyCommand: null,
      backend: "openssh",
    };
  }
  if (!target.proxyJump.length) {
    return { target, hops: [target], proxyCommand: null };
  }

  const hops = [];
  let openSshAdvanced = false;
  const stack = new Set([`alias:${target.alias}`, `endpoint:${target.username}@${target.host}:${target.port}`]);
  const addHop = async (spec) => {
    if (hops.length >= MAX_PROXY_HOPS) {
      throw new RemoteError(
        "SSH_PROXY_TOO_DEEP",
        `ProxyJump exceeds the supported maximum of ${MAX_PROXY_HOPS} hops`,
      );
    }
    const parsed = parseProxyHopSpec(spec);
    const hop = await resolveConnectionTarget(
      {
        host: parsed.host,
        port: parsed.port,
        username: parsed.username,
        useSshConfig: true,
      },
      options,
    );
    const aliasKey = `alias:${hop.alias}`;
    const endpointKey = `endpoint:${hop.username}@${hop.host}:${hop.port}`;
    if (stack.has(aliasKey) || stack.has(endpointKey)) {
      throw new RemoteError(
        "SSH_PROXY_LOOP",
        "ProxyJump contains a loop or duplicate host in the connection chain",
        { hop: spec, alias: hop.alias },
      );
    }
    if (hop.proxyCommand || hop.gssapiAuthentication || hop.pkcs11Provider) {
      openSshAdvanced = true;
    }
    stack.add(aliasKey);
    stack.add(endpointKey);
    for (const nested of hop.proxyJump || []) await addHop(nested);
    hops.push({ ...hop, proxyJump: [] });
    stack.delete(aliasKey);
    stack.delete(endpointKey);
  };
  for (const spec of target.proxyJump) await addHop(spec);
  hops.push({ ...target, proxyJump: [] });
  return openSshAdvanced
    ? { target, hops, proxyCommand: null, backend: "openssh" }
    : { target, hops, proxyCommand: null };
}

function sshError(error, context = {}) {
  const level = error?.level || "";
  const message = String(error?.message || error || "SSH connection failed");
  let code = "SSH_CONNECTION_FAILED";
  let text = "SSH connection failed";

  if (level.includes("timeout") || /timed out/i.test(message)) {
    code = "SSH_TIMEOUT";
    text = "SSH connection timed out";
  } else if (level.includes("authentication") || /authentication|all configured authentication methods failed/i.test(message)) {
    code = "SSH_AUTH_FAILED";
    text = "SSH authentication failed; check the key, agent, and user name";
  } else if (/bad passphrase|integrity check failed/iu.test(message)) {
    code = "SSH_KEY_PASSPHRASE_INVALID";
    text = "The private key passphrase is incorrect";
  } else if (/encrypted private .*key|cannot parse privateKey/i.test(message) && /encrypted|passphrase/i.test(message)) {
    code = "SSH_KEY_ENCRYPTED";
    text = "The private key is encrypted; enter its passphrase in the local prompt or load it into ssh-agent";
  } else if (/cannot parse privateKey|unsupported key format/i.test(message)) {
    code = "SSH_KEY_INVALID";
    text = "The private key format is unsupported";
  } else if (/failed to connect to agent|unable to connect.*agent/i.test(message)) {
    code = "SSH_AUTH_UNAVAILABLE";
    text = "SSH agent is unavailable; start ssh-agent or configure an identity file";
  } else if (error?.code === "ENOTFOUND" || /getaddrinfo|name or service not known/i.test(message)) {
    code = "SSH_HOST_UNRESOLVED";
    text = "SSH host name could not be resolved";
  } else if (error?.code === "ECONNREFUSED") {
    code = "SSH_CONNECTION_REFUSED";
    text = "SSH server refused the connection";
  } else if (level === "client-socket") {
    text = "SSH socket connection failed";
  }

  return new RemoteError(code, text, {
    ...context,
    cause: message.slice(0, 500),
  });
}

function publicKeyInfo(keyBlob) {
  const blob = Buffer.isBuffer(keyBlob) ? keyBlob : Buffer.from(keyBlob || []);
  if (blob.length < 4) return { publicKey: blob.toString("base64"), keyType: null };
  const keyTypeLength = blob.readUInt32BE(0);
  if (keyTypeLength < 1 || keyTypeLength > 128 || 4 + keyTypeLength > blob.length) {
    return { publicKey: blob.toString("base64"), keyType: null };
  }
  return {
    publicKey: blob.toString("base64"),
    keyType: blob.subarray(4, 4 + keyTypeLength).toString("ascii"),
  };
}

async function openSshClientOnce(
  entry,
  privateKey,
  heartbeat,
  {
    sock,
    proxyHandle,
    signal,
    auth = null,
    authData = null,
    agentPreference = null,
  } = {},
) {
  const { target, hostKeyOptions, index, totalHops } = entry;
  const hop = proxyHopDetails(target, index, totalHops);
  const context = {
    ...hop,
    host: target.host,
    port: target.port,
  };
  const client = new Client();
  let verification;
  let seenFingerprint = null;

  await new Promise((resolve, reject) => {
    let settled = false;
    let abortTimer = null;
    const onAbort = () => {
      if (settled) return;
      finish(new RemoteError("CANCELLED", "SSH connection attempt was cancelled", hop));
      abortTimer = setTimeout(() => client.end(), 0);
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    const finish = (error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener?.("abort", onAbort);
      if (abortTimer) clearTimeout(abortTimer);
      if (error) {
        reject(error);
        client.end();
      } else {
        resolve();
      }
    };

    client.once("ready", () => finish());
    client.on("error", (error) => {
      if (!settled) {
        if (proxyHandle?.state.error) {
          finish(proxyHandle.state.error);
        } else if (verification && !verification.ok) {
          finish(hostVerificationError(verification, target, hop));
        } else {
          finish(sshError(error, context));
        }
      }
    });
    client.once("close", () => {
      if (!settled) {
        if (proxyHandle?.state.error) finish(proxyHandle.state.error);
        else if (verification && !verification.ok) finish(hostVerificationError(verification, target, hop));
        else finish(sshError(new Error("SSH connection closed before authentication completed"), context));
      }
    });
    proxyHandle?.failurePromise?.then((error) => finish(error));

    const options = {
      host: target.host,
      port: target.port,
      username: target.username,
      readyTimeout: auth ? INTERACTIVE_AUTH_TIMEOUT_MS : 15000,
      keepaliveInterval: heartbeat.intervalMs,
      keepaliveCountMax: heartbeat.countMax,
      hostVerifier: (presentedKey) => {
        const keyBlob = Buffer.isBuffer(presentedKey)
          ? presentedKey
          : Buffer.from(presentedKey);
        const hashHex = createHash("sha256").update(keyBlob).digest("hex");
        const keyInfo = publicKeyInfo(keyBlob);
        seenFingerprint = fingerprintFromHex(hashHex);
        verification = verifyHostKey({
          host: target.host,
          port: target.port,
          hostHashHex: hashHex,
          knownHostsFiles: hostKeyOptions.knownHostsFiles,
          trustedFingerprints: hostKeyOptions.trustedFingerprints,
          presentedPublicKey: keyInfo.publicKey,
          presentedKeyType: keyInfo.keyType,
        });
        return verification.ok;
      },
    };
    if (sock) options.sock = sock;
    if (privateKey) options.privateKey = privateKey;
    if (authData?.passphrase) options.passphrase = authData.passphrase;
    if (!privateKey && target.agent) {
      options.agent = agentPreference
        ? createPreferredKeyAgent(
            ssh2,
            target.agent,
            agentPreference.preferredBlobs,
            agentPreference.only,
          )
        : target.agent;
    }

    if (auth && !privateKey && !options.password) {
      let passwordPrompts = 0;
      let keyboardPrompts = 0;
      const handleKeyboard = (_name, _instructions, _language, prompts, finishKeyboard) => {
        const normalized = Array.isArray(prompts)
          ? prompts.map((prompt, promptIndex) => ({
              id: `response-${promptIndex}`,
              label: String(prompt?.prompt || "Authentication response").slice(0, 240),
              echo: prompt?.echo === true,
            }))
          : [];
        void auth.prompt({
          kind: "keyboard-interactive",
          prompts: normalized,
          target,
          hopIndex: index,
          retry: keyboardPrompts > 0,
          signal,
        }).then((response) => {
          keyboardPrompts += 1;
          finishKeyboard(response.values);
        }).catch((error) => {
          try {
            finishKeyboard([]);
          } catch {
            // The connection may already be closed.
          }
          finish(error);
          try {
            client.end();
          } catch {
            // The socket may already be gone.
          }
        });
      };
      options.authHandler = (methodsLeft, _partialSuccess, callback) => {
        const choose = async () => {
          if (methodsLeft === null) return "none";
          if (Array.isArray(methodsLeft) && methodsLeft.includes("password") && passwordPrompts < 3) {
            const response = await auth.prompt({
              kind: "password",
              prompts: [{ id: "response-0", label: "SSH password", echo: false }],
              target,
              hopIndex: index,
              retry: passwordPrompts > 0,
              signal,
            });
            passwordPrompts += 1;
            return { type: "password", username: target.username, password: response.values[0] };
          }
          if (
            Array.isArray(methodsLeft) &&
            methodsLeft.includes("keyboard-interactive") &&
            keyboardPrompts < 3
          ) {
            return {
              type: "keyboard-interactive",
              username: target.username,
              prompt: handleKeyboard,
            };
          }
          return false;
        };
        void choose().then((choice) => callback(choice)).catch((error) => {
          callback(false);
          finish(error);
          try {
            client.end();
          } catch {
            // The socket may already be gone.
          }
        });
      };
    }

    if (!privateKey && !target.agent && !auth) {
      finish(
        new RemoteError(
          "SSH_AUTH_UNAVAILABLE",
          "No SSH identity is available; configure an identity file or start ssh-agent",
          context,
        ),
      );
      return;
    }
    throwIfAborted(signal);
    try {
      client.connect(options);
    } catch (error) {
      finish(sshError(error, context));
    }
  });
  return { client, fingerprint: seenFingerprint };
}

async function openSshClient(entry, heartbeat, transport = {}) {
  const { target } = entry;
  const { privateKeys, publicKeyBlobs } = await readIdentityMaterial(target.identityFiles);
  const candidates = privateKeys.map((item) => ({ key: item.key, agentPreference: null }));
  const agentPreference = {
    preferredBlobs: publicKeyBlobs,
    only: target.identitiesOnly === true,
  };
  const canUseAgent = Boolean(target.agent) &&
    (!agentPreference.only || agentPreference.preferredBlobs.length > 0);
  if (canUseAgent) candidates.push({ key: null, agentPreference });
  const auth = transport.auth || null;
  if (!candidates.length && !auth) {
    throw new RemoteError(
      "SSH_AUTH_UNAVAILABLE",
      "No SSH identity is available; configure an identity file or start ssh-agent",
      {
        ...proxyHopDetails(target, entry.index, entry.totalHops),
        host: target.host,
      },
    );
  }

  let lastError;
  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index];
    try {
      return await openSshClientOnce(entry, candidate.key, heartbeat, {
        ...transport,
        auth,
        agentPreference: candidate.agentPreference,
      });
    } catch (error) {
      if (error.code === "SSH_KEY_ENCRYPTED" && auth) {
        let passphraseAttempts = 0;
        let passphraseError = null;
        while (passphraseAttempts < 3) {
          const passphrase = await auth.prompt({
            kind: "passphrase",
            prompts: [{ id: "response-0", label: "Private key passphrase", echo: false }],
            target,
            hopIndex: entry.index,
            retry: passphraseAttempts > 0,
            signal: transport.signal,
          });
          passphraseAttempts += 1;
          try {
            return await openSshClientOnce(entry, candidate.key, heartbeat, {
              ...transport,
              auth,
              authData: { passphrase: passphrase.values[0] },
              agentPreference: candidate.agentPreference,
            });
          } catch (errorWithPassphrase) {
            passphraseError = errorWithPassphrase;
            if (errorWithPassphrase.code !== "SSH_KEY_PASSPHRASE_INVALID") break;
          }
        }
        if (passphraseError?.code === "SSH_KEY_PASSPHRASE_INVALID") {
          auth.invalidate?.({ target, hopIndex: entry.index });
        }
        lastError = passphraseError;
        continue;
      }
      const canRetry =
        ["SSH_AUTH_FAILED", "SSH_KEY_ENCRYPTED", "SSH_KEY_INVALID"].includes(error.code) &&
        index < candidates.length - 1;
      if (!canRetry) {
        if (candidate.key === null && error.code === "SSH_AUTH_UNAVAILABLE" && lastError) {
          throw lastError;
        }
        throw error;
      }
      lastError = error;
    }
  }
  if (auth) {
    try {
      return await openSshClientOnce(entry, null, heartbeat, {
        ...transport,
        auth,
        agentPreference: canUseAgent ? agentPreference : null,
      });
    } catch (error) {
      if (error.code === "SSH_AUTH_FAILED") {
        auth.invalidate?.({ target, hopIndex: entry.index });
      }
      throw error;
    }
  }
  throw lastError;
}

async function startProxyCommand(command, entry, options = {}) {
  const hop = proxyHopDetails(entry.target, entry.index, entry.totalHops);
  const context = {
    ...hop,
    stage: "proxy-command",
    executable: command.executable,
  };
  throwIfAborted(options.signal);
  let child;
  try {
    child = spawn(command.executable, command.args, {
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
      env: options.env || process.env,
    });
  } catch (error) {
    throw new RemoteError("SSH_PROXY_COMMAND_FAILED", "Could not start ProxyCommand", {
      ...context,
      cause: String(error?.message || error).slice(0, 500),
    });
  }

  let stderr = "";
  let closedByManager = false;
  let resolveFailure;
  const failurePromise = new Promise((resolve) => {
    resolveFailure = resolve;
  });
  const state = {
    child,
    error: null,
    stderr: () => stderr,
    exitCode: null,
    exitSignal: null,
  };
  const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
  const fail = (message, cause) => {
    if (closedByManager || state.error) return;
    const error = new RemoteError("SSH_PROXY_COMMAND_FAILED", message, {
      ...context,
      exitCode: state.exitCode,
      exitSignal: state.exitSignal,
      stderr: stderr.trim().slice(-4000) || undefined,
      cause: String(cause || "").slice(0, 500) || undefined,
    });
    state.error = error;
    resolveFailure(error);
  };
  stream.on("error", (error) => {
    fail("ProxyCommand stream failed", error);
  });
  child.stderr?.on?.("data", (chunk) => {
    stderr += chunk.toString("utf8");
    if (stderr.length > MAX_PROXY_STDERR_BYTES) stderr = stderr.slice(-MAX_PROXY_STDERR_BYTES);
  });
  child.once("error", (error) => fail("ProxyCommand process failed", error));
  child.once("close", (code, exitSignal) => {
    state.exitCode = Number.isInteger(code) ? code : null;
    state.exitSignal = exitSignal || null;
    if (!closedByManager) {
      fail(
        `ProxyCommand exited${state.exitCode === null ? "" : ` with code ${state.exitCode}`}`,
        state.exitSignal ? `signal ${state.exitSignal}` : "",
      );
    }
  });
  let settleSpawn;
  await new Promise((resolve, reject) => {
    settleSpawn = { resolve, reject };
    child.once("spawn", resolve);
    child.once("error", reject);
  }).catch((error) => {
    fail("Could not start ProxyCommand", error);
    throw state.error;
  });
  const onAbort = () => {
    closedByManager = true;
    state.error = new RemoteError("CANCELLED", "ProxyCommand connection was cancelled", hop);
    resolveFailure(state.error);
    try {
      child.kill();
    } catch {
      // The process may already have exited.
    }
  };
  options.signal?.addEventListener?.("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();
  return {
    stream,
    state,
    failurePromise,
    close() {
      closedByManager = true;
      options.signal?.removeEventListener?.("abort", onAbort);
      try {
        child.kill();
      } catch {
        // The process may already have exited.
      }
      try {
        child.stdout?.destroy();
      } catch {
        // The stream may already be closed.
      }
      try {
        child.stdin?.destroy();
      } catch {
        // The stream may already be closed.
      }
    },
  };
}

async function forwardThroughJump(client, target, entry, via, signal) {
  const hop = proxyHopDetails(target, entry, via.totalHops);
  const context = {
    ...hop,
    stage: "jump-forward",
    viaHopIndex: via.index,
    viaHopNumber: via.index + 1,
    viaHopAlias: via.alias,
  };
  try {
    return await new Promise((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        finish(new RemoteError("CANCELLED", "Opening the jump channel was cancelled", context));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new RemoteError(
          "SSH_PROXY_FORWARD_FAILED",
          `Timed out opening the forwarded channel through jump host ${via.alias}`,
          context,
        ));
      }, 15000);
      const finish = (error, channel) => {
        if (settled) {
          if (channel) {
            try {
              channel.close();
            } catch {
              // The channel may already be closed.
            }
          }
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        if (error) reject(error);
        else resolve(channel);
      };
      signal?.addEventListener?.("abort", onAbort, { once: true });
      if (signal?.aborted) {
        finish(new RemoteError("CANCELLED", "Opening the jump channel was cancelled", context));
        return;
      }
      try {
        client.forwardOut("127.0.0.1", 0, target.host, target.port, (error, channel) => {
          if (error) {
            finish(new RemoteError(
              "SSH_PROXY_FORWARD_FAILED",
              `Could not open the forwarded channel through jump host ${via.alias}`,
              {
                ...context,
                cause: String(error?.message || error).slice(0, 500),
              },
            ));
          } else {
            finish(null, channel);
          }
        });
      } catch (error) {
        finish(new RemoteError(
          "SSH_PROXY_FORWARD_FAILED",
          `Could not open the forwarded channel through jump host ${via.alias}`,
          { ...context, cause: String(error?.message || error).slice(0, 500) },
        ));
      }
    });
  } catch (error) {
    throw error;
  }
}

async function openSshSftp(
  plan,
  preparedHostKeys,
  heartbeat = normalizeHeartbeatOptions(),
  { env = process.env, signal, auth = null } = {},
) {
  const totalHops = plan.hops.length;
  const prepared = plan.hops.map((target, index) => ({
    target,
    hostKeyOptions: preparedHostKeys[index],
    index,
    totalHops,
  }));
  const clients = [];
  const chain = [];
  let proxyHandle = null;
  let sftp = null;
  const dispose = () => {
    if (sftp) {
      try {
        sftp.end();
      } catch {
        // The channel may already be gone.
      }
    }
    for (const client of [...clients].reverse()) {
      try {
        client.end();
      } catch {
        // The connection may already be gone.
      }
    }
    proxyHandle?.close();
    proxyHandle = null;
  };
  try {
    for (let index = 0; index < prepared.length; index += 1) {
      throwIfAborted(signal);
      const entry = prepared[index];
      let sock;
      if (index === 0 && plan.proxyCommand) {
        proxyHandle = await startProxyCommand(plan.proxyCommand, entry, { env, signal });
        sock = proxyHandle.stream;
      } else if (index > 0) {
        const via = plan.hops[index - 1];
        sock = await forwardThroughJump(clients[index - 1], entry.target, index, {
          index: index - 1,
          alias: via.alias,
          totalHops,
        }, signal);
      }
      const opened = await openSshClient(entry, heartbeat, { sock, proxyHandle, signal, auth });
      clients.push(opened.client);
      chain.push({
        hopIndex: index,
        hopNumber: index + 1,
        role: index === totalHops - 1 ? "target" : "proxy-jump",
        alias: entry.target.alias,
        host: entry.target.host,
        port: entry.target.port,
        fingerprint: opened.fingerprint,
      });
    }
    throwIfAborted(signal);
    const client = clients.at(-1);
    try {
      sftp = await new Promise((resolve, reject) => {
        client.sftp((error, channel) => {
          if (error) {
            reject(sshError(error, {
              ...proxyHopDetails(plan.target, totalHops - 1, totalHops),
              stage: "sftp-open",
              host: plan.target.host,
              port: plan.target.port,
            }));
          } else {
            resolve(channel);
          }
        });
      });
    } catch (error) {
      throw error;
    }
    sftp.on("error", () => {});
    return {
      client,
      clients,
      sftp,
      api: createSftpApi(sftp, {
        timeoutMs: sftpRequestTimeoutForHeartbeat(heartbeat),
      }),
      fingerprint: chain.at(-1)?.fingerprint || null,
      chain,
      dispose,
    };
  } catch (error) {
    dispose();
    throw error;
  }
}

function hostVerificationError(verification, target, hop = {}) {
  const info = verification || {
    reason: "unknown",
    fingerprint: null,
    hostKey: hostKeyFor(target.host, target.port),
  };
  if (info.reason === "mismatch" || info.reason === "revoked") {
    return new RemoteError(
      "HOST_KEY_MISMATCH",
      "The SSH server host key does not match known_hosts or is revoked",
      {
        ...hop,
        host: target.host,
        port: target.port,
        hostKey: info.hostKey,
        fingerprint: info.fingerprint,
      publicKey: info.publicKey,
      keyType: info.keyType,
        reason: info.reason,
      },
    );
  }
  return new RemoteError(
    "HOST_KEY_UNKNOWN",
    "The SSH host key is unknown; verify the fingerprint and trust it before connecting",
    {
      ...hop,
      host: target.host,
      port: target.port,
      hostKey: info.hostKey,
      fingerprint: info.fingerprint,
      publicKey: info.publicKey,
      keyType: info.keyType,
      reason: "unknown",
    },
  );
}

async function probeDirectHostKey(target, hostKeyOptions, signal) {
  if (signal?.aborted) throw new RemoteError("CANCELLED", "Host key verification was cancelled");
  const client = new Client();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      try {
        client.end();
      } catch {
        // The verification socket may already be closed.
      }
      if (error) reject(error);
      else resolve(value);
    };
    const onAbort = () => finish(new RemoteError("CANCELLED", "Host key verification was cancelled"));
    const timer = setTimeout(() => {
      finish(new RemoteError("SSH_TIMEOUT", "Timed out while probing the SSH host key"));
    }, 15000);
    timer.unref?.();
    signal?.addEventListener?.("abort", onAbort, { once: true });
    client.on("error", (error) => {
      if (!settled) finish(error);
    });
    try {
      client.connect({
        host: target.host,
        port: target.port,
        username: target.username,
        readyTimeout: 15000,
        hostVerifier: (presentedKey) => {
          try {
            const keyBlob = Buffer.isBuffer(presentedKey)
              ? presentedKey
              : Buffer.from(presentedKey);
            const hashHex = createHash("sha256").update(keyBlob).digest("hex");
            const keyInfo = publicKeyInfo(keyBlob);
            const verification = verifyHostKey({
              host: target.host,
              port: target.port,
              hostHashHex: hashHex,
              knownHostsFiles: hostKeyOptions.knownHostsFiles,
              trustedFingerprints: hostKeyOptions.trustedFingerprints,
              presentedPublicKey: keyInfo.publicKey,
              presentedKeyType: keyInfo.keyType,
            });
            if (!verification.ok) {
              finish(hostVerificationError(verification, target, {
                hopIndex: 0,
                hopNumber: 1,
                role: "target",
                hopAlias: target.alias,
                hopHost: target.host,
                hopPort: target.port,
              }));
              return false;
            }
            finish(null, {
              ok: true,
              fingerprint: verification.fingerprint,
              publicKey: keyInfo.publicKey,
              keyType: keyInfo.keyType,
            });
            return true;
          } finally {
            // No authentication is attempted during the host-key probe.
            queueMicrotask(() => {
              try {
                client.end();
              } catch {
                // The probe socket may already be closed.
              }
            });
          }
        },
        authHandler: () => false,
      });
    } catch (error) {
      finish(error);
    }
  });
}

async function hashRemoteFileChunks({
  api,
  absolutePath,
  maxBytes,
  signal,
  buffer,
}) {
  if (!Number.isInteger(maxBytes) || maxBytes <= 0) {
    return { revision: null, bytesRead: 0, limitReached: true };
  }
  const handle = await api.open(absolutePath, "r");
  const hash = createHash("sha256");
  let totalRead = 0;
  try {
    while (totalRead < maxBytes) {
      throwIfAborted(signal);
      const requested = Math.min(buffer.length, maxBytes - totalRead);
      const bytesRead = await api.read(handle, buffer, 0, requested, totalRead);
      if (!bytesRead) break;
      throwIfAborted(signal);
      hash.update(buffer.subarray(0, bytesRead));
      totalRead += bytesRead;
    }
    const limitReached = totalRead >= maxBytes;
    return {
      revision: limitReached ? null : hash.digest("hex"),
      bytesRead: totalRead,
      limitReached,
    };
  } finally {
    await api.close(handle).catch(() => {});
  }
}

export class RemoteManager {
  constructor({
    store,
    knownHostsFiles,
    resolveConfig = resolveSshConfig,
    env = process.env,
    home = os.homedir(),
    platform = process.platform,
    heartbeat = {},
    reconnect = {},
    terminalBufferBytes = DEFAULT_TERMINAL_BUFFER_BYTES,
    maxTerminals = DEFAULT_MAX_TERMINALS,
    maxTerminalsPerWorkspace = DEFAULT_MAX_TERMINALS_PER_WORKSPACE,
    maxActiveExec = DEFAULT_MAX_ACTIVE_EXEC,
    sftpRequestTimeoutMs = null,
    changeContentBytes = DEFAULT_CHANGE_CONTENT_BYTES,
    changeHashWindowMs = DEFAULT_CHANGE_HASH_WINDOW_MS,
    maxSearchConcurrency = DEFAULT_SEARCH_CONCURRENCY,
    authProvider = null,
    credentialStore = null,
    detectPlatform: detectRemotePlatform = true,
    now = () => Date.now(),
  }) {
    this.store = store;
    this.knownHostsFiles = knownHostsFiles || defaultKnownHostsFiles(home);
    this.resolveConfig = resolveConfig;
    this.env = env;
    this.home = home;
    this.platform = platform;
    this.heartbeat = normalizeHeartbeatOptions(heartbeat);
    this.sftpRequestTimeoutMs = sftpRequestTimeoutMs === null || sftpRequestTimeoutMs === undefined
      ? sftpRequestTimeoutForHeartbeat(this.heartbeat)
      : normalizeSftpRequestTimeout(sftpRequestTimeoutMs);
    this.reconnectConfig = normalizeReconnectOptions(reconnect);
    this.terminalBufferBytes = boundedInteger(
      terminalBufferBytes,
      DEFAULT_TERMINAL_BUFFER_BYTES,
      4096,
      MAX_TERMINAL_BUFFER_BYTES,
    );
    this.maxTerminals = boundedInteger(
      maxTerminals,
      DEFAULT_MAX_TERMINALS,
      1,
      HARD_MAX_TERMINALS,
    );
    this.maxTerminalsPerWorkspace = Math.min(
      this.maxTerminals,
      boundedInteger(
        maxTerminalsPerWorkspace,
        DEFAULT_MAX_TERMINALS_PER_WORKSPACE,
        1,
        HARD_MAX_TERMINALS_PER_WORKSPACE,
      ),
    );
    this.maxActiveExec = boundedInteger(
      maxActiveExec,
      DEFAULT_MAX_ACTIVE_EXEC,
      1,
      HARD_MAX_ACTIVE_EXEC,
    );
    this.activeExec = 0;
    this.changeContentBytes = boundedInteger(
      changeContentBytes,
      DEFAULT_CHANGE_CONTENT_BYTES,
      1024,
      MAX_CHANGE_CONTENT_BYTES,
    );
    this.changeHashWindowMs = boundedInteger(
      changeHashWindowMs,
      DEFAULT_CHANGE_HASH_WINDOW_MS,
      0,
      MAX_CHANGE_HASH_WINDOW_MS,
    );
    this.maxSearchConcurrency = boundedInteger(
      maxSearchConcurrency,
      DEFAULT_SEARCH_CONCURRENCY,
      1,
      HARD_MAX_SEARCH_CONCURRENCY,
    );
    this.now = now;
    this.changeTracker = new ChangeTracker({
      hashWindowMs: this.changeHashWindowMs,
      now: this.now,
    });
    this.authProvider = authProvider;
    this.detectRemotePlatform = detectRemotePlatform !== false;
    this.credentialStore = credentialStore;
    this.credentials = new Map();
    this.sessions = new Map();
    this.locks = new Map();
    this.states = new Map();
    this.workspaceLeases = new Map();
    this.terminals = new Map();
    this.refreshScheduler = new FairRefreshScheduler();
    this.lifecycleListeners = new Set();
    this.nextTerminalId = 1;
    this.shuttingDown = false;
  }

  onLifecycle(listener) {
    if (typeof listener !== "function") return () => {};
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  _emitLifecycle(event) {
    for (const listener of [...this.lifecycleListeners]) {
      try {
        listener(event);
      } catch {
        // A lifecycle observer must not interfere with connection recovery.
      }
    }
  }

  async _binding(targetId) {
    if (this.store.getConnectionForWorkspace) {
      return this.store.getConnectionForWorkspace(targetId);
    }
    const connection = await this.store.getConnection(targetId);
    const workspace = {
      id: targetId,
      workspaceId: targetId,
      connectionId: connection.id,
      root: connection.root,
      name: connection.name,
    };
    return { ...connection, ...workspace, connection, workspace };
  }

  _retainWorkspace(binding) {
    const profileId = binding.connectionId;
    if (!this.workspaceLeases.has(profileId)) this.workspaceLeases.set(profileId, new Set());
    this.workspaceLeases.get(profileId).add(binding.workspaceId);
    return binding.workspaceId;
  }

  _credentialKey(profileId, target, hopIndex, kind) {
    return [
      profileId,
      target?.host || "",
      target?.port || 22,
      target?.username || "",
      Number.isInteger(hopIndex) ? hopIndex : 0,
      kind,
    ].join("\u0000");
  }

  _authContext(binding) {
    if (!this.authProvider?.request) return null;
    return {
      prompt: async ({ kind, prompts, target, hopIndex = 0, retry = false, signal }) => {
        const reusable = kind === "password" || kind === "passphrase";
        const key = this._credentialKey(
          binding.connectionId,
          target,
          hopIndex,
          kind,
        );
        if (reusable && !retry && this.credentials.has(key)) {
          const cached = this.credentials.get(key);
          return {
            values: cached.values.map((value) => value.toString("utf8")),
            retain: true,
            fromCache: true,
          };
        }
        const response = await this.authProvider.request({
          connectionId: binding.connectionId,
          workspaceId: binding.workspaceId,
          hopIndex,
          host: target?.host,
          port: target?.port,
          username: target?.username,
          kind,
          prompts,
          retry,
          title: kind === "passphrase"
            ? "SSH private key passphrase"
            : kind === "keyboard-interactive"
              ? "SSH verification"
              : "SSH password",
          signal,
        });
        const values = prompts.map((prompt) => {
          const raw = response.values?.[prompt.id];
          return Buffer.from(typeof raw === "string" ? raw : "", "utf8");
        });
        if (reusable && response.retain === true) {
          this.credentials.set(key, { values });
        } else if (reusable) {
          this.credentials.delete(key);
        }
        return {
          values: values.map((value) => value.toString("utf8")),
          retain: reusable && response.retain === true,
          fromCache: false,
        };
      },
      invalidate: ({ target, hopIndex = 0 }) => {
        for (const kind of ["password", "passphrase"]) {
          const key = this._credentialKey(binding.connectionId, target, hopIndex, kind);
          const credential = this.credentials.get(key);
          if (!credential) continue;
          for (const value of credential.values) {
            if (Buffer.isBuffer(value)) value.fill(0);
          }
          this.credentials.delete(key);
        }
      },
    };
  }

  _opensshAuthContext(binding) {
    if (!this.authProvider?.createAskpassHelper) return null;
    return {
      createHelper: ({ target, hopIndex, attemptId }) => this.authProvider.createAskpassHelper({
        connectionId: binding.connectionId,
        workspaceId: binding.workspaceId,
        hopIndex,
        host: target?.host,
        port: target?.port,
        username: target?.username,
        attemptId,
      }),
    };
  }

  clearCredentials(profileId) {
    for (const [key, credential] of this.credentials) {
      if (!key.startsWith(`${profileId}\u0000`)) continue;
      for (const value of credential.values) {
        if (Buffer.isBuffer(value)) value.fill(0);
      }
      this.credentials.delete(key);
    }
    this.authProvider?.clear?.(profileId, { cancel: true });
  }

  async clearSavedCredentials(profileId) {
    this.clearCredentials(profileId);
    if (this.authProvider?.clearStored) {
      return this.authProvider.clearStored(profileId);
    }
    if (this.credentialStore?.clearConnection) {
      return this.credentialStore.clearConnection(profileId);
    }
    return { removed: 0 };
  }

  async _workspaceContext(targetId, transport) {
    const binding = await this._binding(targetId);
    const profileId = binding.connectionId;
    const rootPath = binding.root || ".";
    const cache = transport.workspaceRoots || (transport.workspaceRoots = new Map());
    let rootReal = cache.get(binding.workspaceId);
    if (!rootReal) {
      try {
        await transport.api.stat(rootPath);
        rootReal = await transport.api.realpath(rootPath);
        const stats = await transport.api.stat(rootReal);
        if (!isDirectoryMode(stats.mode)) {
          throw new RemoteError(
            "REMOTE_ROOT_NOT_DIRECTORY",
            "Configured remote workspace root is not a directory",
            { workspaceId: binding.workspaceId, root: rootPath },
          );
        }
        cache.set(binding.workspaceId, rootReal);
      } catch (error) {
        if (error instanceof RemoteError) throw error;
        throw new RemoteError("REMOTE_ROOT_UNAVAILABLE", "Configured remote workspace root is unavailable", {
          workspaceId: binding.workspaceId,
          root: rootPath,
          cause: String(error?.message || error).slice(0, 300),
        });
      }
    }
    const scoped = Object.create(transport);
    scoped.transport = transport;
    scoped.rootReal = rootReal;
    scoped.connection = binding.connection;
    scoped.workspace = binding.workspace;
    scoped.workspaceId = binding.workspaceId;
    scoped.connectionId = profileId;
    return { binding, profileId, rootReal, session: scoped, transport };
  }

  _runLocked(key, operation) {
    const previous = this.locks.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(operation);
    const tail = current.catch(() => {});
    this.locks.set(key, tail);
    tail.finally(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    return current;
  }

  _state(id) {
    let state = this.states.get(id);
    if (!state) {
      state = {
        state: this.sessions.has(id) ? "connected" : "disconnected",
        manualDisconnect: false,
        retryAttempt: 0,
        retryDelayMs: 0,
        nextRetryAt: null,
        retryTimer: null,
        reconnectPromise: null,
        connectPromise: null,
        generation: 0,
        openAbort: null,
        lastError: null,
        waiters: [],
      };
      this.states.set(id, state);
    }
    return state;
  }

  _cancelRetryTimer(state) {
    if (state.retryTimer) {
      clearTimeout(state.retryTimer);
      state.retryTimer = null;
    }
    state.nextRetryAt = null;
  }

  _cancelOpenAttempt(state) {
    if (state.openAbort) {
      try {
        state.openAbort.abort();
      } catch {
        // Aborting an already cancelled attempt is harmless.
      }
      state.openAbort = null;
    }
  }

  async _openControlled(id, state) {
    this._cancelOpenAttempt(state);
    const controller = new AbortController();
    state.openAbort = controller;
    try {
      return await this._open(id, { signal: controller.signal });
    } finally {
      if (state.openAbort === controller) state.openAbort = null;
    }
  }

  _resolveWaiters(state, session) {
    const waiters = state.waiters.splice(0);
    for (const waiter of waiters) waiter.resolve(session);
  }

  _rejectWaiters(state, error) {
    const waiters = state.waiters.splice(0);
    for (const waiter of waiters) waiter.reject(error);
  }

  _markTerminalsForSession(session, state, error = null) {
    for (const terminal of this.terminals.values()) {
      if (terminal.session !== session) continue;
      terminal.stream = null;
      terminal.session = null;
      terminal.state = state;
      terminal.error = error;
      this._notifyTerminal(terminal);
    }
  }

  _disposeSession(session, {
    terminalState = "disconnected",
    terminalError = null,
    notifyTerminals = true,
  } = {}) {
    if (!session) return;
    if (this.sessions.get(session.id) === session) this.sessions.delete(session.id);
    if (notifyTerminals) this._markTerminalsForSession(session, terminalState, terminalError);
    try {
      session.powerShellSession?.close?.();
    } catch {
      // Persistent shell cleanup must never block transport disposal.
    }
    if (typeof session.dispose === "function") {
      return session.dispose();
    }
    try {
      session.sftp.end();
    } catch {
      // The channel may already be gone.
    }
    try {
      session.client.end();
    } catch {
      // The socket may already be gone.
    }
  }

  _runProbeChannel(session, command, timeoutMs) {
    return new Promise((resolve) => {
      let settled = false;
      let stream = null;
      let stdout = "";
      let stderr = "";
      let exitCode = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ exitCode, stdout, stderr });
      };
      const timer = setTimeout(() => {
        try { stream?.signal?.("TERM"); } catch { /* optional */ }
        try { stream?.close?.(); } catch { /* already closed */ }
        exitCode = null;
        finish();
      }, timeoutMs);
      try {
        session.client.exec(command, {}, (error, channel) => {
          if (settled) {
            try { channel?.close?.(); } catch { /* already closed */ }
            return;
          }
          if (error) {
            stderr = String(error.message || error);
            exitCode = 127;
            finish();
            return;
          }
          stream = channel;
          channel.on("data", (chunk) => {
            if (stdout.length < 65536) stdout += Buffer.from(chunk).toString("utf8");
          });
          channel.stderr?.on?.("data", (chunk) => {
            if (stderr.length < 65536) stderr += Buffer.from(chunk).toString("utf8");
          });
          channel.on("exit", (code) => {
            if (Number.isInteger(code)) exitCode = code;
          });
          channel.on("close", (code) => {
            if (exitCode === null && Number.isInteger(code)) exitCode = code;
            finish();
          });
          channel.on("error", (channelError) => {
            stderr = String(channelError?.message || channelError);
            finish();
          });
        });
      } catch (error) {
        stderr = String(error?.message || error);
        exitCode = 127;
        finish();
      }
    });
  }

  _detectSessionPlatform(session) {
    if (session.platformInfo) return Promise.resolve(session.platformInfo);
    if (session.platformInfoPromise) return session.platformInfoPromise;
    const rootPath = String(session.rootReal || "");
    const windowsStyleRoot = /^(?:\/?[A-Za-z]:[\\/]|\/(?:cygdrive|mnt)\/[A-Za-z](?:\/|$))/u.test(rootPath);
    if (rootPath.startsWith("/") && !windowsStyleRoot) {
      // Win32-OpenSSH exposes drive paths as /C:/... (or MSYS roots); a normal
      // POSIX workspace can therefore be classified without an extra exec probe.
      // Explicitly configured Windows roots still take the full probe path.
      session.platformInfo = { platform: "posix", shellMode: "native", gitBashPath: "", defaultShell: "" };
      return Promise.resolve(session.platformInfo);
    }
    if (!this.detectRemotePlatform) {
      session.platformInfo = { platform: "posix", shellMode: "native", gitBashPath: "", defaultShell: "" };
      return Promise.resolve(session.platformInfo);
    }
    const fallback = { platform: "posix", shellMode: "native", gitBashPath: "", defaultShell: "" };
    session.platformInfoPromise = detectPlatform(
      (command, timeoutMs) => this._runProbeChannel(session, command, timeoutMs),
      {
        commandTimeoutMs: 8000,
        shell: session.connection?.shell || "",
      },
    ).catch(() => fallback).then((info) => {
      if (this.sessions.get(session.id) === session) session.platformInfo = info;
      return info || fallback;
    });
    return session.platformInfoPromise;
  }

  _ensurePowerShellSession(session) {
    if (session.powerShellSession) return session.powerShellSession;
    const openChannel = (command) => new Promise((resolve, reject) => {
      try {
        session.client.exec(command, {}, (error, channel) => {
          if (error) reject(error);
          else resolve(channel);
        });
      } catch (error) {
        reject(error);
      }
    });
    session.powerShellSession = new PersistentPowerShellSession({ openChannel });
    return session.powerShellSession;
  }

  _handleUnexpectedSessionLoss(session, cause) {
    const id = session.id;
    if (this.sessions.get(id) !== session) return;
    const state = this._state(id);
    const reason = String(cause?.message || cause || "SSH connection closed").slice(0, 500);
    this._disposeSession(session, {
      terminalState: state.manualDisconnect ? "disconnected" : "reconnecting",
      terminalError: reason,
    });
    if (this.shuttingDown || state.manualDisconnect) {
      state.state = "disconnected";
      this._cancelRetryTimer(state);
      return;
    }
    state.state = "reconnecting";
    state.lastError = new RemoteError("SSH_CONNECTION_LOST", "SSH connection was lost", {
      cause: reason,
    });
    this._emitLifecycle({
      type: "disconnected",
      connectionId: id,
      manual: false,
      reason,
    });
    this._scheduleReconnect(id, state);
  }

  _scheduleReconnect(id, state = this._state(id)) {
    if (this.shuttingDown || state.manualDisconnect) return;
    if (state.state === "connected" || state.retryTimer || state.reconnectPromise) return;
    if (state.retryAttempt >= this.reconnectConfig.maxAttempts) {
      state.state = "disconnected";
      const error = new RemoteError(
        "SSH_RECONNECT_FAILED",
        `SSH reconnect failed after ${state.retryAttempt} attempts`,
        { cause: String(state.lastError?.details?.cause || state.lastError?.message || "").slice(0, 500) },
      );
      state.lastError = error;
      this._rejectWaiters(state, error);
      this._emitLifecycle({
        type: "disconnected",
        connectionId: id,
        manual: false,
        exhausted: true,
        reason: error.message,
      });
      return;
    }
    state.retryAttempt += 1;
    state.retryDelayMs = reconnectDelayMs(state.retryAttempt, this.reconnectConfig);
    state.nextRetryAt = this.now() + state.retryDelayMs;
    state.state = "reconnecting";
    const generation = state.generation;
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null;
      state.nextRetryAt = null;
      if (state.generation !== generation || state.manualDisconnect) return;
      void this._startReconnectAttempt(id, generation, state).catch(() => {});
    }, state.retryDelayMs);
  }

  async _startReconnectAttempt(id, generation, state) {
    if (state.reconnectPromise) return state.reconnectPromise;
    state.state = "reconnecting";
    const operation = (async () => {
      const session = await this._runLocked(`connection:${id}`, async () => {
        if (this.sessions.has(id)) return this.sessions.get(id);
        if (state.generation !== generation || state.manualDisconnect) {
          throw new RemoteError("CANCELLED", "SSH reconnect was cancelled");
        }
        return this._openControlled(id, state);
      });
      if (state.generation !== generation || state.manualDisconnect || this.shuttingDown) {
        this._disposeSession(session, { terminalState: "disconnected" });
        throw new RemoteError("CANCELLED", "SSH reconnect was cancelled");
      }
      await this._restoreTerminals(id, session);
      if (this.sessions.get(id) !== session || state.generation !== generation) {
        throw new RemoteError("SSH_CONNECTION_LOST", "SSH connection closed while restoring channels");
      }
      if (state.manualDisconnect || this.shuttingDown) {
        this._disposeSession(session, { terminalState: "disconnected" });
        throw new RemoteError("CANCELLED", "SSH reconnect was cancelled");
      }
      state.state = "connected";
      state.retryAttempt = 0;
      state.retryDelayMs = 0;
      state.nextRetryAt = null;
      state.lastError = null;
      this._emitLifecycle({
        type: "connected",
        connectionId: id,
        session,
        reconnected: true,
      });
      this._resolveWaiters(state, session);
      return session;
    })();
    state.reconnectPromise = operation;
    try {
      return await operation;
    } catch (error) {
      if (state.reconnectPromise === operation) state.reconnectPromise = null;
      if (state.generation !== generation || state.manualDisconnect || this.shuttingDown) {
        state.state = "disconnected";
        return null;
      }
      if (
        error?.code === "SSH_AUTH_FAILED" ||
        error?.code === "SSH_KEY_PASSPHRASE_INVALID"
      ) {
        this.clearCredentials(id);
      }
      state.lastError = error;
      this._emitLifecycle({
        type: "connectionFailed",
        connectionId: id,
        errorCode: error?.code || "SSH_RECONNECT_FAILED",
        phase: error?.details?.phase || null,
        stage: error?.details?.stage || error?.details?.phase || null,
        backend: error?.details?.backend || null,
        retryScheduled: state.retryAttempt < this.reconnectConfig.maxAttempts,
      });
      if (state.retryAttempt < this.reconnectConfig.maxAttempts) {
        this._scheduleReconnect(id, state);
      } else {
        state.state = "disconnected";
        const terminalError = new RemoteError(
          "SSH_RECONNECT_FAILED",
          `SSH reconnect failed after ${state.retryAttempt} attempts`,
          { cause: String(error?.details?.cause || error?.message || error).slice(0, 500) },
        );
        state.lastError = terminalError;
        this._rejectWaiters(state, terminalError);
      }
      return null;
    } finally {
      if (state.reconnectPromise === operation) state.reconnectPromise = null;
    }
  }

  _waitForReconnect(id, state = this._state(id)) {
    const existing = this.sessions.get(id);
    if (existing && state.state === "connected") return Promise.resolve(existing);
    if (state.manualDisconnect || this.shuttingDown) {
      return Promise.reject(new RemoteError(
        "NOT_CONNECTED",
        "SSH connection is disconnected; reconnect manually",
        { connectionId: id },
      ));
    }
    if (state.state !== "reconnecting" && !state.retryTimer && !state.reconnectPromise) {
      state.state = "reconnecting";
      this._scheduleReconnect(id, state);
    }
    return new Promise((resolve, reject) => {
      state.waiters.push({ resolve, reject });
    });
  }

  async _open(id, { signal } = {}) {
    const connection = await this.store.getConnection(id);
    const defaultBinding = await this._binding(id);
    const targetOptions = {
      resolveConfig: this.resolveConfig,
      env: this.env,
      home: this.home,
      platform: this.platform,
    };
    const plan = await resolveConnectionChain(connection, targetOptions);
    const preparedHostKeys = await Promise.all(
      plan.hops.map(async (hop) => ({
        knownHostsFiles: this.knownHostsFiles,
        trustedFingerprints: await this.store.listTrustedKeys(hostKeyFor(hop.host, hop.port)),
      })),
    );
    let opened;
    if (plan.backend === "openssh") {
      if (!plan.target.proxyCommand && !plan.target.proxyJump.length) {
        try {
          throwIfAborted(signal);
          await probeDirectHostKey(plan.target, preparedHostKeys[0], signal);
        } catch (error) {
          if (
            error instanceof RemoteError &&
            [
              "HOST_KEY_UNKNOWN",
              "HOST_KEY_MISMATCH",
              "CANCELLED",
              "SSH_KEY_PASSPHRASE_INVALID",
            ].includes(error.code)
          ) {
            throw error;
          }
          if (error?.code === "CANCELLED") throw error;
          // If ssh2 cannot negotiate this server's transport/key algorithms, let
          // the trusted OpenSSH client perform the real connection and verification.
        }
      }
      const trusted = preparedHostKeys.flatMap((prepared, index) => {
        const hop = plan.hops[index];
        const key = hostKeyFor(hop.host, hop.port);
        return prepared.trustedFingerprints.map((entry) => ({ ...entry, hostKey: key }));
      });
      opened = await openOpenSshBackend({
        connection,
        target: plan.target,
        trustedFingerprints: trusted,
        knownHostsFiles: this.knownHostsFiles,
        heartbeat: this.heartbeat,
        env: this.env,
        signal,
        auth: this._opensshAuthContext(defaultBinding),
        attemptId: `${id}:${this._state(id).generation}:${Date.now()}:${Math.random().toString(36).slice(2)}`,
      });
      opened.sftp = await new Promise((resolve, reject) => {
        opened.client.sftp((error, channel) => {
          if (error) reject(error);
          else resolve(channel);
        });
      });
      opened.api = createSftpApi(opened.sftp, {
        timeoutMs: this.sftpRequestTimeoutMs,
      });
    } else {
      opened = await openSshSftp(
        plan,
        preparedHostKeys,
        this.heartbeat,
        { env: this.env, signal, auth: this._authContext({
          connectionId: id,
          workspaceId: defaultBinding.workspaceId,
        }) },
      );
    }

    const rootRequest = connection.root || ".";
    let rootReal;
    try {
      throwIfAborted(signal);
      await opened.api.stat(rootRequest);
      rootReal = await opened.api.realpath(rootRequest);
      const foundStat = await opened.api.stat(rootReal);
      if (!isDirectoryMode(foundStat.mode)) {
        throw new RemoteError(
          "REMOTE_ROOT_NOT_DIRECTORY",
          "Configured remote workspace root is not a directory",
          { root: rootRequest },
        );
      }
    } catch (error) {
      opened.dispose();
      if (error instanceof RemoteError) throw error;
      throw new RemoteError("REMOTE_ROOT_UNAVAILABLE", "Configured remote workspace root is unavailable", {
        root: rootRequest,
        cause: String(error.message || error).slice(0, 300),
      });
    }

    const session = {
      id,
      connection,
      target: plan.target,
      backend: plan.backend || "ssh2",
      capabilities: opened.capabilities || {
        sftp: true,
        exec: true,
        pty: true,
        interactiveAuth: Boolean(this.authProvider),
        sharedTransport: true,
        sharedChannels: ["sftp", "exec", "pty"],
        ptyResize: true,
        ptyTransport: "ssh2",
        forwardLocal: true,
        forwardReverse: true,
        backend: "ssh2",
      },
      client: opened.client,
      clients: opened.clients,
      sftp: opened.sftp,
      api: opened.api,
      rootReal,
      fingerprint: opened.fingerprint,
      chain: opened.chain,
      dispose: opened.dispose,
      connectedAt: new Date().toISOString(),
      heartbeat: { ...this.heartbeat },
      generation: this._state(id).generation,
      lastError: null,
    };
    this.sessions.set(id, session);
    for (let index = 0; index < opened.clients.length; index += 1) {
      const client = opened.clients[index];
      const hop = opened.chain[index];
      client.on("error", (error) => {
        if (this.sessions.get(id) === session) session.lastError = error;
      });
      if (index < opened.clients.length - 1) {
        client.once("close", () => {
          if (this.sessions.get(id) !== session) return;
          this._handleUnexpectedSessionLoss(
            session,
            session.lastError || new Error(`SSH ProxyJump hop ${hop.hopNumber} (${hop.alias}) closed`),
          );
        });
      }
    }
    opened.client.once("close", () => {
      if (this.sessions.get(id) === session) {
        this._handleUnexpectedSessionLoss(session, session.lastError);
      }
    });
    opened.sftp.on("close", () => {
      if (this.sessions.get(id) === session) {
        this._handleUnexpectedSessionLoss(session, new Error("SFTP channel closed"));
      }
    });
    if (typeof opened.api.setTimeoutHandler === "function") {
      opened.api.setTimeoutHandler(() => {
        if (this.sessions.get(id) !== session) return;
        this._handleUnexpectedSessionLoss(
          session,
          new Error("SFTP request timed out and the channel was reset"),
        );
      });
    }
    return session;
  }

  async ensureSession(targetId) {
    const binding = await this._binding(targetId);
    return this._ensureTransport(binding.connectionId);
  }

  async _ensureTransport(id) {
    const existing = this.sessions.get(id);
    const knownState = this.states.get(id);
    if (existing && (!knownState || knownState.state === "connected") && !knownState?.manualDisconnect) {
      return existing;
    }
    if (knownState?.manualDisconnect) {
      throw new RemoteError("NOT_CONNECTED", "SSH connection is disconnected; reconnect manually", {
        connectionId: id,
      });
    }
    if (knownState?.state === "reconnecting" || knownState?.retryTimer || knownState?.reconnectPromise) {
      throw new RemoteError(
        "SSH_RECONNECTING",
        "SSH connection is reconnecting; this operation was not queued or retried",
        {
          connectionId: id,
          attempt: knownState.retryAttempt,
          retryDelayMs: knownState.retryDelayMs,
          nextRetryAt: knownState.nextRetryAt,
          cause: String(
            knownState.lastError?.details?.cause ||
            knownState.lastError?.message ||
            "Connection is temporarily unavailable",
          ).slice(0, 500),
        },
      );
    }
    if (knownState?.state === "connecting") {
      throw new RemoteError("SSH_CONNECTING", "SSH connection is still being established", {
        connectionId: id,
      });
    }
    return this._runLocked(`connection:${id}`, async () => {
      const current = this.sessions.get(id);
      const state = this._state(id);
      if (current) return current;
      if (state.manualDisconnect) {
        throw new RemoteError("NOT_CONNECTED", "SSH connection is disconnected; reconnect manually", {
          connectionId: id,
        });
      }
      if (state.state === "reconnecting") {
        throw new RemoteError("SSH_RECONNECTING", "SSH connection is reconnecting", {
          connectionId: id,
          attempt: state.retryAttempt,
          retryDelayMs: state.retryDelayMs,
        });
      }
      const generation = ++state.generation;
      state.state = "connecting";
      try {
        const session = await this._openControlled(id, state);
        if (state.generation !== generation || state.manualDisconnect) {
          this._disposeSession(session);
          throw new RemoteError("CANCELLED", "SSH connection attempt was cancelled");
        }
        state.state = "connected";
        state.lastError = null;
        return session;
      } catch (error) {
        if (state.generation === generation) {
          state.state = "disconnected";
          state.lastError = error;
        }
        throw error;
      }
    });
  }

  async _withSession(targetId, operation) {
    const binding = await this._binding(targetId);
    const id = binding.connectionId;
    const session = await this._ensureTransport(id);
    try {
      return await operation(session);
    } catch (error) {
      if (!isConnectionFailure(error) || this.sessions.get(id) !== session) throw error;
      this._handleUnexpectedSessionLoss(session, error);
      throw new RemoteError(
        "SSH_CONNECTION_LOST",
        "SSH connection was lost while the operation was running; the operation was not retried",
        {
          connectionId: id,
          operationRetried: false,
          cause: String(error?.message || error).slice(0, 500),
        },
      );
    }
  }

  async _withWorkspace(targetId, operation, { write = false } = {}) {
    const binding = await this._binding(targetId);
    const profileId = binding.connectionId;
    const run = async () => {
      const transport = await this._ensureTransport(profileId);
      this._retainWorkspace(binding);
      try {
        const context = await this._workspaceContext(targetId, transport);
        const result = await operation(context.session, context);
        if (
          result &&
          typeof result === "object" &&
          !Array.isArray(result)
        ) {
          if (result.connectionId === undefined) result.connectionId = profileId;
          if (result.workspaceId === undefined) result.workspaceId = binding.workspaceId;
          if (result.cwd === undefined) result.cwd = context.rootReal;
        }
        return result;
      } catch (error) {
        if (!isConnectionFailure(error) || this.sessions.get(profileId) !== transport) throw error;
        this._handleUnexpectedSessionLoss(transport, error);
        throw new RemoteError(
          "SSH_CONNECTION_LOST",
          "SSH connection was lost while the operation was running; the operation was not retried",
          {
            workspaceId: binding.workspaceId,
            connectionId: profileId,
            operationRetried: false,
            cause: String(error?.message || error).slice(0, 500),
          },
        );
      }
    };
    return write
      ? this._runLocked(`write:${profileId}:${binding.workspaceId}`, run)
      : run();
  }

  async _withWrite(targetId, operation) {
    return this._withWorkspace(targetId, operation, { write: true });
  }

  async _withWorkspaceWrite(targetId, operation) {
    return this._withWorkspace(targetId, operation, { write: true });
  }

  async _resolveTransportTarget(targetId) {
    const binding = await this._binding(targetId);
    return binding.connectionId;
  }

  async _connectTransport(profileId) {
    return this._ensureTransport(profileId);
  }

  async connect(id) {
    const binding = await this._binding(id);
    const connection = binding;
    const profileId = binding.connectionId;
    const state = this._state(profileId);
    const existing = this.sessions.get(profileId);
    if (existing && state.state === "connected" && !state.manualDisconnect) {
      this._retainWorkspace(binding);
      return this._connectionStatus(connection, existing, profileId);
    }
    if (state.connectPromise) {
      const session = await state.connectPromise;
      this._retainWorkspace(binding);
      return this._connectionStatus(connection, session, profileId);
    }
    this._cancelRetryTimer(state);
    this._cancelOpenAttempt(state);
    state.generation += 1;
    const generation = state.generation;
    state.manualDisconnect = false;
    state.retryAttempt = 0;
    state.retryDelayMs = 0;
    state.state = "connecting";
    state.lastError = null;
    const operation = (async () => {
      const session = await this._runLocked(`connection:${profileId}`, async () => {
        const current = this.sessions.get(profileId);
        if (current) return current;
        return this._openControlled(profileId, state);
      });
      if (state.generation !== generation || state.manualDisconnect) {
        this._disposeSession(session, { terminalState: "disconnected" });
        throw new RemoteError("CANCELLED", "SSH connection attempt was cancelled");
      }
      await this._restoreTerminals(profileId, session);
      if (state.generation !== generation || state.manualDisconnect || this.shuttingDown) {
        this._disposeSession(session, { terminalState: "disconnected" });
        throw new RemoteError("CANCELLED", "SSH connection attempt was cancelled");
      }
      state.state = "connected";
      state.lastError = null;
      this._retainWorkspace(binding);
      this._resolveWaiters(state, session);
      this._emitLifecycle({
        type: "connected",
        connectionId: profileId,
        session,
      });
      return session;
    })();
    state.connectPromise = operation;
    try {
      const session = await operation;
      return this._connectionStatus(connection, session, profileId);
    } catch (error) {
      if (
        error?.code === "SSH_AUTH_FAILED" ||
        error?.code === "SSH_KEY_PASSPHRASE_INVALID"
      ) {
        this.clearCredentials(profileId);
      }
      if (state.generation === generation && !state.manualDisconnect) {
        state.state = "disconnected";
        state.lastError = error;
        this._rejectWaiters(state, error);
        this._emitLifecycle({
          type: "connectionFailed",
          connectionId: profileId,
          errorCode: error?.code || "SSH_CONNECTION_FAILED",
          phase: error?.details?.phase || null,
          stage: error?.details?.stage || error?.details?.phase || null,
          backend: error?.details?.backend || null,
          retryScheduled: false,
        });
        this._emitLifecycle({
          type: "disconnected",
          connectionId: profileId,
          manual: false,
          reason: String(error?.message || error).slice(0, 500),
        });
      }
      throw error;
    } finally {
      if (state.connectPromise === operation) state.connectPromise = null;
    }
  }

  async disconnect(id) {
    const binding = await this._binding(id);
    const profileId = binding.connectionId;
    const state = this._state(profileId);
    state.manualDisconnect = true;
    state.generation += 1;
    this._cancelRetryTimer(state);
    this._cancelOpenAttempt(state);
    state.state = "disconnected";
    state.retryAttempt = 0;
    state.retryDelayMs = 0;
    const error = new RemoteError("NOT_CONNECTED", "SSH connection was disconnected by the user", {
      connectionId: profileId,
      workspaceId: binding.workspaceId,
    });
    this._rejectWaiters(state, error);
    const session = this.sessions.get(profileId);
    if (session) await this._disposeSession(session, { terminalState: "disconnected" });
    this._emitLifecycle({ type: "disconnected", connectionId: profileId, manual: true });
    this.clearCredentials(profileId);
    return { ...binding, connected: false, connectionState: "disconnected" };
  }

  async reconnect(id) {
    return this.connect(id);
  }

  async closeWorkspace(id) {
    const binding = await this._binding(id);
    const profileId = binding.connectionId;
    this.sessions.get(profileId)?.workspaceRoots?.delete?.(binding.workspaceId);
    const leased = this.workspaceLeases.get(profileId);
    if (leased) {
      leased.delete(binding.workspaceId);
      if (!leased.size) this.workspaceLeases.delete(profileId);
    }
    for (const terminal of [...this.terminals.values()]) {
      if (
        terminal.workspaceId !== binding.workspaceId ||
        terminal.connectionId !== profileId
      ) {
        continue;
      }
      await this.closeTerminal(terminal.id);
    }
    const remainingWorkspaceIds = [...(this.workspaceLeases.get(profileId) || [])];
    const session = this.sessions.get(profileId);
    let transportClosed = false;
    if (!remainingWorkspaceIds.length && session) {
      const state = this._state(profileId);
      state.manualDisconnect = true;
      state.generation += 1;
      this._cancelRetryTimer(state);
      this._cancelOpenAttempt(state);
      state.state = "disconnected";
      this._rejectWaiters(state, new RemoteError(
        "NOT_CONNECTED",
        "The last workspace using this SSH connection was closed",
        { connectionId: profileId, workspaceId: binding.workspaceId },
      ));
      await this._disposeSession(session, { terminalState: "disconnected" });
      this._emitLifecycle({ type: "disconnected", connectionId: profileId, manual: true });
      this.clearCredentials(profileId);
      transportClosed = true;
    }
    return {
      connectionId: profileId,
      workspaceId: binding.workspaceId,
      closed: true,
      transportClosed,
      remainingWorkspaceIds,
    };
  }

  async cancelReconnect(id) {
    const binding = await this._binding(id);
    const profileId = binding.connectionId;
    const state = this._state(profileId);
    if (state.state === "reconnecting") {
      state.manualDisconnect = true;
      state.generation += 1;
      this._cancelRetryTimer(state);
      this._cancelOpenAttempt(state);
      state.state = "disconnected";
      this._rejectWaiters(state, new RemoteError("CANCELLED", "SSH reconnect was cancelled", {
        connectionId: profileId,
        workspaceId: binding.workspaceId,
      }));
      this._emitLifecycle({ type: "disconnected", connectionId: profileId, manual: true });
    }
    return this._connectionStatus(binding, this.sessions.get(profileId), profileId);
  }

  closeAll() {
    this.shuttingDown = true;
    for (const [id, state] of this.states) {
      state.manualDisconnect = true;
      state.generation += 1;
      this._cancelRetryTimer(state);
      this._cancelOpenAttempt(state);
      state.state = "disconnected";
      this._rejectWaiters(state, new RemoteError("CANCELLED", "Plugin is shutting down", {
        connectionId: id,
      }));
    }
    const disposals = [];
    for (const session of [...this.sessions.values()]) {
      try {
        const disposal = this._disposeSession(session, { terminalState: "disconnected" });
        if (disposal && typeof disposal.then === "function") disposals.push(disposal);
      } catch {
        // One failed transport cleanup must not block the remaining workspaces.
      }
    }
    this._emitLifecycle({ type: "shutdown", manual: true });
    for (const terminal of this.terminals.values()) {
      if (terminal.stream) {
        try {
          terminal.stream.close();
        } catch {
          // The channel may already be gone.
        }
      }
    }
    this.terminals.clear();
    this.workspaceLeases.clear();
    for (const profileId of new Set(
      [...this.credentials.keys()].map((key) => key.split("\u0000")[0]),
    )) {
      this.clearCredentials(profileId);
    }
    return Promise.allSettled(disposals);
  }

  isConnected(id) {
    if (!this.sessions.has(id)) return false;
    const state = this.states.get(id);
    return !state || (state.state === "connected" && !state.manualDisconnect);
  }

  _connectionStatus(connection, session, profileId = connection.profileId || connection.connectionId || connection.id) {
    const runtime = this.states.get(profileId);
    const connectionState = session
      ? runtime?.state === "reconnecting"
        ? "reconnecting"
        : "connected"
      : runtime?.state === "connecting"
        ? "connecting"
        : runtime?.state === "reconnecting"
          ? "reconnecting"
          : "disconnected";
    const view = {
      id: connection.workspaceId || connection.id,
      workspaceId: connection.workspaceId || connection.id,
      connectionId: profileId,
      name: connection.name,
      host: connection.host,
      port: connection.port || null,
      username: connection.username || null,
      root: connection.root || null,
      rootMode: connection.root ? "fixed" : "auto",
      identityFile: connection.identityFile || null,
      useSshConfig: connection.useSshConfig !== false,
      connected: Boolean(session) && connectionState === "connected",
      connectionState,
      reconnectAttempt: runtime?.retryAttempt || 0,
      reconnectDelayMs: runtime?.retryDelayMs || 0,
      nextRetryAt: runtime?.nextRetryAt || null,
      lastError: runtime?.lastError
        ? {
            code: runtime.lastError.code || "SSH_CONNECTION_FAILED",
            message: runtime.lastError.message || String(runtime.lastError),
            details: runtime.lastError.details,
          }
        : null,
      heartbeat: { ...this.heartbeat },
    };
    if (session) {
      view.resolvedHost = session.target.host;
      view.resolvedPort = session.target.port;
      view.resolvedUser = session.target.username;
      view.rootReal = session.workspaceRoots?.get(view.workspaceId) ||
        (connection.isDefault ? session.rootReal : connection.root);
      view.fingerprint = session.fingerprint;
      view.proxyChain = session.chain;
      view.connectedAt = session.connectedAt;
      view.backend = session.backend || "ssh2";
      view.sftp = session.api?.snapshot?.() || null;
      view.capabilities = session.capabilities || (
        session.backend === "openssh"
          ? {
              sftp: true,
              exec: true,
              pty: true,
              interactiveAuth: Boolean(this.authProvider),
              sharedTransport: false,
              sharedChannels: [],
              ptyResize: false,
              forwardLocal: true,
              forwardReverse: true,
              ptyTransport: "independent-ssh",
              backend: "openssh",
            }
          : {
              sftp: true,
              exec: true,
              pty: true,
              interactiveAuth: Boolean(this.authProvider),
              sharedTransport: true,
              sharedChannels: ["sftp", "exec", "pty"],
              ptyResize: true,
              ptyTransport: "ssh2",
              forwardLocal: true,
              forwardReverse: true,
              backend: "ssh2",
            }
      );
    }
    return view;
  }

  async inspectSshAlias(alias) {
    const target = await resolveConnectionTarget(
      { host: alias, useSshConfig: true },
      {
        resolveConfig: this.resolveConfig,
        env: this.env,
        home: this.home,
        platform: this.platform,
      },
    );
    return {
      alias,
      host: target.host,
      port: target.port,
      username: target.username,
      identityFiles: target.identityFiles,
      identitiesOnly: target.identitiesOnly === true,
      usesAgent: Boolean(target.agent),
    };
  }

  async browseDirectories(connectionId, remotePath = "~", { includeHidden = false } = {}) {
    return this._withWorkspace(connectionId, async (session) => {
      if (typeof remotePath !== "string" || remotePath.length > 4096 || remotePath.includes("\0")) {
        throw new RemoteError("INVALID_PATH", "远程目录路径无效");
      }

      const home = await session.api.realpath(".");
      let requested = remotePath.trim() || "~";
      if (requested === "~") requested = home;
      else if (requested.startsWith("~/")) requested = posix.join(home, requested.slice(2));
      else requested = requested.replaceAll("\\", "/");
      if (!requested.startsWith("/")) requested = posix.resolve(home, requested);

      let current;
      try {
        current = await session.api.realpath(requested);
      } catch (error) {
        throw mapSftpError(error, requested);
      }
      const stats = await session.api.stat(current);
      if (!isDirectoryMode(stats.mode)) {
        throw new RemoteError("NOT_A_DIRECTORY", "Selected remote path is not a directory", {
          path: current,
        });
      }

      const listing = await session.api.readdir(current);
      const directories = listing
        .filter((item) => {
          if (!item?.filename || item.filename === "." || item.filename === "..") return false;
          if (item.filename.includes("/") || item.filename.includes("\\") || item.filename.includes("\0")) return false;
          if (!includeHidden && item.filename.startsWith(".")) return false;
          return entryTypeFromMode(item.attrs?.mode, item.longname || "") === "directory";
        })
        .map((item) => ({
          name: item.filename,
          path: posix.join(current, item.filename),
        }))
        .sort((left, right) => left.name.localeCompare(right.name));

      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: current,
        home,
        parent: current === "/" ? null : posix.dirname(current),
        directories,
        count: directories.length,
      };
    });
  }

  async listConnections() {
    const connections = await this.store.listConnections();
    return {
      connections: connections.map((connection) =>
        this._connectionStatus(connection, this.sessions.get(connection.id)),
      ),
    };
  }

  async listWorkspaces() {
    if (!this.store.listWorkspaces) return this.listConnections();
    const workspaces = await this.store.listWorkspaces();
    return {
      workspaces: workspaces.map((workspace) =>
        this._connectionStatus(
          workspace,
          this.sessions.get(workspace.connectionId),
          workspace.connectionId,
        ),
      ),
    };
  }

  async connectionStatus(connectionId) {
    const binding = await this._binding(connectionId);
    return this._connectionStatus(
      binding,
      this.sessions.get(binding.connectionId),
      binding.connectionId,
    );
  }

  async getPlatformInfo(connectionId) {
    return this._withWorkspace(connectionId, async (session) => ({
      connectionId: session.connectionId,
      workspaceId: session.workspaceId,
      ...(await this._detectSessionPlatform(session)),
    }));
  }

  async openAuxiliaryProcess(connectionId, { command, args = [], cwd = "." } = {}) {
    if (
      typeof command !== "string" ||
      !command ||
      command.length > 512 ||
      command.includes("\0") ||
      !Array.isArray(args) ||
      args.length > 64 ||
      args.some((value) => typeof value !== "string" || value.length > 1024 || value.includes("\0"))
    ) {
      throw new RemoteError("INVALID_ARGUMENT", "Auxiliary process command or arguments are invalid");
    }
    return this._withWorkspace(connectionId, async (session) => {
      const target = await resolveSafePath(session.api, session.rootReal, cwd || ".", {
        followFinal: true,
        mustExist: true,
      });
      const stats = await session.api.stat(target.opPath);
      if (!isDirectoryMode(stats.mode)) {
        throw new RemoteError("NOT_A_DIRECTORY", "Auxiliary process cwd must be a directory", {
          path: target.rel,
        });
      }
      const platformInfo = await this._detectSessionPlatform(session);
      if (platformInfo.platform !== "posix") {
        throw new RemoteError(
          "CAPABILITY_UNSUPPORTED",
          "Auxiliary language-server processes currently require a POSIX remote host",
          { capability: "auxiliaryProcess", platform: platformInfo.platform },
        );
      }
      const plan = buildExecCommandPlan({
        command,
        args,
        mode: "argv",
        cwd: target.opPath,
        platformInfo,
      });
      const stream = await new Promise((resolve, reject) => {
        try {
          session.client.exec(plan.command, {}, (error, channel) => {
            if (error) reject(error);
            else resolve(channel);
          });
        } catch (error) {
          reject(error);
        }
      });
      let closed = false;
      return {
        stream,
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        cwd: target.opPath,
        close() {
          if (closed) return;
          closed = true;
          try {
            stream.end?.();
          } catch {
            // Channel may already be closed.
          }
          try {
            stream.close?.();
          } catch {
            // Channel may already be closed.
          }
        },
      };
    });
  }

  async trustHostKey(connectionId, fingerprint, { hopIndex, publicKey, keyType } = {}) {
    const binding = await this._binding(connectionId);
    const connection = binding.connection;
    const plan = await resolveConnectionChain(connection, {
      resolveConfig: this.resolveConfig,
      env: this.env,
      home: this.home,
      platform: this.platform,
    });
    if (hopIndex !== undefined) {
      if (!Number.isInteger(hopIndex) || hopIndex < 0 || hopIndex >= plan.hops.length) {
        throw new RemoteError("INVALID_ARGUMENT", "Host key hop index is outside the resolved connection chain");
      }
    }
    const target = hopIndex === undefined ? plan.target : plan.hops[hopIndex];
    const trusted = await this.store.trustHostKey(
      hostKeyFor(target.host, target.port),
      fingerprint,
      { publicKey, keyType },
    );
    return {
      ...trusted,
      connectionId: binding.connectionId,
      workspaceId: binding.workspaceId,
      host: target.host,
      port: target.port,
      hopIndex: hopIndex ?? plan.hops.length - 1,
    };
  }

  async listDirectory(connectionId, remotePath = ".", { includeHidden = false, signal } = {}) {
    return this._withWorkspace(connectionId, async (session) => {
      throwIfAborted(signal);
      const target = await resolveSafePath(session.api, session.rootReal, remotePath || ".", {
        followFinal: true,
        mustExist: true,
      });
      const stats = await session.api.stat(target.opPath);
      if (!isDirectoryMode(stats.mode)) {
        throw new RemoteError("NOT_A_DIRECTORY", "Remote path is not a directory", {
          path: target.rel,
        });
      }
      const listing = await session.api.readdir(target.opPath);
      const entries = [];
      for (const item of listing) {
        if (!item?.filename || item.filename === "." || item.filename === "..") continue;
        if (item.filename.includes("/") || item.filename.includes("\\") || item.filename.includes("\0")) {
          continue;
        }
        if (!includeHidden && item.filename.startsWith(".")) continue;
        entries.push(formatEntry(item, target.rel));
      }
      entries.sort(compareEntries);
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: target.rel,
        entries,
        count: entries.length,
      };
    });
  }

  async statPath(connectionId, remotePath) {
    return this._withWorkspace(connectionId, async (session) => {
      const target = await resolveSafePath(session.api, session.rootReal, remotePath, {
        followFinal: true,
        mustExist: true,
      });
      const stats = await session.api.stat(target.opPath);
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: target.rel,
        type: entryTypeFromMode(stats.mode),
        size: Number(stats.size || 0),
        mtimeMs: Number(stats.mtime || 0) * 1000,
        permissions: typeof stats.mode === "number" ? stats.mode & 0o777 : null,
      };
    });
  }

  async readFile(
    connectionId,
    remotePath,
    { encoding = "utf8", maxBytes = DEFAULT_READ_BYTES, signal } = {},
  ) {
    const normalizedEncoding = normalizeTextEncoding(encoding, { allowBase64: true });
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FILE_BYTES) {
      throw new RemoteError("INVALID_ARGUMENT", `maxBytes must be between 1 and ${MAX_FILE_BYTES}`);
    }
    return this._withWorkspace(connectionId, async (session) => {
      throwIfAborted(signal);
      const target = await resolveSafePath(session.api, session.rootReal, remotePath, {
        followFinal: true,
        mustExist: true,
      });
      const stats = await session.api.stat(target.opPath);
      if (isDirectoryMode(stats.mode)) {
        throw new RemoteError("IS_DIRECTORY", "Cannot read a directory as a file", {
          path: target.rel,
        });
      }
      const size = Number(stats.size || 0);
      if (size > maxBytes) {
        throw new RemoteError("FILE_TOO_LARGE", "Remote file exceeds the read size limit", {
          path: target.rel,
          size,
          maxBytes,
        });
      }
      const bytes = await session.api.readFile(target.opPath);
      throwIfAborted(signal);
      if (bytes.length > maxBytes) {
        throw new RemoteError("FILE_TOO_LARGE", "Remote file exceeds the read size limit", {
          path: target.rel,
          size: bytes.length,
          maxBytes,
        });
      }
      let content;
      if (normalizedEncoding === "base64") {
        content = bytes.toString("base64");
      } else {
        try {
          content = decodeTextBytes(bytes, normalizedEncoding);
        } catch (error) {
          if (error instanceof RemoteError) {
            error.details = { ...(error.details || {}), path: target.rel };
          }
          throw error;
        }
      }
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: target.rel,
        encoding: normalizedEncoding,
        content,
        size: bytes.length,
        revision: sha256Hex(bytes),
        mtimeMs: Number(stats.mtime || 0) * 1000,
        textFormat: normalizedEncoding === "utf8" ? detectTextFormat(bytes) : null,
      };
    });
  }

  async writeFile(
    connectionId,
    remotePath,
    content,
    {
      encoding = "utf8",
      expectedRevision,
      createParents = false,
      signal,
    } = {},
  ) {
    if (typeof content !== "string") {
      throw new RemoteError("INVALID_ARGUMENT", "File content must be a string");
    }
    const normalizedEncoding = normalizeTextEncoding(encoding, { allowBase64: true });
    let bytes;
    if (normalizedEncoding === "base64") {
      const compact = content.replace(/\s+/gu, "");
      if (!/^[A-Za-z0-9+/]*={0,2}$/u.test(compact) || compact.length % 4 !== 0) {
        throw new RemoteError("INVALID_ARGUMENT", "Content is not valid base64");
      }
      bytes = Buffer.from(compact, "base64");
    } else {
      bytes = encodeTextBytes(content, normalizedEncoding);
    }
    if (bytes.length > MAX_FILE_BYTES) {
      throw new RemoteError("FILE_TOO_LARGE", "Content exceeds the write size limit", {
        size: bytes.length,
        maxBytes: MAX_FILE_BYTES,
      });
    }

    return this._withWorkspaceWrite(connectionId, async (session) => {
      throwIfAborted(signal);
      const initial = await resolveSafePath(session.api, session.rootReal, remotePath, {
        followFinal: true,
        mustExist: false,
      });
      let target = initial;
      if (createParents) {
        const parentRelative = posix.dirname(initial.rel);
        await ensureDirectoryPath(session.api, session.rootReal, parentRelative === "." ? "." : parentRelative);
        target = await resolveSafePath(session.api, session.rootReal, remotePath, {
          followFinal: true,
          mustExist: false,
        });
      }

      let existing = null;
      let existingStats = null;
      try {
        const stats = await session.api.stat(target.opPath);
        if (isDirectoryMode(stats.mode)) {
          throw new RemoteError("IS_DIRECTORY", "Cannot write a file over a directory", {
            path: target.rel,
          });
        }
        existingStats = stats;
        if (Number(stats.size || 0) <= MAX_FILE_BYTES) {
          existing = await session.api.readFile(target.opPath);
        } else if (typeof expectedRevision === "string") {
          throw new RemoteError(
            "FILE_TOO_LARGE",
            "Cannot verify expectedRevision for a file above the edit size limit",
            {
              path: target.rel,
              size: Number(stats.size || 0),
              maxBytes: MAX_FILE_BYTES,
            },
          );
        }
      } catch (error) {
        const mapped = mapSftpError(error, target.abs);
        if (mapped.code !== "NOT_FOUND") throw mapped;
      }
      const currentRevision = existing ? sha256Hex(existing) : null;

      if (expectedRevision !== undefined) {
        if (expectedRevision === null) {
          if (existingStats) {
            throw new RemoteError("REVISION_CONFLICT", "The file already exists and cannot be created", {
              path: target.rel,
              currentRevision,
            });
          }
        } else if (!existingStats || currentRevision !== expectedRevision) {
          throw new RemoteError("REVISION_CONFLICT", "The remote file changed since it was opened", {
            path: target.rel,
            expectedRevision,
            currentRevision,
          });
        }
      }

      throwIfAborted(signal);
      await atomicReplaceRemoteFile(
        session.api,
        target.opPath,
        { stats: existingStats, bytes: existing },
        bytes,
        { signal },
      );
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: target.rel,
        size: bytes.length,
        revision: sha256Hex(bytes),
        change: summarizeBufferChange(existing || Buffer.alloc(0), bytes, {
          created: !existingStats,
          hadBefore: Boolean(existingStats),
        }),
      };
    });
  }

  async editFile(
    connectionId,
    remotePath,
    {
      oldText,
      newText,
      expectedRevision,
      replaceAll = false,
      count,
      encoding = "utf8",
      signal,
    } = {},
  ) {
    if (typeof oldText !== "string" || !oldText || oldText.includes("\0")) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        "oldText must be a non-empty literal string without NUL bytes",
      );
    }
    if (typeof newText !== "string" || newText.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "newText must be a string without NUL bytes");
    }
    const normalizedEncoding = normalizeTextEncoding(encoding);
    const oldTextBytes = encodeTextBytes(oldText, normalizedEncoding);
    const newTextBytes = encodeTextBytes(newText, normalizedEncoding);
    if (oldTextBytes.length > MAX_FILE_BYTES || newTextBytes.length > MAX_FILE_BYTES) {
      throw new RemoteError("FILE_TOO_LARGE", "Replacement text exceeds the edit size limit", {
        maxBytes: MAX_FILE_BYTES,
      });
    }
    if (count !== undefined && (!Number.isInteger(count) || count < 1 || count > 10000)) {
      throw new RemoteError("INVALID_ARGUMENT", "count must be an integer between 1 and 10000");
    }
    if (replaceAll && count !== undefined) {
      throw new RemoteError("INVALID_ARGUMENT", "Use either replaceAll or count, not both");
    }

    return this._withWorkspaceWrite(connectionId, async (session) => {
      const prepared = await this._prepareTextMutation(session, remotePath, {
        expectedRevision,
        createParents: false,
        encoding: normalizedEncoding,
        signal,
      });
      if (!prepared.existingBytes) {
        throw new RemoteError("NOT_FOUND", "Remote file does not exist and cannot be edited", {
          path: prepared.target.rel,
        });
      }
      const currentText = decodeTextBytes(prepared.existingBytes, normalizedEncoding);
      const occurrenceIndexes = [];
      for (
        let index = currentText.indexOf(oldText);
        index >= 0;
        index = currentText.indexOf(oldText, index + oldText.length)
      ) {
        occurrenceIndexes.push(index);
      }
      const occurrenceCount = occurrenceIndexes.length;
      if (occurrenceCount === 0) {
        throw new RemoteError("MATCH_NOT_FOUND", "The literal oldText was not found in the remote file", {
          path: prepared.target.rel,
          occurrenceCount,
        });
      }
      if (!replaceAll && count === undefined && occurrenceCount > 1) {
        throw new RemoteError(
          "MULTIPLE_MATCHES",
          "The literal oldText matched multiple locations; provide more context, count, or replaceAll=true",
          {
            path: prepared.target.rel,
            occurrenceCount,
          },
        );
      }
      const replacements = replaceAll
        ? occurrenceCount
        : count === undefined
          ? 1
          : Math.min(count, occurrenceCount);
      let nextText = replaceAll ? currentText.split(oldText).join(newText) : currentText;
      if (!replaceAll) {
        for (let index = replacements - 1; index >= 0; index -= 1) {
          const offset = occurrenceIndexes[index];
          nextText = nextText.slice(0, offset) + newText + nextText.slice(offset + oldText.length);
        }
      }
      const nextBytes = encodeTextBytes(nextText, normalizedEncoding);
      if (nextBytes.length > MAX_FILE_BYTES) {
        throw new RemoteError("FILE_TOO_LARGE", "Edited file exceeds the write size limit", {
          path: prepared.target.rel,
          size: nextBytes.length,
          maxBytes: MAX_FILE_BYTES,
        });
      }
      const changed = !nextBytes.equals(prepared.existingBytes);
      throwIfAborted(signal);
      if (changed) {
        await atomicReplaceRemoteFile(
          session.api,
          prepared.target.opPath,
          {
            stats: prepared.existingStats,
            bytes: prepared.existingBytes,
          },
          nextBytes,
          { signal },
        );
      }
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: prepared.target.rel,
        size: nextBytes.length,
        revision: sha256Hex(nextBytes),
        previousRevision: prepared.currentRevision,
        replacements,
        changed,
        encoding: normalizedEncoding,
        textFormat: normalizedEncoding === "utf8" ? detectTextFormat(nextBytes) : null,
        change: summarizeTextChange(currentText, nextText, {
          beforeBytes: prepared.existingBytes.length,
          afterBytes: nextBytes.length,
        }),
      };
    });
  }

  async editFileBatch(
    connectionId,
    remotePath,
    {
      replacements,
      expectedRevision,
      encoding = "utf8",
      signal,
    } = {},
  ) {
    const normalizedEncoding = normalizeTextEncoding(encoding);
    for (const replacement of Array.isArray(replacements) ? replacements : []) {
      if (typeof replacement?.oldText === "string") {
        encodeTextBytes(replacement.oldText, normalizedEncoding);
      }
      if (typeof replacement?.newText === "string") {
        encodeTextBytes(replacement.newText, normalizedEncoding);
      }
    }
    return this._withWorkspaceWrite(connectionId, async (session) => {
      const prepared = await this._prepareTextMutation(session, remotePath, {
        expectedRevision,
        createParents: false,
        encoding: normalizedEncoding,
        signal,
      });
      if (!prepared.existingBytes) {
        throw new RemoteError("NOT_FOUND", "Remote file does not exist and cannot be edited", {
          path: prepared.target.rel,
        });
      }
      const currentText = decodeTextBytes(prepared.existingBytes, normalizedEncoding);
      const result = applyLiteralEdits(currentText, replacements);
      const nextBytes = encodeTextBytes(result.text, normalizedEncoding);
      if (nextBytes.length > MAX_FILE_BYTES) {
        throw new RemoteError("FILE_TOO_LARGE", "Edited file exceeds the write size limit", {
          path: prepared.target.rel,
          size: nextBytes.length,
          maxBytes: MAX_FILE_BYTES,
        });
      }
      throwIfAborted(signal);
      if (result.changed) {
        await atomicReplaceRemoteFile(
          session.api,
          prepared.target.opPath,
          {
            stats: prepared.existingStats,
            bytes: prepared.existingBytes,
          },
          nextBytes,
          { signal },
        );
      }
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: prepared.target.rel,
        size: nextBytes.length,
        revision: sha256Hex(nextBytes),
        previousRevision: prepared.currentRevision,
        replacements: result.replacements,
        steps: result.steps,
        changed: result.changed,
        encoding: normalizedEncoding,
        textFormat: normalizedEncoding === "utf8" ? detectTextFormat(nextBytes) : null,
        change: summarizeTextChange(currentText, result.text, {
          beforeBytes: prepared.existingBytes.length,
          afterBytes: nextBytes.length,
        }),
      };
    });
  }

  async appendFile(
    connectionId,
    remotePath,
    content,
    {
      expectedRevision,
      createIfMissing = false,
      createParents = false,
      encoding = "utf8",
      signal,
    } = {},
  ) {
    if (typeof content !== "string" || !content || content.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "Append content must be a non-empty string without NUL bytes");
    }
    const normalizedEncoding = normalizeTextEncoding(encoding);
    const contentBytes = encodeTextBytes(content, normalizedEncoding);
    if (contentBytes.length > MAX_FILE_BYTES) {
      throw new RemoteError("FILE_TOO_LARGE", "Append content exceeds the write size limit", {
        size: contentBytes.length,
        maxBytes: MAX_FILE_BYTES,
      });
    }

    return this._withWorkspaceWrite(connectionId, async (session) => {
      const prepared = await this._prepareTextMutation(session, remotePath, {
        expectedRevision,
        createParents: createIfMissing && createParents,
        encoding: normalizedEncoding,
        signal,
      });
      let nextBytes;
      let created = false;
      if (!prepared.existingBytes) {
        if (!createIfMissing) {
          throw new RemoteError(
            "NOT_FOUND",
            "Remote file does not exist; set createIfMissing=true to append by creating it",
            { path: prepared.target.rel },
          );
        }
        nextBytes = contentBytes;
        created = true;
      } else {
        nextBytes = Buffer.concat([prepared.existingBytes, contentBytes]);
      }
      if (nextBytes.length > MAX_FILE_BYTES) {
        throw new RemoteError("FILE_TOO_LARGE", "Appended file exceeds the write size limit", {
          path: prepared.target.rel,
          size: nextBytes.length,
          maxBytes: MAX_FILE_BYTES,
        });
      }
      throwIfAborted(signal);
      await atomicReplaceRemoteFile(
        session.api,
        prepared.target.opPath,
        {
          stats: prepared.existingStats,
          bytes: prepared.existingBytes,
        },
        nextBytes,
        { signal },
      );
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: prepared.target.rel,
        size: nextBytes.length,
        revision: sha256Hex(nextBytes),
        previousRevision: prepared.currentRevision,
        appendedBytes: contentBytes.length,
        created,
        encoding: normalizedEncoding,
        textFormat: normalizedEncoding === "utf8" ? detectTextFormat(nextBytes) : null,
        change: summarizeBufferChange(prepared.existingBytes || Buffer.alloc(0), nextBytes, {
          created,
          hadBefore: Boolean(prepared.existingBytes),
        }),
      };
    });
  }

  async _prepareTextMutation(
    session,
    remotePath,
    { expectedRevision, createParents = false, encoding = "utf8", signal },
  ) {
    throwIfAborted(signal);
    let target = await resolveSafePath(session.api, session.rootReal, remotePath, {
      followFinal: true,
      mustExist: false,
      allowRoot: false,
    });
    if (createParents && !target.entryStats) {
      const parentRelative = posix.dirname(target.rel);
      await ensureDirectoryPath(
        session.api,
        session.rootReal,
        parentRelative === "." ? "." : parentRelative,
      );
      target = await resolveSafePath(session.api, session.rootReal, remotePath, {
        followFinal: true,
        mustExist: false,
        allowRoot: false,
      });
    }

    let existingBytes = null;
    let existingStats = null;
    try {
      const stats = await session.api.stat(target.opPath);
      if (isDirectoryMode(stats.mode)) {
        throw new RemoteError("IS_DIRECTORY", "Cannot edit a directory as a file", {
          path: target.rel,
        });
      }
      if (Number(stats.size || 0) > MAX_FILE_BYTES) {
        throw new RemoteError("FILE_TOO_LARGE", "Remote file exceeds the edit size limit", {
          path: target.rel,
          size: Number(stats.size || 0),
          maxBytes: MAX_FILE_BYTES,
        });
      }
      existingStats = stats;
      existingBytes = await session.api.readFile(target.opPath);
    } catch (error) {
      const mapped = mapSftpError(error, target.opPath);
      if (mapped.code !== "NOT_FOUND") throw mapped;
    }
    if (existingBytes && existingBytes.length > MAX_FILE_BYTES) {
      throw new RemoteError("FILE_TOO_LARGE", "Remote file exceeds the edit size limit", {
        path: target.rel,
        size: existingBytes.length,
        maxBytes: MAX_FILE_BYTES,
      });
    }
    if (existingBytes) {
      try {
        decodeTextBytes(existingBytes, encoding);
      } catch (error) {
        if (error instanceof RemoteError) {
          error.details = {
            ...(error.details || {}),
            path: target.rel,
            encoding: normalizeTextEncoding(encoding),
          };
        }
        throw error;
      }
    }
    const currentRevision = existingBytes ? sha256Hex(existingBytes) : null;
    if (expectedRevision !== undefined) {
      if (expectedRevision === null) {
        if (existingBytes) {
          throw new RemoteError(
            "REVISION_CONFLICT",
            "The file already exists and cannot be created",
            {
              path: target.rel,
              currentRevision,
            },
          );
        }
      } else if (!existingBytes || currentRevision !== expectedRevision) {
        throw new RemoteError(
          "REVISION_CONFLICT",
          "The remote file changed since it was opened",
          {
            path: target.rel,
            expectedRevision,
            currentRevision,
          },
        );
      }
    }
    return { target, existingBytes, existingStats, currentRevision };
  }

  async createDirectory(connectionId, remotePath, { createParents = false, signal } = {}) {
    return this._withWorkspaceWrite(connectionId, async (session) => {
      throwIfAborted(signal);
      const initial = await resolveSafePath(session.api, session.rootReal, remotePath, {
        followFinal: false,
        mustExist: false,
        allowRoot: false,
      });
      if (initial.entryStats) {
        throw new RemoteError("ALREADY_EXISTS", "A remote entry already exists at this path", {
          path: initial.rel,
        });
      }
      if (createParents) {
        const parentRelative = posix.dirname(initial.rel);
        await ensureDirectoryPath(session.api, session.rootReal, parentRelative === "." ? "." : parentRelative);
      }
      const target = await resolveSafePath(session.api, session.rootReal, remotePath, {
        followFinal: false,
        mustExist: false,
        allowRoot: false,
      });
      try {
        await session.api.mkdir(target.abs);
      } catch (error) {
        const mapped = mapSftpError(error, target.abs);
        if (!(await lstatMaybeApi(session.api, target.abs))) throw mapped;
        throw new RemoteError("ALREADY_EXISTS", "A remote entry already exists at this path", {
          path: target.rel,
        });
      }
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: target.rel,
        created: true,
      };
    });
  }

  async movePath(
    connectionId,
    sourcePath,
    targetPath,
    { overwrite = false, createParents = false, signal } = {},
  ) {
    return this._withWorkspaceWrite(connectionId, async (session) => {
      throwIfAborted(signal);
      const source = await resolveSafePath(session.api, session.rootReal, sourcePath, {
        followFinal: false,
        mustExist: true,
        allowRoot: false,
      });
      let target = await resolveSafePath(session.api, session.rootReal, targetPath, {
        followFinal: false,
        mustExist: false,
        allowRoot: false,
      });
      if (createParents && !target.entryStats) {
        const parentRelative = posix.dirname(target.rel);
        await ensureDirectoryPath(
          session.api,
          session.rootReal,
          parentRelative === "." ? "." : parentRelative,
        );
        target = await resolveSafePath(session.api, session.rootReal, targetPath, {
          followFinal: false,
          mustExist: false,
          allowRoot: false,
        });
      }
      if (source.abs === target.abs) {
        throw new RemoteError("SAME_PATH", "Source and target are the same path");
      }
      if (target.abs.startsWith(`${source.abs}/`)) {
        throw new RemoteError("INVALID_MOVE", "Cannot move a directory into itself");
      }
      if (target.entryStats) {
        if (!overwrite) {
          throw new RemoteError("ALREADY_EXISTS", "Target path already exists", {
            path: target.rel,
          });
        }
        const targetType = entryTypeFromMode(target.entryStats.mode);
        if (targetType === "directory") {
          throw new RemoteError("INVALID_MOVE", "Cannot replace a directory with overwrite=true");
        }
        await session.api.unlink(target.abs);
      }
      throwIfAborted(signal);
      await session.api.rename(source.abs, target.abs);
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        source: source.rel,
        target: target.rel,
        moved: true,
      };
    });
  }

  async copyPath(
    connectionId,
    sourcePath,
    targetPath,
    options = {},
  ) {
    return this._withWorkspaceWrite(connectionId, (session) =>
      copyRemotePath(session, sourcePath, targetPath, options),
    );
  }

  async directoryUsage(connectionId, remotePath = ".", options = {}) {
    return this._withWorkspace(connectionId, (session) =>
      directoryUsage(session, remotePath, options),
    );
  }

  async deletePath(connectionId, remotePath, { recursive = false, confirm = false, signal } = {}) {
    if (confirm !== true) {
      throw new RemoteError("CONFIRMATION_REQUIRED", "Deletion requires confirm=true");
    }
    return this._withWorkspaceWrite(connectionId, async (session) => {
      throwIfAborted(signal);
      const target = await resolveSafePath(session.api, session.rootReal, remotePath, {
        followFinal: false,
        mustExist: true,
        allowRoot: false,
      });
      const stats = await session.api.lstat(target.abs);
      const type = entryTypeFromMode(stats.mode);
      let removedCount = 0;
      if (type === "directory") {
        if (!recursive) {
          try {
            await session.api.rmdir(target.abs);
          } catch (error) {
            const mapped = mapSftpError(error, target.abs);
            if (mapped.code === "DIRECTORY_NOT_EMPTY" || mapped.code === "IO_ERROR") {
              throw new RemoteError("DIRECTORY_NOT_EMPTY", "Remote directory is not empty", {
                path: target.rel,
              });
            }
            throw mapped;
          }
          removedCount = 1;
        } else {
          removedCount = await removeTree(session.api, session.rootReal, target.abs, signal);
        }
      } else {
        await session.api.unlink(target.abs);
        removedCount = 1;
      }
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        path: target.rel,
        removed: true,
        removedCount,
      };
    });
  }

  async exec(
    connectionId,
    command,
    {
      mode = "shell",
      args = [],
      cwd = ".",
      timeoutMs,
      maxOutputBytes = DEFAULT_EXEC_OUTPUT_BYTES,
      env = {},
      pty = false,
      signal,
    } = {},
  ) {
    const request = normalizeExecRequest(command, args, {
      mode,
      cwd,
      timeoutMs,
      maxOutputBytes,
      env,
      pty,
    });
    const handle = await this._startExecTask(connectionId, request, {
      signal,
      quotaBehavior: "result",
    });
    return handle.promise;
  }

  async startExec(
    connectionId,
    command,
    {
      mode = "shell",
      args = [],
      cwd = ".",
      timeoutMs,
      maxOutputBytes = DEFAULT_EXEC_OUTPUT_BYTES,
      env = {},
      pty = false,
      signal,
      onOutput,
    } = {},
  ) {
    const request = normalizeExecRequest(
      command,
      args,
      { mode, cwd, timeoutMs, maxOutputBytes, env, pty },
      {
        defaultTimeoutMs: DEFAULT_BACKGROUND_EXEC_TIMEOUT_MS,
        maxTimeoutMs: MAX_BACKGROUND_EXEC_TIMEOUT_MS,
      },
    );
    if (typeof onOutput !== "undefined" && typeof onOutput !== "function") {
      throw new RemoteError("INVALID_ARGUMENT", "onOutput must be a function");
    }
    return this._startExecTask(connectionId, request, {
      signal,
      onOutput,
      quotaBehavior: "throw",
    });
  }

  async _startExecTask(
    connectionId,
    request,
    { signal, onOutput, quotaBehavior = "throw" } = {},
  ) {
    const startedAt = Date.now();
    const binding = await this._binding(connectionId);
    const profileId = binding.connectionId;
    const workspaceId = binding.workspaceId;
    const emptyResult = (overrides = {}) => ({
      connectionId: profileId,
      workspaceId,
      command: request.command,
      args: [...request.args],
      mode: request.mode,
      pty: request.pty,
      cwd: request.cwd,
      remoteCwd: null,
      exitCode: null,
      signal: null,
      stdout: "",
      stderr: "",
      durationMs: Math.max(0, Date.now() - startedAt),
      timedOut: false,
      cancelled: false,
      connectionLost: false,
      outputTruncated: false,
      stdoutTruncated: false,
      stderrTruncated: false,
      stdoutBytes: 0,
      stderrBytes: 0,
      ok: false,
      failureCode: null,
      failureReason: null,
      ...overrides,
    });
    const baseHandle = {
      connectionId: profileId,
      workspaceId,
      cwd: request.cwd,
      remoteCwd: null,
      timeoutMs: request.timeoutMs,
      startedAt,
      cancel: () => {},
    };

    if (signal?.aborted) {
      return {
        ...baseHandle,
        promise: Promise.resolve(emptyResult({
          cancelled: true,
          failureReason: "Command was cancelled before it started",
        })),
      };
    }

    if (this.activeExec >= this.maxActiveExec) {
      if (quotaBehavior === "result") {
        return {
          ...baseHandle,
          promise: Promise.resolve(emptyResult({
            failureCode: "RESOURCE_LIMIT",
            failureReason: `Remote command concurrency limit reached (${this.maxActiveExec})`,
          })),
        };
      }
      throw new RemoteError(
        "RESOURCE_LIMIT",
        `Remote command concurrency limit reached (${this.maxActiveExec})`,
        {
          quota: "exec",
          maximum: this.maxActiveExec,
          active: this.activeExec,
          connectionId: profileId,
          workspaceId,
        },
      );
    }

    this.activeExec += 1;
    let released = false;
    let abortTask = () => {};
    const releaseSlot = () => {
      if (released) return;
      released = true;
      this.activeExec = Math.max(0, this.activeExec - 1);
    };
    try {
      const transport = await this._ensureTransport(profileId);
      this._retainWorkspace(binding);
      const { session } = await this._workspaceContext(connectionId, transport);
      let target;
      const resolveCwd = async (candidate) => {
        const resolved = await resolveSafePath(candidate.api, candidate.rootReal, request.cwd || ".", {
          followFinal: true,
          mustExist: true,
        });
        const stats = await candidate.api.stat(resolved.opPath);
        if (!isDirectoryMode(stats.mode)) {
          throw new RemoteError("NOT_A_DIRECTORY", "Command working directory must be a directory", {
            path: resolved.rel,
          });
        }
        return resolved;
      };
      try {
        target = await resolveCwd(session);
      } catch (error) {
        if (!isConnectionFailure(error) || this.sessions.get(profileId) !== transport) throw error;
        this._handleUnexpectedSessionLoss(
          transport,
          error,
        );
        throw new RemoteError(
          "SSH_CONNECTION_LOST",
          "SSH connection was lost before the command started; the command was not run or queued",
          {
            connectionId: profileId,
            workspaceId,
            operationRetried: false,
            cause: String(error?.message || error).slice(0, 500),
          },
        );
      }
      if (signal?.aborted) {
        releaseSlot();
        return {
          ...baseHandle,
          cwd: target.rel,
          remoteCwd: target.opPath,
          promise: Promise.resolve(emptyResult({
            cwd: target.rel,
            remoteCwd: target.opPath,
            cancelled: true,
            failureReason: "Command was cancelled before it started",
          })),
        };
      }

      let platformInfo = null;
      try {
        platformInfo = await this._detectSessionPlatform(session);
      } catch {
        platformInfo = { platform: "posix", shellMode: "native", gitBashPath: "", defaultShell: "" };
      }
      const plan = buildExecCommandPlan({
        command: request.command,
        args: request.args,
        mode: request.mode,
        cwd: target.opPath,
        env: request.env,
        platformInfo,
      });
      const persistentRequested = platformInfo.platform === "windows" &&
        platformInfo.defaultShell === "powershell" &&
        (binding.connection?.persistentPowerShell === true || binding.persistentPowerShell === true);
      if (persistentRequested && !request.pty) {
        const powerShell = this._ensurePowerShellSession(session);
        const psStdout = new TailBuffer(request.maxOutputBytes);
        const psStderr = new TailBuffer(request.maxOutputBytes);
        abortTask = () => powerShell.close();
        const promise = powerShell.exec(plan.command, {
          timeoutMs: request.timeoutMs,
          signal,
          onData: (kind, chunk) => {
            if (!onOutput) return;
            try { onOutput(kind, Buffer.from(chunk)); } catch { /* observer */ }
          },
        }).then((result) => {
          if (result.stdout) psStdout.push(result.stdout);
          if (result.stderr) psStderr.push(result.stderr);
          return emptyResult({
            cwd: target.rel,
            remoteCwd: target.opPath,
            exitCode: result.exitCode,
            signal: null,
            stdout: psStdout.toString(),
            stderr: psStderr.toString(),
            durationMs: Math.max(0, Date.now() - startedAt),
            timedOut: result.timedOut === true,
            cancelled: result.cancelled === true,
            connectionLost: false,
            outputTruncated: psStdout.truncated || psStderr.truncated,
            stdoutTruncated: psStdout.truncated,
            stderrTruncated: psStderr.truncated,
            stdoutBytes: psStdout.totalBytes,
            stderrBytes: psStderr.totalBytes,
            ok: result.ok === true,
            failureCode: null,
            failureReason: result.failureReason || null,
            shellKind: "powershell-persistent",
            platform: platformInfo.platform,
          });
        }).finally(releaseSlot);
        return {
          ...baseHandle,
          cwd: target.rel,
          remoteCwd: target.opPath,
          cancel: () => abortTask(),
          promise,
        };
      }
      const stdout = new TailBuffer(request.maxOutputBytes);
      const stderr = new TailBuffer(request.maxOutputBytes);
      const completion = new Promise((resolve) => {
        let settled = false;
        let stream = null;
        let exitCode = null;
        let exitSignal = null;
        let streamError = null;
        let timedOut = false;
        let cancelled = false;
        let fallbackTimer = null;
        let timeoutTimer = null;

        const emitOutput = (kind, chunk) => {
          if (!onOutput) return;
          try {
            onOutput(kind, Buffer.isBuffer(chunk) ? Buffer.from(chunk) : Buffer.from(chunk));
          } catch {
            // Output observers must not break command completion or channel cleanup.
          }
        };
        const cleanup = () => {
          if (timeoutTimer) clearTimeout(timeoutTimer);
          if (fallbackTimer) clearTimeout(fallbackTimer);
          signal?.removeEventListener?.("abort", onAbort);
        };
        let connectionLossGrace = false;
        const finish = (deferOpenSshExit = false) => {
          if (settled) return;
          // With the OpenSSH backend the SFTP transport and an exec channel are
          // independent ssh processes. When the server drops the connection,
          // the exec process can exit with status 255 just before the SFTP
          // process emits close. Give the shared transport a short chance to
          // observe that loss so a dropped command is never reported as a
          // completed command with exitCode 255.
          if (
            !deferOpenSshExit &&
            transport?.backend === "openssh" &&
            exitCode === 255 &&
            !timedOut &&
            !cancelled &&
            !streamError &&
            !connectionLossGrace &&
            this.sessions.get(profileId) === transport
          ) {
            connectionLossGrace = true;
            fallbackTimer = setTimeout(() => {
              fallbackTimer = null;
              finish(true);
            }, 250);
            fallbackTimer.unref?.();
            return;
          }
          settled = true;
          cleanup();
          const authenticationError = streamError?.details?.phase === "authentication"
            ? streamError
            : null;
          if (authenticationError?.code === "CANCELLED") cancelled = true;
          const transportUnavailable =
            this.sessions.get(profileId) !== transport ||
            !this.isConnected(profileId);
          const connectionLost = Boolean(
            streamError && isConnectionFailure(streamError)
            || (!timedOut && !cancelled && transportUnavailable),
          );
          if (connectionLost && this.sessions.get(profileId) === transport) {
            this._handleUnexpectedSessionLoss(
              transport,
              streamError || new Error("SSH connection lost during command"),
            );
          }
          let failureReason = null;
          if (timedOut) failureReason = `Command timed out after ${request.timeoutMs} ms`;
          else if (cancelled) failureReason = "Command was cancelled by the caller";
          else if (connectionLost) {
            failureReason = `SSH connection was lost while the command was running${streamError ? `: ${String(streamError.message || streamError).slice(0, 400)}` : ""}`;
          } else if (authenticationError) {
            failureReason = String(authenticationError.message || authenticationError);
          } else if (exitSignal) failureReason = `Command was terminated by signal ${exitSignal}`;
          else if (exitCode !== 0) failureReason = `Command exited with code ${exitCode ?? "unknown"}`;
          resolve(emptyResult({
            cwd: target.rel,
            remoteCwd: target.opPath,
            exitCode,
            signal: exitSignal,
            stdout: stdout.toString(),
            stderr: stderr.toString(),
            durationMs: Math.max(0, Date.now() - startedAt),
            timedOut,
            cancelled,
            connectionLost,
            outputTruncated: stdout.truncated || stderr.truncated,
            stdoutTruncated: stdout.truncated,
            stderrTruncated: stderr.truncated,
            stdoutBytes: stdout.totalBytes,
            stderrBytes: stderr.totalBytes,
            ok: !timedOut && !cancelled && !connectionLost && exitCode === 0 && !exitSignal,
            failureCode: authenticationError?.code || null,
            failureReason,
          }));
        };
        const terminate = () => {
          if (!stream) {
            finish();
            return;
          }
          try {
            stream.signal?.("TERM");
          } catch {
            // Some servers do not accept out-of-band signals.
          }
          try {
            stream.close();
          } catch {
            // The channel may already be closed.
          }
          if (!fallbackTimer) fallbackTimer = setTimeout(finish, 150);
        };
        function onAbort() {
          if (settled) return;
          cancelled = true;
          terminate();
        }
        abortTask = onAbort;
        signal?.addEventListener?.("abort", onAbort, { once: true });
        timeoutTimer = setTimeout(() => {
          if (settled) return;
          timedOut = true;
          terminate();
        }, request.timeoutMs);

        const onStream = (error, channel) => {
          if (error) {
            streamError = error;
            finish();
            return;
          }
          if (settled) {
            try {
              channel.close();
            } catch {
              // The channel may already be gone.
            }
            return;
          }
          stream = channel;
          if (plan.stdin !== null) {
            try {
              stream.write?.(plan.stdin);
              stream.end?.();
            } catch (error) {
              streamError = error;
              finish();
              return;
            }
          }
          stream.on("data", (chunk) => {
            stdout.push(chunk);
            emitOutput("stdout", chunk);
          });
          stream.stderr?.on?.("data", (chunk) => {
            stderr.push(chunk);
            emitOutput("stderr", chunk);
          });
          stream.on("exit", (code, exitSignalValue) => {
            if (Number.isInteger(code)) exitCode = code;
            if (exitSignalValue) exitSignal = exitSignalValue;
          });
          stream.on("close", (code, closeSignal) => {
            if (exitCode === null && Number.isInteger(code)) exitCode = code;
            if (!exitSignal && closeSignal) exitSignal = closeSignal;
            finish();
          });
          stream.on("error", (channelError) => {
            streamError = channelError;
            if (!fallbackTimer) fallbackTimer = setTimeout(finish, 50);
          });
        };
        try {
          session.client.exec(
            plan.command,
            request.pty
              ? {
                  pty: {
                    term: "xterm-256color",
                    cols: 120,
                    rows: 40,
                    width: 0,
                    height: 0,
                  },
                }
              : {},
            onStream,
          );
        } catch (error) {
          streamError = error;
          finish();
        }
      });
      const promise = completion.finally(releaseSlot);
      return {
        ...baseHandle,
        cwd: target.rel,
        remoteCwd: target.opPath,
        cancel: () => abortTask(),
        promise,
      };
    } catch (error) {
      releaseSlot();
      throw error;
    }
  }

  _appendTerminalOutput(terminal, chunk) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (!data.length) return;
    const seq = terminal.nextSeq;
    terminal.nextSeq += 1;
    terminal.chunks.push({ seq, epoch: terminal.streamEpoch || 0, data: Buffer.from(data) });
    terminal.bufferedBytes += data.length;
    while (
      terminal.bufferedBytes > this.terminalBufferBytes &&
      terminal.chunkHead < terminal.chunks.length
    ) {
      const dropped = terminal.chunks[terminal.chunkHead];
      terminal.chunks[terminal.chunkHead] = null;
      terminal.chunkHead += 1;
      terminal.bufferedBytes -= dropped.data.length;
      terminal.droppedThrough = dropped.seq;
    }
    if (terminal.chunkHead > 2048 && terminal.chunkHead * 2 >= terminal.chunks.length) {
      terminal.chunks = terminal.chunks.slice(terminal.chunkHead);
      terminal.chunkHead = 0;
    }
    this._notifyTerminal(terminal);
  }

  _notifyTerminal(terminal) {
    for (const waiter of [...(terminal.waiters || [])]) waiter.resolve();
  }

  _waitForTerminalActivity(terminal, waitMs, signal) {
    if (!terminal.waiters) terminal.waiters = new Set();
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        terminal.waiters.delete(waiter);
        if (error) reject(error);
        else resolve();
      };
      const onAbort = () => finish(new RemoteError("CANCELLED", "Terminal read was cancelled"));
      const waiter = {
        resolve: () => finish(null),
        reject: (error) => finish(error),
      };
      terminal.waiters.add(waiter);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.("abort", onAbort, { once: true });
      timer = setTimeout(() => finish(null), waitMs);
      timer.unref?.();
    });
  }

  _terminalView(terminal) {
    return {
      terminalId: terminal.id,
      connectionId: terminal.connectionId,
      workspaceId: terminal.workspaceId,
      title: terminal.title,
      state: terminal.state,
      cols: terminal.cols,
      rows: terminal.rows,
      cwd: terminal.cwd,
      remoteCwd: terminal.cwdReal || terminal.cwd,
      error: terminal.error,
      exitCode: terminal.exitCode ?? null,
      exitSignal: terminal.exitSignal ?? null,
      createdAt: terminal.createdAt,
      streamEpoch: terminal.streamEpoch || 0,
    };
  }

  async _resolveTerminalCwd(session, remotePath) {
    try {
      const target = await resolveSafePath(session.api, session.rootReal, remotePath || ".", {
        followFinal: true,
        mustExist: true,
      });
      const stats = await session.api.stat(target.opPath);
      if (!isDirectoryMode(stats.mode)) {
        throw new RemoteError("NOT_A_DIRECTORY", "Terminal working directory must be a directory", {
          path: target.rel,
        });
      }
      return target;
    } catch (error) {
      if ((remotePath || ".") === ".") throw error;
      return resolveSafePath(session.api, session.rootReal, ".", {
        followFinal: true,
        mustExist: true,
      });
    }
  }

  async _openTerminalShell(terminal, session) {
    const target = await this._resolveTerminalCwd(session, terminal.cwd);
    const transport = session.transport || session;
    terminal.cwd = target.rel;
    terminal.cwdReal = target.opPath;
    terminal.session = transport;
    const stream = await new Promise((resolve, reject) => {
      try {
        session.client.shell(
          {
            term: terminal.term,
            cols: terminal.cols,
            rows: terminal.rows,
            width: 0,
            height: 0,
          },
          (error, channel) => {
            if (error) {
              if (error instanceof RemoteError) {
                reject(error);
                return;
              }
              reject(new RemoteError(
                "TERMINAL_OPEN_FAILED",
                "Could not open a remote PTY shell",
                { cause: String(error.message || error).slice(0, 500) },
              ));
              return;
            }
            resolve(channel);
          },
        );
      } catch (error) {
        reject(new RemoteError(
          "TERMINAL_OPEN_FAILED",
          "Could not open a remote PTY shell",
          { cause: String(error.message || error).slice(0, 500) },
        ));
      }
    });
    terminal.stream = stream;
    terminal.streamEpoch = (terminal.streamEpoch || 0) + 1;
    terminal.state = "connected";
    terminal.error = null;
    this._notifyTerminal(terminal);
    const appendOutput = (chunk) => this._appendTerminalOutput(terminal, chunk);
    let probeCleanup = null;
    if (
      session.backend === "openssh" &&
      typeof stream.enableWindowChange === "function" &&
      stream.supportsWindowChange === false
    ) {
      stream.supportsWindowChange = null;
      let probeBuffer = Buffer.alloc(0);
      let probeActive = true;
      let probeTimer = null;
      let resolveProbe;
      stream.ptyResizeProbe = new Promise((resolve) => {
        resolveProbe = resolve;
      });
      const finishProbe = (ttyPath = null, { flush = false } = {}) => {
        if (!probeActive) return;
        probeActive = false;
        if (probeTimer) clearTimeout(probeTimer);
        stream.removeListener("data", onProbeData);
        stream.on("data", appendOutput);
        if (flush && probeBuffer.length) appendOutput(probeBuffer);
        probeBuffer = Buffer.alloc(0);
        const enabled = Boolean(ttyPath && stream.enableWindowChange(ttyPath));
        stream.supportsWindowChange = enabled;
        resolveProbe(enabled);
      };
      const onProbeData = (chunk) => {
        if (!probeActive) {
          appendOutput(chunk);
          return;
        }
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        probeBuffer = probeBuffer.length ? Buffer.concat([probeBuffer, bytes]) : bytes;
        const prefix = Buffer.from("\x1b]7337;", "latin1");
        const start = probeBuffer.indexOf(prefix);
        if (start >= 0) {
          const bell = probeBuffer.indexOf(0x07, start + prefix.length);
          if (bell >= 0) {
            const payload = probeBuffer.subarray(start + prefix.length, bell).toString("utf8").trim();
            const separator = payload.indexOf(";");
            const supported = separator < 0 || payload.slice(0, separator) === "1";
            const ttyPath = separator < 0 ? payload : payload.slice(separator + 1);
            const before = probeBuffer.subarray(0, start);
            const after = probeBuffer.subarray(bell + 1);
            if (before.length) appendOutput(Buffer.from(before));
            if (after.length) appendOutput(Buffer.from(after));
            finishProbe(supported ? ttyPath : null);
            return;
          }
        }
        if (probeBuffer.length > 64 * 1024) finishProbe(null, { flush: true });
      };
      const timeoutProbe = () => finishProbe(null, { flush: true });
      probeTimer = setTimeout(timeoutProbe, 1000);
      probeTimer.unref?.();
      stream.on("data", onProbeData);
      probeCleanup = () => finishProbe(null, { flush: true });
    } else {
      stream.on("data", appendOutput);
    }
    stream.stderr?.on?.("data", appendOutput);
    stream.on("error", (error) => {
      probeCleanup?.();
      if (terminal.stream !== stream) return;
      terminal.stream = null;
      terminal.error = String(error?.message || error).slice(0, 500);
      terminal.state = this.sessions.get(terminal.connectionId) === transport
        ? "disconnected"
        : "reconnecting";
      this._notifyTerminal(terminal);
    });
    stream.on("close", (code, signal) => {
      probeCleanup?.();
      if (terminal.stream !== stream) return;
      terminal.stream = null;
      setTimeout(() => {
        if (this.sessions.get(terminal.connectionId) !== transport) return;
        if (this._state(terminal.connectionId).state !== "connected") return;
        terminal.state = "closed";
        terminal.exitCode = Number.isInteger(code) ? code : null;
        terminal.exitSignal = signal || null;
        this._notifyTerminal(terminal);
      }, 0);
    });
    if (stream.writable) {
      const changeDirectory = `cd -- ${posixShellQuote(target.opPath)}`;
      const command = session.backend === "openssh"
        ? `stty -echo 2>/dev/null; if stty rows ${terminal.rows} cols ${terminal.cols} 2>/dev/null; then p=1; else p=0; fi; printf '\\033[1A\\033[2K\\r\\033]7337;%s;%s\\007' "$p" "$(tty 2>/dev/null)"; stty echo 2>/dev/null; ${changeDirectory}\r`
        : `${changeDirectory}\r`;
      stream.write(command);
    }
  }

  async _restoreTerminals(connectionId, session) {
    const pending = [...this.terminals.values()].filter(
      (terminal) =>
        (terminal.connectionId === connectionId || terminal.transportId === connectionId) &&
        ["reconnecting", "disconnected"].includes(terminal.state),
    );
    for (const terminal of pending) {
      terminal.state = "reconnecting";
      this._notifyTerminal(terminal);
      try {
        const { session: scoped } = await this._workspaceContext(terminal.workspaceId, session);
        await this._openTerminalShell(terminal, scoped);
      } catch (error) {
        if (this.sessions.get(connectionId) !== session) return;
        terminal.stream = null;
        terminal.session = null;
        terminal.state = "disconnected";
        terminal.error = String(error?.message || error).slice(0, 500);
        this._notifyTerminal(terminal);
      }
    }
  }

  async createTerminal(
    connectionId,
    {
      cwd = ".",
      cols = 80,
      rows = 24,
      term = "xterm-256color",
    } = {},
  ) {
    const width = Math.max(2, Math.min(500, Number(cols) || 80));
    const height = Math.max(1, Math.min(300, Number(rows) || 24));
    if (typeof term !== "string" || !/^[A-Za-z0-9._+-]{1,64}$/u.test(term)) {
      throw new RemoteError("INVALID_ARGUMENT", "Terminal type is invalid");
    }
    const binding = await this._binding(connectionId);
    const profileId = binding.connectionId;
    if (this.terminals.size >= this.maxTerminals) {
      throw new RemoteError(
        "RESOURCE_LIMIT",
        "The remote terminal limit is full; close an existing terminal before creating another",
        {
          workspaceId: binding.workspaceId,
          connectionId: profileId,
          quota: "terminals",
          current: this.terminals.size,
          maximum: this.maxTerminals,
        },
      );
    }
    const workspaceTerminals = [...this.terminals.values()]
      .filter((item) => item.workspaceId === binding.workspaceId).length;
    if (workspaceTerminals >= this.maxTerminalsPerWorkspace) {
      throw new RemoteError(
        "RESOURCE_LIMIT",
        "The terminal limit for this workspace is full; close an existing terminal before creating another",
        {
          workspaceId: binding.workspaceId,
          connectionId: profileId,
          quota: "workspace-terminals",
          current: workspaceTerminals,
          maximum: this.maxTerminalsPerWorkspace,
        },
      );
    }
    const id = `terminal-${this.nextTerminalId++}-${randomUUID().slice(0, 8)}`;
    const terminal = {
      id,
      connectionId: profileId,
      workspaceId: binding.workspaceId,
      transportId: profileId,
      title: `Terminal ${this.nextTerminalId - 1}`,
      state: "connecting",
      cols: width,
      rows: height,
      cwd: cwd || ".",
      term,
      session: null,
      stream: null,
      chunks: [],
      chunkHead: 0,
      bufferedBytes: 0,
      nextSeq: 1,
      droppedThrough: 0,
      streamEpoch: 0,
      error: null,
      exitCode: null,
      exitSignal: null,
      waiters: new Set(),
      createdAt: new Date().toISOString(),
    };
    this.terminals.set(id, terminal);
    try {
      await this._withWorkspace(connectionId, async (session) => {
        await this._openTerminalShell(terminal, session);
      });
      return this._terminalView(terminal);
    } catch (error) {
      this.terminals.delete(id);
      if (terminal.stream) {
        try {
          terminal.stream.close();
        } catch {
          // The channel may already be gone.
        }
      }
      throw error;
    }
  }

  async readTerminal(
    terminalId,
    { afterSeq = 0, maxBytes = 131072, waitMs = 0, signal } = {},
  ) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) throw new RemoteError("TERMINAL_NOT_FOUND", "Remote terminal was not found");
    const cursor = Number.isInteger(Number(afterSeq)) && Number(afterSeq) >= 0
      ? Number(afterSeq)
      : 0;
    const limit = Math.max(1024, Math.min(1024 * 1024, Number(maxBytes) || 131072));
    const readNow = () => {
      if (cursor >= terminal.nextSeq) {
        return {
          ...this._terminalView(terminal),
          chunks: [],
          nextSeq: cursor,
          dropped: false,
          droppedThrough: terminal.droppedThrough,
          hasMore: false,
        };
      }
      const selected = [];
      let selectedBytes = 0;
      let nextSeq = cursor;
      let hasMore = false;
      for (let index = terminal.chunkHead; index < terminal.chunks.length; index += 1) {
        const item = terminal.chunks[index];
        if (item.seq <= cursor) continue;
        if (selectedBytes >= limit || selectedBytes + item.data.length > limit && selected.length) {
          hasMore = true;
          break;
        }
        selected.push({
          seq: item.seq,
          epoch: item.epoch || 0,
          data: item.data.toString("base64"),
        });
        selectedBytes += item.data.length;
        nextSeq = item.seq;
      }
      return {
        ...this._terminalView(terminal),
        chunks: selected,
        nextSeq,
        dropped: cursor < terminal.droppedThrough,
        droppedThrough: terminal.droppedThrough,
        hasMore,
      };
    };
    const boundedWait = Math.max(0, Math.min(30_000, Math.floor(Number(waitMs) || 0)));
    if (signal?.aborted) {
      throw new RemoteError("CANCELLED", "Terminal read was cancelled");
    }
    const first = readNow();
    if (first.chunks.length || boundedWait === 0 || terminal.state !== "connected") return first;
    await this._waitForTerminalActivity(terminal, boundedWait, signal);
    if (this.terminals.get(terminalId) !== terminal) {
      throw new RemoteError("TERMINAL_NOT_FOUND", "Remote terminal was not found");
    }
    return readNow();
  }

  async listTerminals(targetId) {
    const binding = await this._binding(targetId);
    const terminals = [...this.terminals.values()]
      .filter((terminal) => terminal.workspaceId === binding.workspaceId)
      .map((terminal) => ({
        ...this._terminalView(terminal),
        bufferedBytes: Number(terminal.bufferedBytes || 0),
      }));
    return {
      connectionId: binding.connectionId,
      workspaceId: binding.workspaceId,
      terminals,
      count: terminals.length,
    };
  }

  async writeTerminal(terminalId, data, { encoding = "base64" } = {}) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) throw new RemoteError("TERMINAL_NOT_FOUND", "Remote terminal was not found");
    const connectionState = this._state(terminal.connectionId).state;
    if (
      connectionState !== "connected" ||
      terminal.state !== "connected" ||
      !terminal.stream ||
      !terminal.session ||
      this.sessions.get(terminal.connectionId) !== terminal.session
    ) {
      throw new RemoteError(
        "TERMINAL_DISCONNECTED",
        "Remote terminal is not connected; input was not queued or replayed",
        { terminalId, state: terminal.state, connectionState },
      );
    }
    let bytes;
    if (encoding !== "base64") {
      throw new RemoteError("INVALID_ARGUMENT", "Terminal input encoding must be base64");
    }
    if (typeof data !== "string" || !/^[A-Za-z0-9+/]*={0,2}$/u.test(data) || data.length % 4 !== 0) {
      throw new RemoteError("INVALID_ARGUMENT", "Terminal input is not valid base64");
    }
    bytes = Buffer.from(data, "base64");
    if (bytes.length > 65536) {
      throw new RemoteError("INVALID_ARGUMENT", "Terminal input chunk exceeds 64 KiB");
    }
    if (this.sessions.get(terminal.connectionId) !== terminal.session) {
      terminal.stream = null;
      terminal.state = "reconnecting";
      throw new RemoteError("TERMINAL_DISCONNECTED", "Remote terminal connection changed");
    }
    terminal.stream.write(bytes);
    return {
      terminalId,
      bytesWritten: bytes.length,
      state: terminal.state,
    };
  }

  async resizeTerminal(terminalId, { cols, rows } = {}) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) throw new RemoteError("TERMINAL_NOT_FOUND", "Remote terminal was not found");
    const width = Number(cols);
    const height = Number(rows);
    if (!Number.isInteger(width) || width < 2 || width > 500 || !Number.isInteger(height) || height < 1 || height > 300) {
      throw new RemoteError("INVALID_ARGUMENT", "Terminal size is outside the supported range");
    }
    if (terminal.state === "connected" && terminal.stream) {
      if (terminal.stream.supportsWindowChange === null && terminal.stream.ptyResizeProbe) {
        await terminal.stream.ptyResizeProbe;
      }
      if (terminal.stream.supportsWindowChange === false) {
        throw new RemoteError(
          "OPENSSH_CAPABILITY_UNSUPPORTED",
          "Live PTY window resizing is unavailable because the remote shell did not report a valid POSIX PTY; initial terminal size was applied when the PTY opened",
          {
            backend: terminal.session?.backend || "openssh",
            capability: "ptyResize",
          },
        );
      }
      try {
        const resized = await terminal.stream.setWindow(height, width, 0, 0);
        if (resized === false) {
          throw new RemoteError(
            "OPENSSH_CAPABILITY_UNSUPPORTED",
            "Live PTY window resizing is unavailable for this remote terminal",
            {
              backend: terminal.session?.backend || "openssh",
              capability: "ptyResize",
            },
          );
        }
      } catch (error) {
        if (error instanceof RemoteError) throw error;
        throw new RemoteError("TERMINAL_RESIZE_FAILED", "Could not resize the remote terminal", {
          cause: String(error?.message || error).slice(0, 500),
          backend: terminal.session?.backend || null,
          stage: "pty-resize",
        });
      }
    }
    terminal.cols = width;
    terminal.rows = height;
    this._notifyTerminal(terminal);
    return this._terminalView(terminal);
  }

  async closeTerminal(terminalId) {
    const terminal = this.terminals.get(terminalId);
    if (!terminal) {
      return { terminalId, closed: false };
    }
    this._notifyTerminal(terminal);
    this.terminals.delete(terminalId);
    const stream = terminal.stream;
    terminal.stream = null;
    terminal.session = null;
    terminal.state = "closed";
    if (stream) {
      try {
        stream.close();
      } catch {
        // The channel may already be gone.
      }
    }
    return { terminalId, closed: true };
  }

  checkChanges(connectionId, options = {}, { signal } = {}) {
    const directories = Array.isArray(options.directories) ? options.directories : ["."];
    const files = Array.isArray(options.files) ? options.files : [];
    const signature = JSON.stringify({
      directories: [...new Set(directories)].sort(),
      files: [...new Set(files)].sort(),
    });
    return this.refreshScheduler.schedule(
      connectionId,
      signature,
      (jobSignal) => this._checkChanges(connectionId, options, { signal: jobSignal || signal }),
      { signal },
    );
  }

  async _checkChanges(
    connectionId,
    { directories = ["."], files = [] } = {},
    { signal } = {},
  ) {
    if (!Array.isArray(directories) || directories.length > 64) {
      throw new RemoteError("INVALID_ARGUMENT", "directories must contain at most 64 paths");
    }
    if (!Array.isArray(files) || files.length > 128) {
      throw new RemoteError("INVALID_ARGUMENT", "files must contain at most 128 paths");
    }
    const cleanPaths = (values) => [...new Set(values.map((value) => {
      if (typeof value !== "string" || !value || value.length > 4096 || value.includes("\0")) {
        throw new RemoteError("INVALID_ARGUMENT", "Change-check paths must be non-empty strings without NUL bytes");
      }
      return value;
    }))];
    const directoryPaths = cleanPaths(directories);
    const filePaths = cleanPaths(files);
    const checkedAtMs = this.now();
    const metrics = {
      sftpRequests: 0,
      hashFiles: 0,
      hashBytes: 0,
      metadataOnlyFiles: 0,
      cachedHashFiles: 0,
      hashSkippedFiles: 0,
      changedFiles: 0,
      changedDirectories: 0,
    };

    return this._withWorkspace(connectionId, async (session) => {
      throwIfAborted(signal);
      const tracker = this.changeTracker;
      const cache = tracker.cacheFor(session.transport || session);
      let changed = false;
      const countedApi = new Proxy(session.api, {
        get(target, property) {
          const value = Reflect.get(target, property, target);
          if (typeof value !== "function") return value;
          return (...args) => {
            metrics.sftpRequests += 1;
            return value.apply(target, args);
          };
        },
      });
      const hashCache = new Map();
      const hashState = {
        remainingBytes: this.changeContentBytes,
        exhausted: false,
      };
      const executeHashes = async (plans) => {
        const jobs = [];
        const queued = new Set();
        for (const plan of plans) {
          if (!plan.needsHash) continue;
          if (hashCache.has(plan.absolutePath)) {
            metrics.cachedHashFiles += 1;
            continue;
          }
          if (queued.has(plan.absolutePath)) continue;
          queued.add(plan.absolutePath);
          jobs.push({
            key: plan.absolutePath,
            size: Number(plan.size) || 0,
          });
        }
        if (!jobs.length) return;
        const { results, stats } = await runChangeHashJobs(jobs, hashState, {
          maxFileBytes: MAX_FILE_BYTES,
          concurrency: CHANGE_HASH_CONCURRENCY,
          signal,
          hashFile: ({ absolutePath, maxBytes, signal: hashSignal }) => hashRemoteFileChunks({
            api: countedApi,
            absolutePath,
            maxBytes,
            signal: hashSignal,
            buffer: Buffer.allocUnsafe(CHANGE_HASH_CHUNK_BYTES),
          }),
        });
        metrics.hashFiles += stats.hashFiles;
        metrics.hashBytes += stats.hashBytes;
        metrics.hashSkippedFiles += stats.hashSkippedFiles;
        for (const [absolutePath, result] of results) {
          hashCache.set(absolutePath, result);
        }
      };

      const fileObservations = new Map();
      const fileResults = [];
      const explicitPlans = [];
      for (const filePath of filePaths) {
        throwIfAborted(signal);
        let target = null;
        try {
          target = await resolveSafePath(countedApi, session.rootReal, filePath, {
            followFinal: true,
            mustExist: false,
          });
          const stats = await countedApi.stat(target.opPath);
          const type = entryTypeFromMode(stats.mode);
          const size = Number(stats.size || 0);
          const metadata = {
            exists: true,
            type,
            size,
            mtimeMs: Number(stats.mtime || 0) * 1000,
            permissions: typeof stats.mode === "number" ? stats.mode & 0o777 : null,
          };
          const decision = tracker.decide(cache, target.opPath, metadata, {
            requireBaseline: type === "file",
          });
          explicitPlans.push({
            filePath,
            target,
            type,
            size,
            metadata,
            decision,
            absolutePath: target.opPath,
            needsHash: type === "file" && decision.needsHash,
          });
        } catch (error) {
          if (isConnectionFailure(error)) throw error;
          const mapped = mapSftpError(error, filePath);
          if (mapped.code === "NOT_FOUND") {
            const missing = tracker.observeMissing(cache, target?.opPath || filePath);
            if (missing.changed) {
              changed = true;
              metrics.changedFiles += 1;
            }
            fileResults.push({
              path: target?.rel || filePath,
              exists: false,
              type: null,
              revision: null,
              changed: missing.changed,
            });
            continue;
          }
          throw mapped;
        }
      }
      await executeHashes(explicitPlans);
      for (const plan of explicitPlans) {
        throwIfAborted(signal);
        try {
          const {
            filePath,
            target,
            type,
            size,
            metadata,
            decision,
            absolutePath,
            needsHash,
          } = plan;
          let hashed = null;
          if (needsHash) {
            const outcome = hashCache.get(absolutePath);
            if (outcome?.error) throw outcome.error;
            hashed = outcome;
          }
          const accepted = tracker.accept(cache, decision, hashed, metadata);
          fileObservations.set(absolutePath, accepted);
          if (accepted.changed) {
            changed = true;
            metrics.changedFiles += 1;
          }
          if (!decision.needsHash) metrics.metadataOnlyFiles += 1;
          fileResults.push({
            path: target.rel || filePath,
            exists: true,
            type,
            size,
            mtimeMs: metadata.mtimeMs,
            permissions: metadata.permissions,
            revision: accepted.revision,
            hashSkipped: accepted.hashSkipped,
            hashReason: decision.needsHash ? decision.reason : null,
            metadataChanged: accepted.metadataChanged === true,
            changed: accepted.changed === true,
            bytesRead: accepted.bytesRead || 0,
          });
        } catch (error) {
          if (isConnectionFailure(error)) throw error;
          const mapped = mapSftpError(error, plan.filePath);
          if (mapped.code === "NOT_FOUND") {
            const missing = tracker.observeMissing(cache, plan.absolutePath);
            if (missing.changed) {
              changed = true;
              metrics.changedFiles += 1;
            }
            fileResults.push({
              path: plan.target?.rel || plan.filePath,
              exists: false,
              type: null,
              revision: null,
              changed: missing.changed,
            });
            continue;
          }
          throw mapped;
        }
      }

      const directoryResults = [];
      for (const directoryPath of directoryPaths) {
        throwIfAborted(signal);
        let target = null;
        try {
          target = await resolveSafePath(countedApi, session.rootReal, directoryPath || ".", {
            followFinal: true,
            mustExist: false,
          });
          const stats = await countedApi.stat(target.opPath);
          if (!isDirectoryMode(stats.mode)) {
            throw new RemoteError("NOT_A_DIRECTORY", "Change-check directory path is not a directory", {
              path: target.rel,
            });
          }
          const listing = await countedApi.readdir(target.opPath);
          const entries = [];
          const entryPlans = [];
          for (const item of listing) {
            throwIfAborted(signal);
            if (!item?.filename || item.filename === "." || item.filename === "..") continue;
            if (item.filename.includes("/") || item.filename.includes("\\") || item.filename.includes("\0")) continue;
            const entry = formatEntry(item, target.rel);
            if (entry.type === "file") {
              const absolutePath = posix.join(target.opPath, item.filename);
              let accepted = fileObservations.get(absolutePath);
              let decision = null;
              if (!accepted) {
                const metadata = {
                  exists: true,
                  type: entry.type,
                  size: entry.size,
                  mtimeMs: entry.mtimeMs,
                  permissions: entry.permissions,
                };
                decision = tracker.decide(cache, absolutePath, metadata, {
                  requireBaseline: false,
                });
                entryPlans.push({
                  entry,
                  absolutePath,
                  metadata,
                  decision,
                  size: entry.size,
                  needsHash: decision.needsHash,
                });
              } else {
                entry.revision = accepted.revision;
                entry.hashSkipped = accepted.hashSkipped;
                entry.changed = accepted.changed;
              }
            }
            entries.push(entry);
          }
          await executeHashes(entryPlans);
          for (const plan of entryPlans) {
            let hashed = null;
            if (plan.needsHash) {
              const outcome = hashCache.get(plan.absolutePath);
              if (outcome?.error) {
                if (isConnectionFailure(outcome.error)) throw outcome.error;
                if (outcome.error?.code === "CANCELLED") throw outcome.error;
                hashed = { revision: null, hashSkipped: true, bytesRead: 0 };
              } else {
                hashed = outcome;
              }
            }
            const accepted = tracker.accept(cache, plan.decision, hashed, plan.metadata);
            fileObservations.set(plan.absolutePath, accepted);
            if (accepted.changed) {
              changed = true;
              metrics.changedFiles += 1;
            }
            if (!plan.decision.needsHash) metrics.metadataOnlyFiles += 1;
            plan.entry.revision = accepted.revision;
            plan.entry.hashSkipped = accepted.hashSkipped;
            plan.entry.changed = accepted.changed;
          }
          entries.sort(compareEntries);
          if (tracker.observeDirectory(cache, target.rel || directoryPath || ".", entries)) {
            changed = true;
            metrics.changedDirectories += 1;
          }
          directoryResults.push({
            path: target.rel,
            exists: true,
            entries,
          });
        } catch (error) {
          if (isConnectionFailure(error)) throw error;
          const mapped = mapSftpError(error, directoryPath);
          if (mapped.code === "NOT_FOUND") {
            if (target) {
              const removedFiles = tracker.forgetTree(
                cache,
                target.opPath,
                target.rel || directoryPath || ".",
              );
              const removedDirectory = tracker.forgetDirectory(cache, target.rel || directoryPath || ".");
              if (removedFiles || removedDirectory) {
                changed = true;
                metrics.changedDirectories += 1;
              }
            }
            directoryResults.push({ path: directoryPath, exists: false, entries: [] });
            continue;
          }
          directoryResults.push({
            path: directoryPath,
            exists: true,
            entries: null,
            error: {
              code: mapped.code,
              message: mapped.message,
              details: mapped.details,
            },
          });
        }
      }

      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        checkedAt: new Date(checkedAtMs).toISOString(),
        changed,
        directories: directoryResults,
        files: fileResults,
        hashWindowMs: this.changeHashWindowMs,
        complete: !hashState.exhausted,
        stats: { ...metrics },
        notices: hashState.exhausted
          ? ["hash-budget-exhausted: one or more files only retain metadata detection; open files should be rechecked when budget is available"]
          : [],
      };
    });
  }

  async search(
    connectionId,
    query,
    {
      path: searchPath = ".",
      mode = "both",
      caseSensitive = false,
      patternSyntax = "literal",
      glob = null,
      contextLines = 0,
      includeHidden = false,
      maxResults = 50,
      maxDepth = 8,
      maxFileBytes = DEFAULT_SEARCH_FILE_BYTES,
      maxEntries = DEFAULT_SEARCH_ENTRIES,
      maxContentBytes = DEFAULT_SEARCH_CONTENT_BYTES,
      contentConcurrency = this.maxSearchConcurrency,
      offset = 0,
      ignorePatterns = [],
      useDefaultIgnores = true,
      useShellTools = true,
      maxDurationMs = 15000,
      onProgress = null,
      signal,
    } = {},
  ) {
    if (typeof query !== "string" || !query.trim() || query.length > 200) {
      throw new RemoteError("INVALID_ARGUMENT", "Search query must be 1 to 200 characters");
    }
    if (!["names", "content", "both"].includes(mode)) {
      throw new RemoteError("INVALID_ARGUMENT", "Search mode must be names, content, or both");
    }
    if (!Number.isInteger(maxResults) || maxResults < 1 || maxResults > 200) {
      throw new RemoteError("INVALID_ARGUMENT", "maxResults must be between 1 and 200");
    }
    if (!Number.isInteger(maxDepth) || maxDepth < 1 || maxDepth > 20) {
      throw new RemoteError("INVALID_ARGUMENT", "maxDepth must be between 1 and 20");
    }
    if (!Number.isInteger(maxFileBytes) || maxFileBytes < 1 || maxFileBytes > MAX_SEARCH_FILE_BYTES) {
      throw new RemoteError("INVALID_ARGUMENT", `maxFileBytes must be between 1 and ${MAX_SEARCH_FILE_BYTES}`);
    }
    if (!Number.isInteger(maxEntries) || maxEntries < 1 || maxEntries > MAX_SEARCH_ENTRIES) {
      throw new RemoteError("INVALID_ARGUMENT", `maxEntries must be between 1 and ${MAX_SEARCH_ENTRIES}`);
    }
    if (!Number.isInteger(maxContentBytes) || maxContentBytes < 1 || maxContentBytes > MAX_SEARCH_CONTENT_BYTES) {
      throw new RemoteError("INVALID_ARGUMENT", `maxContentBytes must be between 1 and ${MAX_SEARCH_CONTENT_BYTES}`);
    }
    if (!Number.isInteger(contentConcurrency) || contentConcurrency < 1 || contentConcurrency > HARD_MAX_SEARCH_CONCURRENCY) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        `contentConcurrency must be between 1 and ${HARD_MAX_SEARCH_CONCURRENCY}`,
      );
    }
    const effectiveContentConcurrency = Math.min(
      this.maxSearchConcurrency,
      contentConcurrency,
    );
    if (!Number.isInteger(offset) || offset < 0 || offset > 10000) {
      throw new RemoteError("INVALID_ARGUMENT", "Search offset must be between 0 and 10000");
    }
    if (
      !Array.isArray(ignorePatterns) ||
      ignorePatterns.length > MAX_SEARCH_IGNORE_PATTERNS ||
      ignorePatterns.some((pattern) =>
        typeof pattern !== "string" ||
        !pattern.trim() ||
        pattern.length > 240 ||
        pattern.includes("\0"))
    ) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        `ignorePatterns must contain at most ${MAX_SEARCH_IGNORE_PATTERNS} non-empty patterns without NUL bytes`,
      );
    }
    if (!Number.isInteger(maxDurationMs) || maxDurationMs < 1000 || maxDurationMs > 120000) {
      throw new RemoteError("INVALID_ARGUMENT", "maxDurationMs must be between 1000 and 120000");
    }
    if (!["literal", "regex"].includes(patternSyntax)) {
      throw new RemoteError("INVALID_ARGUMENT", "patternSyntax must be literal or regex");
    }
    if (!Number.isInteger(contextLines) || contextLines < 0 || contextLines > 10) {
      throw new RemoteError("INVALID_ARGUMENT", "contextLines must be between 0 and 10");
    }
    if (
      glob !== null
      && (
        typeof glob !== "string"
        || !glob
        || glob.length > 240
        || glob.includes("\0")
      )
    ) {
      throw new RemoteError(
        "INVALID_ARGUMENT",
        "Search glob must be a non-empty string of at most 240 characters without NUL bytes",
      );
    }
    const contentMatcher = compileSearchMatcher({
      query,
      useRegex: patternSyntax === "regex",
      caseSensitive,
    });
    const globMatcher = glob === null ? null : compileNameGlob(glob);
    const matchers = [
      ...(useDefaultIgnores === false ? [] : DEFAULT_SEARCH_IGNORE_PATTERNS),
      ...ignorePatterns,
    ].map(compileSearchIgnore);

    return this._withWorkspace(connectionId, async (session) => {
      throwIfAborted(signal);
      const start = await resolveSafePath(session.api, session.rootReal, searchPath || ".", {
        followFinal: true,
        mustExist: true,
      });
      const startingStats = await session.api.stat(start.opPath);
      if (!isDirectoryMode(startingStats.mode)) {
        throw new RemoteError("NOT_A_DIRECTORY", "Search path must be a directory", {
          path: start.rel,
        });
      }
      if (session.rootReal === "/" && start.rel === ".") {
        throw new RemoteError(
          "SEARCH_SCOPE_TOO_BROAD",
          "Refusing to recursively search an entire filesystem root; select a project directory first",
          { path: start.rel, root: session.rootReal },
        );
      }
      if (isProtectedSearchPath(start.opPath)) {
        throw new RemoteError(
          "SEARCH_PATH_PROTECTED",
          "This operating-system directory is protected from recursive content search",
          { path: start.rel },
        );
      }

      if (useShellTools && mode === "content" && contextLines === 0 && offset === 0) {
        const platformInfo = await this._detectSessionPlatform(session);
        if (platformInfo.platform === "posix") {
          const startedAtMs = this.now();
          const args = buildRipgrepArgs({
            query,
            patternSyntax,
            caseSensitive,
            glob,
            includeHidden,
            ignorePatterns,
            useDefaultIgnores,
            maxFileBytes,
            maxResults,
          });
          try {
            const result = await this.exec(connectionId, "rg", {
              mode: "argv",
              args,
              cwd: start.rel,
              timeoutMs: maxDurationMs,
              maxOutputBytes: Math.min(2 * 1024 * 1024, maxContentBytes),
              signal,
            });
            if (result.cancelled) {
              throw new RemoteError("CANCELLED", "Remote search was cancelled");
            }
            if (result.connectionLost) {
              throw new RemoteError("SSH_CONNECTION_LOST", result.failureReason || "SSH connection was lost");
            }
            const stdout = String(result.stdout || "");
            const stderr = String(result.stderr || "");
            const parsed = parseRipgrepJsonLines(stdout, start.rel, {
              allowPartial: result.timedOut === true || result.outputTruncated === true,
            });
            if (parsed.valid && (result.exitCode === 0 || result.timedOut)) {
              return shellSearchResult({
                connectionId: session.connectionId,
                workspaceId: session.workspaceId,
                query,
                patternSyntax,
                glob,
                path: start.rel,
                matches: parsed.matches,
                maxResults,
                durationMs: Math.max(0, this.now() - startedAtMs),
                partial: result.timedOut === true || result.outputTruncated === true,
                truncatedReasons: result.timedOut
                  ? ["time-budget"]
                  : result.outputTruncated
                    ? ["shell-output-limit"]
                    : [],
                stderr,
              });
            }
            if (result.exitCode === 1 && !stdout.trim() && !stderr.trim()) {
              return shellSearchResult({
                connectionId: session.connectionId,
                workspaceId: session.workspaceId,
                query,
                patternSyntax,
                glob,
                path: start.rel,
                matches: [],
                maxResults,
                durationMs: Math.max(0, this.now() - startedAtMs),
              });
            }
          } catch (error) {
            if (
              error?.code === "CANCELLED" ||
              error?.code === "SSH_CONNECTION_LOST" ||
              signal?.aborted
            ) {
              throw error;
            }
            // Fall back to bounded SFTP search when rg is unavailable or does not
            // understand a JS-compatible regular expression.
          }
        }
      }

      const matches = [];
      const scanned = {
        directories: 0,
        files: 0,
        contentBytes: 0,
        entries: 0,
        ignored: 0,
        unreadableFiles: 0,
        unreadableDirectories: 0,
      };
      const limits = new Set();
      const startedAtMs = this.now();
      const deadlineAtMs = startedAtMs + maxDurationMs;
      const timeBudgetExhausted = () => this.now() >= deadlineAtMs;
      let seenMatches = 0;
      let pendingYield = 0;
      let reservedContentBytes = 0;
      const budgetWaiters = new Set();
      const notifyBudgetWaiters = () => {
        for (const wake of [...budgetWaiters]) wake();
      };
      const waitForContentBudget = () => new Promise((resolve, reject) => {
        const wake = () => {
          budgetWaiters.delete(wake);
          signal?.removeEventListener?.("abort", onAbort);
          resolve();
        };
        const onAbort = () => {
          budgetWaiters.delete(wake);
          signal?.removeEventListener?.("abort", onAbort);
          reject(new RemoteError("CANCELLED", "Remote search was cancelled"));
        };
        budgetWaiters.add(wake);
        signal?.addEventListener?.("abort", onAbort, { once: true });
        if (signal?.aborted) onAbort();
      });
      const acquireContentBudget = async (maximumBytes) => {
        for (;;) {
          throwIfAborted(signal);
          if (timeBudgetExhausted()) {
            limits.add("time-budget");
            return 0;
          }
          const available = maxContentBytes - scanned.contentBytes - reservedContentBytes;
          if (available > 0) {
            const reserved = Math.min(maximumBytes, available);
            reservedContentBytes += reserved;
            return reserved;
          }
          if (scanned.contentBytes >= maxContentBytes) {
            limits.add("content-budget");
            return 0;
          }
          await waitForContentBudget();
        }
      };
      let queue = [{ abs: start.opPath, rel: start.rel, depth: 0 }];
      let queueHead = 0;
      const progress = (phase = "searching") => {
        if (typeof onProgress !== "function") return;
        try {
          onProgress({
            phase,
            matches: seenMatches,
            returned: matches.length,
            partialMatches: matches.map((match) => ({ ...match })),
            offset,
            scanned: { ...scanned },
            truncatedReasons: [...limits],
            durationMs: Math.max(0, this.now() - startedAtMs),
          });
        } catch {
          // A progress observer must not be able to break the search operation.
        }
      };
      const addMatch = (match) => {
        if (seenMatches >= offset && matches.length < maxResults) matches.push(match);
        seenMatches += 1;
      };

      while (
        queueHead < queue.length &&
        matches.length < maxResults &&
        scanned.entries < maxEntries &&
        !limits.has("time-budget")
      ) {
        throwIfAborted(signal);
        if (timeBudgetExhausted()) {
          limits.add("time-budget");
          break;
        }
        if (pendingYield >= 64) {
          pendingYield = 0;
          await new Promise((resolve) => setImmediate(resolve));
          throwIfAborted(signal);
        }
        const directory = queue[queueHead];
        queueHead += 1;
        queue[queueHead - 1] = null;
        if (queueHead > 2048 && queueHead * 2 >= queue.length) {
          queue = queue.slice(queueHead);
          queueHead = 0;
        }
        scanned.directories += 1;
        let listing;
        try {
          listing = await session.api.readdir(directory.abs);
        } catch (error) {
          if (signal?.aborted) throw new RemoteError("CANCELLED", "Remote search was cancelled");
          const mapped = error instanceof RemoteError ? error : mapSftpError(error, directory.abs);
          if (mapped.code !== "NOT_FOUND") {
            scanned.unreadableDirectories += 1;
            limits.add("directory-unreadable");
          }
          continue;
        }
        listing.sort((left, right) => left.filename.localeCompare(right.filename));

        const contentTasks = [];
        for (const item of listing) {
          if (matches.length >= maxResults) {
            limits.add("result-limit");
            break;
          }
          if (scanned.entries >= maxEntries) {
            limits.add("entry-budget");
            break;
          }
          if (timeBudgetExhausted()) {
            limits.add("time-budget");
            break;
          }
          pendingYield += 1;
          const name = item.filename;
          if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0")) continue;
          if (!includeHidden && name.startsWith(".")) continue;
          const type = entryTypeFromMode(item.attrs?.mode, item.longname);
          if (type === "symlink") continue;
          scanned.entries += 1;
          const childRel = directory.rel === "." ? name : posix.join(directory.rel, name);
          const childAbs = posix.join(directory.abs, name);
          if (!isWithinRoot(session.rootReal, childAbs)) continue;
          if (type === "directory" && isProtectedSearchPath(childAbs)) {
            scanned.ignored += 1;
            continue;
          }
          if (matchers.some((matcher) => matcher(childRel, name))) {
            scanned.ignored += 1;
            continue;
          }

          if (type === "directory") {
            if (directory.depth < maxDepth - 1) {
              queue.push({ abs: childAbs, rel: childRel, depth: directory.depth + 1 });
            } else {
              limits.add("depth-limit");
            }
            continue;
          }
          if (type !== "file") continue;
          if (globMatcher && !globMatcher(name)) continue;
          scanned.files += 1;

          if (mode !== "content") {
            if (contentMatcher.test(name)) {
              addMatch({ path: childRel, type: "name", name, entryType: type });
              if (matches.length >= maxResults) {
                limits.add("result-limit");
                break;
              }
            }
          }

          const size = Number(item.attrs?.size || 0);
          if (mode !== "names") {
            if (size > maxFileBytes) {
              limits.add("file-size-limit");
              continue;
            }
            contentTasks.push({ childAbs, childRel });
          }
          if (pendingYield % 16 === 0) progress();
        }
        if (contentTasks.length) {
          const outcomes = await runBounded(
            contentTasks,
            { concurrency: effectiveContentConcurrency, signal },
            async (task) => {
              throwIfAborted(signal);
              if (matches.length >= maxResults) {
                limits.add("result-limit");
                return null;
              }
              if (limits.has("time-budget") || timeBudgetExhausted()) {
                limits.add("time-budget");
                return null;
              }
              const readLimit = await acquireContentBudget(maxFileBytes);
              if (!readLimit) return null;
              try {
                throwIfAborted(signal);
                const result = await searchFileContent({
                  api: session.api,
                  absolutePath: task.childAbs,
                  maxBytes: readLimit,
                  matcher: contentMatcher,
                  contextLines,
                  maxEntries: maxResults,
                  signal,
                  deadlineAtMs,
                  now: () => this.now(),
                });
                scanned.contentBytes += result.bytesRead;
                if (result.timeBudgetReached) limits.add("time-budget");
                if (result.limitReached) {
                  limits.add(readLimit < maxFileBytes
                    ? "content-budget"
                    : "file-size-limit");
                }
                if (result.lineTruncated) limits.add("regex-line-length-limit");
                if (result.resultLimitReached) limits.add("result-limit");
                return { task, result };
              } catch (error) {
                if (signal?.aborted || error?.code === "CANCELLED") {
                  throw new RemoteError("CANCELLED", "Remote search was cancelled");
                }
                const mapped = error instanceof RemoteError ? error : mapSftpError(error, task.childAbs);
                if (mapped.code !== "NOT_FOUND") {
                  scanned.unreadableFiles += 1;
                  limits.add("read-error");
                }
                return null;
              } finally {
                reservedContentBytes = Math.max(0, reservedContentBytes - readLimit);
                notifyBudgetWaiters();
              }
            },
          );
          for (const outcome of outcomes) {
            if (!outcome?.result?.matches?.length) continue;
            for (const match of outcome.result.matches) {
              if (matches.length >= maxResults) {
                limits.add("result-limit");
                break;
              }
              addMatch({
                path: outcome.task.childRel,
                type: "content",
                line: match.line,
                snippet: match.snippet,
                context: match.context === true,
              });
              if (matches.length >= maxResults) limits.add("result-limit");
            }
          }
          progress();
        }
      }
      const pendingDirectories = queue.length - queueHead;
      if (pendingDirectories > 0) limits.add("pending-queue");
      if (matches.length >= maxResults) limits.add("result-limit");
      if (scanned.entries >= maxEntries) limits.add("entry-budget");
      progress("complete");
      const budgetReasons = [...limits].filter((reason) =>
        !["result-limit", "pending-queue"].includes(reason));
      const truncated = limits.size > 0 || pendingDirectories > 0 || seenMatches > offset + matches.length;
      return {
        connectionId: session.connectionId,
        workspaceId: session.workspaceId,
        query,
        patternSyntax,
        glob,
        contextLines,
        path: start.rel,
        matches: matches.slice(0, maxResults),
        count: Math.min(matches.length, maxResults),
        truncated,
        partial: budgetReasons.length > 0 || pendingDirectories > 0,
        hasMore: truncated,
        matchedCount: seenMatches,
        offset,
        truncatedReasons: [...limits],
        durationMs: Math.max(0, this.now() - startedAtMs),
        scanned,
        contentConcurrency: effectiveContentConcurrency,
      };
    });
  }
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new RemoteError("CANCELLED", "Operation was cancelled");
  }
}

function formatEntry(item, parentRelative) {
  const name = item.filename;
  const type = entryTypeFromMode(item.attrs?.mode, item.longname);
  return {
    name,
    path: parentRelative === "." ? name : posix.join(parentRelative, name),
    type,
    isDirectory: type === "directory",
    size: Number(item.attrs?.size || 0),
    mtimeMs: Number(item.attrs?.mtime || 0) * 1000,
    permissions: typeof item.attrs?.mode === "number" ? item.attrs.mode & 0o777 : null,
  };
}

function compareEntries(left, right) {
  if (left.type === "directory" && right.type !== "directory") return -1;
  if (left.type !== "directory" && right.type === "directory") return 1;
  return left.name.localeCompare(right.name, undefined, { numeric: true, sensitivity: "base" });
}

function compileSearchIgnore(pattern) {
  const normalized = String(pattern).trim().replaceAll("\\", "/").replace(/^\.\//u, "");
  const pathPattern = normalized.includes("/");
  let expression = "";
  for (let index = 0; index < normalized.length; index += 1) {
    const character = normalized[index];
    if (character === "*") {
      if (normalized[index + 1] === "*") {
        expression += ".*";
        index += 1;
      } else {
        expression += "[^/]*";
      }
    } else if (character === "?") {
      expression += "[^/]";
    } else if ("\\.^$+{}()|[]".includes(character)) {
      expression += `\\${character}`;
    } else {
      expression += character;
    }
  }
  const matcher = new RegExp(`^${expression}$`, "iu");
  return (relativePath, name) => matcher.test(pathPattern ? relativePath : name);
}

async function lstatMaybeApi(api, remotePath) {
  try {
    return await api.lstat(remotePath);
  } catch (error) {
    const mapped = mapSftpError(error, remotePath);
    if (mapped.code === "NOT_FOUND") return null;
    throw mapped;
  }
}

async function removeTree(api, rootReal, absolutePath, signal) {
  throwIfAborted(signal);
  const list = await api.readdir(absolutePath);
  let removed = 0;
  for (const item of list) {
    if (!item?.filename || item.filename === "." || item.filename === "..") continue;
    if (item.filename.includes("/") || item.filename.includes("\0")) continue;
    const child = posix.join(absolutePath, item.filename);
    if (!isWithinRoot(rootReal, child)) continue;
    const type = entryTypeFromMode(item.attrs?.mode, item.longname);
    if (type === "directory") {
      removed += await removeTree(api, rootReal, child, signal);
    } else {
      await api.unlink(child);
      removed += 1;
    }
  }
  await api.rmdir(absolutePath);
  return removed + 1;
}
