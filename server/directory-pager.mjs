import { randomUUID } from "node:crypto";
import { RemoteError } from "./errors.mjs";

const MAX_HANDLES = 64;
const MAX_BATCHES = 64;
const IDLE_MS = 120000;

// A cursor is usable once and is bound to the actual transport, root and filter.
// Do not sort separate pages: SSH_FXP_READDIR order is server-defined.
export class DirectoryPager {
  constructor() {
    this.pages = new Map();
  }

  async release(page) {
    this.pages.delete(page.id);
    clearTimeout(page.timer);
    page.closed = true;
    const handle = page.handle;
    page.handle = null;
    if (handle) await page.api.close(handle).catch(() => {});
  }

  closeWhere(matches) {
    return Promise.all([...this.pages.values()].filter(matches).map(p => this.release(p)));
  }

  async read(session, target, stats, options, format) {
    const { cursor, includeHidden, limit, signal, sort } = options;
    if (!Number.isInteger(limit) || limit < 1 || limit > 2000) {
      throw new RemoteError("INVALID_ARGUMENT", "limit must be an integer between 1 and 2000");
    }
    if (options.offset !== undefined && (!Number.isSafeInteger(options.offset) || options.offset < 0)) {
      throw new RemoteError("INVALID_ARGUMENT", "offset must be a non-negative integer");
    }
    const { api, workspaceId, connectionId } = session;
    const stamp = Number(stats.mtime || 0) * 1000;
    const expired = () => new RemoteError("DIRECTORY_CURSOR_EXPIRED", "Directory changed or cursor expired. Start a new listing.");
    let page = cursor && this.pages.get(cursor);
    if (cursor) {
      if (!page || page.api !== api || page.workspaceId !== workspaceId ||
          page.path !== target.opPath || page.rel !== target.rel || page.hidden !== includeHidden ||
          (options.offset !== undefined && options.offset !== page.offset)) throw expired();
      if (page.busy) throw new RemoteError("CURSOR_BUSY", "Directory page is already being read");
      if (stamp !== page.stamp) {
        await this.release(page);
        throw expired();
      }
      clearTimeout(page.timer);
    } else {
      if (this.pages.size >= MAX_HANDLES) {
        const idle = [...this.pages.values()].find(p => !p.busy);
        if (!idle) throw new RemoteError("RESOURCE_LIMIT", "Too many active directory listings");
        await this.release(idle);
      }
      if (this.pages.size >= MAX_HANDLES) throw new RemoteError("RESOURCE_LIMIT", "Too many directory handles");
      page = { id: randomUUID(), api, connectionId, workspaceId, path: target.opPath, rel: target.rel,
        hidden: includeHidden, offset: 0, pending: [], seen: new Set(), stamp, skip: options.offset ?? 0 };
      this.pages.set(page.id, page);
    }
    page.busy = true;
    const check = () => {
      if (page.closed) throw expired();
      if (signal?.aborted) throw new RemoteError("CANCELLED", "Directory read cancelled");
    };
    try {
      check();
      if (!page.handle) {
        const handle = await api.openDirectory(page.path);
        if (page.closed) { await api.close(handle).catch(() => {}); throw expired(); }
        page.handle = handle;
      }
      let eof = false;
      for (let i = 0; i < MAX_BATCHES && page.pending.length <= limit; i++) {
        check();
        const batch = await api.readDirectory(page.handle);
        check();
        if (!batch?.length) { eof = true; break; }
        for (const item of batch) {
          const name = item.filename;
          if (!name || name === "." || name === ".." || /[\/\\\0]/u.test(name) ||
              (!includeHidden && name.startsWith("."))) continue;
          if (page.seen.has(name)) continue;
          if (page.seen.size < 100000) page.seen.add(name);
          if (page.skip > 0) { page.offset++; page.skip--; continue; }
          page.pending.push(format(item, target.rel));
        }
      }
      const entries = page.pending.splice(0, limit);
      const offset = page.offset;
      page.offset += entries.length;
      const hasMore = !eof || page.pending.length > 0;
      const completeSinglePage = offset === 0 && !hasMore && !options.probe && typeof sort === "function";
      if (completeSinglePage) entries.sort(sort);
      if (hasMore && !options.probe) {
        this.pages.delete(page.id);
        page.id = randomUUID();
        page.busy = false;
        this.pages.set(page.id, page);
        page.timer = setTimeout(() => void this.release(page), IDLE_MS);
        page.timer.unref?.();
      } else await this.release(page);
      return {
        connectionId, workspaceId, path: target.rel,
        entries, offset, nextOffset: page.offset, hasMore, partial: offset > 0 || hasMore,
        count: hasMore ? null : page.offset, cursor: hasMore && !options.probe ? page.id : null,
        order: completeSinglePage ? "sorted" : "server", directoryMtimeMs: stamp,
      };
    } catch (error) {
      await this.release(page);
      throw error;
    }
  }
}
