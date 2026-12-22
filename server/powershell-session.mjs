const RESULT_MARKER = "__REMOTE_SSH_PWSH_RESULT__";
const MAX_BUFFER_CHARS = 1024 * 1024;

export const POWERSHELL_WORKER_SCRIPT = String.raw`
$ErrorActionPreference = 'Continue'
function Emit-Result($id, $code, $stdout, $stderr) {
  $json = @{ id = $id; code = $code; stdout = $stdout; stderr = $stderr } | ConvertTo-Json -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  Write-Output ('__REMOTE_SSH_PWSH_RESULT__' + [Convert]::ToBase64String($bytes))
}
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($line -eq $null) { break }
  try {
    $job = $line | ConvertFrom-Json
    $stdout = Invoke-Expression $job.command 2>&1 | Out-String
    $code = $LASTEXITCODE
    if ($code -eq $null) { $code = 0 }
  } catch {
    $stdout = $_.Exception.Message
    $code = 1
  }
  Emit-Result $job.id $code $stdout ''
}
`;

export function powershellWorkerCommand() {
  const encoded = Buffer.from(POWERSHELL_WORKER_SCRIPT, "utf16le").toString("base64");
  return `powershell -NoLogo -NoProfile -NoExit -EncodedCommand ${encoded}`;
}

export class PersistentPowerShellSession {
  constructor({ openChannel }) {
    if (typeof openChannel !== "function") {
      throw new TypeError("PersistentPowerShellSession requires an openChannel function");
    }
    this.openChannel = openChannel;
    this.channel = null;
    this.pending = new Map();
    this.buffer = "";
    this.nextId = 0;
  }

  _settle(id, entry, result) {
    if (!this.pending.has(id)) return;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    entry.finish(result);
  }

  _failPending(reason) {
    for (const [id, entry] of [...this.pending]) {
      this._settle(id, entry, {
        exitCode: -1,
        stdout: "",
        stderr: reason,
        ok: false,
        cancelled: false,
        timedOut: false,
        failureReason: reason,
      });
    }
  }

  _handleLine(line) {
    if (!line.startsWith(RESULT_MARKER)) return;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(line.slice(RESULT_MARKER.length), "base64").toString("utf8"));
    } catch (error) {
      const pendingIds = [...this.pending.keys()];
      if (pendingIds.length === 1) {
        const id = pendingIds[0];
        this._settle(id, this.pending.get(id), {
          exitCode: -1,
          stdout: "",
          stderr: `Invalid PowerShell result frame: ${error.message}`,
          ok: false,
          cancelled: false,
          timedOut: false,
          failureReason: "Invalid PowerShell result frame",
        });
      }
      return;
    }
    const entry = this.pending.get(payload.id);
    if (!entry) return;
    const exitCode = Number.isInteger(Number(payload.code)) ? Number(payload.code) : 0;
    this._settle(payload.id, entry, {
      exitCode,
      stdout: String(payload.stdout || ""),
      stderr: String(payload.stderr || ""),
      ok: exitCode === 0,
      cancelled: false,
      timedOut: false,
      failureReason: exitCode === 0 ? null : `Command exited with code ${exitCode}`,
    });
  }

  async _ensureChannel() {
    if (this.channel) return this.channel;
    this.buffer = "";
    const channel = await this.openChannel(powershellWorkerCommand());
    this.channel = channel;
    channel.on("data", (chunk) => {
      this.buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      if (this.buffer.length > MAX_BUFFER_CHARS) this.buffer = this.buffer.slice(-MAX_BUFFER_CHARS);
      for (;;) {
        const newline = this.buffer.indexOf("\n");
        if (newline < 0) break;
        const line = this.buffer.slice(0, newline).replace(/\r$/u, "");
        this.buffer = this.buffer.slice(newline + 1);
        this._handleLine(line);
      }
    });
    channel.stderr?.on?.("data", () => {});
    channel.on("error", (error) => {
      if (this.channel === channel) this.channel = null;
      this._failPending(String(error?.message || error));
    });
    channel.on("close", (code) => {
      if (this.channel === channel) this.channel = null;
      this._failPending(`PowerShell worker exited (code ${code ?? "unknown"})`);
    });
    return channel;
  }

  async exec(command, { timeoutMs = 20000, signal, onData = null } = {}) {
    if (signal?.aborted) {
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        ok: false,
        cancelled: true,
        timedOut: false,
        failureReason: "Command was cancelled before it started",
      };
    }
    const channel = await this._ensureChannel();
    if (signal?.aborted) {
      return {
        exitCode: null,
        stdout: "",
        stderr: "",
        ok: false,
        cancelled: true,
        timedOut: false,
        failureReason: "Command was cancelled before it started",
      };
    }
    const id = ++this.nextId;
    return new Promise((resolve) => {
      const finish = (result) => {
        if (!result.cancelled && !result.timedOut) {
          if (onData && result.stdout) {
            try { onData("stdout", Buffer.from(result.stdout)); } catch { /* observer */ }
          }
          if (onData && result.stderr) {
            try { onData("stderr", Buffer.from(result.stderr)); } catch { /* observer */ }
          }
        }
        resolve(result);
      };
      const entry = {
        finish,
        timer: timeoutMs > 0 ? setTimeout(() => {
          this._settle(id, entry, {
            exitCode: null,
            stdout: "",
            stderr: "",
            ok: false,
            cancelled: false,
            timedOut: true,
            failureReason: `Command timed out after ${timeoutMs} ms`,
          });
          this.close();
        }, timeoutMs) : null,
      };
      this.pending.set(id, entry);
      if (signal) {
        const onAbort = () => {
          this._settle(id, entry, {
            exitCode: null,
            stdout: "",
            stderr: "",
            ok: false,
            cancelled: true,
            timedOut: false,
            failureReason: "Command was cancelled by the caller",
          });
          this.close();
        };
        signal.addEventListener("abort", onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
      }
      try {
        channel.write(`${JSON.stringify({ id, command })}\n`);
      } catch (error) {
        this._settle(id, entry, {
          exitCode: -1,
          stdout: "",
          stderr: String(error?.message || error),
          ok: false,
          cancelled: false,
          timedOut: false,
          failureReason: "PowerShell worker write failed",
        });
      }
    });
  }

  close() {
    const channel = this.channel;
    this.channel = null;
    if (channel) {
      try { channel.end?.(); } catch { /* already closed */ }
      try { channel.close?.(); } catch { /* already closed */ }
    }
    this._failPending("PowerShell session closed");
  }
}
