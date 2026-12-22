import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { RemoteError } from "./errors.mjs";

const SECRET_KEY = /(?:password|passphrase|secret|token|otp|credential|private.?key|authorization|content|file.?body|patch|diff)/iu;
const SECRET_VALUE = /(?:password|passphrase|secret|token|otp|private key|authorization)\s*[:=]\s*\S+/giu;
const MAX_EVENT_TEXT = 512;
const DEFAULT_MAX_BYTES = 2 * 1024 * 1024;
const MIN_MAX_BYTES = 16 * 1024;
const HARD_MAX_BYTES = 64 * 1024 * 1024;
const DEFAULT_ROTATIONS = 3;
const MAX_ROTATIONS = 10;

function boundedInteger(value, fallback, minimum, maximum) {
  const configured = Number(value);
  if (!Number.isFinite(configured)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.trunc(configured)));
}

function cleanScalar(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "boolean" || typeof value === "number") return value;
  return String(value).replace(/\s+/gu, " ").trim().slice(0, MAX_EVENT_TEXT);
}

export function sanitizeAuditValue(value, key = "", depth = 0) {
  if (SECRET_KEY.test(key)) return "[redacted]";
  if (depth > 4) return "[truncated]";
  if (value === null || typeof value !== "object") {
    if (typeof value !== "string") return cleanScalar(value);
    return value.replace(SECRET_VALUE, "[redacted]").slice(0, MAX_EVENT_TEXT);
  }
  if (Array.isArray(value)) {
    return value.slice(0, 40).map((item) => sanitizeAuditValue(item, key, depth + 1));
  }
  const result = {};
  for (const [name, item] of Object.entries(value).slice(0, 40)) {
    result[name] = sanitizeAuditValue(item, name, depth + 1);
  }
  return result;
}

export class AuditLog {
  constructor({
    dataDir,
    maxBytes = DEFAULT_MAX_BYTES,
    rotations = DEFAULT_ROTATIONS,
  }) {
    this.directory = path.join(dataDir, "audit");
    this.filePath = path.join(this.directory, "events.jsonl");
    this.maxBytes = boundedInteger(maxBytes, DEFAULT_MAX_BYTES, MIN_MAX_BYTES, HARD_MAX_BYTES);
    this.rotations = boundedInteger(rotations, DEFAULT_ROTATIONS, 1, MAX_ROTATIONS);
    this.queue = Promise.resolve();
  }

  record(event, details = {}) {
    const entry = {
      timestamp: new Date().toISOString(),
      event: cleanScalar(event),
      ...sanitizeAuditValue(details && typeof details === "object" ? details : {}),
    };
    const run = this.queue.then(async () => {
      await fs.mkdir(this.directory, { recursive: true, mode: 0o700 });
      await this._rotateIfNeeded(Buffer.byteLength(JSON.stringify(entry)) + 1);
      await fs.appendFile(this.filePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
      await fs.chmod(this.filePath, 0o600).catch(() => {});
    });
    this.queue = run.catch(() => {});
    return run;
  }

  async _rotateIfNeeded(incomingBytes) {
    let size = 0;
    try {
      size = (await fs.stat(this.filePath)).size;
    } catch (error) {
      if (error.code === "ENOENT") return;
      throw error;
    }
    if (size + incomingBytes <= this.maxBytes) return;
    for (let index = this.rotations - 1; index >= 1; index -= 1) {
      const source = `${this.filePath}.${index}`;
      const target = `${this.filePath}.${index + 1}`;
      await fs.rm(target, { force: true });
      await fs.rename(source, target).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    await fs.rm(`${this.filePath}.1`, { force: true });
    await fs.rename(this.filePath, `${this.filePath}.1`);
  }

  async close() {
    for (;;) {
      const pending = this.queue;
      await pending;
      if (pending === this.queue) return;
    }
  }

  async list({ limit = 100, offset = 0, event = null } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new RemoteError("INVALID_ARGUMENT", "Audit limit must be between 1 and 500");
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) {
      throw new RemoteError("INVALID_ARGUMENT", "Audit offset must be non-negative");
    }
    const files = [];
    for (let index = this.rotations; index >= 1; index -= 1) files.push(`${this.filePath}.${index}`);
    files.push(this.filePath);
    const entries = [];
    for (const file of files) {
      let text;
      try {
        text = await fs.readFile(file, "utf8");
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      for (const line of text.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line);
          if (entry && typeof entry === "object" && (!event || entry.event === event)) entries.push(entry);
        } catch {
          // A partially written final line is ignored rather than breaking diagnostics.
        }
      }
    }
    entries.reverse();
    return {
      entries: entries.slice(offset, offset + limit),
      total: entries.length,
      offset,
      limit,
      hasMore: offset + limit < entries.length,
    };
  }

