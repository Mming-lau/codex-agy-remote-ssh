import path from "node:path";
import { RemoteError, mapSftpError } from "./errors.mjs";
import {
  entryTypeFromMode,
  resolveSafePath,
} from "./path-guard.mjs";

const posix = path.posix;
const DEFAULT_USAGE_DEPTH = 4;
const MAX_USAGE_DEPTH = 8;
const DEFAULT_USAGE_ENTRIES = 5000;
const MAX_USAGE_ENTRIES = 100000;
const DEFAULT_TOP_ITEMS = 20;
const MAX_TOP_ITEMS = 100;
const DEFAULT_PROCESS_TIMEOUT_MS = 15000;
const MAX_PROCESS_TIMEOUT_MS = 60000;
const DEFAULT_PROCESS_ENTRIES = 200;
const MAX_PROCESS_ENTRIES = 2000;
const MAX_PROCESS_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_PROCESS_NAME_CHARS = 200;
const MAX_PROCESS_COMMAND_LINE_CHARS = 300;

function throwIfAborted(signal, message = "Remote operation was cancelled") {
  if (signal?.aborted) throw new RemoteError("CANCELLED", message);
}

function boundedInteger(value, fallback, minimum, maximum, name) {
  const number = value === undefined || value === null ? fallback : Number(value);
  if (!Number.isInteger(number) || number < minimum || number > maximum) {
    throw new RemoteError("INVALID_ARGUMENT", `${name} must be between ${minimum} and ${maximum}`);
  }
  return number;
}

function trackTop(list, item, limit, compare) {
  let index = list.length;
  while (index > 0 && compare(item, list[index - 1]) < 0) index -= 1;
  if (index < limit) {
    list.splice(index, 0, item);
    if (list.length > limit) list.pop();
  }
}

