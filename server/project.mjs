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
export const PLUGIN_NAME = "codex-agy-remote-ssh";

export function resolveHost(explicitHost = null, env = process.env) {
  if (explicitHost !== undefined && explicitHost !== null && explicitHost !== "") {
    const normalized = String(explicitHost).trim().toLowerCase();
    if (normalized === "antigravity" || normalized === "agy") return "antigravity";
    if (normalized === "codex") return "codex";
    throw new RemoteError("INVALID_PROJECT", "Expected --host codex|antigravity");
  }
  if (
    env?.AGY_REMOTE_DATA_DIR ||
    env?.ANTIGRAVITY_LS_ADDRESS ||
    env?.ELECTRON_RUN_AS_NODE === "1"
  ) {
    return "antigravity";
  }
  return "codex";
}

function target(workspace, connection) {
  return JSON.stringify([workspace.id, workspace.root, connection.id, connection.host,
    connection.port, connection.username, connection.useSshConfig, connection.identityFile]);
}

export function projectOptions(args) {
  if (args.length === 0) return {};
  const result = {};
  let index = 0;
  while (index < args.length) {
    const arg = args[index];
    if (arg === "--host") {
      if (index + 1 >= args.length || !args[index + 1]) {
        throw new RemoteError("INVALID_PROJECT", "Expected --host codex|antigravity");
      }
      result.host = resolveHost(args[index + 1]);
      index += 2;
      continue;
    }
    if (arg?.startsWith("--host=")) {
      const value = arg.slice("--host=".length);
      if (!value) {
        throw new RemoteError("INVALID_PROJECT", "Expected --host=codex|antigravity");
      }
      result.host = resolveHost(value);
      index += 1;
      continue;
    }
    if (arg === "--data-dir") {
      if (index + 1 >= args.length || !args[index + 1]) {
        throw new RemoteError("INVALID_PROJECT", "Expected --data-dir <dataDirectory>");
      }
      result.dataDir = path.resolve(args[index + 1]);
      index += 2;
      continue;
    }
    if (arg?.startsWith("--data-dir=")) {
      const dir = arg.slice("--data-dir=".length);
      if (!dir) {
        throw new RemoteError("INVALID_PROJECT", "Expected --data-dir=<dataDirectory>");
      }
      result.dataDir = path.resolve(dir);
      index += 1;
      continue;
    }
    if (arg === "--project") {
      const workspaceId = args[index + 1];
      const key = args[index + 2];
      const dataDir = args[index + 3];
      if (
        index + 3 >= args.length ||
        !workspaceId ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/u.test(key) ||
        !path.isAbsolute(dataDir)
      ) {
        throw new RemoteError("INVALID_PROJECT", "Expected --project <workspaceId> <bindingId> <dataDirectory>");
      }
      result.dataDir = dataDir;
      result.project = { workspaceId, key };
      index += 4;
      continue;
    }
    throw new RemoteError("INVALID_PROJECT", "Expected --project <workspaceId> <bindingId> <dataDirectory>");
  }
  return result;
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

function projectPluginManifest() {
  return `${JSON.stringify({
    name: PLUGIN_NAME,
    displayName: "Remote SSH Workbench (SSH Project)",
    description: "Bound SSH project launcher generated locally by Remote SSH Workbench.",
  }, null, 2)}\n`;
}

function codexProjectConfig(workspaceId, key, dataDir, script = entry, runtime = process.execPath) {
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

function antigravityProjectConfig(
  workspaceId,
  key,
  dataDir,
  script = entry,
  runtime = process.execPath,
  electronRunAsNode = process.env.ELECTRON_RUN_AS_NODE === "1",
) {
  // Use the global plugin's name and server name so the workspace plugin
  // overrides the default global registration in Antigravity.
  const server = {
    command: runtime,
    args: [script, "--host", "antigravity", "--project", workspaceId, key, path.resolve(dataDir)],
  };
  if (electronRunAsNode) {
    server.env = { ELECTRON_RUN_AS_NODE: "1" };
  }
  return `${JSON.stringify({ mcpServers: { remoteWorkbench: server } }, null, 2)}\n`;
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

function recordHost(record, fallbackHost = "codex") {
  if (record?.host === "antigravity") return "antigravity";
  if (record?.host === "codex") return "codex";
  if (typeof record?.electronRunAsNode === "boolean") return "antigravity";
  return fallbackHost === "antigravity" ? "antigravity" : "codex";
}

export function projectInfo(workspace, connection, directory = base, host = "codex") {
  const record = workspace.project;
  const effectiveHost = record ? recordHost(record, host) : (host === "antigravity" ? "antigravity" : "codex");
  const name = record?.name || (workspace.name || workspace.id).replace(/[<>:"/\\|?*\x00-\x1f\x7f]/gu, "-")
    .slice(0, 64).trim().replace(/\.+$/u, "") || "workspace";
  const entryVersion = launcherVersion(record);
  const currentElectron = process.env.ELECTRON_RUN_AS_NODE === "1";
  const targetChanged = Boolean(record && record.target !== target(workspace, connection));
  const outdated = Boolean(record && (
    record.entry !== entry ||
    (record.runtime && record.runtime !== process.execPath) ||
    (effectiveHost === "antigravity" && typeof record.electronRunAsNode === "boolean" && record.electronRunAsNode !== currentElectron) ||
    (entryVersion && entryVersion !== VERSION)
  ));
  const newer = entryVersion && entryVersion.localeCompare(VERSION, "en", { numeric: true }) > 0;
  return {
    name, directory, host: effectiveHost, path: record ? path.join(directory, "[SSH] " + name) : null,
    stale: targetChanged || outdated, targetChanged, entryVersion, currentVersion: VERSION,
    canUpgrade: !targetChanged && outdated && !newer,
    canRestore: !targetChanged && !outdated && Boolean(record?.previous),
    previousVersion: launcherVersion(record?.previous),
    revision: record?.revision || record?.key || null,
  };
}

export async function createProject(workspace, connection, dataDir, input, directory = base, host = "codex") {
  const effectiveHost = host === "antigravity" ? "antigravity" : "codex";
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
  const options = { encoding: "utf8", mode: 0o600, flag: "wx" };
  await fs.writeFile(path.join(folder, "AGENTS.md"), instructions, options);
  if (effectiveHost === "antigravity") {
    const agentsDir = path.join(folder, ".agents");
    const pluginsDir = path.join(agentsDir, "plugins");
    const pluginDir = path.join(pluginsDir, PLUGIN_NAME);
    await fs.mkdir(agentsDir, { mode: 0o700 });
    await fs.mkdir(pluginsDir, { mode: 0o700 });
    await fs.mkdir(pluginDir, { mode: 0o700 });
    const electronRunAsNode = process.env.ELECTRON_RUN_AS_NODE === "1";
    await fs.writeFile(path.join(pluginDir, "plugin.json"), projectPluginManifest(), options);
    await fs.writeFile(
      path.join(pluginDir, "mcp_config.json"),
      antigravityProjectConfig(workspace.id, key, dataDir, entry, process.execPath, electronRunAsNode),
      options,
    );
    return {
      name,
      key,
      host: "antigravity",
      target: target(workspace, connection),
      entry,
      version: VERSION,
      runtime: process.execPath,
      electronRunAsNode,
    };
  }
  const config = path.join(folder, ".codex");
  await fs.mkdir(config, { mode: 0o700 });
  await fs.writeFile(path.join(config, "config.toml"), codexProjectConfig(workspace.id, key, dataDir), options);
  return { name, key, host: "codex", target: target(workspace, connection), entry, version: VERSION, runtime: process.execPath };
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
export async function updateProject(workspace, connection, dataDir, action, directory = base, save, host = "codex") {
  const info = projectInfo(workspace, connection, directory, host);
  const record = workspace.project;
  const effectiveHost = info.host;
  const restoring = action === "restore";
  if (!(restoring ? info.canRestore : info.canUpgrade) || !record.name || invalidName.test(record.name) ||
      record.name !== record.name.trim() || !path.isAbsolute(record.entry)) {
    throw new RemoteError("PROJECT_CHANGED", "Check the current project and confirm again.");
  }
  const folder = info.path;
  const isAgy = effectiveHost === "antigravity";
  const agentsDir = path.join(folder, ".agents");
  const pluginsDir = path.join(agentsDir, "plugins");
  const configDir = isAgy ? path.join(pluginsDir, PLUGIN_NAME) : path.join(folder, ".codex");
  const fileName = isAgy ? "mcp_config.json" : "config.toml";
  const file = path.join(configDir, fileName);
  const manifestText = isAgy ? projectPluginManifest() : null;
  const check = async expected => {
    const dirs = isAgy ? [directory, folder, agentsDir, pluginsDir, configDir] : [directory, folder, configDir];
    for (const dir of dirs) await checkLocal(dir);
    await checkLocal(path.join(folder, "AGENTS.md"), instructions);
    if (isAgy) await checkLocal(path.join(configDir, "plugin.json"), manifestText);
    await checkLocal(file, expected);
  };
  const currentElectron = process.env.ELECTRON_RUN_AS_NODE === "1";
  const current = {
    entry: record.entry,
    runtime: record.runtime || process.execPath,
    ...(isAgy ? { electronRunAsNode: typeof record.electronRunAsNode === "boolean" ? record.electronRunAsNode : currentElectron } : {}),
    version: info.entryVersion,
  };
  const next = restoring
    ? record.previous
    : { entry, runtime: process.execPath, ...(isAgy ? { electronRunAsNode: currentElectron } : {}), version: VERSION };
  const render = isAgy
    ? spec => antigravityProjectConfig(workspace.id, record.key, dataDir, spec.entry, spec.runtime, spec.electronRunAsNode === true)
    : spec => codexProjectConfig(workspace.id, record.key, dataDir, spec.entry, spec.runtime);
  const before = render(current), after = render(next);
  await check(before);
  const backup = restoring ? next.backup : randomUUID();
  if (!/^[a-f0-9-]{36}$/u.test(backup)) throw modified();
  const backupPath = path.join(configDir, fileName + "." + backup + ".bak");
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
  workspace.project = {
    ...record,
    host: effectiveHost,
    entry: next.entry,
    runtime: next.runtime,
    ...(isAgy ? { electronRunAsNode: next.electronRunAsNode === true } : {}),
    version: next.version,
    revision: randomUUID(),
    previous: restoring ? null : { ...current, backup },
  };
  try {
    await save();
  } catch (error) {
    workspace.project = record;
    await replace(after, before);
    throw error;
  }
  return projectInfo(workspace, connection, directory, effectiveHost);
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

const APP_ONLY_VISIBILITY = Object.freeze({ ui: Object.freeze({ visibility: Object.freeze(["app"]) }) });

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

// Antigravity MCP Apps enforces SEP-1865 tool visibility: internal tools must
// remain in tools/list with visibility: ["app"] so the UI iframe can invoke
// them while the model only sees model-visible tools (26 unbound / 25 bound).
export function antigravityTools(definitions, bound = false, { includeAppOnly = true } = {}) {
  const result = [];
  for (const tool of definitions) {
    const isAppOnly = Boolean(
      Array.isArray(tool._meta?.ui?.visibility) && !tool._meta.ui.visibility.includes("model"),
    );
    if (isAppOnly) {
      if (includeAppOnly) result.push(tool);
      continue;
    }
    if (bound && tool.name === "remote_list_workspaces") {
      if (includeAppOnly) {
        result.push({
          ...tool,
          _meta: {
            ...(tool._meta || {}),
            ui: { ...(tool._meta?.ui || {}), visibility: APP_ONLY_VISIBILITY.ui.visibility },
          },
        });
      }
      continue;
    }
    const schema = structuredClone(tool.inputSchema);
    if (bound) {
      delete schema.properties.workspaceId;
      delete schema.properties.connectionId;
    }
    if (schema.anyOf?.every(option => option.required?.some(key => ["connectionId", "workspaceId"].includes(key)))) {
      delete schema.anyOf;
    }
    result.push({ ...tool, inputSchema: schema });
  }
  return result;
}

export function isModelVisibleTool(tool) {
  const visibility = tool?._meta?.ui?.visibility;
  return !Array.isArray(visibility) || visibility.length === 0 || visibility.includes("model");
}
