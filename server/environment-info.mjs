import { RemoteError } from "./errors.mjs";

export const ENVIRONMENT_PROBE_FORMAT = "remote-ssh-env-v1";
export const ENVIRONMENT_TOOL_NAMES = Object.freeze([
  "sh",
  "bash",
  "git",
  "python",
  "python3",
  "rg",
  "node",
  "npm",
  "gcc",
  "g++",
  "clang",
  "clang++",
  "make",
  "cmake",
  "rustc",
  "cargo",
  "go",
  "jq",
  "curl",
  "tar",
  "gzip",
  "clangd",
  "pylsp",
  "pyright-langserver",
  "typescript-language-server",
  "rust-analyzer",
  "gopls",
  "bash-language-server",
  "verible-verilog-ls",
  "svlangserver",
]);

export const ENVIRONMENT_PROBE_LIMITS = Object.freeze({
  timeoutMs: 15000,
  maxOutputBytes: 64 * 1024,
  fieldChars: 400,
  toolCount: ENVIRONMENT_TOOL_NAMES.length,
});

function shellToolList() {
  return ENVIRONMENT_TOOL_NAMES.join(" ");
}

export const POSIX_ENVIRONMENT_PROBE = String.raw`printf 'FORMAT\tremote-ssh-env-v1\n'
printf 'OS\t'; uname -s 2>/dev/null || true
printf 'KERNEL\t'; uname -r 2>/dev/null || true
printf 'ARCH\t'; uname -m 2>/dev/null || true
printf 'USER\t'; id -un 2>/dev/null || printf '%s\n' "$USER"
printf 'HOME\t'; printf '%s\n' "$HOME"
printf 'CWD\t'; pwd -P 2>/dev/null || pwd
for name in ${shellToolList()}; do
  path=$(command -v "$name" 2>/dev/null) || continue
  version=''
  if command -v timeout >/dev/null 2>&1; then
    version=$(timeout 2 "$path" --version 2>/dev/null | head -n 1 | tr '\r\n\t' '   ') || version=''
  else
    version=$("$path" --version 2>/dev/null | head -n 1 | tr '\r\n\t' '   ') || version=''
  fi
  printf 'TOOL\t%s\t%s\t%s\n' "$name" "$path" "$version"
done
exit 0`;

const POWERSHELL_TOOL_LIST = ENVIRONMENT_TOOL_NAMES.map((name) => `'${name}'`).join(",");

export const POWERSHELL_ENVIRONMENT_PROBE = String.raw`$sep = [char]9
Write-Output ("FORMAT" + $sep + "remote-ssh-env-v1")
Write-Output ("OS" + $sep + [System.Environment]::OSVersion.VersionString)
Write-Output ("ARCH" + $sep + $env:PROCESSOR_ARCHITECTURE)
Write-Output ("USER" + $sep + $env:USERNAME)
Write-Output ("HOME" + $sep + $env:USERPROFILE)
Write-Output ("CWD" + $sep + (Get-Location).Path)
$names = @(${POWERSHELL_TOOL_LIST})
foreach ($name in $names) {
  $command = Get-Command $name -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $command) { continue }
  $path = $command.Source
  if (-not $path) { $path = $command.Path }
  $version = ''
  if ($command.Version) { $version = $command.Version.ToString() }
  $path = ("" + $path).Replace([string][char]9, " ").Replace([string][char]13, " ").Replace([string][char]10, " ")
  $version = ("" + $version).Replace([string][char]9, " ").Replace([string][char]13, " ").Replace([string][char]10, " ")
  Write-Output ("TOOL" + $sep + $name + $sep + $path + $sep + $version)
}
exit 0`;

const CMD_TOOL_PROBES = ENVIRONMENT_TOOL_NAMES.flatMap((name) => [
  `echo NAME^|${name}`,
  `where ${name} 2>nul`,
]);

