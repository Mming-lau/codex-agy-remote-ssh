function countNewlines(text) {
  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code === 13) {
      if (text.charCodeAt(index + 1) === 10) {
        crlf += 1;
        index += 1;
      } else {
        cr += 1;
      }
    } else if (code === 10) {
      lf += 1;
    }
  }
  return { crlf, lf, cr, total: crlf + lf + cr };
}

export function detectTextFormat(input) {
  const bytes = Buffer.isBuffer(input) ? input : Buffer.from(String(input), "utf8");
  const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const text = bytes.toString("utf8").replace(/^\uFEFF/u, "");
  const newlines = countNewlines(text);
  let eol = "lf";
  if (newlines.total > 0 && newlines.crlf === newlines.total) eol = "crlf";
  else if (newlines.total > 0 && newlines.cr === newlines.total) eol = "cr";
  else if (newlines.total > 0 && newlines.lf === 0 && newlines.cr === 0) eol = "crlf";
  return {
    bom,
    eol,
    trailingNewline: newlines.total > 0
      ? /(?:\r\n|\r|\n)$/u.test(text)
      : false,
    trailingNewlineCount: text.match(/(?:\r\n|\r|\n)+$/u)?.[0]
      ?.split(/\r\n|\r|\n/u).length - 1 || 0,
    mixedEol: newlines.total > 0 && [newlines.crlf, newlines.lf, newlines.cr].filter((count) => count > 0).length > 1,
    newlineCount: newlines.total,
  };
}

export function normalizeTextForEditing(input) {
  return String(input ?? "")
    .replace(/^\uFEFF/u, "")
    .replace(/\r\n|\r/gu, "\n");
}

export function serializeEditedText(input, format = {}) {
  let text = normalizeTextForEditing(input);
  const eol = ["lf", "crlf", "cr"].includes(format.eol) ? format.eol : "lf";
  if (format.forceTrailingNewline === true && format.trailingNewline === true) {
    text = text.replace(/\n+$/u, "");
    if (text.length) text += "\n";
  } else if (format.forceTrailingNewline === true && format.trailingNewline === false) {
    text = text.replace(/\n+$/u, "");
  }
  const separator = eol === "crlf" ? "\r\n" : eol === "cr" ? "\r" : "\n";
  if (separator !== "\n") text = text.replace(/\n/gu, separator);
  return `${format.bom === true ? "\uFEFF" : ""}${text}`;
}
