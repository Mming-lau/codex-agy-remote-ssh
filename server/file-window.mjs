import { randomUUID } from "node:crypto";
import { RemoteError } from "./errors.mjs";

const MAX_WINDOW = 1024 * 1024;

function checkCancelled(signal) {
  if (signal?.aborted) throw new RemoteError("CANCELLED", "File read cancelled");
}

// Range reads never issue a full-file revision. Offsets are byte offsets in the
// original file, even when an incomplete UTF-8 boundary has to be skipped.
export async function readWindow(api, path, stats, options) {
  const { tailLines, offset = 0, length, maxBytes, signal } = options;
  const size = Number(stats.size);
  const budget = length ?? Math.min(maxBytes ?? 131072, MAX_WINDOW);
  const tail = tailLines !== undefined;
  if (!Number.isSafeInteger(size) || size < 0 || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isInteger(budget) || budget < 1 || budget > MAX_WINDOW || budget > maxBytes ||
      (tail && (options.offset !== undefined || !Number.isInteger(tailLines) || tailLines < 1 || tailLines > 10000))) {
    throw new RemoteError("INVALID_ARGUMENT", "Invalid byte window or incompatible tailLines and offset");
  }

  let start = tail ? Math.max(0, size - budget) : Math.min(offset, size);
  const end = Math.min(size, start + budget);
  const data = Buffer.alloc(end - start);
  checkCancelled(signal);
  if (data.length) {
    const handle = options.handle || await api.open(path, "r");
    try {
      let done = 0;
      while (done < data.length) {
        checkCancelled(signal);
        const count = await api.read(handle, data, done, Math.min(32768, data.length - done), start + done);
        if (!Number.isInteger(count) || count <= 0) throw new RemoteError("FILE_CHANGED", "File changed during range read");
        done += count;
      }
    } finally {
      if (!options.handle) await api.close(handle).catch(() => {});
    }
  }
  checkCancelled(signal);
  const latest = options.handle ? await api.fstat(options.handle) : await api.stat(path);
  if (Number(latest.size) < end || (Number(latest.size) === size && latest.mtime !== stats.mtime)) {
    throw new RemoteError("FILE_CHANGED", "File changed during range read");
  }
  let bytes = data;
  let partialLine = start > 0;
  if (tail) {
    let remaining = tailLines;
    for (let i = bytes.length - 2; i >= 0; i--) {
      if (bytes[i] === 10 && --remaining === 0) {
        start += i + 1;
        bytes = bytes.subarray(i + 1);
        partialLine = false;
        break;
      }
    }
  }
  const binary = options.encoding === "base64";
  if (!binary) {
    let skip = 0;
    while (start && skip < 3 && (bytes[skip] & 0xc0) === 0x80) skip++;
    bytes = bytes.subarray(skip);
    start += skip;
    if ((end < size || options.follow) && bytes.length) {
      let i = bytes.length - 1;
      while (i > 0 && (bytes[i] & 0xc0) === 0x80) i--;
      const lead = bytes[i];
      const width = lead >= 0xf0 && lead <= 0xf4 ? 4
        : lead >= 0xe0 && lead <= 0xef ? 3
        : lead >= 0xc2 && lead <= 0xdf ? 2 : 1;
      if (i + width > bytes.length) bytes = bytes.subarray(0, i);
    }
    if (!options.follow && data.length && !bytes.length && (tail || start <= offset)) {
      throw new RemoteError("INVALID_ARGUMENT", "Increase length to fit a complete UTF-8 character");
    }
  }
  let content;
  try {
    if (!binary && bytes.includes(0)) throw new Error();
    content = binary ? bytes.toString("base64") : new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new RemoteError("INVALID_ENCODING", "Not UTF-8 text. Use base64 for byte windows.");
  }
  const nextOffset = start + bytes.length;
  const partial = start > 0 || nextOffset < size;
  return { content, size, offset: start, nextOffset, hasMore: nextOffset < size, partial, truncated: partial,
    readOnly: true, range: true, partialLine, bytesRead: data.length, mtimeMs: Number(stats.mtime || 0) * 1000 };
}

// Keep a short-lived descriptor for a followed log. A rename does not
// invalidate the old descriptor, so drain its unread bytes before reopening.
export class LogFollowers {
  constructor() {
    this.sessions = new Map();
  }

  async release(entry) {
    clearTimeout(entry.timer);
    this.sessions.delete(entry.id);
    entry.closed = true;
    const handle = entry.handle;
    entry.handle = null;
    if (handle) await entry.api.close(handle).catch(() => {});
  }

  closeWhere(matches) {
    return Promise.all([...this.sessions.values()].filter(matches).map(entry => this.release(entry)));
  }

  async read(session, target, stats, options) {
    const { api, workspaceId, connectionId } = session;
    const { opPath: path, rel } = target;
    if (!options.follow || !api.fstat || options.encoding !== "utf8") {
      return readWindow(api, path, stats, options);
    }
    const { followCursor } = options;
    let entry = this.sessions.get(followCursor);
    if (entry && (entry.api !== api || entry.workspaceId !== workspaceId || entry.rel !== rel ||
        entry.path !== path || entry.busy)) {
      throw new RemoteError("INVALID_ARGUMENT", "Log cursor does not match this file or is in use");
    }
    if (!entry) {
      if (this.sessions.size >= 16) {
        const idle = [...this.sessions.values()].find(item => !item.busy);
        if (idle) await this.release(idle);
        if (this.sessions.size >= 16) return readWindow(api, path, stats, options);
      }
      entry = { id: randomUUID(), api, connectionId, workspaceId, path, rel };
      this.sessions.set(entry.id, entry);
    }
    const check = () => {
      if (entry.closed) throw new RemoteError("CANCELLED", "Log reader closed");
      checkCancelled(options.signal);
    };
    clearTimeout(entry.timer);
    entry.busy = true;
    try {
      let info;
      if (entry.handle) {
        info = await api.fstat(entry.handle);
        check();
        // Re-open the pathname when caught up. A partial character at EOF
        // must not pin a rotated descriptor forever.
        if (info.size <= entry.nextOffset || entry.stalled || options.offset === undefined) {
          const old = entry.handle;
          entry.handle = null;
          await api.close(old).catch(() => {});
          check();
        }
      }
      if (!entry.handle) {
        entry.handle = await api.open(path, "r");
        check();
        info = await api.fstat(entry.handle);
        check();
      }
      const page = await readWindow(api, path, info, { ...options, handle: entry.handle });
      check();
      entry.stalled = entry.nextOffset === page.nextOffset && page.hasMore;
      entry.nextOffset = page.nextOffset;
      entry.busy = false;
      entry.timer = setTimeout(() => void this.release(entry), 30000);
      entry.timer.unref?.();
      return { ...page, followCursor: entry.id };
    } catch (error) {
      await this.release(entry);
      throw error;
    }
  }
}
