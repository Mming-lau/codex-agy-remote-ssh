const DEFAULT_MAX_REVALIDATION_MS = 60 * 1000;

function metadataFingerprint(metadata) {
  return [
    metadata.type || "",
    Number(metadata.size || 0),
    Number(metadata.mtimeMs || 0),
    metadata.permissions === null || metadata.permissions === undefined
      ? ""
      : Number(metadata.permissions),
  ].join("\u0000");
}

export class ChangeTracker {
  constructor({
    hashWindowMs = 5000,
    minRevalidationMs = null,
    maxRevalidationMs = DEFAULT_MAX_REVALIDATION_MS,
    now = () => Date.now(),
  } = {}) {
    const window = Number(hashWindowMs);
    this.hashWindowMs = Number.isFinite(window) ? Math.max(0, Math.floor(window)) : 5000;
    const minimum = Number(minRevalidationMs);
    this.minRevalidationMs = Number.isFinite(minimum)
      ? Math.max(250, Math.floor(minimum))
      : Math.max(1000, Math.min(5000, this.hashWindowMs || 1000));
    const maximum = Number(maxRevalidationMs);
    this.maxRevalidationMs = Number.isFinite(maximum)
      ? Math.max(this.minRevalidationMs, Math.floor(maximum))
      : Math.max(this.minRevalidationMs, DEFAULT_MAX_REVALIDATION_MS);
    this.now = now;
    this.states = new WeakMap();
  }

  cacheFor(transport) {
    const key = transport && (typeof transport === "object" || typeof transport === "function")
      ? transport
      : this;
    let cache = this.states.get(key);
    if (!cache) {
      cache = {
        files: new Map(),
        directories: new Map(),
        missingDirectories: new Set(),
      };
      this.states.set(key, cache);
    }
    return cache;
  }

  decide(cache, absolutePath, metadata, { requireBaseline = false } = {}) {
    const fingerprint = metadataFingerprint(metadata);
    const previous = cache.files.get(absolutePath) || null;
    const metadataChanged = !previous || previous.fingerprint !== fingerprint;
    const observedAt = this.now();
    const recent = Math.abs(observedAt - Number(metadata.mtimeMs || 0)) <= this.hashWindowMs;
    let needsHash = false;
    let reason = null;
    if (requireBaseline) {
      if (!previous || !previous.revision) {
        needsHash = true;
        reason = "baseline";
      } else if (metadataChanged) {
        needsHash = true;
        reason = "metadata-changed";
      } else if (!previous.confirmedOnce || observedAt >= previous.nextHashAt) {
        needsHash = true;
        reason = "revalidation";
      }
    } else if (recent) {
      if (!previous || !previous.revision) {
        needsHash = true;
        reason = "recent-baseline";
      } else if (metadataChanged) {
        needsHash = true;
        reason = "metadata-changed";
      } else if (!previous.confirmedOnce || observedAt >= previous.nextHashAt) {
        needsHash = true;
        reason = "revalidation";
      }
    }
    return {
      key: absolutePath,
      fingerprint,
      previous,
      metadataChanged,
      observedAt,
      needsHash,
      reason,
    };
  }

  accept(cache, decision, result, metadata) {
    const {
      key,
      fingerprint,
      previous,
      metadataChanged,
      observedAt,
      needsHash,
    } = decision;
    const exists = metadata.exists !== false;
    if (!exists) {
      if (previous) cache.files.delete(key);
      return {
        exists: false,
        changed: Boolean(previous),
        revision: null,
        hashSkipped: false,
        bytesRead: 0,
      };
    }
    const previousRevision = previous?.revision ?? null;
    let revision = previousRevision;
    let reportedRevision = previousRevision;
    let hashSkipped = false;
    let confirmedOnce = previous?.confirmedOnce ?? false;
    let revalidationMs = previous?.revalidationMs ?? this.minRevalidationMs;
    let nextHashAt = previous?.nextHashAt ?? observedAt;
    let contentChanged = false;
    let bytesRead = 0;
    if (needsHash) {
      if (!result || result.revision === null) {
        // Keep the last verified revision as an internal baseline. A skipped
        // hash is not evidence that content changed or that no baseline
        // exists; clearing it here would hide a later same-stat edit.
        reportedRevision = null;
        confirmedOnce = false;
        nextHashAt = observedAt;
        hashSkipped = true;
        bytesRead = Number(result?.bytesRead || 0);
      } else {
        bytesRead = Number(result.bytesRead || 0);
        revision = result.revision;
        reportedRevision = revision;
        contentChanged = Boolean(previousRevision && previousRevision !== revision);
        if (!previousRevision || metadataChanged || contentChanged) {
          confirmedOnce = false;
          revalidationMs = this.minRevalidationMs;
          nextHashAt = observedAt;
        } else if (!confirmedOnce) {
          confirmedOnce = true;
          revalidationMs = this.minRevalidationMs;
          nextHashAt = observedAt + revalidationMs;
        } else {
          revalidationMs = Math.min(this.maxRevalidationMs, Math.max(this.minRevalidationMs, revalidationMs * 2));
          nextHashAt = observedAt + revalidationMs;
        }
      }
    }
    const state = {
      fingerprint,
      revision,
      confirmedOnce,
      revalidationMs,
      nextHashAt,
      lastSeenAt: observedAt,
    };
    cache.files.set(key, state);
    return {
      exists: true,
      changed: Boolean(previous) && (metadataChanged || contentChanged),
      metadataChanged: Boolean(previous) && metadataChanged,
      contentChanged,
      revision: reportedRevision,
      hashSkipped,
      bytesRead,
      state,
    };
  }

  observeDirectory(cache, relativePath, entries) {
    const signature = entries.map((entry) => [
      entry.name,
      entry.type,
      Number(entry.size || 0),
      Number(entry.mtimeMs || 0),
      entry.permissions ?? "",
    ].join("\u0000")).join("\u0001");
    const previous = cache.directories.get(relativePath);
    cache.directories.set(relativePath, signature);
    const restored = cache.missingDirectories.delete(relativePath);
    return restored || (previous !== undefined && previous !== signature);
  }

  forgetDirectory(cache, relativePath) {
    const existed = cache.directories.has(relativePath);
    cache.directories.delete(relativePath);
    if (existed) cache.missingDirectories.add(relativePath);
    return existed;
  }

  observeMissing(cache, absolutePath) {
    const previous = cache.files.get(absolutePath) || null;
    cache.files.delete(absolutePath);
    return {
      exists: false,
      changed: Boolean(previous),
      metadataChanged: Boolean(previous),
      revision: null,
      hashSkipped: false,
      bytesRead: 0,
    };
  }

  forgetTree(cache, absolutePath, relativePath = null) {
    const prefix = String(absolutePath || "").replace(/\/+$/u, "");
    if (!prefix) return;
    let changed = false;
    for (const key of [...cache.files.keys()]) {
      if (key === prefix || key.startsWith(`${prefix}/`)) {
        cache.files.delete(key);
        changed = true;
      }
    }
    const relativePrefix = relativePath === null || relativePath === undefined
      ? null
      : String(relativePath).replace(/\/+$/u, "");
    for (const relative of [...cache.directories.keys()]) {
      if (
        relativePrefix !== null &&
        (relativePrefix === "." ||
          relative === relativePrefix ||
          relative.startsWith(`${relativePrefix}/`))
      ) {
        cache.directories.delete(relative);
        cache.missingDirectories.add(relative);
        changed = true;
      }
    }
    return changed;
  }
}
