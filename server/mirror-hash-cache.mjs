const DEFAULT_REVALIDATE_MS = 5_000;
const MAX_REVALIDATE_MS = 60_000;
const SIDES = new Set(["local", "remote"]);
const METADATA_FIELDS = Object.freeze(["size", "mtimeMs", "ctimeMs", "ino"]);

function normalizedRevalidateMs(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return DEFAULT_REVALIDATE_MS;
  return Math.max(0, Math.min(MAX_REVALIDATE_MS, Math.trunc(number)));
}

function normalizedMetadata(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const metadata = {};
  for (const field of METADATA_FIELDS) {
    const raw = value[field];
    if (raw === undefined || raw === null) continue;
    if (typeof raw === "number" && !Number.isFinite(raw)) return null;
    if (typeof raw !== "number" && typeof raw !== "string") return null;
    metadata[field] = raw;
  }
  return Object.keys(metadata).length ? metadata : null;
}

function sameMetadata(left, right) {
  if (!left || !right) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every((key) => left[key] === right[key]);
}

function pathJitter(relativePath, ttlMs) {
  if (!ttlMs) return 0;
  let hash = 2166136261;
  for (const char of String(relativePath)) {
    hash ^= char.codePointAt(0);
    hash = Math.imul(hash, 16777619);
  }
  return Math.abs(hash) % (ttlMs + 1);
}

function cacheExpiryMs(relativePath, ttlMs) {
  if (!ttlMs) return 0;
  const jitterCeiling = Math.max(0, Math.min(ttlMs, MAX_REVALIDATE_MS - ttlMs));
  return ttlMs + pathJitter(relativePath, jitterCeiling);
}

export class MirrorHashCache {
  constructor({ ttlMs = DEFAULT_REVALIDATE_MS, now = Date.now } = {}) {
    this.ttlMs = normalizedRevalidateMs(ttlMs);
    this.now = typeof now === "function" ? now : Date.now;
    this.entries = {
      local: Object.create(null),
      remote: Object.create(null),
    };
    this.resetStats();
  }

  resetStats() {
    this.stats = {
      local: { hits: 0, misses: 0, hashedFiles: 0, hashedBytes: 0 },
      remote: { hits: 0, misses: 0, hashedFiles: 0, hashedBytes: 0 },
    };
  }

  _side(side) {
    if (!SIDES.has(side)) throw new TypeError(`Unknown mirror hash cache side: ${side}`);
    return this.entries[side];
  }

  lookup(side, relativePath, metadata, { force = false } = {}) {
    const bucket = this._side(side);
    const stats = this.stats[side];
    const normalized = normalizedMetadata(metadata);
    if (force || !normalized) {
      stats.misses += 1;
      return null;
    }
    const entry = bucket[relativePath];
    if (!entry || !sameMetadata(entry.metadata, normalized)) {
      stats.misses += 1;
      return null;
    }
    const age = this.now() - entry.verifiedAt;
    if (age < 0 || age >= cacheExpiryMs(relativePath, this.ttlMs)) {
      stats.misses += 1;
      return null;
    }
    stats.hits += 1;
    return { type: "file", sha256: entry.sha256, size: entry.size };
  }

  remember(side, relativePath, metadata, hashed) {
    const bucket = this._side(side);
    const normalized = normalizedMetadata(metadata);
    if (
      !normalized
      || !hashed
      || typeof hashed.sha256 !== "string"
      || !Number.isFinite(Number(hashed.size))
    ) {
      return;
    }
    bucket[relativePath] = {
      metadata: normalized,
      sha256: hashed.sha256,
      size: Number(hashed.size),
      verifiedAt: this.now(),
    };
  }

  recordHash(side, bytes) {
    const stats = this.stats[side];
    stats.hashedFiles += 1;
    stats.hashedBytes += Math.max(0, Number(bytes) || 0);
  }

  retain(side, paths) {
    const bucket = this._side(side);
    const keep = paths instanceof Set ? paths : new Set(paths);
    for (const relativePath of Object.keys(bucket)) {
      if (!keep.has(relativePath)) delete bucket[relativePath];
    }
  }

  snapshot() {
    return {
      ttlMs: this.ttlMs,
      local: { ...this.stats.local },
      remote: { ...this.stats.remote },
    };
  }
}

export const MIRROR_HASH_CACHE_FOR_TEST = {
  cacheExpiryMs,
  normalizedMetadata,
  pathJitter,
};
