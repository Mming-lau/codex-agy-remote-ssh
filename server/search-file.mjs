import { RemoteError } from "./errors.mjs";

const MAX_REGEX_LINE_CHARS = 256 * 1024;
const SEARCH_READ_CHUNK_BYTES = 64 * 1024;
const MAX_SEARCH_SNIPPET_CHARS = 240;

export function compileSearchMatcher({ query, useRegex = false, caseSensitive = false }) {
  if (useRegex) {
    let expression;
    try {
      expression = new RegExp(query, caseSensitive ? "" : "i");
    } catch (error) {
      throw new RemoteError("INVALID_ARGUMENT", "Invalid remote search regular expression", {
        cause: String(error?.message || error).slice(0, 240),
      });
    }
    return {
      kind: "regex",
      caseSensitive,
      test: (line) => expression.test(line),
    };
  }
  const needle = caseSensitive ? query : query.toLocaleLowerCase();
  return {
    kind: "literal",
    needle,
    caseSensitive,
    test: (line) => (caseSensitive ? line : line.toLocaleLowerCase()).includes(needle),
  };
}

export function compileNameGlob(pattern) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "*") {
      if (pattern[index + 1] === "*") {
        source += ".*";
        index += 1;
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else if ("\\^$+{}[]()|.".includes(character)) {
      source += `\\${character}`;
    } else {
      source += character;
    }
  }
  const expression = new RegExp(`^${source}$`);
  return (name) => expression.test(name);
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new RemoteError("CANCELLED", "Remote search was cancelled");
  }
}

export async function searchFileContent({
  api,
  absolutePath,
  maxBytes,
  matcher,
  contextLines = 0,
  maxEntries = 1,
  signal,
  deadlineAtMs = null,
  now = Date.now,
}) {
  const handle = await api.open(absolutePath, "r");
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const literal = matcher.kind === "literal";
  const tailLimit = literal ? Math.max(8, matcher.needle.length + 4) : 0;
  const buffer = Buffer.allocUnsafe(SEARCH_READ_CHUNK_BYTES);
  const matches = [];
  const previousLines = [];
  let previousLineHead = 0;
  let totalRead = 0;
  let binary = false;
  let lineNumber = 1;
  let lineHead = "";
  let lineTail = "";
  let lineMatched = false;
  let lineDirty = false;
  let regexLine = "";
  let regexLineTruncated = false;
  let lastEmittedLine = 0;
  let afterContextRemaining = 0;
  let lineTruncated = false;
  let resultLimitReached = false;
  let timeBudgetReached = false;

  const snippet = (text) => text.trim().slice(0, MAX_SEARCH_SNIPPET_CHARS);
  const emit = (line, text, isContext) => {
    if (line <= lastEmittedLine) return true;
    if (matches.length >= maxEntries) {
      resultLimitReached = true;
      return false;
    }
    matches.push({
      line,
      snippet: snippet(text),
      context: isContext,
    });
    lastEmittedLine = line;
    return true;
  };
  const resetLine = () => {
    lineHead = "";
    lineTail = "";
    lineMatched = false;
    lineDirty = false;
    regexLine = "";
    regexLineTruncated = false;
  };
  const finishLine = () => {
    const isMatch = literal ? lineMatched : matcher.test(regexLine);
    const lineText = literal ? lineHead : regexLine;
    if (regexLineTruncated) lineTruncated = true;
    if (isMatch) {
      for (let index = previousLineHead; index < previousLines.length; index += 1) {
        const previous = previousLines[index];
        if (!emit(previous.line, previous.text, true)) break;
      }
      if (!resultLimitReached) emit(lineNumber, lineText, false);
      afterContextRemaining = contextLines;
    } else if (afterContextRemaining > 0) {
      emit(lineNumber, lineText, true);
      afterContextRemaining -= 1;
    }
    if (contextLines > 0 && !resultLimitReached) {
      previousLines.push({ line: lineNumber, text: lineText });
      if (previousLines.length - previousLineHead > contextLines) {
        previousLines[previousLineHead] = null;
        previousLineHead += 1;
      }
    }
    const keepReading = !resultLimitReached;
    lineNumber += 1;
    resetLine();
    return keepReading;
  };
  const append = literal
    ? (segment) => {
        if (!segment) return;
        lineDirty = true;
        if (lineHead.length < MAX_SEARCH_SNIPPET_CHARS) {
          lineHead += segment.slice(0, MAX_SEARCH_SNIPPET_CHARS - lineHead.length);
        }
        const normalized = matcher.caseSensitive ? segment : segment.toLocaleLowerCase();
        const probe = lineTail + normalized;
        if (!lineMatched && probe.includes(matcher.needle)) lineMatched = true;
        lineTail = probe.slice(-tailLimit);
      }
    : (segment) => {
        if (!segment) return;
        lineDirty = true;
        const remaining = MAX_REGEX_LINE_CHARS - regexLine.length;
        if (remaining > 0) regexLine += segment.slice(0, remaining);
        if (segment.length > Math.max(0, remaining)) regexLineTruncated = true;
      };
  const process = (text) => {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      if (newline < 0) {
        append(text.slice(start));
        break;
      }
      append(text.slice(start, newline));
      if (!finishLine()) return;
      start = newline + 1;
    }
  };

  try {
    while (totalRead < maxBytes && !resultLimitReached) {
      throwIfAborted(signal);
      if (deadlineAtMs !== null && now() >= deadlineAtMs) {
        timeBudgetReached = true;
        break;
      }
      const requested = Math.min(buffer.length, maxBytes - totalRead);
      const bytesRead = await api.read(handle, buffer, 0, requested, totalRead);
      if (!bytesRead) break;
      throwIfAborted(signal);
      if (deadlineAtMs !== null && now() >= deadlineAtMs) {
        timeBudgetReached = true;
        break;
      }
      const chunk = buffer.subarray(0, bytesRead);
      const sampleLength = Math.min(bytesRead, Math.max(0, 8192 - totalRead));
      if (sampleLength > 0 && chunk.subarray(0, sampleLength).includes(0)) {
        binary = true;
        totalRead += bytesRead;
        break;
      }
      totalRead += bytesRead;
      process(decoder.decode(chunk, { stream: true }));
      if (resultLimitReached) break;
    }
    if (!binary && !resultLimitReached) {
      process(decoder.decode());
      if (lineDirty || totalRead === 0) finishLine();
    }
  } finally {
    await api.close(handle).catch(() => {});
  }
  return {
    bytesRead: totalRead,
    binary,
    matches,
    lineTruncated,
    resultLimitReached,
    timeBudgetReached,
    limitReached: !binary
      && !resultLimitReached
      && !timeBudgetReached
      && totalRead >= maxBytes,
  };
}
