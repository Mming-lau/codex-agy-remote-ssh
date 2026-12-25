import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { createProject, projectInfo, resolveHost, updateProject, verifyProject } from "./project.mjs";
import { RemoteError } from "./errors.mjs";
import { cleanString, expandHome, normalizeFingerprint, nowIso } from "./util.mjs";
import { normalizePolicyMode } from "./remote-policy.mjs";

const posix = path.posix;
const MAX_CONNECTIONS = 100;
const MAX_WORKSPACES = 200;
const MAX_TRUSTED_KEYS = 500;

function emptyDocument() {
  return {
    version: 2,
    connections: [],
    workspaces: [],
    trustedHosts: Object.create(null),
  };
}

function makeId(value) {
  const raw = String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  return raw || "connection";
}

function validateHost(host) {
  const value = cleanString(host, 255);
  if (!value || /[\s\0]/u.test(value) || value.startsWith("-")) {
    throw new RemoteError("INVALID_CONNECTION", "Invalid host name or SSH alias");
  }
  return value;
}

function validateUsername(username) {
  if (username === undefined || username === null || username === "") return undefined;
  const value = cleanString(username, 128);
  if (!value || /[\s\0]/u.test(value)) {
    throw new RemoteError("INVALID_CONNECTION", "Invalid user name");
  }
  return value;
}

function validatePort(port) {
  if (port === undefined || port === null || port === "") return undefined;
  const value = Number(port);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new RemoteError("INVALID_CONNECTION", "SSH port must be an integer from 1 to 65535");
  }
  return value;
}

function validateRoot(root) {
  if (root === undefined || root === null || root === "") return undefined;
  const value = cleanString(root, 4096);
  if (!value) {
    throw new RemoteError("INVALID_CONNECTION", "Remote workspace root is invalid");
  }
  if (value === "~" || value.toLowerCase() === "auto" || value === ".") return undefined;
  if (value.includes("\0") || !value.startsWith("/")) {
    throw new RemoteError("INVALID_CONNECTION", "Remote workspace root must be an absolute POSIX path");
  }
  const normalized = posix.normalize(value.replaceAll("\\", "/"));
  return normalized === "/" ? "/" : normalized.replace(/\/+$/u, "");
}

function validateIdentityFile(file) {
  if (file === undefined || file === null || file === "") return undefined;
  const value = cleanString(file, 4096);
  if (!value || value.includes("\0")) {
    throw new RemoteError("INVALID_CONNECTION", "Invalid identity file path");
  }
  return expandHome(value);
}

export class ConfigStore {
  constructor({ dataDir, project = null, projectDirectory, host } = {}) {
    this.host = resolveHost(host);
    this.project = project;
    this.projectDirectory = projectDirectory;
    const envDataDir = this.host === "antigravity"
      ? (process.env.AGY_REMOTE_DATA_DIR || process.env.CODEX_REMOTE_DATA_DIR)
      : (process.env.CODEX_REMOTE_DATA_DIR || process.env.AGY_REMOTE_DATA_DIR);
    const defaultDir = this.host === "antigravity"
      ? path.join(os.homedir(), ".gemini", "remote-ssh")
      : path.join(os.homedir(), ".codex", "remote-ssh");
    this.dataDir =
      dataDir ||
      envDataDir ||
      process.env.PLUGIN_DATA ||
      defaultDir;
    this.filePath = path.join(this.dataDir, "config.json");
    this._data = null;
    this._queue = Promise.resolve();
  }

  async _load() {
    if (this._data) return this._data;
    const data = await this._readDocument();
    if (this.project) verifyProject(this.project, data);
    this._data = data;
    return data;
  }

