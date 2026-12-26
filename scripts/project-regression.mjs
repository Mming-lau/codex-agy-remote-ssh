import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createAuthBroker } from "../server/auth-broker.mjs";
import { ConfigStore } from "../server/config-store.mjs";
import { isModelVisibleTool, projectOptions } from "../server/project.mjs";
import { VERSION } from "../server/version.mjs";
import { RemoteManager } from "../server/remote-client.mjs";
import { WorkbenchTools } from "../server/tools.mjs";
import { McpServer } from "../server/mcp-server.mjs";

const root = await fs.mkdtemp(path.join(os.tmpdir(), "ssh-project-"));
const dataDir = path.join(root, "local data");
const projectDirectory = path.join(root, "项目");
const source = new ConfigStore({ dataDir, projectDirectory, host: "codex" });
const broker = await createAuthBroker({ manageProject: body => source.manageProject(body) });
const instances = [];
try {
  assert.deepEqual(projectOptions(["--data-dir", dataDir]), { dataDir: path.resolve(dataDir) });
  assert.deepEqual(projectOptions([`--data-dir=${dataDir}`]), { dataDir: path.resolve(dataDir) });
  assert.deepEqual(projectOptions(["--host", "antigravity", "--data-dir", dataDir]), {
    host: "antigravity",
    dataDir: path.resolve(dataDir),
  });
  const profile = await source.addConnection({ id: "demo", host: "example.invalid", root: "/other", username: "private-user" });
  const a = await source.addWorkspace({ connectionId: profile.id, root: "/alpha", name: "Alpha" });
  const b = await source.addWorkspace({ connectionId: profile.id, root: "/beta", name: "Beta" });
  const request = (body, token = broker.pageToken) => fetch(broker.origin + "/project", {
    method: "POST", headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const create = { workspaceId: a.id, action: "create", name: "设计 A", confirm: true, revision: null };
  assert.equal((await request(create, "invalid")).status, 403);
  assert.equal((await request({ ...create, confirm: false })).status, 400);
  for (const name of ["../etc", "D:\\tmp", "a/b", ".", "bad\nname"]) {
    await assert.rejects(source.manageProject({ ...create, name }), { code: "INVALID_PROJECT_NAME" });
  }
  const created = await (await request(create)).json();
  assert.equal(created.path, path.join(projectDirectory, "[SSH] 设计 A"));
  assert.deepEqual((await fs.readdir(created.path)).sort(), [".codex", "AGENTS.md"]);
  await assert.rejects(source.manageProject(create), { code: "PROJECT_CHANGED" });
  await assert.rejects(source.manageProject({ ...create, workspaceId: b.id }), { code: "PROJECT_EXISTS" });
  const second = await source.manageProject({ ...create, workspaceId: b.id, name: "B" });
  assert.throws(() => projectOptions(["--project", a.id]), { code: "INVALID_PROJECT" });
  const open = async project => {
    const text = await fs.readFile(path.join(project.path, ".codex", "config.toml"), "utf8");
    assert.match(text, /^\[mcp_servers\.remoteWorkbench\]$/mu);
    assert.doesNotMatch(text, /private-user|example\.invalid|\/alpha|\/beta/u);
    const [script, ...args] = JSON.parse(text.match(/^args = (.+)$/mu)[1]);
    await fs.access(script);
    const store = new ConfigStore({ host: "codex", ...projectOptions(args) });
    await store.projectBinding();
    const manager = new RemoteManager({ store });
    const tools = new WorkbenchTools({ manager, configStore: store, host: "codex", codex: true });
    instances.push(tools);
    manager.readFile = async (id, file) => ({ workspaceId: id, content: file });
    const server = new McpServer({ backend: tools });
    const init = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" });
    assert.match(init.result.instructions, /Fixed SSH project binding/u);
    assert.equal(tools.list().length, 25);
    for (const tool of tools.list()) {
      assert.notEqual(tool.name, "remote_list_workspaces");
      assert.equal(tool.inputSchema.anyOf, undefined);
      for (const field of ["workspaceId", "connectionId"]) {
        assert(!Object.hasOwn(tool.inputSchema.properties, field));
        assert(!tool.inputSchema.required.includes(field));
      }
    }
    return tools;
  };
  const [left, right] = await Promise.all([open(created), open(second)]);
  const opened = await left.call("remote_open_workbench", {});
  assert.equal(opened.structuredContent.workspaceId, a.id);
  assert.equal(opened.structuredContent.connectionId, profile.id);
  const read = async (tools, args = {}) => (await tools.call("remote_read_file", { path: "top.sv", ...args })).structuredContent;
  assert.deepEqual((await Promise.all([read(left), read(right), read(left)])).map(v => v.workspaceId), [a.id, b.id, a.id]);
  const list = (await left.call("remote_list_workspaces", { details: true })).structuredContent;
  assert.equal(list.bound, true);
  assert.deepEqual(list.workspaces.map(w => w.id), [a.id]);
  assert.equal((await read(left, { workspaceId: b.id })).error.code, "PROJECT_TARGET_MISMATCH");
  assert.equal((await read(left, { connectionId: "other" })).error.code, "PROJECT_TARGET_MISMATCH");
  for (const [name, args] of [
    ["remote_connection_admin", { action: "remove", connectionId: profile.id, confirm: true }],
    ["remote_workspace_admin", { action: "add", root: "/unexpected" }],
    ["remote_browse_directories", { path: "/" }],
    ["remote_memory", { action: "peerExport" }],
    ["remote_audit", { action: "clear", confirm: true }],
  ]) {
    assert.equal((await left.call(name, args)).structuredContent.error.code, "PROJECT_LOCKED", name);
  }
  await source.setWorkspacePolicy(a.id, "read-only");
  const write = await left.call("remote_write_file", { path: "top.sv", content: "blocked" });
  assert.equal(write.structuredContent.error.code, "SESSION_READ_ONLY");
  // Reproduce a 1.9 launcher with only name/key/entry/target in the local store.
  const c = await source.addWorkspace({ connectionId: profile.id, root: "/gamma", name: "Gamma" });
  const original = await source.manageProject({ ...create, workspaceId: c.id, name: "demo-app" });
  const folder = path.join(original.path, ".codex");
  const file = path.join(folder, "config.toml");
  const agents = path.join(original.path, "AGENTS.md");
  const instructions = await fs.readFile(agents, "utf8");
  const canonical = await fs.readFile(file, "utf8");
  const doc = JSON.parse(await fs.readFile(source.filePath, "utf8"));
  const legacy = doc.workspaces.find(w => w.id === c.id).project;
  const oldDir = path.join(root, "1.9.0");
  const script = path.join(oldDir, "server", "main.mjs");
  const previous = canonical.replace(JSON.stringify(legacy.entry), JSON.stringify(script))
    .replace(JSON.stringify(path.dirname(path.dirname(legacy.entry))), JSON.stringify(oldDir));
  legacy.entry = script;
  delete legacy.version;
  delete legacy.runtime;
  await fs.writeFile(source.filePath, JSON.stringify(doc));
  const status = () => new ConfigStore({ dataDir, projectDirectory, host: "codex" }).manageProject({ action: "status", workspaceId: c.id });
  const old = await status();
  assert.equal(old.entryVersion, "1.9.0");
  assert.equal(old.currentVersion, VERSION);
  assert(old.canUpgrade && !old.canRestore);
  const upgrade = { action: "upgrade", workspaceId: c.id, revision: old.revision, confirm: true };
  await assert.rejects(source.manageProject({ ...upgrade, confirm: false }), { code: "PROJECT_CHANGED" });
  await fs.writeFile(file, previous + "# custom\n");
  await assert.rejects(source.manageProject(upgrade), { code: "PROJECT_MODIFIED" });
  assert.equal(await fs.readFile(file, "utf8"), previous + "# custom\n");
  await fs.writeFile(file, previous);
  await fs.appendFile(agents, "# custom\n");
  await assert.rejects(source.manageProject(upgrade), { code: "PROJECT_MODIFIED" });
  await fs.writeFile(agents, instructions);
  const link = path.join(root, "linked.toml");
  await fs.link(file, link);
  await assert.rejects(source.manageProject(upgrade), { code: "PROJECT_MODIFIED" });
  await fs.unlink(link);
  assert.deepEqual(await fs.readdir(folder), ["config.toml"]);
  const failing = new ConfigStore({ dataDir, projectDirectory, host: "codex" });
  failing._save = async () => { throw new Error("disk full"); };
  await assert.rejects(failing.manageProject(upgrade), /disk full/u);
  assert.equal(await fs.readFile(file, "utf8"), previous);
  assert.deepEqual(await status(), old);
  const prior = await fs.readdir(folder);
  const migrated = await (await request(upgrade)).json();
  assert.equal(migrated.path, old.path);
  assert.equal(migrated.entryVersion, VERSION);
  assert(migrated.canRestore && !migrated.canUpgrade);
  await assert.rejects(source.manageProject(upgrade), { code: "PROJECT_CHANGED" });
  assert.equal(await fs.readFile(file, "utf8"), canonical);
  assert.equal(await fs.readFile(agents, "utf8"), instructions);
  assert.equal((await read(await open(migrated))).workspaceId, c.id);
  const backup = path.join(folder, (await fs.readdir(folder)).find(n => !prior.includes(n) && n.endsWith(".bak")));
  assert.equal(await fs.readFile(backup, "utf8"), previous);
  const restore = { ...upgrade, action: "restore", revision: migrated.revision };
  await assert.rejects(source.manageProject(restore), { code: "PROJECT_RUNTIME_MISSING" });
  await fs.mkdir(path.dirname(script), { recursive: true });
  await fs.writeFile(script, "");
  await fs.appendFile(backup, "# changed");
  await assert.rejects(source.manageProject(restore), { code: "PROJECT_MODIFIED" });
  assert.equal(await fs.readFile(file, "utf8"), canonical);
  await fs.writeFile(backup, previous);
  const recovered = await source.manageProject(restore);
  assert.equal(recovered.entryVersion, old.entryVersion);
  assert.equal(await fs.readFile(file, "utf8"), previous);
  assert.equal((await status()).canUpgrade, true);

  const renamed = await source.manageProject({ ...create, revision: created.revision, name: "New" });
  assert.equal((await read(left)).error.code, "PROJECT_REVOKED");
  await fs.access(path.join(created.path, "AGENTS.md"));
  const replacement = await open(renamed);
  await source.manageProject({ workspaceId: a.id, action: "unlink", confirm: true, revision: renamed.revision });
  assert.equal((await read(replacement)).error.code, "PROJECT_REVOKED");
  assert.equal((await read(right)).workspaceId, b.id);
  await source.updateConnection(profile.id, { host: "changed.invalid" });
  assert.equal((await read(right)).error.code, "PROJECT_REVOKED");
  assert(!(await status()).canUpgrade);
  await assert.rejects(source.manageProject({ ...upgrade, revision: recovered.revision }), { code: "PROJECT_CHANGED" });
  assert.equal(await fs.readFile(file, "utf8"), previous);

  // Also verify Antigravity bound launcher creation, app-only visibility, and upgrade/restore.
  const agySource = new ConfigStore({ dataDir, projectDirectory, host: "antigravity" });
  const d = await agySource.addWorkspace({ connectionId: profile.id, root: "/delta", name: "Delta" });
  const agyCreated = await agySource.manageProject({ workspaceId: d.id, action: "create", name: "agy-app", confirm: true, revision: null });
  assert.equal(agyCreated.host, "antigravity");
  const agyPluginDir = path.join(agyCreated.path, ".agents", "plugins", "codex-agy-remote-ssh");
  assert.deepEqual((await fs.readdir(agyPluginDir)).sort(), ["mcp_config.json", "plugin.json"]);
  const agyManifest = JSON.parse(await fs.readFile(path.join(agyPluginDir, "plugin.json"), "utf8"));
  assert.equal(agyManifest.name, "codex-agy-remote-ssh");
  const agyConfig = JSON.parse(await fs.readFile(path.join(agyPluginDir, "mcp_config.json"), "utf8"));
  const [, ...agyArgs] = agyConfig.mcpServers.ssh.args;
  const agyBoundStore = new ConfigStore(projectOptions(agyArgs));
  assert.equal(agyBoundStore.host, "antigravity");
  await agyBoundStore.projectBinding();
  const agyManager = new RemoteManager({ store: agyBoundStore });
  const agyTools = new WorkbenchTools({ manager: agyManager, configStore: agyBoundStore, host: "antigravity", antigravity: true });
  instances.push(agyTools);
  const agyServer = new McpServer({ backend: agyTools });
  const agyInit = await agyServer.handleMessage({ jsonrpc: "2.0", id: 1, method: "initialize" });
  assert.equal(agyInit.result.serverInfo.name, "codex-agy-remote-ssh");
  assert.match(agyInit.result.instructions, /25 model-visible/u);
  assert.equal(agyTools.list().length, 49);
  assert.equal(agyTools.list().filter(isModelVisibleTool).length, 25);
  assert.deepEqual(agyTools.list().find(tool => tool.name === "remote_list_workspaces")?._meta?.ui?.visibility, ["app"]);
  agyManager.readFile = async (id, file) => ({ workspaceId: id, path: file, content: "bound-content", revision: "rev-bound" });
  const agyBoundRead = await agyTools.call("remote_read_file", { path: "top.sv" });
  assert.deepEqual(JSON.parse(agyBoundRead.content[0].text), agyBoundRead.structuredContent);
  assert.equal(JSON.parse(agyBoundRead.content[0].text).content, "bound-content");
} finally {
  for (const tools of instances) {
    await tools.close();
    await tools.manager.closeAll();
    await tools.audit.close();
  }
  await broker.close();
  await fs.rm(root, { recursive: true, force: true, maxRetries: 3 });
}
