// Keep detailed service objects intact for the workbench and explicit details requests.
function defined(values) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

function target({ workspaceId, connectionId, cwd }) {
  return defined({ workspaceId, connectionId, cwd });
}

function execOutcome(result) {
  const { ok, exitCode, durationMs, signal, failureCode, failureReason } = result;
  const flags = {};
  for (const key of ["timedOut", "connectionLost", "cancelled", "outputTruncated", "stdoutTruncated", "stderrTruncated"]) {
    if (result[key]) flags[key] = true;
  }
  return defined({ ok, exitCode, durationMs, ...flags, signal: signal || undefined,
    failureCode: failureCode || undefined, failureReason: failureReason || undefined });
}

function jobSummary(job, withOutput) {
  const { execId, state, log, stdoutTail, stderrTail } = job;
  const active = ["starting", "running", "cancelling"].includes(state);
  return defined({
    ...target(job), execId, state, pty: job.pty || undefined,
    stdoutBytes: job.stdoutBytes, stderrBytes: job.stderrBytes,
    ...(active ? { durationMs: job.durationMs } : execOutcome(job)),
    ...(withOutput && !active ? { stdoutTail, stderrTail } : {}),
    log: log && defined({ totalBytes: log.totalBytes, endOffset: log.endOffset, startOffset: log.startOffset,
      droppedBytes: log.droppedBytes || undefined, truncated: log.truncated || undefined }),
  });
}

function gitSummary(input, result) {
  const { changes, staged, unstaged, untracked, conflicted, branch, clean, truncated } = result;
  const summary = defined({
    ...target(result), isRepository: true, checkoutPath: result.checkoutPath, branch,
    clean: truncated && clean ? null : clean, truncated, notice: result.notice || undefined,
    stderr: result.stderr || undefined,
    counts: { staged: staged.length, unstaged: unstaged.length, untracked: untracked.length,
      conflicted: conflicted.length },
    total: changes.length,
  });
  if (input.summaryOnly) return summary;
  const offset = input.offset ?? 0;
  const page = changes.slice(offset, offset + (input.limit ?? 100));
  const next = offset + page.length;
  return defined({
    ...summary, offset, hasMore: next < changes.length,
    nextOffset: next < changes.length ? next : undefined,
    changes: page.map(change => defined({
      path: change.path, status: change.status, staged: change.staged,
      originalPath: change.originalPath || undefined, similarity: change.similarity ?? undefined,
      modeChanged: change.modeChanged || undefined, submodule: change.submodule || undefined,
      unmerged: change.unmerged || undefined,
    })),
  });
}

function diffSummary(result) {
  const { path, scope, clean, truncated, omittedLines, files, checkoutPath } = result;
  return defined({
    ...target(result), isRepository: true, checkoutPath, path, scope, clean: truncated && clean ? null : clean,
    truncated: truncated || files.some(file => file.lineTruncated || file.truncated),
    omittedLines, notice: result.notice || undefined, stderr: result.stderr || undefined,
    files: files.map(file => ({
      ...file,
      hunks: file.hunks.map(({ lines, ...hunk }) => ({
        ...hunk,
        text: lines.map(line => (line.type === "add" ? "+" : line.type === "del" ? "-" : " ") + line.text).join("\n"),
      })),
    })),
  });
}

function shellQuote(value) {
  const text = String(value);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : `'${text.replace(/'/g, "'\\''")}'`;
}

export function projectResult(name, input, result) {
  if (input.details || !result) return result;
  if (name === "remote_list_workspaces" && result.workspaces) {
    return { ...(result.bound ? { bound: true } : {}), workspaces: result.workspaces.map(({ id, workspaceId, connectionId, name, root, rootReal,
      connected, connectionState, policyMode, pinned, lastUsedAt, lastError }) => ({
      id, workspaceId, connectionId, name, root: rootReal || root, connected, connectionState, policyMode,
      pinned, lastUsedAt, ...(lastError ? { errorCode: lastError.code } : {}),
    })) };
  }
  if (name === "remote_list_directory" && result.entries) {
    return { ...result, entries: result.entries.map(({ name, path, type, size, isDirectory }) =>
      ({ name, path, type, size, isDirectory })) };
  }
  if (name === "remote_git_status" && result.isRepository) return gitSummary(input, result);
  if (name === "remote_git_diff" && result.isRepository) return diffSummary(result);
  if (name === "remote_exec") {
    return {
      ...target(result), remoteCwd: result.remoteCwd, ...execOutcome(result), stdout: result.stdout, stderr: result.stderr,
      ...(result.pty ? { pty: true } : {}),
      ...(result.outputTruncated ? { stdoutBytes: result.stdoutBytes, stderrBytes: result.stderrBytes } : {}),
    };
  }
  if (name === "remote_exec_wait") return { ...result, job: jobSummary(result.job, true) };
  if (["remote_exec_start", "remote_exec_status", "remote_exec_cancel"].includes(name)) {
    return jobSummary(result, false);
  }
  if (name === "remote_exec_log") {
    const { log, ...page } = result;
    if (log?.truncated) page.log = log;
    return page;
  }
  if (name === "remote_search") {
    const { scanned, diagnostics, contentConcurrency, query, glob, contextLines, ...summary } = result;
    if (summary.hasMore) summary.nextOffset = result.offset + result.count;
    if (summary.partial) summary.scanned = scanned;
    return summary;
  }
  return result;
}