  async _readDocument() {
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      return this._normalizeDocument(JSON.parse(raw));
    } catch (error) {
      if (error.code !== "ENOENT") {
        throw new RemoteError("CONFIG_READ_FAILED", "Failed to read plugin configuration", {
          path: this.filePath,
          cause: String(error.message || error).slice(0, 300),
        });
      }
      return emptyDocument();
    }
  }

  async projectBinding() {
    // A different process may have revoked the entry or changed its policy.
    // Refresh between calls, never in the middle of a local config write.
    const read = this._queue.then(async () => {
      const data = await this._readDocument();
      const binding = verifyProject(this.project, data);
      this._data = data;
      return binding;
    });
    this._queue = read.catch(() => {});
    return read;
  }

  async manageProject({ action, workspaceId, name, revision, confirm }) {
    if (this.project) throw new RemoteError("PROJECT_LOCKED", "Manage projects from an unbound workbench.");
    return this._serialize(async data => {
      const workspace = data.workspaces.find(item => item.id === workspaceId);
      const connection = data.connections.find(item => item.id === workspace?.connectionId);
      if (!workspace || !connection) throw new RemoteError("WORKSPACE_NOT_FOUND", "Unknown workspace");
      const current = projectInfo(workspace, connection, this.projectDirectory, this.host);
      if (action === "status") return current;
      if (confirm !== true || revision !== current.revision) {
        throw new RemoteError("PROJECT_CHANGED", "Check the current project and confirm again.");
      }
      if (action === "upgrade" || action === "restore") {
        return updateProject(workspace, connection, this.dataDir, action, this.projectDirectory, () => this._save(), this.host);
      }
      if (action === "create") {
        workspace.project = await createProject(workspace, connection, this.dataDir, name, this.projectDirectory, this.host);
      } else if (action === "unlink" && workspace.project) {
        delete workspace.project;
      } else {
        throw new RemoteError("INVALID_ARGUMENT", "Unknown project operation");
      }
      await this._save();
      return projectInfo(workspace, connection, this.projectDirectory, this.host);
    });
  }

  _normalizeDocument(document) {
    if (!document || typeof document !== "object") {
      return emptyDocument();
    }
    const connections = Array.isArray(document.connections)
      ? document.connections.filter((item) => item && typeof item === "object" && item.id)
      : [];
    const workspaces = Array.isArray(document.workspaces)
      ? document.workspaces
          .filter((item) => item && typeof item === "object" && item.id && item.connectionId)
          .map((workspace) => ({ ...workspace }))
      : [];
    // Version 1 stored one workspace on each connection record. Preserve its id so
    // existing tool calls can keep addressing the default workspace by that id.
    for (const connection of connections) {
      if (workspaces.some((workspace) => workspace.connectionId === connection.id && workspace.isDefault)) {
        continue;
      }
      const id = connection.id;
      workspaces.push({
        id,
        connectionId: connection.id,
        name: connection.name || connection.host,
        isDefault: true,
        createdAt: connection.createdAt || nowIso(),
        updatedAt: connection.updatedAt || nowIso(),
      });
      if (connection.root) workspaces[workspaces.length - 1].root = connection.root;
    }
    const trustedHosts = Object.create(null);
    if (
      document.trustedHosts &&
      typeof document.trustedHosts === "object" &&
      !Array.isArray(document.trustedHosts)
    ) {
      for (const [key, entries] of Object.entries(document.trustedHosts)) {
        if (!Array.isArray(entries)) continue;
        trustedHosts[key] = entries
          .filter((entry) => entry && typeof entry.fingerprint === "string")
          .map((entry) => ({ ...entry }));
      }
    }
    return { version: 2, connections, workspaces, trustedHosts };
  }

  async _save() {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const tempPath = `${this.filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    const serialized = `${JSON.stringify(this._data, null, 2)}\n`;
    await fs.writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.chmod(tempPath, 0o600).catch(() => {});
    await fs.rename(tempPath, this.filePath);
    await fs.chmod(this.filePath, 0o600).catch(() => {});
  }

  _serialize(operation) {
    const run = this._queue.then(async () => {
      // Multiple Codex sessions can write the same file. Reload under the
      // lock so a visit cannot undo a concurrent policy or host-key change.
      await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
      const lock = this.filePath + ".lock";
      const deadline = Date.now() + 3000;
      let clearedStale = false;
      for (;;) {
        try {
          await fs.mkdir(lock, { mode: 0o700 });
          break;
        } catch (error) {
          if (error.code !== "EEXIST") throw error;
          if (Date.now() >= deadline) {
            if (!clearedStale) {
              const info = await fs.stat(lock).catch(() => null);
              if (info && Date.now() - info.mtimeMs > 30000) {
                clearedStale = true;
                await fs.rmdir(lock).catch(() => {});
                continue;
              }
            }
            throw new RemoteError("CONFIG_BUSY", "Configuration is locked. Check for another running writer.", { lock });
          }
          await delay(25);
        }
      }
      try {
        this._data = null;
        return await operation(await this._load());
      } catch (error) {
        this._data = null;
        throw error;
      } finally {
        await fs.rmdir(lock).catch(() => {});
      }
    });
    this._queue = run.catch(() => {});
    return run;
  }

  get dataDirectory() {
    return this.dataDir;
  }

  async listConnections() {
    const data = await this._load();
    return data.connections.map((connection) => ({ ...connection }));
  }

  async getConnection(id) {
    const data = await this._load();
    const connection = data.connections.find((item) => item.id === id);
    if (!connection) {
      throw new RemoteError("CONNECTION_NOT_FOUND", "Remote connection was not found", {
        connectionId: id,
      });
    }
    return { ...connection };
  }

  async addConnection(input) {
    return this._serialize(async (data) => {
      if (data.connections.length >= MAX_CONNECTIONS) {
        throw new RemoteError("TOO_MANY_CONNECTIONS", "Connection limit reached");
      }

      const host = validateHost(input?.host);
      const baseId = makeId(input?.id || input?.name || host);
      let id = baseId;
      let suffix = 2;
      while (
        data.connections.some((item) => item.id === id) ||
        data.workspaces.some((item) => item.id === id)
      ) {
        id = `${baseId}-${suffix++}`;
      }

      const connection = {
        id,
        name: cleanString(input?.name, 100) || host,
        host,
        port: validatePort(input?.port),
        username: validateUsername(input?.username),
        root: validateRoot(input?.root),
        identityFile: validateIdentityFile(input?.identityFile),
        useSshConfig: input?.useSshConfig !== false,
        persistentPowerShell: input?.persistentPowerShell === true,
        policyMode: normalizePolicyMode(input?.policyMode),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      for (const [key, value] of Object.entries(connection)) {
        if (value === undefined) delete connection[key];
      }
      data.connections.push(connection);
      const workspace = {
        id: connection.id,
        connectionId: connection.id,
        name: connection.name,
        root: connection.root,
        isDefault: true,
        policyMode: connection.policyMode,
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
      };
      if (workspace.root === undefined) delete workspace.root;
      data.workspaces.push(workspace);
      await this._save();
      return { ...connection };
    });
  }

  async updateConnection(id, patch) {
    return this._serialize(async (data) => {
      const index = data.connections.findIndex((item) => item.id === id);
      if (index === -1) {
        throw new RemoteError("CONNECTION_NOT_FOUND", "Remote connection was not found", {
          connectionId: id,
        });
      }
      const current = data.connections[index];
      const next = { ...current };
      if (patch.name !== undefined) next.name = cleanString(patch.name, 100) || current.name;
      if (patch.host !== undefined) next.host = validateHost(patch.host);
      if (patch.port !== undefined) next.port = validatePort(patch.port);
      if (patch.username !== undefined) next.username = validateUsername(patch.username);
      if (patch.root !== undefined) next.root = validateRoot(patch.root);
      if (patch.identityFile !== undefined) next.identityFile = validateIdentityFile(patch.identityFile);
      if (patch.useSshConfig !== undefined) next.useSshConfig = patch.useSshConfig !== false;
      if (patch.persistentPowerShell !== undefined) {
        next.persistentPowerShell = patch.persistentPowerShell === true;
      }
      if (patch.policyMode !== undefined) {
        next.policyMode = normalizePolicyMode(patch.policyMode);
      }
      for (const key of ["root", "port", "username", "identityFile"]) {
        if (next[key] === undefined) delete next[key];
      }
      next.updatedAt = nowIso();
      data.connections[index] = next;
      const workspace = data.workspaces.find(
        (item) => item.connectionId === id && item.isDefault,
      );
      if (workspace && (patch.root !== undefined || patch.name !== undefined)) {
        if (patch.name !== undefined) workspace.name = next.name;
        if (patch.root !== undefined) workspace.root = next.root;
        if (workspace.root === undefined) delete workspace.root;
        workspace.updatedAt = nowIso();
      }
      if (workspace && patch.policyMode !== undefined) {
        workspace.policyMode = next.policyMode;
        workspace.updatedAt = nowIso();
      }
      await this._save();
      return { ...next };
    });
  }

  async removeConnection(id) {
    return this._serialize(async (data) => {
      const before = data.connections.length;
      data.connections = data.connections.filter((item) => item.id !== id);
      if (data.connections.length === before) {
        throw new RemoteError("CONNECTION_NOT_FOUND", "Remote connection was not found", {
          connectionId: id,
        });
      }
      data.workspaces = data.workspaces.filter((item) => item.connectionId !== id);
      await this._save();
      return { id, removed: true };
    });
  }

  _workspaceView(workspace, connection) {
    const view = {
      id: workspace.id,
      workspaceId: workspace.id,
      connectionId: connection.id,
      profileId: connection.id,
      name: workspace.name || connection.name || connection.host,
      host: connection.host,
      port: connection.port,
      username: connection.username,
      root: workspace.root,
      identityFile: connection.identityFile,
      useSshConfig: connection.useSshConfig !== false,
      isDefault: workspace.isDefault === true,
      pinned: workspace.pinned === true,
      lastUsedAt: typeof workspace.lastUsedAt === "string" ? workspace.lastUsedAt : null,
      policyMode: normalizePolicyMode(workspace.policyMode, connection.policyMode || "workspace-write"),
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    };
    for (const [key, value] of Object.entries(view)) {
      if (value === undefined) delete view[key];
    }
    return view;
  }

  async listWorkspaces() {
    const data = await this._load();
    const connections = new Map(data.connections.map((item) => [item.id, item]));
    return data.workspaces
      .filter(workspace => connections.has(workspace.connectionId) && (!this.project || this.project.workspaceId === workspace.id))
      .map((workspace) => this._workspaceView(workspace, connections.get(workspace.connectionId)));
  }

  async getWorkspace(id) {
    const data = await this._load();
    const connections = new Map(data.connections.map((item) => [item.id, item]));
    let workspace = data.workspaces.find((item) => item.id === id);
    if (!workspace && connections.has(id)) {
      workspace = data.workspaces.find(
        (item) => item.connectionId === id && item.isDefault,
      );
    }
    const connection = workspace && connections.get(workspace.connectionId);
    if (!workspace || !connection) {
      throw new RemoteError("WORKSPACE_NOT_FOUND", "Remote workspace was not found", {
        workspaceId: id,
      });
    }
    return this._workspaceView(workspace, connection);
  }

  async getConnectionForWorkspace(id) {
    const data = await this._load();
    const workspace = data.workspaces.find((item) => item.id === id) ||
      data.workspaces.find((item) => item.connectionId === id && item.isDefault);
    const connection = workspace && data.connections.find((item) => item.id === workspace.connectionId);
    if (!workspace || !connection) {
      throw new RemoteError("WORKSPACE_NOT_FOUND", "Remote workspace was not found", {
        workspaceId: id,
      });
    }
    return {
      ...this._workspaceView(workspace, connection),
      connection,
      workspace,
    };
  }

  async addWorkspace(input) {
    return this._serialize(async (data) => {
      const connection = data.connections.find((item) => item.id === input?.connectionId);
      if (!connection) {
        throw new RemoteError("CONNECTION_NOT_FOUND", "Remote connection was not found", {
          connectionId: input?.connectionId,
        });
      }
      if (data.workspaces.length >= MAX_WORKSPACES) {
        throw new RemoteError("TOO_MANY_WORKSPACES", "Remote workspace limit reached");
      }
      const root = validateRoot(input?.root);
      if (!root) {
        throw new RemoteError(
          "INVALID_WORKSPACE",
          "A remote workspace requires an absolute POSIX path",
        );
      }
      const existing = data.workspaces.find(
        (item) => item.connectionId === connection.id &&
          validateRoot(item.root) === root,
      );
      if (existing) {
        return {
          ...(await this.getWorkspace(existing.id)),
          existing: true,
        };
      }
      const baseId = makeId(input?.id || `${connection.id}-${posix.basename(root)}`);
      const base = baseId === "connection" ? "workspace" : baseId;
      let id = base;
      let suffix = 2;
      while (data.workspaces.some((item) => item.id === id) ||
        data.connections.some((item) => item.id === id)) {
        id = `${base}-${suffix++}`;
      }
      const workspace = {
        id,
        connectionId: connection.id,
        name: cleanString(input?.name, 100) || posix.basename(root) || root,
        root,
        isDefault: false,
        policyMode: normalizePolicyMode(input?.policyMode, connection.policyMode || "workspace-write"),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
      data.workspaces.push(workspace);
      await this._save();
      return this._workspaceView(workspace, connection);
    });
  }

  async updateWorkspacePreferences({ workspaceId, pinned, visited, view, readView }) {
    if (readView === true) {
      const workspace = (await this._load()).workspaces.find(item => item.id === workspaceId);
      if (!workspace) throw new RemoteError("WORKSPACE_NOT_FOUND", "Unknown workspace");
      return { workspaceId, view: workspace.sidebarView || {} };
    }
    return this._serialize(async (data) => {
      const item = data.workspaces.find(w => w.id === workspaceId);
      if (!item) throw new RemoteError("WORKSPACE_NOT_FOUND", "Unknown workspace");
      if (typeof pinned !== "boolean" && visited !== true && !view) {
        throw new RemoteError("INVALID_ARGUMENT", "Supply pinned or visited");
      }
      const next = { ...item };
      if (typeof pinned === "boolean") next.pinned = pinned;
      if (view) {
        next.sidebarView = { ...item.sidebarView, ...view };
        if (next.sidebarView.restore === "off") delete next.sidebarView.session;
        if (Buffer.byteLength(JSON.stringify(next.sidebarView)) > 65536) {
          throw new RemoteError("INVALID_ARGUMENT", "Sidebar preferences exceed 64 KiB");
        }
      }
      if (visited === true) next.lastUsedAt = nowIso();
      data.workspaces[data.workspaces.indexOf(item)] = next;
      await this._save();
      return { workspaceId, pinned: next.pinned === true, lastUsedAt: next.lastUsedAt || null };
    });
  }

  async removeWorkspace(id) {
    return this._serialize(async (data) => {
      const workspace = data.workspaces.find((item) => item.id === id);
      if (!workspace) {
        throw new RemoteError("WORKSPACE_NOT_FOUND", "Remote workspace was not found", {
          workspaceId: id,
        });
      }
      if (workspace.isDefault) {
        throw new RemoteError(
          "DEFAULT_WORKSPACE_PROTECTED",
          "Use connection removal to delete the default workspace",
        );
      }
      data.workspaces = data.workspaces.filter((item) => item.id !== id);
      await this._save();
      return { id, workspaceId: id, removed: true };
    });
  }

  async getWorkspacePolicy(id) {
    const binding = await this.getConnectionForWorkspace(id);
    return normalizePolicyMode(
      binding.workspace?.policyMode,
      normalizePolicyMode(binding.connection?.policyMode, "workspace-write"),
    );
  }

  async setWorkspacePolicy(id, policyMode) {
    return this._serialize(async (data) => {
      const workspace = data.workspaces.find((item) => item.id === id) ||
        data.workspaces.find((item) => item.connectionId === id && item.isDefault);
      if (!workspace) {
        throw new RemoteError("WORKSPACE_NOT_FOUND", "Remote workspace was not found", {
          workspaceId: id,
        });
      }
      workspace.policyMode = normalizePolicyMode(policyMode);
      workspace.updatedAt = nowIso();
      await this._save();
      const connection = data.connections.find((item) => item.id === workspace.connectionId);
      return {
        workspaceId: workspace.id,
        connectionId: workspace.connectionId,
        policyMode: workspace.policyMode,
        connectionName: connection?.name || null,
      };
    });
  }

  async listTrustedKeys(hostKey) {
    const data = await this._load();
    const entries = data.trustedHosts?.[hostKey];
    return Array.isArray(entries) ? entries.map((item) => ({ ...item })) : [];
  }

  async trustHostKey(hostKey, fingerprint, info = {}) {
    const normalized = normalizeFingerprint(fingerprint);
    if (!normalized) {
      throw new RemoteError("INVALID_FINGERPRINT", "Invalid host fingerprint");
    }
    return this._serialize(async (data) => {
      const existing = Object.hasOwn(data.trustedHosts, hostKey)
        ? [...data.trustedHosts[hostKey]]
        : [];
      if (existing.some((item) => item.fingerprint === normalized)) {
        return { hostKey, fingerprint: normalized, added: false };
      }
      if (Object.values(data.trustedHosts).flat().length >= MAX_TRUSTED_KEYS) {
        throw new RemoteError("TOO_MANY_TRUSTED_KEYS", "Trusted host key limit reached");
      }
      const entry = { fingerprint: normalized, trustedAt: nowIso() };
      if (
        typeof info.publicKey === "string" &&
        /^[A-Za-z0-9+/]+={0,2}$/u.test(info.publicKey) &&
        typeof info.keyType === "string" &&
        /^(ssh|ecdsa|sk)-[A-Za-z0-9@._-]+$/u.test(info.keyType)
      ) {
        entry.publicKey = info.publicKey;
        entry.keyType = info.keyType;
      }
      existing.push(entry);
      data.trustedHosts[hostKey] = existing;
      await this._save();
      return { hostKey, fingerprint: normalized, added: true };
    });
  }
}