export const CMD_ENVIRONMENT_PROBE = [
  `echo FORMAT^|${ENVIRONMENT_PROBE_FORMAT}`,
  "echo OS^|%OS%",
  "echo ARCH^|%PROCESSOR_ARCHITECTURE%",
  "echo USER^|%USERNAME%",
  "echo HOME^|%USERPROFILE%",
  "cd",
  ...CMD_TOOL_PROBES,
  "exit /b 0",
].join(" & ");

function cleanField(value, maxLength = ENVIRONMENT_PROBE_LIMITS.fieldChars) {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/[\r\n\t]+/gu, " ").trim();
  return text ? text.slice(0, maxLength) : null;
}

export function parseEnvironmentProbe(text, platformInfo = {}) {
  const fields = {
    format: null,
    os: null,
    kernel: null,
    arch: null,
    user: null,
    home: null,
    cwd: null,
  };
  const tools = [];
  const seen = new Set();
  let pendingToolName = null;
  for (const rawLine of String(text || "").split(/\r?\n/u)) {
    if (!rawLine) continue;
    if (/^[A-Za-z]:\\/u.test(rawLine)) {
      if (pendingToolName) {
        if (!seen.has(pendingToolName)) {
          seen.add(pendingToolName);
          tools.push({
            name: pendingToolName,
            path: cleanField(rawLine, 2048),
            version: null,
          });
        }
        continue;
      }
      fields.cwd = cleanField(rawLine, 4096);
      continue;
    }
    const separator = rawLine.includes("\t") ? "\t" : "|";
    const parts = rawLine.split(separator);
    const key = parts[0]?.trim();
    if (key === "FORMAT") fields.format = cleanField(parts[1], 100);
    else if (key === "NAME") pendingToolName = cleanField(parts[1], 100);
    else if (["OS", "KERNEL", "ARCH", "USER", "HOME", "CWD"].includes(key)) {
      fields[key.toLowerCase()] = cleanField(parts.slice(1).join("\t"), key === "CWD" || key === "HOME" ? 4096 : 400);
    } else if (key === "TOOL") {
      const name = cleanField(parts[1], 100);
      const path = cleanField(parts[2], 2048);
      const version = cleanField(parts.slice(3).join("\t"), 300);
      if (!name || !path || seen.has(name)) continue;
      seen.add(name);
      tools.push({ name, path, version });
    }
  }
  tools.sort((left, right) => left.name.localeCompare(right.name));
  const missingTools = ENVIRONMENT_TOOL_NAMES.filter((name) => !seen.has(name));
  return {
    probeFormat: fields.format,
    platform: {
      platform: platformInfo.platform || "unknown",
      shellMode: platformInfo.shellMode || null,
      defaultShell: platformInfo.defaultShell || null,
      gitBashPath: platformInfo.gitBashPath || null,
    },
    os: fields.os,
    kernel: fields.kernel,
    architecture: fields.arch,
    user: fields.user,
    home: fields.home,
    cwd: fields.cwd,
    tools,
    toolCount: tools.length,
    missingTools,
    probeComplete: fields.format === ENVIRONMENT_PROBE_FORMAT,
  };
}

function safeFailure(result) {
  if (result?.cancelled) {
    throw new RemoteError("CANCELLED", "Remote environment probe was cancelled");
  }
  if (result?.timedOut) {
    throw new RemoteError("ENVIRONMENT_PROBE_TIMEOUT", "Remote environment probe timed out", {
      timeoutMs: ENVIRONMENT_PROBE_LIMITS.timeoutMs,
    });
  }
  if (result?.connectionLost) {
    throw new RemoteError("SSH_CONNECTION_LOST", result.failureReason || "SSH connection was lost");
  }
  throw new RemoteError("ENVIRONMENT_PROBE_FAILED", "Could not inspect the remote environment", {
    exitCode: result?.exitCode ?? null,
    stderr: redactEnvironmentText(String(result?.stderr || result?.failureReason || "")).slice(-1000) || undefined,
  });
}

