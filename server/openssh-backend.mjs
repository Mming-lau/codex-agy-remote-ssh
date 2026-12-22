import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomBytes } from "node:crypto";
import { RemoteError } from "./errors.mjs";
import { posixShellQuote } from "./exec-utils.mjs";

const require = createRequire(import.meta.url);
const { SFTP } = require("../vendor/node_modules/ssh2/lib/protocol/SFTP.js");
const MAX_STDERR_BYTES = 32 * 1024;
const INTERACTIVE_SETUP_TIMEOUT_MS = 13 * 60 * 1000;
const DEFAULT_SETUP_TIMEOUT_MS = 20 * 1000;
const PTY_RESIZE_ACK_TIMEOUT_MS = 15 * 1000;
const POSIX_PTY_PATH = /^\/dev\/(?:pts\/\d+|ttys?\d+[a-z]?|ttyp[a-z0-9]+|pty[a-z0-9]+|tty\d+)$/u;
const ASKPASS_HELPER_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "ssh-askpass-helper.mjs",
);
const ASKPASS_HELPER_URL = pathToFileURL(ASKPASS_HELPER_PATH).href;

class ByteTail {
  constructor(limit = MAX_STDERR_BYTES) {
    this.limit = limit;
    this.chunks = [];
    this.chunkHead = 0;
    this.size = 0;
  }

  add(chunk) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    this.chunks.push(bytes);
    this.size += bytes.length;
    while (this.size > this.limit && this.chunkHead < this.chunks.length) {
      const first = this.chunks[this.chunkHead];
      if (this.size - first.length <= this.limit) {
        const excess = this.size - this.limit;
        this.chunks[this.chunkHead] = first.subarray(excess);
        this.size -= excess;
        break;
      }
      this.chunks[this.chunkHead] = null;
      this.chunkHead += 1;
      this.size -= first.length;
    }
    if (this.chunkHead > 2048 && this.chunkHead * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.chunkHead);
      this.chunkHead = 0;
    }
  }

  toString() {
    return Buffer.concat(this.chunks.slice(this.chunkHead)).toString("utf8");
  }
}

function safeErrorText(value) {
  return String(value || "")
    .replace(/password\s*[:=]\s*\S+/giu, "password=[redacted]")
    .replace(/(?:passphrase)\s*[:=]\s*\S+/giu, "passphrase=[redacted]")
    .slice(-4000);
}

function failureDetails(target, stage, cause, extra = {}) {
  return {
    backend: "openssh",
    stage,
    proxyConfigured: Boolean(target?.proxyCommand || target?.proxyJump?.length),
    proxyJumpHops: Array.isArray(target?.proxyJump) ? target.proxyJump.length : 0,
    targetAlias: target?.alias || null,
    cause,
    ...extra,
  };
}

function classifyOpenSshFailure(cause, target = null) {
  if (/host key verification failed|remote host identification has changed|revoked/iu.test(cause)) {
    return {
      code: "HOST_KEY_VERIFICATION_FAILED",
      message: "OpenSSH rejected the host key; known_hosts is missing the key, revoked, or mismatched",
    };
  }
  if (
    (target?.proxyCommand || target?.proxyJump?.length) &&
    /proxy|kex_exchange_identification|connection (?:closed|reset|refused|timed out)|banner exchange|could not request subsystem|stdio forwarding failed/iu.test(cause)
  ) {
    return {
      code: "SSH_PROXY_FAILED",
      message: "OpenSSH failed while establishing the configured proxy/ProxyJump connection chain",
    };
  }
  if (/permission denied|authentication failed|no supported authentication methods/iu.test(cause)) {
    return {
      code: "SSH_AUTH_FAILED",
      message: "OpenSSH authentication failed; check the configured authentication method",
    };
  }
  return {
    code: "OPENSSH_CONNECTION_FAILED",
    message: "OpenSSH transport connection failed",
  };
}

function isMuxUnsupported(cause) {
  return /getsockname failed:\s*not a socket|muxserver_listen|multiplexing.*not supported|controlmaster.*not supported|control socket.*not supported|controlpath.*too long/iu.test(cause);
}

function bounds(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.min(maximum, Math.max(minimum, number));
}

export function isPosixPtyPath(value) {
  return typeof value === "string" && value.length <= 128 && POSIX_PTY_PATH.test(value);
}

export function buildPtyResizeCommand(ttyPath) {
  if (!isPosixPtyPath(ttyPath)) {
    throw new RemoteError("INVALID_PTY_PATH", "The remote shell did not report a valid POSIX PTY path");
  }
  const script = [
    'while IFS=" " read -r request rows cols; do',
    'case "$request:$rows:$cols" in ""|*[!0-9:]*) printf "%s err\\n" "$request"; continue;; esac;',
    'if stty rows "$rows" cols "$cols" < "$1" 2>/dev/null; then printf "%s ok\\n" "$request"; else printf "%s err\\n" "$request"; fi;',
    "done",
  ].join(" ");
  return `sh -c ${posixShellQuote(script)} -- ${posixShellQuote(ttyPath)}`;
}

