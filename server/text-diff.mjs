const MAX_DIFF_BYTES = 2 * 1024 * 1024;
const MAX_DIFF_LINES = 20000;
const MAX_HUNKS = 30;
const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

function splitLinesPreservingEndings(value) {
  if (!value) return [];
  return value.match(/[^\n]*\n|[^\n]+$/gu) || [];
}

function byteLength(value) {
  return Buffer.byteLength(value, "utf8");
}

export function summarizeTextChange(beforeValue, afterValue, options = {}) {
  const before = typeof beforeValue === "string" ? beforeValue : "";
  const after = typeof afterValue === "string" ? afterValue : "";
  const beforeBytes = options.beforeBytes ?? byteLength(before);
  const afterBytes = options.afterBytes ?? byteLength(after);
  const created = options.created === true;
  if (before === after) {
    return {
      available: true,
      kind: created ? "created" : "unchanged",
      changed: false,
      additions: 0,
      deletions: 0,
      beforeBytes,
      afterBytes,
      hunks: [],
      truncated: false,
      approximate: false,
    };
  }
  if (beforeBytes > MAX_DIFF_BYTES || afterBytes > MAX_DIFF_BYTES) {
    return {
      available: false,
      kind: created ? "created" : "modified",
      changed: true,
      additions: null,
      deletions: null,
      beforeBytes,
      afterBytes,
      hunks: [],
      truncated: true,
      approximate: true,
      reason: "diff-size-limit",
      limits: { maxBytes: MAX_DIFF_BYTES },
    };
  }
  const beforeLines = splitLinesPreservingEndings(before);
  const afterLines = splitLinesPreservingEndings(after);
  if (beforeLines.length > MAX_DIFF_LINES || afterLines.length > MAX_DIFF_LINES) {
    return {
      available: false,
      kind: created ? "created" : "modified",
      changed: true,
      additions: null,
      deletions: null,
      beforeBytes,
      afterBytes,
      beforeLines: beforeLines.length,
      afterLines: afterLines.length,
      hunks: [],
      truncated: true,
      approximate: true,
      reason: "diff-line-limit",
      limits: { maxLines: MAX_DIFF_LINES },
    };
  }
  let prefix = 0;
  while (
    prefix < beforeLines.length &&
    prefix < afterLines.length &&
    beforeLines[prefix] === afterLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < beforeLines.length - prefix &&
    suffix < afterLines.length - prefix &&
    beforeLines[beforeLines.length - 1 - suffix] === afterLines[afterLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }
  let deleted = beforeLines.length - prefix - suffix;
  let added = afterLines.length - prefix - suffix;
  let exactCounts = false;
  const cellCount = beforeLines.length * afterLines.length;
  if (cellCount <= 1000000) {
    let previous = new Uint32Array(afterLines.length + 1);
    let current = new Uint32Array(afterLines.length + 1);
    for (let beforeIndex = 1; beforeIndex <= beforeLines.length; beforeIndex += 1) {
      for (let afterIndex = 1; afterIndex <= afterLines.length; afterIndex += 1) {
        current[afterIndex] = beforeLines[beforeIndex - 1] === afterLines[afterIndex - 1]
          ? previous[afterIndex - 1] + 1
          : Math.max(previous[afterIndex], current[afterIndex - 1]);
      }
      [previous, current] = [current, previous];
      current.fill(0);
    }
    const lcs = previous[afterLines.length];
    deleted = beforeLines.length - lcs;
    added = afterLines.length - lcs;
    exactCounts = true;
  }
  const hunks = deleted || added
    ? [{
        index: 0,
        beforeStart: prefix + 1,
        beforeLines: deleted,
        afterStart: prefix + 1,
        afterLines: added,
      }]
    : [];
  return {
    available: true,
    kind: created ? "created" : "modified",
    changed: true,
    additions: added,
    deletions: deleted,
    beforeBytes,
    afterBytes,
    beforeLines: beforeLines.length,
    afterLines: afterLines.length,
    hunks: hunks.slice(0, MAX_HUNKS),
    hunksTruncated: hunks.length > MAX_HUNKS,
    truncated: hunks.length > MAX_HUNKS,
    approximate: !exactCounts,
    countMethod: exactCounts ? "lcs" : "coarse-prefix-suffix",
  };
}

export function summarizeBufferChange(beforeValue, afterValue, options = {}) {
  const before = Buffer.isBuffer(beforeValue) ? beforeValue : Buffer.from(beforeValue || []);
  const after = Buffer.isBuffer(afterValue) ? afterValue : Buffer.from(afterValue || []);
  const created = options.created === true || before.length === 0 && !options.hadBefore;
  if (before.equals(after)) {
    return {
      available: true,
      kind: created ? "created" : "unchanged",
      changed: false,
      additions: 0,
      deletions: 0,
      beforeBytes: before.length,
      afterBytes: after.length,
      hunks: [],
      truncated: false,
      approximate: false,
    };
  }
  if (before.length > MAX_DIFF_BYTES || after.length > MAX_DIFF_BYTES) {
    return {
      available: false,
      kind: created ? "created" : "modified",
      changed: true,
      binary: null,
      additions: null,
      deletions: null,
      beforeBytes: before.length,
      afterBytes: after.length,
      hunks: [],
      truncated: true,
      approximate: true,
      reason: "diff-size-limit",
      limits: { maxBytes: MAX_DIFF_BYTES },
    };
  }
  const sampleLength = Math.max(before.length, after.length);
  const binary = before.includes(0) || after.includes(0);
  if (binary) {
    return {
      available: false,
      kind: created ? "created" : "modified",
      changed: true,
      binary: true,
      additions: null,
      deletions: null,
      beforeBytes: before.length,
      afterBytes: after.length,
      hunks: [],
      truncated: false,
      approximate: false,
      reason: "binary-content",
      sampleLength,
    };
  }
  try {
    const beforeText = utf8Decoder.decode(before);
    const afterText = utf8Decoder.decode(after);
    return {
      ...summarizeTextChange(beforeText, afterText, {
        beforeBytes: before.length,
        afterBytes: after.length,
        created,
      }),
      binary: false,
    };
  } catch {
    return {
      available: false,
      kind: created ? "created" : "modified",
      changed: true,
      binary: false,
      additions: null,
      deletions: null,
      beforeBytes: before.length,
      afterBytes: after.length,
      hunks: [],
      truncated: false,
      approximate: false,
      reason: "non-utf8-content",
      sampleLength,
    };
  }
}
