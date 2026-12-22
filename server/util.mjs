import { createHash } from "node:crypto";
import path from "node:path";
import os from "node:os";

export function sha256Hex(value) {
  return createHash("sha256").update(value).digest("hex");
}

export function fingerprintFromHex(hex) {
  return `SHA256:${Buffer.from(hex, "hex").toString("base64").replace(/=+$/u, "")}`;
}

export function normalizeFingerprint(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().replace(/^SHA256:/iu, "");
  if (!/^[A-Za-z0-9+/]{43}$/u.test(trimmed)) return null;
  return `SHA256:${trimmed}`;
}

export function expandHome(value, home = os.homedir()) {
  if (value === "~") return home;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(home, value.slice(2));
  }
  return value;
}

export function isWithinRoot(root, candidate) {
  if (candidate === root) return true;
  const prefix = root === "/" ? "/" : `${root}/`;
  return candidate.startsWith(prefix);
}

export function relativeRemotePath(root, absolutePath) {
  if (absolutePath === root) return ".";
  const prefix = root === "/" ? "/" : `${root}/`;
  return absolutePath.startsWith(prefix) ? absolutePath.slice(prefix.length) : absolutePath;
}

export function nowIso() {
  return new Date().toISOString();
}

export function cleanString(value, maxLength = 4096) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  return trimmed;
}

export function mapLimit(items, limit, mapper) {
  const results = new Array(items.length);
  let nextIndex = 0;

  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= items.length) return;
      results[index] = await mapper(items[index], index);
    }
  }

  return Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, () => worker()),
  ).then(() => results);
}
