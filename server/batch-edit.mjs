import { RemoteError } from "./errors.mjs";

export const MAX_BATCH_REPLACEMENTS = 64;
export const MAX_REPLACEMENT_TEXT_CHARS = 2 * 1024 * 1024;
export const MAX_BATCH_OUTPUT_CHARS = 10 * 1024 * 1024;

function validateReplacement(replacement, index, maxChars) {
  if (!replacement || typeof replacement !== "object" || Array.isArray(replacement)) {
    throw new RemoteError("INVALID_ARGUMENT", `Replacement ${index + 1} must be an object`);
  }
  const oldText = replacement.oldText;
  const newText = replacement.newText;
  if (
    typeof oldText !== "string" ||
    !oldText ||
    oldText.length > maxChars ||
    oldText.includes("\0")
  ) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `Replacement ${index + 1} requires non-empty oldText without NUL bytes (maximum ${maxChars} characters)`,
    );
  }
  if (
    typeof newText !== "string" ||
    newText.length > maxChars ||
    newText.includes("\0")
  ) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `Replacement ${index + 1} requires newText without NUL bytes (maximum ${maxChars} characters)`,
    );
  }
  if (
    replacement.count !== undefined &&
    (!Number.isInteger(replacement.count) || replacement.count < 1 || replacement.count > 10000)
  ) {
    throw new RemoteError("INVALID_ARGUMENT", `Replacement ${index + 1} count must be between 1 and 10000`);
  }
  if (replacement.replaceAll === true && replacement.count !== undefined) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `Replacement ${index + 1} must use either replaceAll or count, not both`,
    );
  }
  return {
    oldText,
    newText,
    replaceAll: replacement.replaceAll === true,
    count: replacement.count,
  };
}

export function applyLiteralEdits(currentText, replacements, {
  single = false,
  maxOutputChars = MAX_BATCH_OUTPUT_CHARS,
} = {}) {
  if (!Array.isArray(replacements) || replacements.length < 1 || replacements.length > MAX_BATCH_REPLACEMENTS) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `replacements must contain between 1 and ${MAX_BATCH_REPLACEMENTS} items`,
    );
  }
  const normalized = replacements.map((item, i) => validateReplacement(item, i,
    single && replacements.length === 1 ? MAX_BATCH_OUTPUT_CHARS : MAX_REPLACEMENT_TEXT_CHARS));
  if (!Number.isInteger(maxOutputChars) || maxOutputChars < 1 || maxOutputChars > MAX_BATCH_OUTPUT_CHARS) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `maxOutputChars must be between 1 and ${MAX_BATCH_OUTPUT_CHARS}`,
    );
  }
  let text = String(currentText);
  if (text.length > maxOutputChars) {
    throw new RemoteError("FILE_TOO_LARGE", "Edited text exceeds the batch edit size limit", {
      size: text.length,
      maxOutputChars,
    });
  }
  let totalReplacements = 0;
  const steps = [];
  for (let index = 0; index < normalized.length; index += 1) {
    const replacement = normalized[index];
    const indexes = [];
    for (
      let offset = text.indexOf(replacement.oldText);
      offset >= 0;
      offset = text.indexOf(replacement.oldText, offset + replacement.oldText.length)
    ) {
      indexes.push(offset);
    }
    if (!indexes.length) {
      throw new RemoteError("MATCH_NOT_FOUND", "A batch replacement literal was not found", {
        index,
        occurrenceCount: 0,
        replacementsApplied: 0,
      });
    }
    if (!replacement.replaceAll && replacement.count === undefined && indexes.length > 1) {
      throw new RemoteError(
        "MULTIPLE_MATCHES",
        "A batch replacement literal matched multiple locations; provide more context, count, or replaceAll=true",
        {
          index,
          occurrenceCount: indexes.length,
          replacementsApplied: 0,
        },
      );
    }
    const count = replacement.replaceAll
      ? indexes.length
      : replacement.count === undefined
        ? 1
        : Math.min(replacement.count, indexes.length);
    const projected = text.length
      - count * replacement.oldText.length
      + count * replacement.newText.length;
    if (projected > maxOutputChars) {
      throw new RemoteError("FILE_TOO_LARGE", "Edited text exceeds the batch edit size limit", {
        step: index,
        size: projected,
        maxOutputChars,
      });
    }
    const before = text;
    if (replacement.replaceAll) {
      text = text.split(replacement.oldText).join(replacement.newText);
    } else {
      for (let occurrence = count - 1; occurrence >= 0; occurrence -= 1) {
        const offset = indexes[occurrence];
        text = text.slice(0, offset) + replacement.newText + text.slice(offset + replacement.oldText.length);
      }
    }
    const changed = text !== before;
    totalReplacements += count;
    steps.push({
      index,
      occurrenceCount: indexes.length,
      replacements: count,
      changed,
    });
  }
  return {
    text,
    replacements: totalReplacements,
    steps,
    changed: text !== currentText,
  };
}
