import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { RemoteError } from "./errors.mjs";

const MAX_RECORDS = 2000;
const MAX_CONTENT_BYTES = 64 * 1024;
const MAX_TAGS = 32;
const MAX_MARKDOWN_EXPORT_BYTES = 9 * 1024 * 1024;
const SENSITIVE_CONTENT = [
  /-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/u,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/u,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/u,
  /\b(?:password|passwd|passphrase|secret|token|api[_-]?key|authorization)\s*[:=]\s*["']?[^\s"']{4,}/iu,
  /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,})\b/u,
];

function cleanText(value, name, maximum) {
  if (typeof value !== "string" || !value.trim() || value.length > maximum) {
    throw new RemoteError("INVALID_ARGUMENT", `${name} must be a non-empty string of at most ${maximum} characters`);
  }
  return value.trim();
}

function sensitiveReason(text) {
  const pattern = SENSITIVE_CONTENT.find((candidate) => candidate.test(text));
  return pattern ? "content matches a credential or private-key pattern" : null;
}

function keyFromEnvironment(env) {
  const supplied = String(env.REMOTE_SSH_MEMORY_SYNC_KEY || "");
  if (Buffer.byteLength(supplied, "utf8") < 16) {
    throw new RemoteError(
      "MEMORY_SYNC_KEY_UNAVAILABLE",
      "Set REMOTE_SSH_MEMORY_SYNC_KEY to a user-managed key of at least 16 bytes before exporting or importing peer memory",
    );
  }
  return createHash("sha256").update(supplied, "utf8").digest();
}

function encryptBundle(payload, env) {
  const key = keyFromEnvironment(env);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const plaintext = Buffer.from(JSON.stringify(payload), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return {
    format: "remote-ssh-memory-v1",
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    ciphertext: ciphertext.toString("base64"),
  };
}

function decryptBundle(bundle, env) {
  if (!bundle || typeof bundle !== "object" || bundle.format !== "remote-ssh-memory-v1") {
    throw new RemoteError("MEMORY_BUNDLE_INVALID", "The shared-memory peer bundle has an unsupported format");
  }
  const key = keyFromEnvironment(env);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(bundle.iv || "", "base64"));
    decipher.setAuthTag(Buffer.from(bundle.tag || "", "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(bundle.ciphertext || "", "base64")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8"));
  } catch {
    throw new RemoteError(
      "MEMORY_BUNDLE_AUTH_FAILED",
      "The shared-memory peer bundle could not be authenticated with the configured key",
    );
  }
}

function recordDigest(record) {
  return createHash("sha256")
    .update(JSON.stringify({
      id: record.id,
      scope: record.scope,
      scopeId: record.scopeId,
      title: record.title,
      content: record.content,
      tags: record.tags,
      updatedAt: record.updatedAt,
      deletedAt: record.deletedAt || null,
    }))
    .digest("hex");
}

function publicRecord(record) {
  return {
    id: record.id,
    scope: record.scope,
    scopeId: record.scopeId,
    title: record.title,
    content: record.content,
    tags: [...record.tags],
    revision: record.revision,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt || null,
  };
}

export class MemoryService {
  constructor({ dataDir, env = process.env, audit = null }) {
    this.filePath = path.join(dataDir, "shared-memory.json");
    this.env = env;
    this.audit = audit;
    this.queue = Promise.resolve();
    this.state = null;
  }

  _serialize(operation) {
    const run = this.queue.then(operation, operation);
    this.queue = run.catch(() => {});
    return run;
  }

