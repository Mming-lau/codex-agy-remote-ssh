import { RemoteError } from "../errors.mjs";
import { defineHandlers } from "./common.mjs";

function validateSearchWorkspace(runtime, targetId, searchId) {
  const job = runtime.searchJobs.jobs.get(searchId);
  if (!job) return;
  if (job.workspaceId !== targetId) {
    throw new RemoteError(
      "SEARCH_JOB_WORKSPACE_MISMATCH",
      "The search job belongs to a different remote workspace",
      {
        searchId,
        workspaceId: targetId,
        actualWorkspaceId: job.workspaceId,
      },
    );
  }
}

function searchJobView(runtime, targetId, searchId) {
  validateSearchWorkspace(runtime, targetId, searchId);
  return runtime.searchJobs.status(searchId, { offset: 0, limit: 50 });
}

const listDirectory = ({ runtime, input, context, request }) => runtime.manager.listDirectory(
  request.targetId,
  input.path || ".",
  {
    includeHidden: input.includeHidden === true,
    limit: input.limit ?? (input.offset !== undefined || input.cursor ? 200 : undefined),
    cursor: input.cursor,
    offset: input.offset,
    signal: context.signal,
  },
);

const browseDirectories = ({ runtime, input, request }) => runtime.manager.browseDirectories(
  request.targetId,
  input.path || "~",
  { includeHidden: input.includeHidden === true },
);

const readFile = async ({ runtime, input, context, request }) => {
  const paged = input.startLine !== undefined
    || input.endLine !== undefined
    || input.maxLines !== undefined;
  const window = input.offset !== undefined || input.length !== undefined || input.tailLines !== undefined
    ? { offset: input.offset, length: input.length, tailLines: input.tailLines, follow: input.follow, followCursor: input.followCursor } : undefined;
  if (window && paged) throw new RemoteError("INVALID_ARGUMENT", "Line pages cannot be combined with byte windows or tailLines");
  const read = await runtime.manager.readFile(request.targetId, input.path, {
    encoding: input.encoding || "utf8",
    window,
    lines: paged ? input : undefined,
    maxBytes: input.maxBytes ?? (window ? input.length ?? 131072 : undefined) ?? (paged ? 10 * 1024 * 1024 : undefined),
    signal: context.signal,
  });
  if (!paged || read.paged) return read;
  if (read.encoding === "base64") {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      "Line paging is unavailable for base64 reads",
    );
  }
  const lines = read.content.split("\n").map((line) => line.replace(/\r$/u, ""));
  if (lines.at(-1) === "") lines.pop();
  const startLine = input.startLine ?? 1;
  const maxLines = input.maxLines ?? 2000;
  let endLine = input.endLine ?? startLine + maxLines - 1;
  if (!Number.isInteger(startLine) || startLine < 1) {
    throw new RemoteError("INVALID_ARGUMENT", "startLine must be a positive integer");
  }
  if (!Number.isInteger(endLine) || endLine < startLine) {
    throw new RemoteError("INVALID_ARGUMENT", "endLine must be at least startLine");
  }
  if (endLine - startLine + 1 > maxLines) endLine = startLine + maxLines - 1;
  const selected = lines.slice(startLine - 1, endLine);
  const content = selected
    .map((line, index) => `${String(startLine + index).padStart(6)}\t${line}`)
    .join("\n");
  return {
    ...read,
    content,
    paged: true,
    startLine,
    endLine: selected.length ? startLine + selected.length - 1 : null,
    totalLines: lines.length,
    shownLines: selected.length,
  };
};

const statPath = ({ runtime, input, context, request }) => runtime.manager.statPath(
  request.targetId, input.path, { includeRevision: input.includeRevision, signal: context.signal },
);

const writeFile = ({ runtime, input, context, request }) => {
  return runtime.manager.writeFile(request.targetId, input.path, input.content, {
    encoding: input.encoding || "utf8",
    expectedRevision: input.expectedRevision,
    createParents: input.createParents !== false,
    signal: context.signal,
  });
};

const edit = ({ runtime, input, context, request }) => {
  const { path: remotePath, oldText, newText } = input;
  if (input.replaceAll === true && input.count !== undefined) {
    throw new RemoteError("INVALID_ARGUMENT", "Use either replaceAll or count, not both");
  }
  return runtime.manager.editFile(request.targetId, remotePath, {
    oldText,
    newText,
    expectedRevision: input.expectedRevision,
    replaceAll: input.replaceAll === true,
    count: input.count,
    encoding: input.encoding || "utf8",
    signal: context.signal,
  });
};

const createDirectory = ({ runtime, input, context, request }) => runtime.manager.createDirectory(
  request.targetId,
  input.path,
  {
    createParents: input.createParents !== false,
    signal: context.signal,
  },
);

