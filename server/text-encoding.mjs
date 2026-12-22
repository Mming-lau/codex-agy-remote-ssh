import { createRequire } from "node:module";
import { RemoteError } from "./errors.mjs";

const require = createRequire(import.meta.url);
const iconv = require("../vendor/node_modules/iconv-lite");

function hasNulSample(bytes) {
  const sampleLength = Math.min(bytes.length, 8192);
  for (let index = 0; index < sampleLength; index += 1) {
    if (bytes[index] === 0) return true;
  }
  return false;
}

function isWideUtfEncoding(encoding) {
  return /^utf-?(?:16|32)/u.test(encoding);
}

export function normalizeTextEncoding(encoding = "utf8", { allowBase64 = false } = {}) {
  if (typeof encoding !== "string") {
    throw new RemoteError("INVALID_ARGUMENT", "Text encoding must be a string");
  }
  const normalized = encoding.trim().toLocaleLowerCase();
  if (!normalized || normalized.length > 64 || normalized.includes("\0")) {
    throw new RemoteError("INVALID_ARGUMENT", "Text encoding name is invalid");
  }
  if (normalized === "base64") {
    if (allowBase64) return "base64";
    throw new RemoteError("INVALID_ARGUMENT", "Text editing tools do not accept base64 encoding");
  }
  if (normalized === "utf8" || normalized === "utf-8") return "utf8";
  if (!iconv.encodingExists(normalized)) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `Unsupported text encoding: ${normalized}`,
    );
  }
  return normalized;
}

export function decodeTextBytes(bytes, encoding = "utf8") {
  const normalized = normalizeTextEncoding(encoding);
  if (normalized === "utf8") {
    if (hasNulSample(bytes)) {
      throw new RemoteError("BINARY_FILE", "File appears to be binary", {
        size: bytes.length,
      });
    }
    try {
      new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      throw new RemoteError("BINARY_FILE", "File is not valid UTF-8 text", {
        size: bytes.length,
      });
    }
    return bytes.toString("utf8");
  }
  if (!isWideUtfEncoding(normalized) && hasNulSample(bytes)) {
    throw new RemoteError("BINARY_FILE", `File appears to be binary rather than ${normalized} text`, {
      size: bytes.length,
      encoding: normalized,
    });
  }
  const text = iconv.decode(bytes, normalized, { stripBOM: false });
  if (!iconv.encode(text, normalized).equals(bytes)) {
    throw new RemoteError(
      "BINARY_FILE",
      `File is not valid ${normalized} text or cannot be round-tripped safely`,
      {
        size: bytes.length,
        encoding: normalized,
      },
    );
  }
  return text;
}

export function encodeTextBytes(value, encoding = "utf8") {
  if (typeof value !== "string" || value.includes("\0")) {
    throw new RemoteError("INVALID_ARGUMENT", "Text content must be a string without NUL characters");
  }
  const normalized = normalizeTextEncoding(encoding);
  const bytes = normalized === "utf8"
    ? Buffer.from(value, "utf8")
    : iconv.encode(value, normalized);
  const roundTrip = normalized === "utf8"
    ? bytes.toString("utf8")
    : iconv.decode(bytes, normalized, { stripBOM: false });
  if (roundTrip !== value) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `Text contains characters that cannot be represented exactly in ${normalized}`,
      { encoding: normalized },
    );
  }
  return bytes;
}
