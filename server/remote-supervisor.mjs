import { randomUUID } from "node:crypto";
import { RemoteError } from "./errors.mjs";
import { normalizeWaitTimeout, waitForPoll } from "./task-wait.mjs";

export const REMOTE_JOB_ROOT = "~/.remote-ssh-workbench/jobs";
export const REMOTE_JOB_OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;
export const REMOTE_JOB_STALE_MS = 20_000;
export const REMOTE_JOB_CHUNK_BYTES = 49152;

export const REMOTE_SUPERVISOR_PY = String.raw`import base64
import json
import os
import selectors
import shutil
import signal
import subprocess
import sys
import time
from pathlib import Path

if sys.platform == "win32":
    raise SystemExit(json.dumps({"error": "POSIX_REQUIRED", "message": "Remote supervisor requires a POSIX host"}))

ROOT = Path(os.path.expanduser("~/.remote-ssh-workbench/jobs"))
LIMIT = 8 * 1024 * 1024

def valid_id(value):
    return isinstance(value, str) and 0 < len(value) <= 80 and all(ch.isalnum() or ch in "_-" for ch in value)

def job_dir(job_id):
    if not valid_id(job_id):
        raise ValueError("Invalid job id")
    return ROOT / job_id

def atomic_write(path, data):
    temp = path.with_name(path.name + ".tmp")
    with open(temp, "wb") as handle:
        handle.write(data)
    try:
        os.chmod(temp, 0o600)
    except OSError:
        pass
    os.replace(temp, path)

def save_json(path, value):
    atomic_write(path, json.dumps(value).encode("utf-8"))

def load_json(path, fallback=None):
    try:
        return json.loads(path.read_text())
    except Exception:
        return fallback

def progress(folder, status, started, total, truncated, final=False, code=None):
    info = {
        "status": status,
        "heartbeat": time.time(),
        "started": started,
        "bytes": total,
        "truncated": bool(truncated),
    }
    if code is not None:
        info["exitCode"] = code
    if final:
        info["finished"] = time.time()
    save_json(folder / "progress.json", info)

def summarize(job_id):
    folder = job_dir(job_id)
    meta = load_json(folder / "meta.json")
    if not meta:
        return None
    info = load_json(folder / "progress.json", {"status": "starting", "heartbeat": meta.get("created", time.time())})
    if info.get("status") in ("starting", "running", "stopping"):
        heartbeat = float(info.get("heartbeat") or 0)
        if time.time() - heartbeat > 20:
            info["status"] = "unknown"
    failure = folder / "failure.txt"
    if failure.exists():
        try:
            info["error"] = failure.read_text()[:1000]
        except OSError:
            pass
    merged = dict(meta)
    merged.update(info)
    return merged

def supervise(job_id):
    folder = job_dir(job_id)
    meta = load_json(folder / "meta.json")
    if not meta:
        raise ValueError("Missing job metadata")
    started = time.time()
    total = 0
    stopping = None
    code = None
    progress(folder, "starting", started, 0, False)
    cwd = meta.get("cwd") or None
    with open(folder / "output.log", "wb", buffering=0) as output:
        process = subprocess.Popen(
            meta["argv"],
            cwd=cwd,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            start_new_session=True,
        )
        selector = selectors.DefaultSelector()
        selector.register(process.stdout, selectors.EVENT_READ)
        last = 0
        while True:
            now = time.time()
            if stopping is None and ((folder / "cancel").exists() or (meta.get("timeout") and now - started >= float(meta["timeout"]))):
                stopping = now
            if stopping is not None:
                current = signal.SIGTERM if now - stopping < 3 else signal.SIGKILL
                try:
                    os.killpg(process.pid, current)
                except ProcessLookupError:
                    pass
            if now - last >= 1:
                progress(folder, "stopping" if stopping is not None else "running", started, total, total > LIMIT)
                last = now
            events = selector.select(0.25)
            if events:
                try:
                    chunk = os.read(process.stdout.fileno(), 65536)
                except OSError:
                    chunk = b""
                if chunk:
                    if total < LIMIT:
                        output.write(chunk[: LIMIT - total])
                    total += len(chunk)
                    continue
                if process.poll() is not None:
                    break
                time.sleep(0.05)
            elif process.poll() is not None:
                break
        code = process.wait()
    if stopping is not None:
        status = "cancelled" if (folder / "cancel").exists() else "timed-out"
    else:
        status = "succeeded" if code == 0 else "failed"
    progress(folder, status, started, total, total > LIMIT, True, code)

def launch(job_id):
    folder = job_dir(job_id)
    meta = load_json(folder / "meta.json")
    if not meta:
        raise ValueError("Missing job metadata")
    progress(folder, "starting", time.time(), 0, False)
    subprocess.Popen(
        [sys.executable, "-I", str(folder / "supervisor.py"), "supervise", job_id],
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
        close_fds=True,
    )
    return summarize(job_id)

def cancel(job_id):
    folder = job_dir(job_id)
    current = summarize(job_id)
    if not current:
        raise ValueError("Job not found")
    if current.get("status") not in ("starting", "running", "stopping"):
        return dict(current)
    atomic_write(folder / "cancel", b"cancel\n")
    progress(folder, "stopping", current.get("started", time.time()), current.get("bytes", 0), current.get("truncated", False))
    updated = dict(current)
    updated["status"] = "stopping"
    return updated

def log(job_id, offset):
    folder = job_dir(job_id)
    current = summarize(job_id)
    if not current:
        raise ValueError("Job not found")
    offset = max(0, int(offset or 0))
    path = folder / "output.log"
    data = b""
    if path.exists():
        with open(path, "rb") as handle:
            handle.seek(offset)
            data = handle.read(49152)
    return {
        "job": current,
        "offset": offset,
        "nextOffset": offset + len(data),
        "chunk": base64.b64encode(data).decode("ascii"),
        "bytesRead": len(data),
    }

def forget(job_id):
    folder = job_dir(job_id)
    current = summarize(job_id)
    if not current:
        return {"removed": None}
    if current.get("status") not in ("succeeded", "failed", "cancelled", "timed-out"):
        raise ValueError("Job has not finished")
    shutil.rmtree(folder)
    return {"removed": job_id}

def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        if mode == "launch":
            result = launch(sys.argv[2])
        elif mode == "supervise":
            supervise(sys.argv[2])
            result = {"ok": True}
        elif mode == "status":
            result = summarize(sys.argv[2])
            if result is None:
                raise ValueError("Job not found")
        elif mode == "cancel":
            result = cancel(sys.argv[2])
        elif mode == "log":
            result = log(sys.argv[2], sys.argv[3] if len(sys.argv) > 3 else 0)
        elif mode == "forget":
            result = forget(sys.argv[2])
        else:
            raise ValueError("Unknown supervisor operation")
        print(json.dumps(result))
    except Exception as error:
        folder = None
        try:
            folder = job_dir(sys.argv[2]) if len(sys.argv) > 2 else None
        except Exception:
            folder = None
        if folder is not None and folder.exists():
            try:
                (folder / "failure.txt").write_text(str(error)[:500])
            except OSError:
                pass
        print(json.dumps({"error": str(error)[:500]}))
        sys.exit(1)

if __name__ == "__main__":
    main()
`;

