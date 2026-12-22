import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { RemoteError } from "./errors.mjs";

const SKILL_ROOTS = [".codex/skills", ".agents/skills", ".dsh/skills"];
const MAX_SKILLS = 100;
const MAX_SKILL_BYTES = 256 * 1024;
const MAX_RESOURCE_BYTES = 512 * 1024;

function digest(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function cleanRelative(value) {
  if (typeof value !== "string" || !value || value.length > 4096 ||
      value.includes("\0") || value.includes("\\") || value.startsWith("/")) {
    throw new RemoteError("INVALID_PATH", "Skill path must be a relative POSIX path inside the workspace");
  }
  const segments = value.split("/");
  if (segments.some((segment) => !segment || segment === "." || segment === "..")) {
    throw new RemoteError("INVALID_PATH", "Skill path contains an invalid segment");
  }
  return segments.join("/");
}

function parseFrontmatter(text) {
  if (!text.startsWith("---\n") && !text.startsWith("---\r\n")) return {};
  const normalized = text.replace(/\r\n/gu, "\n");
  const end = normalized.indexOf("\n---", 4);
  if (end < 0) return {};
  const result = {};
  for (const line of normalized.slice(4, end).split("\n").slice(0, 60)) {
    const match = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/u.exec(line);
    if (!match) continue;
    result[match[1]] = match[2].replace(/^["']|["']$/gu, "").slice(0, 500);
  }
  return result;
}

function skillPath(root, name) {
  return `${root}/${name}/SKILL.md`;
}

export class SkillService {
  constructor({ manager, dataDir, audit = null }) {
    this.manager = manager;
    this.filePath = path.join(dataDir, "skill-trust.json");
    this.audit = audit;
    this.state = null;
    this.queue = Promise.resolve();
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
      this.state = parsed && typeof parsed === "object"
        ? { trusted: parsed.trusted || {}, disabled: parsed.disabled || {} }
        : { trusted: {}, disabled: {} };
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw new RemoteError("SKILL_TRUST_STORE_CORRUPT", "Skill trust settings could not be read");
      }
      this.state = { trusted: {}, disabled: {} };
    }
    return this.state;
  }

  async _save() {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(this.state, null, 2)}\n`, { mode: 0o600 });
    await fs.rename(temporary, this.filePath);
  }

  _key(workspaceId, skillFile) {
    return `${workspaceId}:${skillFile}`;
  }

  async list(workspaceId, { includeResources = false } = {}) {
    const trust = await this._load();
    const discovered = [];
    const failures = [];
    for (const root of SKILL_ROOTS) {
      let listing;
      try {
        listing = await this.manager.listDirectory(workspaceId, root, { includeHidden: true });
      } catch (error) {
        if (["NOT_FOUND", "NOT_A_DIRECTORY"].includes(error.code)) continue;
        failures.push({ root, code: error.code, message: error.message });
        continue;
      }
      for (const entry of listing.entries.filter((item) => item.type === "directory").slice(0, MAX_SKILLS)) {
        const file = `${root}/${entry.name}/SKILL.md`;
        const key = this._key(workspaceId, file);
        try {
          const read = await this.manager.readFile(workspaceId, file, {
            encoding: "utf8",
            maxBytes: MAX_SKILL_BYTES,
          });
          const hash = digest(read.content);
          const metadata = parseFrontmatter(read.content);
          const trusted = trust.trusted[key] === hash;
          discovered.push({
            workspaceId,
            source: root,
            name: metadata.name || entry.name,
            description: metadata.description || null,
            path: file,
            revision: read.revision || hash,
            hash,
            bytes: read.bytes || Buffer.byteLength(read.content, "utf8"),
            trusted,
            staleTrust: Boolean(trust.trusted[key] && trust.trusted[key] !== hash),
            enabled: trusted && trust.disabled[key] !== hash,
          });
        } catch (error) {
          failures.push({ path: file, code: error.code || "SKILL_READ_FAILED", message: error.message });
        }
      }
    }
    return {
      workspaceId,
      enabled: discovered.filter((skill) => skill.enabled).length,
      skills: discovered,
      failures,
      nativeDynamicRegistration: false,
      loadingModel: "explicit-plugin-selection",
    };
  }

  async read(workspaceId, skillFile) {
    const file = cleanRelative(skillFile);
    if (!SKILL_ROOTS.some((root) => file.startsWith(`${root}/`))) {
      throw new RemoteError("SKILL_PATH_OUTSIDE_ALLOWED_ROOTS", "Skill file is outside approved skill directories");
    }
    const read = await this.manager.readFile(workspaceId, file, {
      encoding: "utf8",
      maxBytes: MAX_SKILL_BYTES,
    });
    const hash = digest(read.content);
    const trust = await this._load();
    const key = this._key(workspaceId, file);
    return {
      workspaceId,
      path: file,
      content: read.content,
      revision: read.revision || hash,
      hash,
      metadata: parseFrontmatter(read.content),
      trusted: trust.trusted[key] === hash,
      staleTrust: Boolean(trust.trusted[key] && trust.trusted[key] !== hash),
      enabled: trust.trusted[key] === hash && trust.disabled[key] !== hash,
    };
  }

  async readResource(workspaceId, skillFile, resource) {
    const file = cleanRelative(skillFile);
    const relative = cleanRelative(resource);
    if (!SKILL_ROOTS.some((root) => file.startsWith(`${root}/`))) {
      throw new RemoteError("SKILL_PATH_OUTSIDE_ALLOWED_ROOTS", "Skill file is outside approved skill directories");
    }
    const root = `${path.posix.dirname(file)}/`;
    const target = `${root}${relative}`;
    const read = await this.manager.readFile(workspaceId, target, {
      encoding: "utf8",
      maxBytes: MAX_RESOURCE_BYTES,
    });
    return {
      workspaceId,
      path: target,
      content: read.content,
      revision: read.revision || digest(read.content),
      bytes: read.bytes,
    };
  }

  async trust(workspaceId, skillFile, { trusted, confirm = false } = {}) {
    if (confirm !== true) {
      throw new RemoteError("CONFIRMATION_REQUIRED", "Changing remote Skill trust requires confirm=true");
    }
    const skill = await this.read(workspaceId, skillFile);
    return this._serialize(async () => {
      const state = await this._load();
      const key = this._key(workspaceId, skill.path);
      if (trusted === true) {
        state.trusted[key] = skill.hash;
        delete state.disabled[key];
      } else {
        delete state.trusted[key];
        state.disabled[key] = skill.hash;
      }
      await this._save();
      await this.audit?.record("skill.trust", {
        workspaceId,
        path: skill.path,
        trusted: trusted === true,
        hash: skill.hash,
      });
      return {
        workspaceId,
        path: skill.path,
        hash: skill.hash,
        trusted: trusted === true,
        enabled: trusted === true,
      };
    });
  }
}

export const SKILLS_FOR_TEST = {
  parseFrontmatter,
  cleanRelative,
};