class ChildChannel extends EventEmitter {
  constructor(child, { windowChange = null } = {}) {
    super();
    this.child = child;
    this.stderr = new EventEmitter();
    this.writable = Boolean(child.stdin?.writable);
    this.readable = true;
    this.supportsWindowChange = false;
    this._windowChange = typeof windowChange === "function" ? windowChange : null;
    let closeEmitted = false;
    let exitEmitted = false;
    let observedExit = false;
    let stdoutEnded = !child.stdout;
    let stderrEnded = !child.stderr;
    let closeFallback = null;
    const emitExit = (code, signal) => {
      if (exitEmitted) return;
      exitEmitted = true;
      this.emit("exit", Number.isInteger(code) ? code : null, signal || null);
    };
    const destroyPipes = () => {
      for (const stream of [child.stdin, child.stdout, child.stderr]) {
        try {
          stream?.destroy?.();
        } catch {
          // The pipe may already be closed.
        }
      }
    };
    const emitClose = (code, signal) => {
      if (closeEmitted) return;
      if (closeFallback) {
        clearTimeout(closeFallback);
        closeFallback = null;
      }
      closeEmitted = true;
      destroyPipes();
      emitExit(code, signal);
      this.readable = false;
      this.writable = false;
      this.emit("close", Number.isInteger(code) ? code : null, signal || null);
    };
    const finishIfDrained = (code, signal) => {
      if (!observedExit || !stdoutEnded || !stderrEnded) return;
      emitClose(code, signal);
    };
    const scheduleCloseFallback = (code, signal) => {
      if (closeEmitted || closeFallback) return;
      closeFallback = setTimeout(() => {
        closeFallback = null;
        destroyPipes();
        emitClose(code, signal);
      }, 250);
      closeFallback.unref?.();
    };
    this.signal = (name) => {
      try {
        child.stdin?.write("\u0003");
      } catch {
        // Closing the SSH channel also terminates the remote command session.
      }
      if (String(name).toUpperCase() !== "INT") this.close();
    };
    this.close = () => {
      const terminate = (signal) => {
        try {
          child.kill(signal);
        } catch {
          // The local ssh process may already be gone.
        }
      };
      try {
        child.stdin?.end();
      } catch {
        // stdin may already be closed.
      }
      if (child.exitCode === null && child.signalCode === null) {
        terminate();
        const force = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) terminate("SIGKILL");
        }, 150);
        force.unref?.();
      }
    };
    this.setWindow = () => false;
    this.enableWindowChange = (ttyPath) => {
      if (!this._windowChange || !isPosixPtyPath(ttyPath)) return false;
      const handler = this._windowChange(ttyPath);
      if (typeof handler !== "function") return false;
      this.supportsWindowChange = true;
      this.setWindow = (rows, cols) => handler(rows, cols);
      return true;
    };
    child.stdout?.on("data", (chunk) => this.emit("data", chunk));
    child.stdout?.once("end", () => {
      stdoutEnded = true;
      finishIfDrained(child.exitCode, child.signalCode);
    });
    child.stderr?.on("data", (chunk) => {
      this.stderr.emit("data", chunk);
    });
    child.stderr?.once("end", () => {
      stderrEnded = true;
      finishIfDrained(child.exitCode, child.signalCode);
    });
    child.once("exit", (code, signal) => {
      observedExit = true;
      emitExit(code, signal);
      if (stdoutEnded && stderrEnded) emitClose(code, signal);
      else scheduleCloseFallback(code, signal);
    });
    child.once("close", (code, signal) => {
      observedExit = true;
      emitClose(code, signal);
    });
    child.once("error", () => {
      if (!closeFallback) {
        closeFallback = setTimeout(() => {
          closeFallback = null;
          destroyPipes();
          emitClose(child.exitCode, child.signalCode);
        }, 50);
        closeFallback.unref?.();
      }
    });
  }

  write(data) {
    if (!this.child.stdin?.writable) return false;
    return this.child.stdin.write(data);
  }
}