  async _load() {
    if (this.state) return this.state;
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, "utf8"));
      this.state = {
        enabled: parsed?.enabled === true,
        records: Array.isArray(parsed?.records) ? parsed.records.slice(0, MAX_RECORDS) : [],
      };
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw new RemoteError("MEMORY_STORE_CORRUPT", "Shared memory storage could not be read", {
          cause: String(error.message || error).slice(0, 200),
        });
      }
      this.state = { enabled: false, records: [] };
    }
    return this.state;
  }

  async _save(state = this.state) {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.filePath);
  }

  async status() {
    const state = await this._load();
    return {
      enabled: state.enabled,
      records: state.records.filter((record) => !record.deletedAt).length,
      tombstones: state.records.filter((record) => record.deletedAt).length,
      maximumRecords: MAX_RECORDS,
      maximumContentBytes: MAX_CONTENT_BYTES,
      peerSyncProtected: true,
      automaticCapture: false,
      storage: "local-explicit-records",
    };
  }

  async enable(enabled = true) {
    return this._serialize(async () => {
      const state = await this._load();
      state.enabled = enabled === true;
      await this._save(state);
      await this.audit?.record("memory.service", { enabled: state.enabled });
      return this.status();
    });
  }

  _requireEnabled(state) {
    if (!state.enabled) {
      throw new RemoteError(
        "MEMORY_DISABLED",
        "Shared memory is disabled; enable it explicitly before creating or changing records",
      );
    }
  }

  _validateScope(scope, scopeId, workspaceId) {
    if (!["project", "machine", "session"].includes(scope)) {
      throw new RemoteError("INVALID_ARGUMENT", "Memory scope must be project, machine, or session");
    }
    if (scope === "machine") return scopeId || os.hostname();
    if (!scopeId && !workspaceId) {
      throw new RemoteError("MEMORY_SCOPE_REQUIRED", "Project and session memory require a bound workspaceId");
    }
    return scopeId || workspaceId;
  }

  async create(workspaceId, {
    scope = "project",
    scopeId = null,
    title,
    content,
    tags = [],
  } = {}) {
    return this._serialize(async () => {
      const state = await this._load();
      this._requireEnabled(state);
      const cleanTitle = cleanText(title, "title", 240);
      const cleanContent = cleanText(content, "content", MAX_CONTENT_BYTES);
      const reason = sensitiveReason(`${cleanTitle}\n${cleanContent}`);
      if (reason) {
        throw new RemoteError(
          "MEMORY_SENSITIVE_CONTENT",
          `Memory was not written because the ${reason}; remove secrets before retrying`,
        );
      }
      if (!Array.isArray(tags) || tags.length > MAX_TAGS ||
          tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.length > 64)) {
        throw new RemoteError("INVALID_ARGUMENT", "Memory tags must be at most 32 non-empty strings");
      }
      if (state.records.length >= MAX_RECORDS) {
        throw new RemoteError("MEMORY_STORAGE_LIMIT", "Shared memory reached its record limit");
      }
      const now = new Date().toISOString();
      const record = {
        id: `memory-${randomUUID()}`,
        scope,
        scopeId: this._validateScope(scope, scopeId, workspaceId),
        title: cleanTitle,
        content: cleanContent,
        tags: [...new Set(tags.map((tag) => tag.trim()))],
        revision: 1,
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      };
      state.records.push(record);
      await this._save(state);
      await this.audit?.record("memory.write", {
        operation: "create",
        memoryId: record.id,
        scope: record.scope,
        scopeId: record.scopeId,
      });
      return { record: publicRecord(record) };
    });
  }

  async search(workspaceId, {
    query = "",
    scope = null,
    scopeId = null,
    limit = 50,
    offset = 0,
  } = {}) {
    if (typeof query !== "string" || query.length > 240) {
      throw new RemoteError("INVALID_ARGUMENT", "Memory search query must be at most 240 characters");
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 100 ||
        !Number.isInteger(offset) || offset < 0 || offset > 10000) {
      throw new RemoteError("INVALID_ARGUMENT", "Memory search pagination is invalid");
    }
    const state = await this._load();
    const needle = query.trim().toLowerCase();
    const matches = state.records.filter((record) => {
      if (record.deletedAt) return false;
      if (scope && record.scope !== scope) return false;
      if (scopeId && record.scopeId !== scopeId) return false;
      if (record.scope === "project" && workspaceId && record.scopeId !== workspaceId) return false;
      if (!needle) return true;
      return `${record.title}\n${record.content}\n${record.tags.join(" ")}`.toLowerCase().includes(needle);
    }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    return {
      enabled: state.enabled,
      records: matches.slice(offset, offset + limit).map(publicRecord),
      total: matches.length,
      offset,
      limit,
      hasMore: offset + limit < matches.length,
    };
  }

  async read(workspaceId, memoryId) {
    const state = await this._load();
    const record = state.records.find((item) => item.id === memoryId);
    if (!record) throw new RemoteError("MEMORY_NOT_FOUND", "Shared memory record was not found");
    this._checkWorkspaceRecord(record, workspaceId);
    if (record.deletedAt) {
      throw new RemoteError("MEMORY_DELETED", "Shared memory record was deleted", { memoryId });
    }
    return { record: publicRecord(record) };
  }

  _checkWorkspaceRecord(record, workspaceId) {
    if (record.scope === "project" && workspaceId && record.scopeId !== workspaceId) {
      throw new RemoteError("MEMORY_WORKSPACE_MISMATCH", "The memory record belongs to another project workspace");
    }
  }

  async update(workspaceId, memoryId, { title, content, tags, expectedRevision } = {}) {
    return this._serialize(async () => {
      const state = await this._load();
      this._requireEnabled(state);
      const record = state.records.find((item) => item.id === memoryId && !item.deletedAt);
      if (!record) throw new RemoteError("MEMORY_NOT_FOUND", "Shared memory record was not found");
      this._checkWorkspaceRecord(record, workspaceId);
      if (expectedRevision !== undefined && expectedRevision !== record.revision) {
        throw new RemoteError(
          "MEMORY_REVISION_CONFLICT",
          "The memory record changed before this update was saved",
          { memoryId, expectedRevision, actualRevision: record.revision },
        );
      }
      const nextTitle = title === undefined ? record.title : cleanText(title, "title", 240);
      const nextContent = content === undefined ? record.content : cleanText(content, "content", MAX_CONTENT_BYTES);
      const reason = sensitiveReason(`${nextTitle}\n${nextContent}`);
      if (reason) {
        throw new RemoteError(
          "MEMORY_SENSITIVE_CONTENT",
          `Memory was not updated because the ${reason}; remove secrets before retrying`,
        );
      }
      if (tags !== undefined && (!Array.isArray(tags) || tags.length > MAX_TAGS ||
          tags.some((tag) => typeof tag !== "string" || !tag.trim() || tag.length > 64))) {
        throw new RemoteError("INVALID_ARGUMENT", "Memory tags must be at most 32 non-empty strings");
      }
      if (title === undefined && content === undefined && tags === undefined) {
        throw new RemoteError("INVALID_ARGUMENT", "Memory update must change a field");
      }
      record.title = nextTitle;
      record.content = nextContent;
      if (tags !== undefined) record.tags = [...new Set(tags.map((tag) => tag.trim()))];
      record.revision += 1;
      record.updatedAt = new Date().toISOString();
      await this._save(state);
      await this.audit?.record("memory.write", {
        operation: "update",
        memoryId: record.id,
        scope: record.scope,
        scopeId: record.scopeId,
      });
      return { record: publicRecord(record) };
    });
  }

  async remove(workspaceId, memoryId, { confirm = false } = {}) {
    if (confirm !== true) {
      throw new RemoteError("CONFIRMATION_REQUIRED", "Deleting shared memory requires confirm=true");
    }
    return this._serialize(async () => {
      const state = await this._load();
      this._requireEnabled(state);
      const record = state.records.find((item) => item.id === memoryId && !item.deletedAt);
      if (!record) throw new RemoteError("MEMORY_NOT_FOUND", "Shared memory record was not found");
      this._checkWorkspaceRecord(record, workspaceId);
      record.deletedAt = new Date().toISOString();
      record.updatedAt = record.deletedAt;
      record.revision += 1;
      await this._save(state);
      await this.audit?.record("memory.write", {
        operation: "delete",
        memoryId: record.id,
        scope: record.scope,
        scopeId: record.scopeId,
      });
      return { memoryId, deleted: true, tombstone: true };
    });
  }

  async exportBundle() {
    const state = await this._load();
    const bundle = encryptBundle({
      exportedAt: new Date().toISOString(),
      records: state.records.map(publicRecord),
    }, this.env);
    await this.audit?.record("memory.sync", {
      operation: "export",
      records: state.records.length,
    });
    return { bundle, records: state.records.length };
  }

  async exportMarkdown(workspaceId) {
    const state = await this._load();
    this._requireEnabled(state);
    const records = state.records
      .filter((record) =>
        !record.deletedAt &&
        record.scope === "project" &&
        record.scopeId === workspaceId,
      )
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
    const lines = [
      "# Shared Memory",
      "",
      `Workspace: ${workspaceId}`,
      `Exported: ${new Date().toISOString()}`,
      "",
      "> This file is a read-only human-readable export. The shared-memory store remains the source of truth.",
      "",
    ];
    for (const record of records) {
      lines.push(`## ${record.title.replace(/\s+/gu, " ").trim()}`);
      lines.push("");
      lines.push(`- id: \`${record.id}\``);
      lines.push(`- revision: ${record.revision}`);
      lines.push(`- updated: ${record.updatedAt}`);
      if (record.tags.length) lines.push(`- tags: ${record.tags.join(", ")}`);
      lines.push("");
      lines.push(record.content);
      lines.push("");
    }
    const markdown = `${lines.join("\n").trimEnd()}\n`;
    if (Buffer.byteLength(markdown, "utf8") > MAX_MARKDOWN_EXPORT_BYTES) {
      throw new RemoteError(
        "MEMORY_EXPORT_TOO_LARGE",
        "The readable memory export exceeds the remote editor write limit",
        { maxBytes: MAX_MARKDOWN_EXPORT_BYTES },
      );
    }
    return {
      workspaceId,
      markdown,
      records: records.length,
    };
  }

  async importBundle(bundle, { resolve = "abort" } = {}) {
    if (!["abort", "local", "remote"].includes(resolve)) {
      throw new RemoteError("INVALID_ARGUMENT", "Peer memory conflict resolution must be abort, local, or remote");
    }
    return this._serialize(async () => {
      const state = await this._load();
      this._requireEnabled(state);
      const payload = decryptBundle(bundle, this.env);
      if (!Array.isArray(payload.records) || payload.records.length > MAX_RECORDS) {
        throw new RemoteError("MEMORY_BUNDLE_INVALID", "The peer memory bundle has an invalid record list");
      }
      const incoming = [];
      for (const raw of payload.records) {
        const record = {
          ...publicRecord(raw),
          tags: Array.isArray(raw.tags) ? raw.tags.slice(0, MAX_TAGS) : [],
          deletedAt: raw.deletedAt || null,
        };
        if (!record.id || !["project", "machine", "session"].includes(record.scope) ||
            !record.scopeId || !record.title || typeof record.content !== "string") {
          throw new RemoteError("MEMORY_BUNDLE_INVALID", "The peer memory bundle contains an invalid record");
        }
        if (record.deletedAt === null && sensitiveReason(`${record.title}\n${record.content}`)) {
          throw new RemoteError("MEMORY_SENSITIVE_CONTENT", "The peer memory bundle contains credential-like content");
        }
        incoming.push(record);
      }
      const byId = new Map(state.records.map((record) => [record.id, record]));
      const conflicts = [];
      for (const record of incoming) {
        const local = byId.get(record.id);
        if (local && recordDigest(local) !== recordDigest(record)) {
          conflicts.push({
            memoryId: record.id,
            localUpdatedAt: local.updatedAt,
            remoteUpdatedAt: record.updatedAt,
            scope: record.scope,
          });
        }
      }
      if (conflicts.length && resolve === "abort") {
        throw new RemoteError(
          "MEMORY_SYNC_CONFLICT",
          "Peer memory contains conflicting edits; rerun with an explicit local or remote resolution",
          { conflicts },
        );
      }
      let imported = 0;
      let kept = 0;
      let deleted = 0;
      for (const record of incoming) {
        const local = byId.get(record.id);
        if (local && recordDigest(local) === recordDigest(record)) {
          kept += 1;
          continue;
        }
        if (local) {
          if (resolve === "local" || record.updatedAt < local.updatedAt) {
            kept += 1;
            continue;
          }
        }
        if (!local && state.records.length >= MAX_RECORDS) {
          throw new RemoteError("MEMORY_STORAGE_LIMIT", "Shared memory reached its record limit during import");
        }
        if (local) {
          const index = state.records.findIndex((item) => item.id === record.id);
          state.records[index] = record;
        } else {
          state.records.push(record);
        }
        imported += 1;
        if (record.deletedAt) deleted += 1;
      }
      await this._save(state);
      await this.audit?.record("memory.sync", {
        operation: "import",
        imported,
        kept,
        deleted,
        conflicts: conflicts.length,
        resolution: resolve,
      });
      return { imported, kept, deleted, conflicts };
    });
  }
}

export const MEMORY_FOR_TEST = {
  sensitiveReason,
  encryptBundle,
  decryptBundle,
};
