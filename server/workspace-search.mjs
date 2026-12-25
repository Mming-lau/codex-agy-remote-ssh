import { randomUUID } from "node:crypto";
import { posix } from "node:path";
import { RemoteError, mapSftpError } from "./errors.mjs";
import { entryTypeFromMode, isDirectoryMode, resolveSafePath } from "./path-guard.mjs";
import { isWithinRoot } from "./util.mjs";
import { runBounded } from "./bounded-concurrency.mjs";
import {
  compileNameGlob,
  compileSearchMatcher,
  searchFileContent,
} from "./search-file.mjs";
import {
  DEFAULT_SHELL_IGNORE_PATTERNS,
  buildRipgrepArgs,
  buildGrepArgs,
  parseGrepBatch,
  isProtectedSearchPath,
  parseRipgrepJsonLines,
} from "./shell-search.mjs";

export const HARD_MAX_SEARCH_CONCURRENCY = 8;
const DEFAULT_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SEARCH_FILE_BYTES = 64 * 1024 * 1024;
const DEFAULT_SEARCH_CONTENT_BYTES = 32 * 1024 * 1024;
const MAX_SEARCH_CONTENT_BYTES = 256 * 1024 * 1024;
const DEFAULT_SEARCH_ENTRIES = 5000;
const MAX_SEARCH_ENTRIES = 100000;
const MAX_SEARCH_IGNORE_PATTERNS = 100;
const DEFAULT_SEARCH_IGNORE_PATTERNS = Object.freeze([
  ...DEFAULT_SHELL_IGNORE_PATTERNS,
]);

// Each transport owns a small, short-lived set of opt-in search snapshots.
const snapshots = new WeakMap();
const rgMissingUntil = new WeakMap();

export function invalidateSearchPages(api) {
  snapshots.delete(api);
}

function snapshotPage(api, scope, cursor, size, now, result) {
  let pages = snapshots.get(api);
  let id, offset;
  if (result) {
    if (result.count <= size) return result;
    if (!pages) snapshots.set(api, pages = new Map());
    if (pages.size >= 4) pages.delete(pages.keys().next().value);
    id = randomUUID();
    offset = 0;
    pages.set(id, { scope, result, expires: now + 60000 });
    setTimeout(() => pages.delete(id), 60000).unref();
  } else {
    const parts = /^([a-f0-9-]{36})\.(\d{1,3})$/u.exec(cursor);
    id = parts?.[1];
    offset = Number(parts?.[2]);
    const saved = pages?.get(id);
    if (!saved || saved.scope !== scope || now >= saved.expires || !(offset > 0 && offset < saved.result.count)) {
      throw new RemoteError("SEARCH_CURSOR_EXPIRED", "Search snapshot unavailable. Restart with cursor='start'.");
    }
    result = saved.result;
  }
  const matches = result.matches.slice(offset, offset + size);
  const next = offset + matches.length;
  const hasMore = next < result.count || result.hasMore;
  return {
    ...result, matches, offset, count: matches.length, hasMore, snapshot: true,
    durationMs: offset ? 0 : result.durationMs,
    ...(next < result.count ? { nextCursor: id + "." + next } : {}),
    ...(hasMore ? { nextOffset: next } : {}),
  };
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new RemoteError("CANCELLED", "Operation was cancelled");
  }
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