export async function directoryUsage(session, remotePath, {
  maxDepth = DEFAULT_USAGE_DEPTH,
  maxEntries = DEFAULT_USAGE_ENTRIES,
  maxTop = DEFAULT_TOP_ITEMS,
  signal,
} = {}) {
  const depthLimit = boundedInteger(maxDepth, DEFAULT_USAGE_DEPTH, 0, MAX_USAGE_DEPTH, "maxDepth");
  const entryLimit = boundedInteger(maxEntries, DEFAULT_USAGE_ENTRIES, 1, MAX_USAGE_ENTRIES, "maxEntries");
  const topLimit = boundedInteger(maxTop, DEFAULT_TOP_ITEMS, 1, MAX_TOP_ITEMS, "maxTop");
  throwIfAborted(signal, "Remote directory usage calculation was cancelled");
  const startedAt = Date.now();
  const target = await resolveSafePath(session.api, session.rootReal, remotePath || ".", {
    followFinal: true,
    mustExist: true,
    allowRoot: true,
  });
  const rootStats = await session.api.stat(target.opPath);
  if (entryTypeFromMode(rootStats.mode) !== "directory") {
    throw new RemoteError("NOT_A_DIRECTORY", "Directory usage requires a directory path", {
      path: target.rel,
    });
  }
  const topFiles = [];
  const topDirectories = [];
  const warnings = [];
  const truncationReasons = new Set();
  let totalBytes = 0;
  let totalFiles = 0;
  let totalDirectories = 0;
  let entriesVisited = 0;
  let symlinksSkipped = 0;
  let specialSkipped = 0;
  let truncated = false;

  const displayPath = (scanRelative) => {
    if (target.rel === ".") return scanRelative;
    return scanRelative === "." ? target.rel : posix.join(target.rel, scanRelative);
  };
  const visit = async (absoluteDirectory, scanRelative, depth) => {
    if (entriesVisited >= entryLimit) {
      truncated = true;
      truncationReasons.add("max-entries");
      return { bytes: 0, files: 0 };
    }
    let listing;
    try {
      listing = await session.api.readdir(absoluteDirectory);
    } catch (error) {
      const mapped = mapSftpError(error, absoluteDirectory);
      if (depth === 0) throw mapped;
      warnings.push({
        path: displayPath(scanRelative),
        code: mapped.code,
        message: String(mapped.message || "Could not list directory").slice(0, 300),
      });
      return { bytes: 0, files: 0 };
    }
    let bytes = 0;
    let files = 0;
    for (const item of listing) {
      throwIfAborted(signal, "Remote directory usage calculation was cancelled");
      const name = item?.filename;
      if (!name || name === "." || name === "..") continue;
      const childRelative = scanRelative === "." ? name : posix.join(scanRelative, name);
      if (name.includes("/") || name.includes("\\") || name.includes("\0")) {
        warnings.push({
          path: displayPath(scanRelative),
          code: "INVALID_PATH",
          message: "Skipped an unsafe remote entry name",
        });
        continue;
      }
      if (entriesVisited >= entryLimit) {
        truncated = true;
        truncationReasons.add("max-entries");
        break;
      }
      entriesVisited += 1;
      const childAbsolute = posix.join(absoluteDirectory, name);
      let attrs = item.attrs;
      if (!attrs || typeof attrs.mode !== "number") {
        try {
          attrs = await session.api.lstat(childAbsolute);
        } catch (error) {
          const mapped = mapSftpError(error, childAbsolute);
          warnings.push({
            path: displayPath(childRelative),
            code: mapped.code,
            message: String(mapped.message || "Could not inspect entry").slice(0, 300),
          });
          continue;
        }
      }
      const type = entryTypeFromMode(attrs.mode, item.longname || "");
      if (type === "symlink") {
        symlinksSkipped += 1;
        continue;
      }
      if (type === "directory") {
        totalDirectories += 1;
        if (depth >= depthLimit) {
          truncated = true;
          truncationReasons.add("max-depth");
          continue;
        }
        if (entriesVisited >= entryLimit) {
          truncated = true;
          truncationReasons.add("max-entries");
          break;
        }
        const sub = await visit(childAbsolute, childRelative, depth + 1);
        bytes += sub.bytes;
        files += sub.files;
        trackTop(
          topDirectories,
          { path: displayPath(childRelative), bytes: sub.bytes, files: sub.files },
          topLimit,
          (left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path),
        );
        continue;
      }
      if (type !== "file") {
        specialSkipped += 1;
        continue;
      }
      const rawSize = Number(attrs.size);
      const size = Number.isSafeInteger(rawSize) && rawSize > 0 ? rawSize : 0;
      totalBytes += size;
      totalFiles += 1;
      bytes += size;
      files += 1;
      trackTop(
        topFiles,
        { path: displayPath(childRelative), bytes: size },
        topLimit,
        (left, right) => right.bytes - left.bytes || left.path.localeCompare(right.path),
      );
    }
    return { bytes, files };
  };

  await visit(target.opPath, ".", 0);
  const reasons = [...truncationReasons];
  return {
    connectionId: session.connectionId,
    workspaceId: session.workspaceId,
    path: target.rel,
    totalBytes,
    totalFiles,
    totalDirectories,
    entriesVisited,
    symlinksSkipped,
    specialFilesSkipped: specialSkipped,
    topFiles,
    topDirectories,
    warnings,
    warningCount: warnings.length,
    truncated: truncated || warnings.length > 0,
    truncationReasons: reasons,
    partial: warnings.length > 0,
    limits: { maxDepth: depthLimit, maxEntries: entryLimit, maxTop: topLimit },
    notice: truncated
      ? "Directory usage stopped at a configured limit; totals cover only the inspected portion."
      : warnings.length > 0
        ? "Some remote entries could not be inspected; totals are partial."
        : null,
    durationMs: Date.now() - startedAt,
  };
}