  async tail({ limit = 100, event = null } = {}) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 500) {
      throw new RemoteError("INVALID_ARGUMENT", "Audit tail limit must be between 1 and 500");
    }
    const files = [this.filePath];
    for (let index = 1; index <= this.rotations; index += 1) files.push(`${this.filePath}.${index}`);
    const entries = [];
    let bytesRead = 0;
    let filesRead = 0;
    let hasMore = false;
    const wanted = limit + 1;
    const consume = (line) => {
      if (!line.trim()) return true;
      let entry;
      try {
        entry = JSON.parse(line);
      } catch {
        return true;
      }
      if (!entry || typeof entry !== "object") return true;
      if (event && entry.event !== event) return true;
      entries.push(entry);
      if (entries.length >= wanted) {
        hasMore = true;
        return false;
      }
      return true;
    };
    for (const file of files) {
      let stat;
      try {
        stat = await fs.stat(file);
      } catch (error) {
        if (error.code === "ENOENT") continue;
        throw error;
      }
      filesRead += 1;
      const handle = await fs.open(file, "r");
      let position = stat.size;
      let pendingSuffix = "";
      try {
        while (position > 0 && entries.length < wanted) {
          const length = Math.min(64 * 1024, position);
          position -= length;
          const buffer = Buffer.allocUnsafe(length);
          const { bytesRead: readBytes } = await handle.read(buffer, 0, length, position);
          bytesRead += readBytes;
          const text = buffer.subarray(0, readBytes).toString("utf8") + pendingSuffix;
          const lines = text.split("\n");
          pendingSuffix = position > 0 ? lines[0] : "";
          const firstComplete = position > 0 ? 1 : 0;
          for (let index = lines.length - 1; index >= firstComplete; index -= 1) {
            if (!consume(lines[index].replace(/\r$/u, ""))) break;
          }
        }
      } finally {
        await handle.close().catch(() => {});
      }
      if (entries.length >= wanted) break;
    }
    return {
      entries: entries.slice(0, limit),
      limit,
      hasMore,
      scannedTailOnly: true,
      event: event || null,
      bytesRead,
      filesRead,
    };
  }

  async stats() {
    let bytes = 0;
    let files = 0;
    for (let index = 0; index <= this.rotations; index += 1) {
      const name = index === 0 ? this.filePath : `${this.filePath}.${index}`;
      try {
        const stat = await fs.stat(name);
        bytes += stat.size;
        files += 1;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
    return {
      files,
      bytes,
      maxBytesPerFile: this.maxBytes,
      rotations: this.rotations,
      localOnly: true,
    };
  }

  async clear({ confirm = false } = {}) {
    if (confirm !== true) {
      throw new RemoteError("CONFIRMATION_REQUIRED", "Clearing audit records requires confirm=true");
    }
    return new Promise((resolve, reject) => {
      const run = this.queue.then(async () => {
        let removed = 0;
        for (let index = 0; index <= this.rotations; index += 1) {
          const name = index === 0 ? this.filePath : `${this.filePath}.${index}`;
          try {
            await fs.rm(name);
            removed += 1;
          } catch (error) {
            if (error.code !== "ENOENT") throw error;
          }
        }
        const nonce = randomBytes(4).toString("hex");
        void nonce;
        resolve({ cleared: true, removedFiles: removed });
      }).catch(reject);
      this.queue = run.catch(() => {});
    });
  }
}