async function createSftpChannel(spawnSftp, signal, target = null) {
  const child = await spawnSftp();
  const tail = new ByteTail();
  const stderr = new EventEmitter();
  child.stderr?.on("data", (chunk) => {
    tail.add(chunk);
    stderr.emit("data", chunk);
  });
  const protocol = {
    _remoteIdentRaw: null,
    channelData(_id, payload) {
      if (!child.stdin?.writable) throw new Error("OpenSSH SFTP channel closed");
      child.stdin.write(payload);
    },
    channelClose() {
      try {
        child.stdin?.end();
      } catch {
        // The channel is already closed.
      }
    },
  };
  const sftp = new SFTP(
    { _protocol: protocol },
    {
      type: "session",
      incoming: { id: 0 },
      outgoing: {
        id: 1,
        state: "open",
        window: 2 * 1024 * 1024,
        packetSize: 32768,
      },
    },
    {},
  );
  sftp.stderr = stderr;
  child.stdout?.on("data", (chunk) => {
    try {
      sftp.push(chunk);
    } catch (error) {
      sftp.emit("error", error);
    }
  });
  child.stdout?.once("end", () => sftp.push(null));
  const onAbort = () => {
    try {
      child.kill();
    } catch {
      // The helper is already gone.
    }
  };
  signal?.addEventListener?.("abort", onAbort, { once: true });
  const handshake = new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sftp.removeListener("ready", onReady);
      sftp.removeListener("error", onError);
      child.removeListener("error", onError);
      child.removeListener("close", onClose);
      if (error) reject(error);
      else resolve();
    };
    const onReady = () => finish();
    const onError = (error) => {
      const cause = safeErrorText(tail.toString());
      const failure = classifyOpenSshFailure(`${error?.message || ""}\n${cause}`, target);
      finish(new RemoteError(failure.code, failure.message, {
        ...failureDetails(target, "sftp-handshake", cause || error?.message),
      }));
    };
    const onClose = (code, closeSignal) => {
      const cause = safeErrorText(tail.toString());
      const failure = classifyOpenSshFailure(cause, target);
      finish(new RemoteError(failure.code, failure.message, {
        ...failureDetails(target, "sftp-handshake", cause || `OpenSSH SFTP process exited (${code ?? closeSignal ?? "unknown"})`, {
          exitCode: Number.isInteger(code) ? code : null,
          signal: closeSignal || null,
        }),
      }));
    };
    const timer = setTimeout(() => {
      const cause = safeErrorText(tail.toString());
      finish(new RemoteError(
        "OPENSSH_TIMEOUT",
        "OpenSSH SFTP subsystem handshake timed out",
        failureDetails(target, "sftp-handshake", cause),
      ));
    }, 15000);
    sftp.once("ready", onReady);
    sftp.once("error", onError);
    child.once("error", onError);
    child.once("close", onClose);
  });
  sftp._init();
  await handshake;
  signal?.removeEventListener?.("abort", onAbort);
  if (signal?.aborted) {
    child.kill();
    throw new RemoteError("CANCELLED", "OpenSSH connection attempt was cancelled");
  }
  sftp.on("error", () => {});
  child.once("close", (code, closeSignal) => {
    if (sftp._version === -1) return;
    const cause = safeErrorText(tail.toString());
    const failure = classifyOpenSshFailure(cause, target);
    sftp.emit(
      "error",
      new RemoteError(failure.code, failure.message, failureDetails(
        target,
        "transport-closed",
        cause || `OpenSSH SFTP process exited (${code ?? closeSignal ?? "unknown"})`,
        { exitCode: Number.isInteger(code) ? code : null, signal: closeSignal || null },
      )),
    );
    sftp.emit("close");
  });
  const originalEnd = sftp.end.bind(sftp);
  sftp.end = () => {
    try {
      originalEnd();
    } catch {
      // The channel may already be closed.
    }
    try {
      child.kill();
    } catch {
      // The helper is already gone.
    }
  };
  return sftp;
}

function fileOptions(target, knownHostsPath, heartbeat) {
  const interval = Math.max(1, Number(heartbeat.intervalMs || 15000) / 1000);
  const countMax = Math.max(1, Number(heartbeat.countMax || 3));
  return [
    ...(target.configFile ? ["-F", target.configFile] : []),
    "-o", "StrictHostKeyChecking=yes",
    "-o", "UpdateHostKeys=no",
    "-o", `UserKnownHostsFile=${knownHostsPath}`,
    "-o", `ServerAliveInterval=${interval}`,
    "-o", `ServerAliveCountMax=${countMax}`,
    "-o", "ConnectTimeout=15",
  ];
}

function masterEnvironment(baseEnv, helper) {
  if (!helper) return { ...baseEnv };
  const inherited = String(baseEnv.NODE_OPTIONS || "").trim();
  const nodeOptions = `${inherited ? `${inherited} ` : ""}--import=${ASKPASS_HELPER_URL}`.trim();
  return {
    ...baseEnv,
    SSH_ASKPASS: process.execPath,
    SSH_ASKPASS_REQUIRE: "force",
    DISPLAY: baseEnv.DISPLAY || "codex-remote-askpass",
    NODE_OPTIONS: nodeOptions,
    REMOTE_SSH_ASKPASS: "1",
    REMOTE_SSH_ASKPASS_ENDPOINT: helper.endpoint,
    REMOTE_SSH_ASKPASS_TOKEN: helper.token,
  };
}

function abortError(target, stage) {
  return new RemoteError("CANCELLED", "OpenSSH connection attempt was cancelled", {
    ...failureDetails(target, stage, "cancelled"),
  });
}

