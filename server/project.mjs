import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { RemoteError } from "./errors.mjs";
import { VERSION } from "./version.mjs";

const entry = fileURLToPath(new URL("./main.mjs", import.meta.url));
const base = path.join(os.homedir(), "RemoteProjects");
const invalidName = /[<>:"/\\|?*\x00-\x1f\x7f]|\.$/u;

function target(workspace, connection) {
  return JSON.stringify([workspace.id, workspace.root, connection.id, connection.host,
    connection.port, connection.username, connection.useSshConfig, connection.identityFile]);
}

export function projectOptions(args) {
  if (args.length === 0) return {};
  const [flag, workspaceId, key, dataDir] = args;
  if (args.length !== 4 || flag !== "--project" || !workspaceId ||
      !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(key) || !path.isAbsolute(dataDir)) {
    throw new RemoteError("INVALID_PROJECT", "Expected --project <workspaceId> <bindingId> <dataDirectory>");
  }
  return { dataDir, project: { workspaceId, key } };
}

export function verifyProject(project, data) {
  const workspace = data.workspaces.find(item => item.id === project.workspaceId);
  const connection = data.connections.find(item => item.id === workspace?.connectionId);
  if (!connection || !workspace?.project || workspace.project.key !== project.key ||
      workspace.project.target !== target(workspace, connection)) {
    throw new RemoteError("PROJECT_REVOKED", "SSH project removed or target changed. Re-create the entry from an unbound workbench.");
  }
  return { workspaceId: workspace.id, connectionId: connection.id };
}

function projectConfig(workspaceId, key, dataDir, script = entry, runtime = process.execPath) {
  // Use the plugin's server name so the trusted project overrides its default registration.
  return [
    "# Remote SSH Workbench. Generated locally. No remote runtime required.",
    "[mcp_servers.remoteWorkbench]",
    "command = " + JSON.stringify(runtime),
    "args = [" + [script, "--project", workspaceId, key, path.resolve(dataDir)].map(v => JSON.stringify(v)).join(", ") + "]",
    "cwd = " + JSON.stringify(path.dirname(path.dirname(script))),
    "required = true",
    "",
  ].join("\n");
}

const instructions = [
  "# SSH project",
  "",
  "This folder is a launcher only. The project files and shell are on a remote SSH host.",
  "For project work use remoteWorkbench remote_* tools with root-relative paths. The server binds the target.",
  "Do not run project commands locally or save project sources here. Local shell and Git refer to the launcher.",
  "If the server does not report a fixed project binding, stop and check project trust and configuration.",
  "For interactive authentication or host verification open remote_open_workbench. Never ask for secrets in chat.",
  "",
].join("\n");

function launcherVersion(record) {
  const version = record?.version || path.basename(path.dirname(path.dirname(record?.entry || "")));
  return /^\d+\.\d+\.\d+$/u.test(version) ? version : null;
}

export function projectInfo(workspace, connection, directory = base) {
  const record = workspace.project;
  const name = record?.name || (workspace.name || workspace.id).replace(/[<>:"/\\|?*\x00-\x1f\x7f]/gu, "-")
    .slice(0, 64).trim().replace(/\.+$/u, "") || "workspace";
  const entryVersion = launcherVersion(record);
  const targetChanged = Boolean(record && record.target !== target(workspace, connection));
  const outdated = Boolean(record && (record.entry !== entry || (record.runtime && record.runtime !== process.execPath)
    || (entryVersion && entryVersion !== VERSION)));
  const newer = entryVersion && entryVersion.localeCompare(VERSION, "en", { numeric: true }) > 0;
  return {
    name, directory, path: record ? path.join(directory, "[SSH] " + name) : null,
    stale: targetChanged || outdated, targetChanged, entryVersion, currentVersion: VERSION,
    canUpgrade: !targetChanged && outdated && !newer,
    canRestore: !targetChanged && !outdated && Boolean(record?.previous),
    previousVersion: launcherVersion(record?.previous),
    revision: record?.revision || record?.key || null,
  };
}

export async function createProject(workspace, connection, dataDir, input, directory = base) {
  const name = typeof input === "string" ? input.trim() : "";
  if (!name || name.length > 64 || invalidName.test(name) || name === "." || name === "..") {
    throw new RemoteError("INVALID_PROJECT_NAME", "Enter a valid project name of up to 64 characters.");
  }
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new RemoteError("INVALID_PROJECT_DIRECTORY", "RemoteProjects must be a local directory, not a link.");
  }
  const folder = path.join(directory, "[SSH] " + name);
  const key = randomUUID();
  try {
    await fs.mkdir(folder, { mode: 0o700 });
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
    throw new RemoteError("PROJECT_EXISTS", "Folder already exists. Choose another name.");
  }
  // Never replace or remove user files. Until the record is saved, the new server fails closed.
  const config = path.join(folder, ".codex");
  await fs.mkdir(config, { mode: 0o700 });
  const options = { encoding: "utf8", mode: 0o600, flag: "wx" };
  await fs.writeFile(path.join(folder, "AGENTS.md"), instructions, options);
  await fs.writeFile(path.join(config, "config.toml"), projectConfig(workspace.id, key, dataDir), options);
  return { name, key, target: target(workspace, connection), entry, version: VERSION, runtime: process.execPath };
}

const modified = () => new RemoteError("PROJECT_MODIFIED", "Entry files changed or missing. No files replaced.");

async function checkLocal(file, expected) {
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat || stat.isSymbolicLink()) throw modified();
  if (expected === undefined) {
    if (!stat.isDirectory()) throw modified();
  } else if (!stat.isFile() || stat.nlink !== 1 || stat.size !== Buffer.byteLength(expected) ||
      await fs.readFile(file, "utf8") !== expected) {
    throw modified();
  }
}

// Called only under the configuration lock, after revision and confirmation checks.
export async function updateProject(workspace, connection, dataDir, action, directory = base, save) {
  const info = projectInfo(workspace, connection, directory);
  const record = workspace.project;
  const restoring = action === "restore";
  if (!(restoring ? info.canRestore : info.canUpgrade) || !record.name || invalidName.test(record.name) ||
      record.name !== record.name.trim() || !path.isAbsolute(record.entry)) {
    throw new RemoteError("PROJECT_CHANGED", "Check the current project and confirm again.");
  }
  const folder = info.path;
  const config = path.join(folder, ".codex");
  const file = path.join(config, "config.toml");
  const check = async expected => {
    for (const dir of [directory, folder, config]) await checkLocal(dir);
    await checkLocal(path.join(folder, "AGENTS.md"), instructions);
    await checkLocal(file, expected);
  };
  const current = { entry: record.entry, runtime: record.runtime || process.execPath, version: info.entryVersion };
  const next = restoring ? record.previous : { entry, runtime: process.execPath, version: VERSION };
  const render = spec => projectConfig(workspace.id, record.key, dataDir, spec.entry, spec.runtime);
  const before = render(current), after = render(next);
  await check(before);
  const backup = restoring ? next.backup : randomUUID();
  if (!/^[a-f0-9-]{36}$/u.test(backup)) throw modified();
  const backupPath = path.join(config, "config.toml." + backup + ".bak");
  const options = { encoding: "utf8", mode: 0o600, flag: "wx", flush: true };
  if (restoring) {
    await checkLocal(backupPath, after);
    for (const filename of [next.entry, next.runtime]) {
      if (!path.isAbsolute(filename) || !(await fs.stat(filename).catch(() => null))?.isFile()) {
        throw new RemoteError("PROJECT_RUNTIME_MISSING", "The previous plugin or Node executable is unavailable.");
      }
    }
  } else {
    await fs.writeFile(backupPath, before, options);
    await checkLocal(backupPath, before);
  }
  async function replace(expected, content) {
    const temp = file + "." + randomUUID() + ".tmp";
    await fs.writeFile(temp, content, options);
    try {
      await check(expected);
      await checkLocal(temp, content);
      await fs.rename(temp, file);
    } catch (error) {
      await fs.unlink(temp).catch(() => {});
      throw error;
    }
  }
  await replace(before, after);
  workspace.project = { ...record, entry: next.entry, runtime: next.runtime, version: next.version,
    revision: randomUUID(), previous: restoring ? null : { ...current, backup } };
  try {
    await save();
  } catch (error) {
    workspace.project = record;
    await replace(after, before);
    throw error;
  }
  return projectInfo(workspace, connection, directory);
}

// Only the local sidebar can manage launchers. In bound mode, reject global
// configuration operations even if an internal action is invoked directly.
const localActions = new Set([
  "remote_open_workbench", "remote_list_workspaces", "remote_workspace_preferences",
  "remote_terminal_close", "remote_terminal_write", "remote_terminal_resize", "remote_terminal_read",
]);

export function bindInput(binding, name, input, scoped) {
  if ((!scoped && !localActions.has(name)) || name === "remote_browse_directories" || name.startsWith("remote_memory_")) {
    throw new RemoteError("PROJECT_LOCKED", "This action is unavailable in a bound SSH project.");
  }
  const { workspaceId, connectionId } = binding;
  if ((input.workspaceId !== undefined && input.workspaceId !== workspaceId) ||
      (input.connectionId !== undefined && input.connectionId !== connectionId)) {
    throw new RemoteError("PROJECT_TARGET_MISMATCH", "This SSH project cannot access another workspace.");
  }
  if (!scoped && !name.startsWith("remote_terminal_")) return input;
  const normalized = { ...input, workspaceId };
  delete normalized.connectionId;
  return normalized;
}

// Codex adapters can lose every named argument on a root anyOf. Only change
// discovery. Dispatch still validates the original schema and checks the pair.
export function codexTools(definitions, bound = false) {
  return definitions.filter(tool => !bound || tool.name !== "remote_list_workspaces").map(tool => {
    const schema = structuredClone(tool.inputSchema);
    if (bound) {
      delete schema.properties.workspaceId;
      delete schema.properties.connectionId;
    }
    if (schema.anyOf?.every(option => option.required?.some(key => ["connectionId", "workspaceId"].includes(key)))) {
      delete schema.anyOf;
    }
    return { ...tool, inputSchema: schema };
  });
}