const PROGRAM_B64 = Buffer.from(REMOTE_SUPERVISOR_PY, "utf8").toString("base64");

function safeJobId(value) {
  const id = String(value || "");
  if (!/^[A-Za-z0-9_-]{1,80}$/u.test(id)) {
    throw new RemoteError("INVALID_ARGUMENT", "Supervisor job id is invalid", { jobId: id });
  }
  return id;
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function remoteProgramCommand(homePrefix, jobId, mode, extraArgs = []) {
  const parts = [
    `python3 -I "${homePrefix}/.remote-ssh-workbench/jobs/${jobId}/supervisor.py"`,
    mode,
    jobId,
    ...extraArgs.map(shellQuote),
  ];
  return parts.join(" ");
}

export class RemoteSupervisorService {
  constructor({ manager }) {
    this.manager = manager;
  }

  async _platform(targetId) {
    if (typeof this.manager.getPlatformInfo === "function") {
      return this.manager.getPlatformInfo(targetId);
    }
    return { platform: "unknown" };
  }

  async _exec(targetId, command, options = {}) {
    const result = await this.manager.exec(targetId, command, {
      mode: "shell",
      cwd: ".",
      timeoutMs: options.timeoutMs ?? 20000,
      maxOutputBytes: options.maxOutputBytes ?? 1024 * 1024,
      signal: options.signal,
    });
    if (options.raw === true) {
      if (result.ok) return result;
      await this._throwResultFailure(targetId, result, options);
    }
    if (!result.ok) {
      await this._throwResultFailure(targetId, result, options);
    }
    const text = String(result.stdout || "").trim();
    if (!text) return null;
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === "object" && typeof parsed.error === "string") {
        throw new RemoteError("REMOTE_SUPERVISOR_FAILED", parsed.error.slice(0, 1000), { targetId });
      }
      return parsed;
    } catch (error) {
      if (error instanceof RemoteError) throw error;
      throw new RemoteError("REMOTE_SUPERVISOR_PROTOCOL", "Remote supervisor returned invalid JSON", {
        cause: String(error?.message || error).slice(0, 200),
      });
    }
  }

  async _throwResultFailure(targetId, result, options = {}) {
    if (result.connectionLost) {
      throw new RemoteError("SSH_CONNECTION_LOST", result.failureReason || "SSH connection was lost");
    }
    const platform = await this._platform(targetId);
    if (platform.platform === "windows") {
      throw new RemoteError(
        "UNSUPPORTED_REMOTE_SUPERVISOR",
        "Detached remote jobs require a POSIX host with python3; this Windows remote is not supported",
        { platform: platform.platform, backend: result.failureCode || null },
      );
    }
    if (result.timedOut) {
      throw new RemoteError("REMOTE_SUPERVISOR_TIMEOUT", "Remote supervisor operation timed out", {
        timeoutMs: options.timeoutMs ?? 20000,
      });
    }
    if (/python3.*(not found|not recognized)|No such file or directory/iu.test(result.stderr || "")) {
      throw new RemoteError(
        "UNSUPPORTED_REMOTE_SUPERVISOR",
        "Detached remote jobs require python3 on the POSIX remote host",
        { stderr: String(result.stderr || "").slice(0, 400) },
      );
    }
    throw new RemoteError(
      "REMOTE_SUPERVISOR_FAILED",
      String(result.stderr || result.failureReason || "Remote supervisor operation failed").slice(0, 1000),
      { exitCode: result.exitCode, platform: platform.platform },
    );
  }

  async start(targetId, command, {
    label = null,
    timeoutSeconds = 86400,
    cwd = null,
    signal,
  } = {}) {
    if (typeof command !== "string" || !command.trim() || command.length > 8192 || command.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "Supervisor command must be a non-empty string up to 8192 characters");
    }
    const timeout = Number(timeoutSeconds);
    if (!Number.isFinite(timeout) || timeout < 1 || timeout > 604800) {
      throw new RemoteError("INVALID_ARGUMENT", "Supervisor timeoutSeconds must be between 1 and 604800");
    }
    const platform = await this._platform(targetId);
    if (platform.platform === "windows") {
      throw new RemoteError(
        "UNSUPPORTED_REMOTE_SUPERVISOR",
        "Detached remote jobs require a POSIX host; this Windows remote is not supported",
        { platform: platform.platform },
      );
    }
    const binding = typeof this.manager._binding === "function" ? await this.manager._binding(targetId) : null;
    const workdir = cwd || binding?.root || ".";
    const jobId = `job_${Date.now().toString(36)}_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
    const meta = {
      id: jobId,
      label: String(label || command).slice(0, 200),
      created: Date.now() / 1000,
      timeout,
      cwd: workdir,
      argv: ["/bin/sh", "-c", command],
    };
    const metaB64 = Buffer.from(JSON.stringify(meta), "utf8").toString("base64");
    const dir = `"$HOME/.remote-ssh-workbench/jobs/${jobId}"`;
    const commandLine = [
      "umask 077",
      `mkdir -p ${dir}`,
      `chmod 700 ${dir}`,
      `printf '%s' '${PROGRAM_B64}' | base64 -d > ${dir}/supervisor.py`,
      `chmod 600 ${dir}/supervisor.py`,
      `printf '%s' '${metaB64}' | base64 -d > ${dir}/meta.json`,
      `chmod 600 ${dir}/meta.json`,
      `python3 -I ${dir}/supervisor.py launch ${jobId}`,
    ].join(" && ");
    const result = await this._exec(targetId, commandLine, { timeoutMs: 25000, signal });
    return { ...result, jobId };
  }

  async status(targetId, jobId, { signal } = {}) {
    const id = safeJobId(jobId);
    return this._exec(targetId, remoteProgramCommand("$HOME", id, "status"), { signal });
  }

  async log(targetId, jobId, { offset = 0, signal } = {}) {
    const id = safeJobId(jobId);
    const resolvedOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
    const result = await this._exec(
      targetId,
      remoteProgramCommand("$HOME", id, "log", [String(resolvedOffset)]),
      { signal },
    );
    const chunk = result?.chunk ? Buffer.from(result.chunk, "base64") : Buffer.alloc(0);
    return {
      ...result,
      chunk: result?.chunk || "",
      text: chunk.toString("utf8"),
      nextOffset: Number(result?.nextOffset ?? resolvedOffset),
      bytesRead: Number(result?.bytesRead ?? chunk.length),
    };
  }

  async wait(targetId, jobId, {
    timeoutMs,
    pollMs = 750,
    signal,
  } = {}) {
    const timeout = normalizeWaitTimeout(timeoutMs);
    const id = safeJobId(jobId);
    const terminalStates = new Set(["succeeded", "failed", "cancelled", "timed-out"]);
    const outcome = await waitForPoll({
      timeoutMs: timeout,
      pollMs,
      signal,
      poll: () => this.status(targetId, id, { signal }),
      isTerminal: (job) => terminalStates.has(job?.status),
    });
    return {
      job: outcome.value,
      terminal: terminalStates.has(outcome.value?.status),
      timedOut: outcome.timedOut,
      waitedMs: outcome.waitedMs,
      polls: outcome.polls,
    };
  }

  async cancel(targetId, jobId, { signal } = {}) {
    const id = safeJobId(jobId);
    return this._exec(targetId, remoteProgramCommand("$HOME", id, "cancel"), { signal });
  }

  async forget(targetId, jobId, { signal } = {}) {
    const id = safeJobId(jobId);
    return this._exec(targetId, remoteProgramCommand("$HOME", id, "forget"), { signal });
  }

  async list(targetId, { signal } = {}) {
    const listing = await this._exec(
      targetId,
      `if [ -d "$HOME/.remote-ssh-workbench/jobs" ]; then ls -1 "$HOME/.remote-ssh-workbench/jobs"; fi`,
      { signal, raw: true },
    );
    const ids = String(listing?.stdout || "").split(/\r?\n/u).map((item) => item.trim())
      .filter((item) => /^[A-Za-z0-9_-]{1,80}$/u.test(item))
      .slice(0, 100);
    const jobs = [];
    for (const id of ids) {
      try {
        const result = await this._exec(targetId, remoteProgramCommand("$HOME", id, "status"), { signal });
        if (result) jobs.push(result);
      } catch {
        // A removed or corrupt job record is skipped rather than failing the list.
      }
    }
    jobs.sort((left, right) => Number(right.created || 0) - Number(left.created || 0));
    return { jobs, count: jobs.length };
  }
}
