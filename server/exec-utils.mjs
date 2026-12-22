import { bashStdinCommand, toGitBashPath } from "./platform-detect.mjs";

export function posixShellQuote(value) {
  const text = String(value);
  if (!text) return "''";
  return `'${text.replaceAll("'", "'\\''")}'`;
}

function powershellQuote(value) {
  return `'${String(value).replaceAll("'", "''")}'`;
}

function cmdQuote(value) {
  const text = String(value);
  if (!/[\s"&|<>^]/u.test(text)) return text;
  return `"${text.replaceAll('"', '\\"')}"`;
}

function environmentEntries(env) {
  const entries = env && typeof env === "object" ? Object.entries(env) : [];
  if (entries.length > 64) throw new Error("Environment override count exceeds the supported limit");
  for (const [key, value] of entries) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(key)) throw new Error("Environment variable name is invalid");
    if (typeof value !== "string" || value.includes("\0") || value.length > 4096) {
      throw new Error("Environment variable value is invalid");
    }
  }
  return entries;
}

export function buildExecCommand({
  command,
  args,
  mode = "shell",
  cwd,
  env,
}) {
  let body = mode === "argv"
    ? [command, ...(Array.isArray(args) ? args : [])].map(posixShellQuote).join(" ")
    : command;
  const entries = environmentEntries(env);
  if (entries.length) {
    const assignments = entries.map(([key, value]) => `${key}=${posixShellQuote(value)}`);
    body = `env ${assignments.join(" ")} ${body}`;
  }
  return cwd ? `cd -- ${posixShellQuote(cwd)} && ${body}` : body;
}

function buildPosixBody({ command, args, mode, env }, cwdValue) {
  let body = mode === "argv"
    ? [command, ...(Array.isArray(args) ? args : [])].map(posixShellQuote).join(" ")
    : command;
  const entries = environmentEntries(env);
  if (entries.length) {
    body = `env ${entries.map(([key, value]) => `${key}=${posixShellQuote(value)}`).join(" ")} ${body}`;
  }
  return cwdValue ? `cd -- ${posixShellQuote(cwdValue)} && ${body}` : body;
}

function buildPowerShellScript({ command, args, mode, env }, cwdValue) {
  const parts = [];
  if (cwdValue) parts.push(`Set-Location -LiteralPath ${powershellQuote(cwdValue)}`);
  for (const [key, value] of environmentEntries(env)) {
    parts.push(`$env:${key} = ${powershellQuote(value)}`);
  }
  parts.push(mode === "argv"
    ? `& ${[command, ...(Array.isArray(args) ? args : [])].map(powershellQuote).join(" ")}`
    : command);
  return parts.join("; ");
}

function buildCmdScript({ command, args, mode, env }, cwdValue) {
  const parts = [];
  if (cwdValue) parts.push(`cd /d ${cmdQuote(cwdValue)}`);
  for (const [key, value] of environmentEntries(env)) {
    parts.push(`set ${cmdQuote(`${key}=${value}`)}`);
  }
  parts.push(mode === "argv"
    ? [command, ...(Array.isArray(args) ? args : [])].map(cmdQuote).join(" ")
    : command);
  return parts.join(" && ");
}

export function buildExecCommandPlan({
  command,
  args,
  mode = "shell",
  cwd,
  env,
  platformInfo = {},
}) {
  const info = platformInfo && typeof platformInfo === "object" ? platformInfo : {};
  if (info.platform === "windows" && info.gitBashPath) {
    const script = buildPosixBody({ command, args, mode, env }, cwd ? toGitBashPath(cwd) : "");
    return {
      command: bashStdinCommand(info.gitBashPath, info.defaultShell || ""),
      stdin: script,
      shellKind: "git-bash",
    };
  }
  if (info.platform === "windows" && info.defaultShell === "powershell") {
    return {
      command: buildPowerShellScript({ command, args, mode, env }, cwd),
      stdin: null,
      shellKind: "powershell",
    };
  }
  if (info.platform === "windows" && info.defaultShell === "cmd") {
    return {
      command: buildCmdScript({ command, args, mode, env }, cwd),
      stdin: null,
      shellKind: "cmd",
    };
  }
  return {
    command: buildExecCommand({ command, args, mode, cwd, env }),
    stdin: null,
    shellKind: "posix",
  };
}

export class TailBuffer {
  constructor(maxBytes) {
    this.maxBytes = Math.max(1, Number(maxBytes) || 1);
    this.chunks = [];
    this.chunkHead = 0;
    this.bytes = 0;
    this.totalBytes = 0;
    this.truncated = false;
  }

  push(chunk) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (!data.length) return;
    this.totalBytes += data.length;
    if (data.length >= this.maxBytes) {
      this.chunks = [Buffer.from(data.subarray(data.length - this.maxBytes))];
      this.chunkHead = 0;
      this.bytes = this.maxBytes;
      this.truncated = this.truncated || this.totalBytes > this.maxBytes;
      return;
    }
    this.chunks.push(Buffer.from(data));
    this.bytes += data.length;
    while (this.bytes > this.maxBytes && this.chunkHead < this.chunks.length) {
      const excess = this.bytes - this.maxBytes;
      const first = this.chunks[this.chunkHead];
      if (first.length <= excess) {
        this.chunks[this.chunkHead] = null;
        this.chunkHead += 1;
        this.bytes -= first.length;
      } else {
        this.chunks[this.chunkHead] = first.subarray(excess);
        this.bytes -= excess;
      }
      this.truncated = true;
    }
    if (this.chunkHead > 2048 && this.chunkHead * 2 >= this.chunks.length) {
      this.chunks = this.chunks.slice(this.chunkHead);
      this.chunkHead = 0;
    }
  }

  toBuffer() {
    return Buffer.concat(this.chunks.slice(this.chunkHead), this.bytes);
  }

  toString() {
    let buffer = this.toBuffer();
    let index = 0;
    while (index < buffer.length && index < 3 && (buffer[index] & 0xc0) === 0x80) {
      index += 1;
    }
    if (index) buffer = buffer.subarray(index);
    return buffer.toString("utf8");
  }
}