export async function searchWorkspace(manager,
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
    maxResults: pageSize = 50,
    cursor = null,
    maxDepth = 8,
    maxFileBytes = DEFAULT_SEARCH_FILE_BYTES,
    maxEntries = DEFAULT_SEARCH_ENTRIES,
    maxContentBytes = DEFAULT_SEARCH_CONTENT_BYTES,
    contentConcurrency = manager.maxSearchConcurrency,
    offset = 0,
    ignorePatterns = [],
    useDefaultIgnores = true,
    useShellTools = true,
    maxDurationMs = 30000,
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
  if (cursor !== null && (typeof cursor !== "string" || !cursor || cursor.length > 48 || offset !== 0)) {
    throw new RemoteError("INVALID_ARGUMENT", "Use a search cursor without offset.");
  }
  const maxResults = cursor ? 200 : pageSize;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 200) {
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
    manager.maxSearchConcurrency,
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
  const globMatchers = glob?.split(",").map(value => value.trim()).filter(Boolean).map(compileNameGlob) || [];
  const matchers = [
    ...(useDefaultIgnores === false ? [] : DEFAULT_SEARCH_IGNORE_PATTERNS),
    ...ignorePatterns,
  ].map(compileSearchIgnore);

  return manager._withWorkspace(connectionId, async (session) => {
    throwIfAborted(signal);
    const scope = cursor && JSON.stringify([session.connectionId, session.workspaceId, session.rootReal,
      searchPath, query, mode, caseSensitive, patternSyntax, glob, contextLines, includeHidden, maxDepth,
      maxFileBytes, maxEntries, maxContentBytes, effectiveContentConcurrency, ignorePatterns,
      useDefaultIgnores, useShellTools, maxDurationMs]);
    if (cursor && cursor !== "start") return snapshotPage(session.api, scope, cursor, pageSize, manager.now());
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

    const matches = [];
    let shellAvailable = useShellTools && mode !== "names" && contextLines === 0 &&
      patternSyntax === "literal" && !/[\r\n]/u.test(query) && typeof manager._detectSessionPlatform === "function";
    let shellTool = shellAvailable && rgMissingUntil.get(session.api) > Date.now() ? "grep" : "rg";
    let backend = "sftp";
    const scanned = {
      directories: 0,
      files: 0,
      contentBytes: 0,
      entries: 0,
      ignored: 0,
      unreadableFiles: 0,
      unreadableDirectories: 0,
    };
    const diagnostics = { directoryMs: 0, rgBatches: 0, grepBatches: 0, sftpFiles: 0, fallback: null };
    if (shellTool === "grep") diagnostics.fallback = "rg-missing-cached";
    const limits = new Set();
    const startedAtMs = manager.now();
    const deadlineAtMs = startedAtMs + maxDurationMs;
    const timeBudgetExhausted = () => manager.now() >= deadlineAtMs;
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
          partialMatches: matches.slice(0, maxResults).map((match) => ({ ...match })),
          offset,
          scanned: { ...scanned },
          truncatedReasons: [...limits],
          durationMs: Math.max(0, manager.now() - startedAtMs),
        });
      } catch {
        // A progress observer must not be able to break the search operation.
      }
    };
    const addMatch = (match) => {
      if (seenMatches >= offset && matches.length <= maxResults) matches.push(match);
      seenMatches += 1;
    };

    while (
      queueHead < queue.length &&
      matches.length <= maxResults &&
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
      // Overlap directory round trips, but consume in BFS order for stable pages.
      // Never leave outstanding reads behind when cancelled or over budget.
      if (!queue[queueHead].read) {
        const beforeListing = Date.now();
        const group = queue.slice(queueHead, queueHead + effectiveContentConcurrency);
        await runBounded(group, { concurrency: effectiveContentConcurrency, signal }, async item => {
          try {
            item.read = { listing: await session.api.readdir(item.abs) };
          } catch (error) {
            item.read = { error };
          }
        });
        diagnostics.directoryMs += Math.max(0, Date.now() - beforeListing);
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
      const { listing, error } = directory.read;
      if (error) {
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
        if (matches.length > maxResults) {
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
        if (globMatchers.length && !globMatchers.some(match => match(name))) continue;
        scanned.files += 1;

        if (mode !== "content") {
          if (contentMatcher.test(name)) {
            addMatch({ path: childRel, type: "name", name, entryType: type });
            if (matches.length > maxResults) {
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
          contentTasks.push({ childAbs, childRel, name, size: item.attrs?.size });
        }
        if (pendingYield % 16 === 0) progress();
      }
      if (contentTasks.length) {
        // Apply identical traversal, ordering and scan limits before choosing a reader.
        // Bound intermediate results even for large directories and late pages.
        for (let first = 0; first < contentTasks.length && matches.length <= maxResults;) {
          const batchSize = shellAvailable && maxFileBytes * 32 <= maxContentBytes - scanned.contentBytes ? 32 : 16;
          const batch = contentTasks.slice(first, first + batchSize);
          first += batch.length;
          const perFileLimit = Math.max(1, offset + maxResults + 1 - seenMatches);
          const reservation = batch.length * maxFileBytes;
          let fast = null;
          if (shellAvailable && batch.length >= 3 && reservation <= maxContentBytes - scanned.contentBytes &&
              batch.every(item => Number.isSafeInteger(item.size) && item.size >= 0 && /^[a-zA-Z0-9_.-]+$/u.test(item.name)) &&
              deadlineAtMs - manager.now() > 300) {
            try {
              shellAvailable = (await manager._detectSessionPlatform(session)).platform === "posix";
              if (shellAvailable && shellTool === "rg") {
                const args = buildRipgrepArgs({ query, caseSensitive, includeHidden, maxFileBytes,
                  maxResults: perFileLimit, useDefaultIgnores: false });
                args.unshift("--no-config", "--max-depth", "1", ...batch.flatMap(item => ["--glob", "/" + item.name]));
                diagnostics.rgBatches++;
                const result = await manager.exec(connectionId, "rg", { mode: "argv", args, cwd: directory.rel,
                  timeoutMs: Math.max(250, deadlineAtMs - manager.now()), maxOutputBytes: 2 * 1024 * 1024, signal });
                if (result.cancelled || result.connectionLost) throw new RemoteError(
                  result.cancelled ? "CANCELLED" : "SSH_CONNECTION_LOST", "Search interrupted");
                const parsed = parseRipgrepJsonLines(result.stdout, directory.rel);
                if (!result.timedOut && !result.outputTruncated && !result.stderr &&
                    Number.isSafeInteger(parsed.bytesSearched) && parsed.bytesSearched >= 0 && parsed.bytesSearched <= reservation &&
                    ((result.exitCode === 0 && parsed.valid && parsed.matches.length) ||
                     (result.exitCode === 1 && !parsed.matches.length && (parsed.valid || !result.stdout))) &&
                    parsed.matches.every(hit => batch.some(task => task.childRel === hit.path))) {
                  fast = batch.map(task => ({ task, result: { matches: parsed.matches.filter(hit => hit.path === task.childRel) } }));
                  scanned.contentBytes += parsed.bytesSearched;
                  backend = "ripgrep";
                } else if (result.exitCode === 127 && !result.timedOut && !result.outputTruncated) {
                  diagnostics.fallback = "rg-missing";
                  rgMissingUntil.set(session.api, Date.now() + 60000);
                  shellTool = "grep";
                } else {
                  diagnostics.fallback = "rg-unverified";
                  // Unknown output cannot establish how much of this batch was read.
                  scanned.contentBytes += reservation;
                  shellAvailable = false;
                }
              }
              if (shellAvailable && shellTool === "grep" && deadlineAtMs - manager.now() > 300) {
                const args = buildGrepArgs(batch, query, caseSensitive, maxFileBytes, perFileLimit);
                if (args) {
                  diagnostics.grepBatches++;
                  const result = await manager.exec(connectionId, "find", {
                    mode: "argv", args, cwd: directory.rel, env: { LC_ALL: "C", GREP_OPTIONS: "" },
                    timeoutMs: Math.max(250, deadlineAtMs - manager.now()), maxOutputBytes: 2 * 1024 * 1024, signal,
                  });
                  if (result.cancelled || result.connectionLost) throw new RemoteError(
                    result.cancelled ? "CANCELLED" : "SSH_CONNECTION_LOST", "Search interrupted");
                  fast = parseGrepBatch(result, batch, contentMatcher, perFileLimit);
                  if (fast) {
                    scanned.contentBytes += batch.reduce((sum, item) => sum + item.size, 0);
                    backend = "grep";
                  } else {
                    diagnostics.fallback = "grep-unverified";
                    if (result.exitCode !== 127) scanned.contentBytes += reservation;
                    shellAvailable = false;
                  }
                } else {
                  diagnostics.fallback = "grep-unsupported";
                  shellAvailable = false;
                }
              }
            } catch (error) {
              diagnostics.fallback = "shell-error";
              if (signal?.aborted || ["CANCELLED", "SSH_CONNECTION_LOST"].includes(error.code)) throw error;
              shellAvailable = false;
            }
          }
          const outcomes = fast ?? await runBounded(
            batch,
            { concurrency: effectiveContentConcurrency, signal },
            async (task) => {
              throwIfAborted(signal);
              if (matches.length > maxResults) {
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
                diagnostics.sftpFiles++;
                const result = await searchFileContent({
                  api: session.api,
                  absolutePath: task.childAbs,
                  maxBytes: readLimit,
                  matcher: contentMatcher,
                  contextLines,
                  maxEntries: perFileLimit,
                  signal,
                  deadlineAtMs,
                  now: () => manager.now(),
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
              if (matches.length > maxResults) {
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
              if (matches.length > maxResults) limits.add("result-limit");
            }
          }
          progress();
        }
      }
    }
    const pendingDirectories = queue.length - queueHead;
    if (pendingDirectories > 0) limits.add("pending-queue");
    if (matches.length > maxResults) limits.add("result-limit");
    if (scanned.entries >= maxEntries) limits.add("entry-budget");
    progress("complete");
    const budgetReasons = [...limits].filter((reason) =>
      !["result-limit", "pending-queue"].includes(reason));
    const truncated = limits.size > 0 || pendingDirectories > 0 || seenMatches > offset + matches.length;
    const result = {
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
      partial: budgetReasons.length > 0 || (pendingDirectories > 0 && !limits.has("result-limit")),
      hasMore: matches.length > maxResults && offset + maxResults <= 10000,
      backend,
      ...(limits.has("time-budget") ? {
        notice: "Incomplete scan: time limit reached. Narrow path/glob or raise maxDurationMs (up to 120000).",
      } : {}),
      matchedCount: seenMatches,
      offset,
      truncatedReasons: [...limits],
      durationMs: Math.max(0, manager.now() - startedAtMs),
      scanned, diagnostics,
      contentConcurrency: effectiveContentConcurrency,
    };
    return cursor ? snapshotPage(session.api, scope, cursor, pageSize, manager.now(), result) : result;
  });
}