async function checkControlMaster({
  sshBinary,
  controlPath,
  target,
  baseOptions,
  env,
}) {
  const checkEnv = { ...env };
  delete checkEnv.NODE_OPTIONS;
  delete checkEnv.REMOTE_SSH_ASKPASS;
  const child = spawn(sshBinary, [
    ...baseOptions,
    "-o", "BatchMode=yes",
    "-S", controlPath,
    "-O", "check",
    "--",
    target.alias,
  ], {
    env: checkEnv,
    shell: false,
    windowsHide: true,
    stdio: ["ignore", "ignore", "ignore"],
  });
  child.on("error", () => {});
  const exit = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // The check process may already have exited.
      }
      resolve(255);
    }, 1500);
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve(Number.isInteger(code) ? code : 255);
    });
  });
  return exit === 0;
}

async function waitForMaster({
  master,
  sshBinary,
  controlPath,
  target,
  baseOptions,
  env,
  stderrTail,
  interactive,
  helper,
  signal,
  timeoutMs,
}) {
  const deadline = Date.now() + (interactive
    ? INTERACTIVE_SETUP_TIMEOUT_MS
    : Math.max(1000, timeoutMs || DEFAULT_SETUP_TIMEOUT_MS));
  return new Promise((resolve, reject) => {
    let settled = false;
    let pollTimer = null;
    let closed = false;
    const cleanup = () => {
      clearTimeout(pollTimer);
      signal?.removeEventListener?.("abort", onAbort);
    };
    const finish = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve();
    };
    const failure = (cause) => {
      const status = helper?.status?.();
      if (status === "cancelled") return abortError(target, "master-auth");
      if (status === "timeout") {
        return new RemoteError("AUTH_TIMEOUT", "SSH authentication input timed out", {
          ...failureDetails(target, "master-auth", cause),
        });
      }
      const safeCause = safeErrorText(cause);
      const classified = classifyOpenSshFailure(safeCause, target);
      return new RemoteError(classified.code, classified.message, {
        ...failureDetails(target, "master", safeCause),
        muxUnsupported: isMuxUnsupported(safeCause),
      });
    };
    const onAbort = () => {
      try {
        master.kill();
      } catch {
        // The master may already be gone.
      }
      finish(abortError(target, "master"));
    };
    signal?.addEventListener?.("abort", onAbort, { once: true });
    master.once("error", (error) => finish(failure(error?.message || String(error))));
    master.once("close", (code, closeSignal) => {
      closed = true;
      finish(failure(
        stderrTail.toString() ||
        `OpenSSH master exited early (${code ?? closeSignal ?? "unknown"})`,
      ));
    });
    const poll = async () => {
      if (settled || closed) return;
      if (Date.now() >= deadline) {
        try {
          master.kill();
        } catch {
          // The master may already have exited.
        }
        finish(new RemoteError(
          "OPENSSH_TIMEOUT",
          "OpenSSH control master setup timed out",
          failureDetails(target, "master", "timeout"),
        ));
        return;
      }
      const ready = await checkControlMaster({
        sshBinary,
        controlPath,
        target,
        baseOptions,
        env,
      }).catch(() => false);
      if (settled || closed) return;
      if (ready) {
        finish();
        return;
      }
      pollTimer = setTimeout(() => {
        void poll();
      }, 150);
    };
    void poll();
  });
}