const movePath = async ({ runtime, input, context, request }) => {
  const { source, target } = input;
  const moved = await runtime.manager.movePath(request.targetId, source, target, {
    overwrite: input.overwrite === true,
    createParents: input.createParents !== false,
    signal: context.signal,
  });
  await runtime.audit.record("file.move", {
    workspaceId: request.targetId,
    source,
    target,
    overwrite: input.overwrite === true,
    result: "completed",
  });
  return moved;
};

const deletePath = async ({ runtime, input, context, request }) => {
  const deleted = await runtime.manager.deletePath(request.targetId, input.path, {
    recursive: input.recursive === true,
    confirm: input.confirm === true,
    signal: context.signal,
  });
  await runtime.audit.record("file.delete", {
    workspaceId: request.targetId,
    path: input.path,
    recursive: input.recursive === true,
    removed: deleted.removedCount ?? deleted.removed ?? null,
  });
  return deleted;
};

function searchOptions(input, defaultLimit) {
  return {
    path: input.path || ".",
    mode: input.mode || "both",
    caseSensitive: input.caseSensitive === true,
    patternSyntax: input.patternSyntax ?? "literal",
    glob: input.glob ?? null,
    contextLines: input.contextLines ?? 0,
    includeHidden: input.includeHidden === true,
    maxResults: input.maxResults ?? defaultLimit,
    maxDepth: input.maxDepth ?? 8,
    maxFileBytes: input.maxFileBytes ?? 512 * 1024,
    maxEntries: input.maxEntries ?? 5000,
    maxContentBytes: input.maxContentBytes ?? 32 * 1024 * 1024,
    contentConcurrency: input.contentConcurrency ?? 4,
    ignorePatterns: input.ignorePatterns || [],
    useDefaultIgnores: input.useDefaultIgnores !== false,
    useShellTools: input.useShellTools !== false,
    maxDurationMs: input.maxDurationMs ?? 30000,
  };
}

const search = ({ runtime, input, context, request }) =>
  runtime.manager.search(request.targetId, input.query, {
    ...searchOptions(input, 50), offset: input.offset ?? 0, cursor: input.cursor, signal: context.signal,
  });

const searchStart = ({ runtime, input, request }) => {
  const job = runtime.searchJobs.start(request.targetId, input.query, searchOptions(input, 200));
  return searchJobView(runtime, request.targetId, job.searchId);
};

const searchStatus = ({ runtime, input, request }) => {
  validateSearchWorkspace(runtime, request.targetId, input.searchId);
  return runtime.searchJobs.status(input.searchId, {
    offset: input.offset ?? 0,
    limit: input.limit ?? 50,
  });
};

const searchCancel = ({ runtime, input, request }) => {
  validateSearchWorkspace(runtime, request.targetId, input.searchId);
  return runtime.searchJobs.cancel(input.searchId);
};

const searchRetry = ({ runtime, input, request }) => {
  validateSearchWorkspace(runtime, request.targetId, input.searchId);
  const job = runtime.searchJobs.retry(input.searchId);
  return searchJobView(runtime, request.targetId, job.searchId);
};

const copyPath = ({ runtime, input, context, request }) => runtime.manager.copyPath(
  request.targetId,
  input.source,
  input.target,
  {
    recursive: input.recursive === true,
    createParents: input.createParents !== false,
    overwrite: input.overwrite === true,
    confirm: input.confirm === true,
    expectedTargetRevision: input.expectedTargetRevision,
    skipSymlinks: input.skipSymlinks === true,
    verifySource: input.verifySource !== false,
    maxBytes: input.maxBytes,
    maxEntries: input.maxEntries,
    maxDepth: input.maxDepth,
    signal: context.signal,
  },
);

const editBatch = ({ runtime, input, context, request }) => runtime.manager.editFileBatch(
  request.targetId,
  input.path,
  {
    replacements: input.replacements,
    expectedRevision: input.expectedRevision,
    encoding: input.encoding || "utf8",
    signal: context.signal,
  },
);

export const FILESYSTEM_TOOL_HANDLERS = defineHandlers([
  ["remote_list_directory", listDirectory],
  ["remote_browse_directories", browseDirectories],
  ["remote_read_file", readFile],
  ["remote_stat", statPath],
  ["remote_write_file", writeFile],
  ["remote_edit", edit],
  ["remote_create_directory", createDirectory],
  ["remote_move_path", movePath],
  ["remote_delete_path", deletePath],
  ["remote_search", search],
  ["remote_search_start", searchStart],
  ["remote_search_status", searchStatus],
  ["remote_search_cancel", searchCancel],
  ["remote_search_retry", searchRetry],
  ["remote_copy_path", copyPath],
  ["remote_edit_batch", editBatch],
]);