function commandText(input) {
  const command = input.mode === "argv"
    ? [input.command, ...(input.args || [])].map(shellQuote).join(" ") : String(input.command);
  return "$ " + (command.length > 180 ? command.slice(0, 179) + "…" : command);
}

export const MAX_ANTIGRAVITY_TEXT_BYTES = 2 * 1024 * 1024;
const COMPACT_TEXT_FIELD_LIMIT = 4096;
const COMPACT_ARRAY_ITEM_LIMIT = 20;

function compactOversizedValue(value, depth = 0) {
  if (typeof value === "string") {
    const bytes = Buffer.byteLength(value, "utf8");
    if (bytes <= COMPACT_TEXT_FIELD_LIMIT) return value;
    return { omitted: true, bytes, chars: value.length };
  }
  if (Array.isArray(value)) {
    if (depth >= 2) return { omitted: true, count: value.length };
    const head = value.slice(0, COMPACT_ARRAY_ITEM_LIMIT).map(item => compactOversizedValue(item, depth + 1));
    return value.length > COMPACT_ARRAY_ITEM_LIMIT
      ? { items: head, totalCount: value.length, omittedCount: value.length - COMPACT_ARRAY_ITEM_LIMIT }
      : head;
  }
  if (value && typeof value === "object") {
    if (depth >= 4) return { omitted: true };
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = compactOversizedValue(item, depth + 1);
    }
    return out;
  }
  return value;
}

// Antigravity delivers only `content` text blocks to the model while sending
// `structuredContent` to MCP App iframes. Serialize projected model-visible
// results into `content` within a hard byte budget without mutating `structuredContent`.
export function antigravityToolResultText(name, input, result, maxBytes = MAX_ANTIGRAVITY_TEXT_BYTES) {
  if (result === null || result === undefined) return toolResultText(name, input, result);
  const serialized = JSON.stringify(result);
  if (serialized === undefined) return toolResultText(name, input, result);
  const actualBytes = Buffer.byteLength(serialized, "utf8");
  if (actualBytes <= maxBytes) return serialized;
  const hint = `Serialized tool output (${actualBytes} bytes) exceeded the Antigravity text content limit (${maxBytes} bytes). Use pagination, line ranges (startLine/endLine), byte windows (offset/length/tailLines), or smaller output limits.`;
  const compacted = typeof result === "object" && !Array.isArray(result)
    ? {
        ...compactOversizedValue(result),
        textContentTruncated: true,
        textContentBytes: actualBytes,
        textContentMaxBytes: maxBytes,
        notice: [result.notice, hint].filter(Boolean).join(" "),
      }
    : {
        summary: toolResultText(name, input, result),
        textContentTruncated: true,
        textContentBytes: actualBytes,
        textContentMaxBytes: maxBytes,
        notice: hint,
      };
  const compactJson = JSON.stringify(compacted);
  if (Buffer.byteLength(compactJson, "utf8") <= maxBytes) return compactJson;
  return JSON.stringify({
    summary: toolResultText(name, input, result),
    textContentTruncated: true,
    textContentBytes: actualBytes,
    textContentMaxBytes: maxBytes,
    notice: hint,
  });
}

export function toolResultText(name, input, result) {
  if (!result) return name.slice(7);
  const job = result.job || result;
  const lines = [];
  if (name === "remote_exec" || name === "remote_exec_start") lines.push(commandText(input));
  if (result.notice) lines.push(result.notice);
  if (result.isRepository === false) lines.push("Not a Git repository");
  if (name === "remote_exec_wait" && result.timedOut) lines.push("Wait timed out. Check job state.");
  if (job.execId) lines.push("后台任务: " + job.execId + " · " + job.state);
  if (Number.isInteger(job.exitCode)) lines.push("退出码: " + job.exitCode);
  if (job.failureReason) lines.push(job.failureReason);
  else if (job.timedOut) lines.push("Command timed out");
  if (job.outputTruncated) lines.push("Output truncated");
  if (name === "remote_exec_log" && result.missedBytes) lines.push("Missed " + result.missedBytes + " bytes");
  if (name === "remote_search") lines.push(result.count + " matches · " + result.backend);
  if (name === "remote_git_status" && result.isRepository) {
    const counts = result.counts;
    const label = input.summaryOnly && counts
      ? `${counts.staged} staged, ${counts.unstaged} unstaged, ${counts.untracked} untracked, ${counts.conflicted} conflicts`
      : (result.total ?? result.changes.length) + " changes";
    lines.push((result.branch?.branch || "HEAD") + " · " + label);
  }
  if (name === "remote_read_file" && result.paged) {
    const range = result.shownLines ? "L" + result.startLine + "-" + result.endLine : "EOF";
    return result.path + " " + range + (result.truncated ? " · truncated" : result.hasMore ? " · more" : "");
  }
  if (result.partial && !result.notice) lines.push("Partial result");
  if (result.truncated && !result.notice && !(name === "remote_search" && result.hasMore)) lines.push("Truncated");
  if (result.hasMore) lines.push("More results available");
  if (name === "remote_read_file") lines.push(result.path);
  if (!lines.length) {
    const rows = result.workspaces || result.entries || result.files || result.commits || result.branches || result.matches;
    lines.push([name.slice(7), result.path, Array.isArray(rows) ? rows.length + " items" : ""].filter(Boolean).join(" · "));
  }
  return lines.join("\n");
}