export async function openOpenSshBackend({
  connection,
  target,
  trustedFingerprints = [],
  knownHostsFiles = [],
  heartbeat = {},
  env = process.env,
  signal,
  auth = null,
  attemptId = "",
  sshBinary = "ssh",
  setupTimeoutMs = DEFAULT_SETUP_TIMEOUT_MS,
}) {
  if (connection.useSshConfig === false || !target?.alias) {
    throw new RemoteError(
      "OPENSSH_CONFIG_REQUIRED",
      "The OpenSSH transport backend requires a local trusted SSH Host alias",
    );
  }
  if (!/^[A-Za-z0-9_.:@+-]+$/u.test(target.alias) || target.alias.startsWith("-")) {
    throw new RemoteError("INVALID_SSH_ALIAS", "Invalid SSH Host alias for OpenSSH transport");
  }
  let directory;
  if (process.platform !== "win32") {
    try {
      directory = await fs.mkdtemp("/tmp/rs-");
    } catch {
      directory = await fs.mkdtemp(path.join(os.tmpdir(), "rs-"));
    }
  } else {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), "rs-"));
  }
  await fs.chmod(directory, 0o700).catch(() => {});
  const knownHostsPath = path.join(directory, "known_hosts");
  const controlPath = process.platform === "win32"
    ? `\\\\.\\pipe\\remote-ssh-${process.pid}-${randomBytes(6).toString("hex")}`
    : path.join(directory, "m.sock");
  const knownHostsParts = [];
  for (const file of knownHostsFiles) {
    try {
      knownHostsParts.push(await fs.readFile(file, "utf8"));
    } catch {
      // A missing known_hosts file contributes no entries.
    }
  }
  for (const entry of trustedFingerprints) {
    if (!entry?.publicKey || !entry?.keyType) continue;
    knownHostsParts.push(`${entry.hostKey} ${entry.keyType} ${entry.publicKey}\n`);
  }
  await fs.writeFile(knownHostsPath, knownHostsParts.join("\n"), { mode: 0o600 });
  await fs.chmod(knownHostsPath, 0o600).catch(() => {});

  const baseAttemptId = attemptId || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const helpers = [];
  const createHelper = async (suffix = "master") => {
    if (!auth?.createHelper) return null;
    const created = await auth.createHelper({
      hopIndex: 0,
      target,
      attemptId: `${baseAttemptId}:${suffix}`,
    });
    if (created?.token && created?.endpoint) helpers.push(created);
    return created;
  };
  let helper = null;
  if (auth?.createHelper) {
    helper = await createHelper("master");
  }
  const interactive = Boolean(helper?.token && helper?.endpoint);
  const helperEnv = masterEnvironment(env, interactive ? helper : null);
  const baseOptions = fileOptions(target, knownHostsPath, heartbeat);
  const destination = target.alias;
  const children = new Set();
  const stderrTail = new ByteTail();
  const client = new EventEmitter();
  let disposed = false;
  let disposePromise = null;
  let master = null;
  let sharedTransport = false;
  const canTryControlMaster =
    process.platform !== "win32" || env.REMOTE_SSH_FORCE_CONTROLMASTER === "1";
  let masterFailure = canTryControlMaster
    ? null
    : new RemoteError(
        "OPENSSH_MUX_UNAVAILABLE",
        "OpenSSH ControlMaster multiplexing is unavailable on Windows",
        failureDetails(target, "master", "platform has no OpenSSH mux support"),
      );

  const disconnectedError = () => new RemoteError(
    "SSH_CONNECTION_LOST",
    "The OpenSSH transport has already been closed",
    failureDetails(target, "transport", "backend disposed"),
  );
  const spawnRaw = (args, spawnEnv = env, { allowDisposed = false } = {}) => {
    if (disposed && !allowDisposed) throw disconnectedError();
    const child = spawn(sshBinary, args, {
      env: spawnEnv,
      shell: false,
      windowsHide: true,
      stdio: ["pipe", "pipe", "pipe"],
    });
    children.add(child);
    child.once("close", () => children.delete(child));
    child.on("error", () => {});
    return child;
  };

  const waitForChildren = async (stopping, timeoutMs) => {
    if (!stopping.length) return;
    let timer = null;
    try {
      await Promise.race([
        Promise.allSettled(stopping.map((child) => new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null || child.killed && !children.has(child)) {
            resolve();
            return;
          }
          child.once("close", resolve);
        }))),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const dispose = () => {
    if (disposePromise) return disposePromise;
    disposed = true;
    const masterToStop = master;
    let controlExit = null;
    if (masterToStop && process.platform !== "win32" && masterToStop.exitCode === null && masterToStop.signalCode === null) {
      try {
        controlExit = spawnRaw([
          ...baseOptions,
          "-o", "BatchMode=yes",
          "-S", controlPath,
          "-O", "exit",
          "--",
          destination,
        ], env, { allowDisposed: true });
      } catch {
        // Direct termination below remains the fallback if ssh cannot send the mux exit request.
      }
    }
    const stopping = [...children].reverse();
    for (const child of stopping) {
      if (child === masterToStop || child === controlExit) continue;
      try {
        child.kill();
      } catch {
        // The process may already have exited.
      }
    }
    for (const registered of helpers) registered.release?.();
    disposePromise = (async () => {
      await waitForChildren(stopping, 1500);
      for (const child of stopping) {
        if (child.exitCode !== null || child.signalCode !== null) continue;
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may have exited between the check and the forced termination.
        }
      }
      await waitForChildren(stopping, 750);
      for (let attempt = 0; attempt < 4; attempt += 1) {
        try {
          await fs.rm(directory, { recursive: true, force: true });
          return true;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      return false;
    })();
    return disposePromise;
  };

  if (signal?.aborted) {
    void dispose();
    throw abortError(target, "open");
  }

  try {
    if (canTryControlMaster) {
      master = spawnRaw([
        ...baseOptions,
        "-o", `BatchMode=${interactive ? "no" : "yes"}`,
        "-o", "ControlMaster=yes",
        "-o", "ControlPersist=no",
        "-S", controlPath,
        "-N",
        "--",
        destination,
      ], helperEnv);
      master.stderr?.on("data", (chunk) => stderrTail.add(chunk));
      try {
        await waitForMaster({
          master,
          sshBinary,
          controlPath,
          target,
          baseOptions,
          env,
          stderrTail,
          interactive,
          helper,
          signal,
          timeoutMs: setupTimeoutMs,
        });
        sharedTransport = true;
      } catch (error) {
        if (error?.details?.muxUnsupported) {
          masterFailure = error;
          try {
            master.kill();
          } catch {
            // The master already stopped.
          }
          master = null;
          sharedTransport = false;
        } else {
          throw error;
        }
      }
    }

    const sharedOptions = [
      ...baseOptions,
      "-o", "BatchMode=yes",
      "-o", "ControlMaster=no",
      "-o", "ControlPath=none",
      "-S", controlPath,
    ];
    const directOptions = [
      ...baseOptions,
      "-o", `BatchMode=${interactive ? "no" : "yes"}`,
      "-o", "ControlMaster=no",
      "-o", "ControlPath=none",
    ];
    const sessionOptions = sharedTransport ? sharedOptions : directOptions;
    let channelCounter = 0;
    const spawnSession = async (args) => {
      if (disposed) throw disconnectedError();
      if (sharedTransport) return spawnRaw(args, env);
      if (!interactive) return spawnRaw(args, env);
      channelCounter += 1;
      const channelHelper = await createHelper(`channel-${channelCounter}`);
      if (!channelHelper?.token || !channelHelper?.endpoint) {
        throw new RemoteError(
          "SSH_AUTH_UNAVAILABLE",
          "Interactive authentication is unavailable for an independent OpenSSH channel",
          failureDetails(target, "channel-auth", "missing authentication helper"),
        );
      }
      const child = spawnRaw(args, masterEnvironment(env, channelHelper));
      child.remoteAuthHelper = channelHelper;
      return child;
    };
    const createWindowHandler = (channel, ttyPath) => {
      let resizer = null;
      let resizerStarting = null;
      let outputTail = "";
      let requestId = 0;
      let pendingRequest = null;
      let queuedRequest = null;
      let activeRequest = null;
      let sending = false;
      let closed = false;

      const clearPending = (error) => {
        if (pendingRequest) {
          clearTimeout(pendingRequest.timer);
          pendingRequest.reject(error);
          pendingRequest = null;
        }
      };
      const failQueued = (error) => {
        if (queuedRequest) {
          queuedRequest.reject(error);
          queuedRequest = null;
        }
      };
      const failAll = (error) => {
        clearPending(error);
        failQueued(error);
      };
      const parseResizeReplies = (chunk) => {
        outputTail += chunk.toString("utf8");
        if (outputTail.length > 8192) outputTail = outputTail.slice(-8192);
        let newline = outputTail.indexOf("\n");
        while (newline >= 0) {
          const line = outputTail.slice(0, newline).trim();
          outputTail = outputTail.slice(newline + 1);
          const reply = /^(\d+) (ok|err)$/u.exec(line);
          if (reply && pendingRequest && Number(reply[1]) === pendingRequest.id) {
            const request = pendingRequest;
            pendingRequest = null;
            clearTimeout(request.timer);
            if (reply[2] === "ok") request.resolve();
            else request.reject(new RemoteError(
              "TERMINAL_RESIZE_FAILED",
              "The remote stty command rejected the PTY window size",
              failureDetails(target, "pty-resize", `remote stty failed for ${request.rows}x${request.cols}`),
            ));
          }
          newline = outputTail.indexOf("\n");
        }
      };
      const ensureResizer = async () => {
        if (closed) throw new RemoteError("TERMINAL_DISCONNECTED", "The remote terminal is closed");
        if (resizer && resizer.exitCode === null && resizer.signalCode === null) return resizer;
        if (!resizerStarting) {
          resizerStarting = spawnSession([
            ...sessionOptions,
            "-T",
            "--",
            destination,
            buildPtyResizeCommand(ttyPath),
          ]).then((child) => {
            if (closed) {
              try {
                child.kill();
              } catch {
                // The child may already have exited.
              }
              throw new RemoteError("TERMINAL_DISCONNECTED", "The remote terminal is closed");
            }
            resizer = child;
            resizer.stdout?.on("data", parseResizeReplies);
            resizer.stderr?.on("data", () => {});
            resizer.once("error", (error) => {
              if (resizer === child) resizer = null;
              failAll(new RemoteError(
                "TERMINAL_RESIZE_FAILED",
                "The OpenSSH PTY resize channel could not start",
                failureDetails(target, "pty-resize", safeErrorText(error?.message || String(error))),
              ));
            });
            resizer.once("close", () => {
              if (resizer === child) resizer = null;
              failAll(new RemoteError(
                "TERMINAL_RESIZE_FAILED",
                "The OpenSSH PTY resize channel closed",
                failureDetails(target, "pty-resize", "resize channel closed"),
              ));
            });
            return child;
          }).finally(() => {
            resizerStarting = null;
          });
        }
        return resizerStarting;
      };
      const sendOne = async (request) => {
        const child = await ensureResizer();
        requestId += 1;
        const id = requestId;
        await new Promise((resolve, reject) => {
          if (closed) {
            reject(new RemoteError("TERMINAL_DISCONNECTED", "The remote terminal is closed"));
            return;
          }
          pendingRequest = {
            id,
            rows: request.rows,
            cols: request.cols,
            resolve,
            reject,
            timer: setTimeout(() => {
              if (!pendingRequest || pendingRequest.id !== id) return;
              const current = pendingRequest;
              pendingRequest = null;
              current.reject(new RemoteError(
                "TERMINAL_RESIZE_FAILED",
                "The remote PTY resize request timed out",
                failureDetails(target, "pty-resize", "resize acknowledgement timed out"),
              ));
            }, PTY_RESIZE_ACK_TIMEOUT_MS),
          };
          const payload = `${id} ${request.rows} ${request.cols}\n`;
          try {
            child.stdin?.write(payload, (error) => {
              if (!error || !pendingRequest || pendingRequest.id !== id) return;
              const current = pendingRequest;
              pendingRequest = null;
              clearTimeout(current.timer);
              current.reject(new RemoteError(
                "TERMINAL_RESIZE_FAILED",
                "Could not write the PTY resize request",
                failureDetails(target, "pty-resize", safeErrorText(error.message || String(error))),
              ));
            });
          } catch (error) {
            const current = pendingRequest;
            pendingRequest = null;
            if (current?.timer) clearTimeout(current.timer);
            reject(new RemoteError(
              "TERMINAL_RESIZE_FAILED",
              "Could not write the PTY resize request",
              failureDetails(target, "pty-resize", safeErrorText(error?.message || String(error))),
            ));
          }
        });
      };
      const flush = async () => {
        if (sending) return;
        sending = true;
        try {
          while (queuedRequest && !closed) {
            const request = queuedRequest;
            queuedRequest = null;
            activeRequest = request;
            await sendOne(request);
            activeRequest = null;
            request.resolve({ rows: request.rows, cols: request.cols });
          }
        } catch (error) {
          if (activeRequest) {
            const failed = activeRequest;
            activeRequest = null;
            failed.reject(error);
          }
          failQueued(error);
          clearPending(error);
        } finally {
          sending = false;
          if (queuedRequest && !closed) void flush();
        }
      };
      channel.once("close", () => {
        closed = true;
        failAll(new RemoteError("TERMINAL_DISCONNECTED", "The remote terminal was closed"));
        if (resizer) {
          try {
            resizer.kill();
          } catch {
            // The resize channel may already be gone.
          }
        }
      });
      return (rows, cols) => {
        if (!Number.isInteger(rows) || rows < 1 || rows > 300 || !Number.isInteger(cols) || cols < 2 || cols > 500) {
          return Promise.reject(new RemoteError("INVALID_ARGUMENT", "Terminal size is outside the supported range"));
        }
        if (closed) {
          return Promise.reject(new RemoteError("TERMINAL_DISCONNECTED", "The remote terminal is closed"));
        }
        return new Promise((resolve, reject) => {
          if (queuedRequest) queuedRequest.resolve({ rows: queuedRequest.rows, cols: queuedRequest.cols, coalesced: true });
          queuedRequest = { rows, cols, resolve, reject };
          void flush();
        });
      };
    };
    const createChannel = (child) => {
      let channel = null;
      const channelHelper = child.remoteAuthHelper;
      if (channelHelper?.status) {
        child.once("close", () => {
          const status = channelHelper.status();
          if (!channel || !["cancelled", "timeout"].includes(status)) return;
          channel.emit("error", new RemoteError(
            status === "cancelled" ? "CANCELLED" : "AUTH_TIMEOUT",
            status === "cancelled"
              ? "SSH authentication was cancelled"
              : "SSH authentication input timed out",
            {
              backend: "openssh",
              phase: "authentication",
              stage: "channel-auth",
            },
          ));
        });
      }
      channel = new ChildChannel(child, {
        windowChange: (ttyPath) => createWindowHandler(channel, ttyPath),
      });
      return channel;
    };

    const sftp = await createSftpChannel(
      () => spawnSession([
        ...sessionOptions,
        "-s",
        "-T",
        "--",
        destination,
        "sftp",
      ]),
      signal,
      target,
    );
    sftp.once("close", () => client.emit("close"));
    if (master) {
      master.once("close", () => client.emit("close"));
    }

    client.exec = (command, options, callback) => {
      const modeOptions = options?.pty ? ["-tt"] : ["-n", "-T"];
      void spawnSession([
        ...sessionOptions,
        ...modeOptions,
        "--",
        destination,
        command,
      ]).then((child) => {
        const channel = createChannel(child);
        callback(null, channel);
      }).catch((error) => callback(error));
    };
    client.shell = (options, callback) => {
      void spawnSession([
        ...sessionOptions,
        "-tt",
        "--",
        destination,
      ]).then((child) => {
        const channel = createChannel(child);
        callback(null, channel);
      }).catch((error) => callback(error));
    };
    client.openForward = async ({
      direction,
      bindHost,
      bindPort,
      targetHost,
      targetPort,
    }) => {
      if (!["local", "reverse"].includes(direction)) {
        throw new RemoteError("INVALID_ARGUMENT", "Forward direction must be local or reverse");
      }
      const formatHost = (value) => value.includes(":") ? `[${value}]` : value;
      const specification = [
        formatHost(bindHost),
        String(bindPort),
        formatHost(targetHost),
        String(targetPort),
      ].join(":");
      const child = await spawnSession([
        ...sessionOptions,
        "-o", "ExitOnForwardFailure=yes",
        "-v",
        "-N",
        direction === "local" ? "-L" : "-R",
        specification,
        "--",
        destination,
      ]);
      const output = new ByteTail();
      let settled = false;
      const ready = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            child.kill();
          } catch {
            // The helper may already be gone.
          }
          reject(new RemoteError(
            "SSH_FORWARD_TIMEOUT",
            "OpenSSH forward did not report a ready listener",
            failureDetails(target, "forward", safeErrorText(output.toString())),
          ));
        }, interactive ? INTERACTIVE_SETUP_TIMEOUT_MS : DEFAULT_SETUP_TIMEOUT_MS);
        timeout.unref?.();
        const inspect = (chunk) => {
          output.add(chunk);
          const text = output.toString();
          const readyPattern = /Local connections to .* forwarded|remote forward success|Allocated port \d+ for remote forward|forwarding port/iu;
          if (!settled && readyPattern.test(text)) {
            settled = true;
            clearTimeout(timeout);
            resolve(true);
          }
        };
        child.stderr?.on("data", inspect);
        child.stdout?.on("data", inspect);
        child.once("error", (error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(new RemoteError(
            "SSH_FORWARD_FAILED",
            "OpenSSH could not create the requested forward",
            failureDetails(target, "forward", safeErrorText(error?.message || String(error))),
          ));
        });
        child.once("close", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeout);
          reject(new RemoteError(
            "SSH_FORWARD_FAILED",
            "OpenSSH forward closed before it became ready",
            failureDetails(target, "forward", safeErrorText(output.toString()) || `exit ${code ?? "unknown"}`),
          ));
        });
      });
      if (!ready) throw new Error("forward not ready");
      return {
        child,
        close: () => {
          try {
            child.kill();
          } catch {
            // The tunnel process already exited.
          }
        },
      };
    };
    client.sftp = (callback) => {
      queueMicrotask(() => {
        if (disposed) callback(disconnectedError());
        else callback(null, sftp);
      });
    };

    const capabilities = {
      sftp: true,
      exec: true,
      pty: true,
      interactiveAuth: interactive,
      sharedTransport,
      sharedChannels: sharedTransport ? ["sftp", "exec", "pty"] : [],
      ptyResize: true,
      ptyResizeMode: "remote-stty",
      ptyResizeRequiresPosixTarget: true,
      forwardLocal: true,
      forwardReverse: true,
      ptyTransport: sharedTransport ? "control-master" : "independent-ssh",
      backend: "openssh",
    };
    if (!sharedTransport && masterFailure) {
      capabilities.sharedTransportError = masterFailure.code || "OPENSSH_MUX_UNAVAILABLE";
      capabilities.sharedTransportReason = masterFailure.message;
    }
    return {
      client,
      clients: [client],
      sftp,
      fingerprint: null,
      capabilities,
      chain: [{
        hopIndex: 0,
        hopNumber: 1,
        role: "target",
        backend: "openssh",
        alias: target.alias,
        host: target.host,
        port: target.port,
        fingerprint: null,
      }],
      dispose,
    };
  } catch (error) {
    const statuses = helpers.map((registered) => registered?.status?.()).filter(Boolean);
    const status = statuses.includes("cancelled")
      ? "cancelled"
      : statuses.includes("timeout")
        ? "timeout"
        : helper?.status?.();
    await dispose();
    if (status === "cancelled") throw abortError(target, "open");
    if (status === "timeout") {
      throw new RemoteError("AUTH_TIMEOUT", "SSH authentication input timed out", {
        ...failureDetails(target, "open", "authentication input timed out"),
      });
    }
    if (error instanceof RemoteError) {
      const cause = safeErrorText(stderrTail.toString());
      if (!error.details?.cause && cause) error.details = { ...(error.details || {}), cause };
      throw error;
    }
    const cause = safeErrorText(stderrTail.toString());
    const classified = classifyOpenSshFailure(cause || String(error?.message || error), target);
    throw new RemoteError(classified.code, classified.message, {
      ...failureDetails(target, "open", cause || String(error?.message || error)),
      host: target.host,
      username: target.username,
    });
  }
}

export const OPENSSH_FOR_TEST = {
  ChildChannel,
  buildPtyResizeCommand,
  isPosixPtyPath,
  classifyOpenSshFailure,
};