export function sanitizeProcessCommandLine(value, maxChars = MAX_PROCESS_COMMAND_LINE_CHARS) {
  let text = String(value || "").replace(/[\r\n\t]+/gu, " ").trim();
  if (!text) return null;
  text = text.replace(
    /((?:--?|\/)[A-Za-z0-9_-]*(?:password|passwd|passphrase|token|secret|api[-_]?key|access[-_]?key|credential|authorization|auth)(?=[-_=:\s]|$)[A-Za-z0-9_-]*[=:])(?:"[^"]*"|'[^']*'|[^\s]+)/giu,
    "$1[REDACTED]",
  );
  text = text.replace(
    /((?:--?|\/)[A-Za-z0-9_-]*(?:password|passwd|passphrase|token|secret|api[-_]?key|access[-_]?key|credential|authorization|auth)(?=[-_=:\s]|$)[A-Za-z0-9_-]*\s+)(?:"[^"]*"|'[^']*'|\S+)/giu,
    "$1[REDACTED]",
  );
  text = text.replace(
    /([?&][A-Za-z0-9_.-]*(?:password|passwd|passphrase|token|secret|api[-_]?key|access[-_]?key|credential|authorization|auth)(?==)=)[^&#\s]+/giu,
    "$1[REDACTED]",
  );
  text = text.replace(
    /(\b[A-Za-z0-9_]*(?:PASSWORD|PASSWD|PASSPHRASE|TOKEN|SECRET|API_KEY|ACCESS_KEY|CREDENTIAL|AUTHORIZATION|AUTH)(?=[_=]|$)[A-Za-z0-9_]*=)(?:"[^"]*"|'[^']*'|[^\s&]+)/giu,
    "$1[REDACTED]",
  );
  text = text.replace(/\b(Authorization\s*:\s*)(Basic|Bearer)\s+\S+/giu, "$1$2 [REDACTED]");
  text = text.replace(
    /((?:^|\s)(?:password|passwd|passphrase|token|secret|api[-_]?key|access[-_]?key|credential)\s*:\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/giu,
    "$1[REDACTED]",
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/-]+=*/giu, "Bearer [REDACTED]");
  text = text.replace(/([A-Za-z][A-Za-z0-9+.-]*:\/\/)[^/@\s]+@/gu, "$1[REDACTED]@");
  const chars = Array.from(text);
  if (chars.length > maxChars) return `${chars.slice(0, maxChars).join("")}…`;
  return text;
}

function parseOptionalNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function parsePosixProcessList(stdout, { includeCommandLine = false } = {}) {
  const entries = [];
  const skippedLines = [];
  const lines = String(stdout || "").split(/\r?\n/u);
  const pattern = includeCommandLine
    ? /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s+(.*)$/u
    : /^\s*(\d+)\s+(\d+)\s+(\S+)\s+([\d.]+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/u;
  for (let lineNumber = 0; lineNumber < lines.length; lineNumber += 1) {
    const line = lines[lineNumber];
    if (!line.trim()) continue;
    const match = pattern.exec(line);
    if (!match) {
      if (skippedLines.length < 20) skippedLines.push(lineNumber + 1);
      continue;
    }
    const rssKb = Number(match[6]);
    const commandLine = includeCommandLine ? sanitizeProcessCommandLine(match[9]) : null;
    entries.push({
      pid: Number(match[1]),
      ppid: Number(match[2]),
      user: match[3].slice(0, 100),
      cpuPercent: parseOptionalNumber(match[4]),
      memoryPercent: parseOptionalNumber(match[5]),
      rssBytes: Number.isSafeInteger(rssKb) && rssKb >= 0 ? rssKb * 1024 : null,
      cpuTimeMs: null,
      elapsed: match[7].slice(0, 40),
      name: match[8].slice(0, MAX_PROCESS_NAME_CHARS),
      commandLine,
      commandLineRedacted: includeCommandLine,
      startedAt: null,
    });
  }
  return { entries, skippedLines };
}

export function parseWindowsProcessList(stdout, { includeCommandLine = false } = {}) {
  const text = String(stdout || "").trim();
  if (!text) return { entries: [], skippedLines: [] };
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new RemoteError("PROCESS_LIST_PARSE_FAILED", "PowerShell returned invalid process JSON");
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const entries = [];
  const skippedLines = [];
  for (let index = 0; index < items.length; index += 1) {
    const item = items[index];
    const pid = Number(item?.ProcessId);
    if (!Number.isSafeInteger(pid) || pid < 0) {
      if (skippedLines.length < 20) skippedLines.push(index + 1);
      continue;
    }
    const kernelTicks = Number(item?.KernelModeTime || 0);
    const userTicks = Number(item?.UserModeTime || 0);
    const cpuTicks = Number.isFinite(kernelTicks) && Number.isFinite(userTicks)
      ? kernelTicks + userTicks
      : null;
    const workingSet = Number(item?.WorkingSetSize);
    const commandLine = includeCommandLine
      ? sanitizeProcessCommandLine(item?.CommandLine)
      : null;
    entries.push({
      pid,
      ppid: Number.isSafeInteger(Number(item?.ParentProcessId)) ? Number(item.ParentProcessId) : null,
      user: null,
      cpuPercent: null,
      memoryPercent: null,
      rssBytes: Number.isSafeInteger(workingSet) && workingSet >= 0 ? workingSet : null,
      cpuTimeMs: cpuTicks === null ? null : Math.round(cpuTicks / 10000),
      elapsed: null,
      name: String(item?.Name || "").slice(0, MAX_PROCESS_NAME_CHARS) || "unknown",
      commandLine,
      commandLineRedacted: includeCommandLine,
      startedAt: null,
    });
  }
  return { entries, skippedLines };
}

function windowsProcessScript(includeCommandLine) {
  const properties = [
    "ProcessId",
    "ParentProcessId",
    "Name",
    "WorkingSetSize",
    "KernelModeTime",
    "UserModeTime",
    ...(includeCommandLine ? ["CommandLine"] : []),
  ].join(",");
  return [
    "$ErrorActionPreference='Stop'",
    `Get-CimInstance Win32_Process | Select-Object ${properties} | ConvertTo-Json -Compress`,
  ].join("; ");
}

export function buildProcessListCommand(platformInfo, includeCommandLine = false) {
  if (platformInfo?.platform === "windows") {
    const script = windowsProcessScript(includeCommandLine === true);
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    return {
      command: `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
      parser: "windows",
    };
  }
  if (platformInfo?.platform === "posix") {
    const columns = includeCommandLine
      ? "pid=,ppid=,user=,pcpu=,pmem=,rss=,etime=,comm=,args="
      : "pid=,ppid=,user=,pcpu=,pmem=,rss=,etime=,comm=";
    return {
      command: `ps -ww -eo ${columns}`,
      parser: "posix",
    };
  }
  throw new RemoteError(
    "PROCESS_LIST_UNSUPPORTED",
    "Remote process listing is not available on this platform",
    { platform: platformInfo?.platform || "unknown" },
  );
}

function processFailure(result, stage = "process-list") {
  if (result?.cancelled) {
    throw new RemoteError("CANCELLED", "Remote process listing was cancelled");
  }
  if (result?.timedOut) {
    throw new RemoteError("PROCESS_LIST_TIMEOUT", "Remote process listing timed out", { stage });
  }
  if (result?.connectionLost) {
    throw new RemoteError("SSH_CONNECTION_LOST", result.failureReason || "SSH connection was lost");
  }
  const stderr = String(result?.stderr || "");
  if (
    result?.exitCode === 127 ||
    result?.exitCode === 9009 ||
    /not found|not recognized|no such file/i.test(stderr)
  ) {
    throw new RemoteError(
      "PROCESS_LIST_UNSUPPORTED",
      "The remote host does not provide a supported process listing tool",
      { exitCode: result?.exitCode ?? null, stderr: stderr.slice(-1000) || undefined },
    );
  }
  throw new RemoteError("PROCESS_LIST_FAILED", "Remote process listing failed", {
    exitCode: result?.exitCode ?? null,
    stderr: stderr.slice(-1000) || undefined,
  });
}

export class RemoteInspectionService {
  constructor({ manager }) {
    this.manager = manager;
  }

  async directoryUsage(targetId, remotePath = ".", {
    maxDepth = DEFAULT_USAGE_DEPTH,
    maxEntries = DEFAULT_USAGE_ENTRIES,
    maxTop = DEFAULT_TOP_ITEMS,
    signal,
  } = {}) {
    return this.manager.directoryUsage(targetId, remotePath, {
      maxDepth,
      maxEntries,
      maxTop,
      signal,
    });
  }

  async processList(targetId, {
    includeCommandLine = false,
    sort = "cpu",
    maxEntries = DEFAULT_PROCESS_ENTRIES,
    timeoutMs = DEFAULT_PROCESS_TIMEOUT_MS,
    signal,
  } = {}) {
    const limit = boundedInteger(maxEntries, DEFAULT_PROCESS_ENTRIES, 1, MAX_PROCESS_ENTRIES, "maxEntries");
    const timeout = boundedInteger(timeoutMs, DEFAULT_PROCESS_TIMEOUT_MS, 1000, MAX_PROCESS_TIMEOUT_MS, "timeoutMs");
    if (!["cpu", "memory", "pid"].includes(sort)) {
      throw new RemoteError("INVALID_ARGUMENT", "sort must be cpu, memory, or pid");
    }
    if (typeof includeCommandLine !== "boolean") {
      throw new RemoteError("INVALID_ARGUMENT", "includeCommandLine must be a boolean");
    }
    const platformInfo = await this.manager.getPlatformInfo(targetId);
    const { command, parser } = buildProcessListCommand(platformInfo, includeCommandLine);
    const result = await this.manager.exec(targetId, command, {
      mode: "shell",
      cwd: ".",
      timeoutMs: timeout,
      maxOutputBytes: MAX_PROCESS_OUTPUT_BYTES,
      signal,
    });
    if (!result?.ok || result.exitCode !== 0) processFailure(result);
    const parsed = parser === "windows"
      ? parseWindowsProcessList(result.stdout, { includeCommandLine })
      : parsePosixProcessList(result.stdout, { includeCommandLine });
    const totalProcessCount = parsed.entries.length;
    const sorted = [...parsed.entries].sort((left, right) => {
      if (sort === "pid") return left.pid - right.pid;
      if (sort === "memory") {
        return (right.rssBytes ?? -1) - (left.rssBytes ?? -1) || left.pid - right.pid;
      }
      return (right.cpuPercent ?? -1) - (left.cpuPercent ?? -1) ||
        (right.cpuTimeMs ?? -1) - (left.cpuTimeMs ?? -1) ||
        left.pid - right.pid;
    });
    const entries = sorted.slice(0, limit);
    const outputTruncated = Boolean(result.outputTruncated || result.stdoutTruncated);
    const truncated = entries.length < totalProcessCount || outputTruncated || parsed.skippedLines.length > 0;
    return {
      connectionId: result.connectionId || null,
      workspaceId: result.workspaceId || null,
      platform: platformInfo.platform,
      sort,
      entries,
      count: entries.length,
      totalProcessCount,
      commandLineIncluded: includeCommandLine,
      commandLineRedaction: includeCommandLine ? "common-secret-patterns" : "omitted",
      skippedLineCount: parsed.skippedLines.length,
      truncated,
      outputTruncated,
      notice: truncated
        ? "Process output was limited or partially parsed; counts and entries are incomplete."
        : null,
      limits: { maxEntries: limit, timeoutMs: timeout, maxOutputBytes: MAX_PROCESS_OUTPUT_BYTES },
      durationMs: result.durationMs ?? null,
      exitCode: result.exitCode,
    };
  }
}