export function redactEnvironmentText(value) {
  return String(value ?? "")
    .replace(
      /((?:password|passwd|passphrase|token|secret|api[-_]?key|authorization)\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
      "$1[REDACTED]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, "Bearer [REDACTED]");
}

function commandForPlatform(platformInfo) {
  if (platformInfo.platform === "windows" && !platformInfo.gitBashPath) {
    if (platformInfo.defaultShell === "powershell") return POWERSHELL_ENVIRONMENT_PROBE;
    if (platformInfo.defaultShell === "cmd") return CMD_ENVIRONMENT_PROBE;
  }
  return POSIX_ENVIRONMENT_PROBE;
}

export class RemoteEnvironmentService {
  constructor({ manager }) {
    this.manager = manager;
  }

  async info(targetId, { timeoutMs = ENVIRONMENT_PROBE_LIMITS.timeoutMs, signal } = {}) {
    const timeout = Number(timeoutMs);
    if (!Number.isFinite(timeout) || timeout < 250 || timeout > 60000) {
      throw new RemoteError("INVALID_ARGUMENT", "timeoutMs must be between 250 and 60000");
    }
    const platformInfo = await this.manager.getPlatformInfo(targetId);
    const result = await this.manager.exec(targetId, commandForPlatform(platformInfo), {
      mode: "shell",
      cwd: ".",
      timeoutMs: timeout,
      maxOutputBytes: ENVIRONMENT_PROBE_LIMITS.maxOutputBytes,
      signal,
    });
    if (!result?.ok || result.exitCode !== 0) safeFailure(result);
    const parsed = parseEnvironmentProbe(result.stdout, platformInfo);
    return {
      connectionId: result.connectionId || targetId,
      workspaceId: result.workspaceId || targetId,
      ...parsed,
      truncated: Boolean(result.outputTruncated || result.stdoutTruncated),
      durationMs: result.durationMs ?? null,
    };
  }

  async preflight(targetId, { includeEnvironment = true } = {}) {
    const startedAt = Date.now();
    let wasConnected = false;
    try {
      const before = await this.manager.connectionStatus(targetId);
      wasConnected = before?.connected === true;
    } catch {
      wasConnected = false;
    }
    try {
      const status = await this.manager.connect(targetId);
      const platformInfo = await this.manager.getPlatformInfo(targetId);
      let environment = null;
      try {
        if (includeEnvironment) environment = await this.info(targetId);
      } catch (error) {
        environment = {
          error: {
            code: error?.code || "ENVIRONMENT_PROBE_FAILED",
            message: redactEnvironmentText(String(error?.message || error)).slice(0, 500),
          },
        };
      }
      return {
        ok: true,
        connected: true,
        wasConnected,
        leftConnected: true,
        connectionId: status.connectionId || targetId,
        workspaceId: status.workspaceId || targetId,
        backend: status.backend || null,
        host: status.resolvedHost || status.host || null,
        port: status.resolvedPort || status.port || null,
        username: status.resolvedUser || status.username || null,
        root: status.rootReal || status.root || null,
        capabilities: status.capabilities || null,
        platform: platformInfo,
        environment,
        durationMs: Date.now() - startedAt,
      };
    } catch (error) {
      return {
        ok: false,
        connected: false,
        wasConnected,
        leftConnected: false,
        connectionId: null,
        stage: error?.details?.stage || error?.details?.phase || "connection",
        error: {
          code: error?.code || "SSH_CONNECTION_FAILED",
          message: redactEnvironmentText(String(error?.message || error)).slice(0, 500),
          phase: error?.details?.phase || null,
          backend: error?.details?.backend || null,
          hopIndex: Number.isInteger(error?.details?.hopIndex) ? error.details.hopIndex : null,
        },
        durationMs: Date.now() - startedAt,
      };
    }
  }
}
