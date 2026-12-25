import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AuthBroker } from "../server/auth-broker.mjs";
import { buildExecCommand } from "../server/exec-utils.mjs";
import { GIT_PARSERS_FOR_TEST, GitService } from "../server/git.mjs";
import {
  MAX_TOOL_ARGUMENT_BYTES,
  validateToolInput,
} from "../server/input-validation.mjs";
import {
  assertToolAllowed,
  operationCapability,
} from "../server/remote-policy.mjs";
import {
  registeredToolHandlerCount,
  registeredToolHandlerNames,
} from "../server/tool-handlers/index.mjs";
import {
  REGISTERED_HANDLER_NAMES,
  ACTION_TOOLS,
  DIRECT_INTERNAL_TOOL_NAMES,
  MODEL_VISIBLE_TOOL_NAMES,
  resolveToolInvocation,
} from "../server/tool-surface.mjs";
import {
  TOOL_DEFINITIONS,
  INTERNAL_TOOL_DEFINITIONS,
  MCP_TOOL_DEFINITIONS,
  MODEL_TOOL_DEFINITIONS,
} from "../server/tools.mjs";
import { loadWorkbenchUi } from "../server/ui-resource.mjs";
import { VERSION } from "../server/version.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function nodeSyntaxCheck(file) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--check", file], {
      cwd: root,
      windowsHide: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => {
      if (stderr.length < 8192) stderr += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`node --check failed for ${path.relative(root, file)}\n${stderr.trim()}`));
    });
  });
}

async function checkSyntax(files) {
  for (let index = 0; index < files.length; index += 6) {
    await Promise.all(files.slice(index, index + 6).map(nodeSyntaxCheck));
  }
}

async function readJson(relativePath) {
  return JSON.parse(await fs.readFile(path.join(root, relativePath), "utf8"));
}

function expectCode(code) {
  return (error) => {
    assert.equal(error?.code, code);
    return true;
  };
}

// Follow relative ESM imports from production, never from tests.
async function checkModuleGraph() {
  const server = path.join(root, "server");
  const files = (await fs.readdir(server, { recursive: true }))
    .filter(name => name.endsWith(".mjs")).map(name => path.join(server, name));
  const reachable = new Set([path.join(server, "main.mjs")]);
  for (const file of reachable) {
    const source = await fs.readFile(file, "utf8");
    const imports = /(?:^\s*(?:import|export)\s+(?:(?:[\w$*,\s]+|\{[^}]*\})\s+from\s+)?|\bimport\(\s*)["'](\.{1,2}\/[^"']+\.mjs)["']/gmu;
    for (const [, specifier] of source.matchAll(imports)) {
      reachable.add(path.resolve(path.dirname(file), specifier));
    }
    // OpenSSH spawns the helper in a separate process.
    if (file === path.join(server, "openssh-backend.mjs") && source.includes('"ssh-askpass-helper.mjs"')) {
      reachable.add(path.join(server, "ssh-askpass-helper.mjs"));
    }
  }
  assert.deepEqual(files.filter(file => !reachable.has(file)), [], "Unreachable server modules");
  const sidebar = await fs.readFile(path.join(root, "assets/remote-workbench.html"), "utf8");
  const includes = [...sidebar.matchAll(/@include ([\w-]+\.(?:js|css))/gu)].map(match => match[1]);
  const components = await fs.readdir(path.join(root, "assets/workbench"), { recursive: true });
  assert.deepEqual(includes.sort(), components.filter(name => /\.(js|css)$/u.test(name)).sort(),
    "Every sidebar component must be included exactly once");
  return files;
}

function checkToolArguments() {
  const search = ["pattern", "maxMatches", "ignoreCase"];
  const removed = {
    remote_search: search, remote_search_start: search,
    remote_edit: ["filePath", "file_path", "old", "new", "old_string", "new_string"],
    remote_write_file: ["mkdir"], remote_move_path: ["path", "dest"],
    remote_exec: ["run_in_background", "promoteOnTimeout"],
    remote_skill_list: ["includeResources"],
  };
  for (const [name, fields] of Object.entries(removed)) {
    const { inputSchema } = TOOL_DEFINITIONS.find(definition => definition.name === name);
    assert.equal(inputSchema.additionalProperties, false, name);
    for (const field of fields) assert(!Object.hasOwn(inputSchema.properties, field), name + "." + field);
  }
  for (const definition of MODEL_TOOL_DEFINITIONS) {
    assert.equal(TOOL_DEFINITIONS.find(item => item.name === definition.name), definition,
      "Model and runtime must share one definition for " + definition.name);
  }
}

async function main() {
  await import("./regression.mjs");
  await import("./stable-regression.mjs");
  await import("./project-regression.mjs");
  assert.match(VERSION, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
  const [packageJson, pluginJson, codexPluginJson, mcpJson, mcpConfigJson, readme, readmeZh, limits, html, agyHtml] = await Promise.all([
    readJson("package.json"),
    readJson("plugin.json"),
    readJson(".codex-plugin/plugin.json"),
    readJson("mcp.json"),
    readJson("mcp_config.json"),
    fs.readFile(path.join(root, "README.md"), "utf8"),
    fs.readFile(path.join(root, "README.zh-CN.md"), "utf8"),
    fs.readFile(path.join(root, "docs/limits.md"), "utf8"),
    loadWorkbenchUi(null, { host: "codex" }),
    loadWorkbenchUi(null, { host: "antigravity" }),
  ]);
  assert.equal(packageJson.name, "codex-agy-remote-ssh", "package.json name must be codex-agy-remote-ssh");
  assert.equal(packageJson.version, VERSION, "package.json version must match server/version.mjs");
  assert.equal(pluginJson.name, "codex-agy-remote-ssh", "plugin.json name must be codex-agy-remote-ssh");
  assert.equal(pluginJson.version, VERSION, "plugin.json version must match server/version.mjs");
  assert.equal(pluginJson.logo, "assets/icon.svg", "plugin.json logo must point to assets/icon.svg");
  assert.equal(codexPluginJson.name, "codex-agy-remote-ssh", ".codex-plugin/plugin.json name must be codex-agy-remote-ssh");
  assert.equal(codexPluginJson.version, VERSION, ".codex-plugin/plugin.json version must match server/version.mjs");
  for (const [label, manifest] of [["mcp.json", mcpJson], ["mcp_config.json", mcpConfigJson]]) {
    assert.ok(manifest?.mcpServers?.ssh, `${label} must declare ssh`);
    assert.ok(
      Array.isArray(manifest.mcpServers.ssh.args) &&
      manifest.mcpServers.ssh.args.some((arg) => arg.includes("server/main.mjs")) &&
      manifest.mcpServers.ssh.args.includes("antigravity"),
      `${label} must launch server/main.mjs with --host antigravity`,
    );
    for (const serverName of Object.keys(manifest.mcpServers)) {
      for (const definition of MCP_TOOL_DEFINITIONS) {
        const qualified = `mcp_${pluginJson.name}_${serverName}_${definition.name}`;
        assert.match(
          qualified,
          /^[a-zA-Z0-9_-]{1,64}$/u,
          `Antigravity MCP tool name in ${label} exceeds 64-char limit or has invalid chars (${qualified.length}): ${qualified}`,
        );
      }
    }
  }
  assert.equal(readme.includes(`Current version: <code>${VERSION}</code>`), true, "README.md must state current version");
  assert.equal(readme.includes("./README.zh-CN.md"), true, "README.md must link to README.zh-CN.md");
  assert.equal(readmeZh.includes(`当前版本：<code>${VERSION}</code>`), true, "README.zh-CN.md must state current version");
  assert.equal(readmeZh.includes("./README.md"), true, "README.zh-CN.md must link to README.md");
  assert.equal(limits.startsWith(`# Remote SSH 资源上限\n\n本文列出 ${VERSION} `), true);
  assert.equal(html.includes("__REMOTE_SSH_VERSION__"), false, "UI version placeholder must be rendered");
  assert.equal(html.includes("__REMOTE_SSH_HOST__"), false, "UI host placeholder must be rendered");
  assert.equal(agyHtml.includes('hostKind = "antigravity" === "antigravity"'), true, "Antigravity host mode must be rendered");
  assert.equal(html.includes(`version: "${VERSION}"`), true);
  assert.equal(html.includes("openEditorContextMenu"), true, "Editor context menu handler must be included");
  assert.equal(html.includes("openPreviewContextMenu"), true, "Preview context menu handler must be included");
  assert.equal(html.includes("tab-terminal"), true, "Unified terminal tabs must be included");

  const modules = await checkModuleGraph();
  checkToolArguments();
  const syntaxDirectory = await fs.mkdtemp(path.join(os.tmpdir(), "remote-ssh-check-"));
  try {
    const uiModules = [...html.matchAll(
      /<script\b[^>]*\btype=["']module["'][^>]*>([\s\S]*?)<\/script>/giu,
    )];
    assert.equal(uiModules.length >= 1, true, "Workbench UI must contain a module script");
    const uiModule = path.join(syntaxDirectory, "workbench.mjs");
    await fs.writeFile(uiModule, uiModules.map((match) => match[1]).join("\n;\n"), "utf8");
    await checkSyntax([...modules, uiModule]);
  } finally {
    await fs.rm(syntaxDirectory, { recursive: true, force: true });
  }

  assert.equal(Object.isFrozen(TOOL_DEFINITIONS), true);
  assert.equal(TOOL_DEFINITIONS.length, REGISTERED_HANDLER_NAMES.length);
  assert.equal(Object.isFrozen(MCP_TOOL_DEFINITIONS), true);
  assert.equal(MCP_TOOL_DEFINITIONS.length, 49);
  assert.equal(MODEL_TOOL_DEFINITIONS.length, 26);
  assert.equal(MODEL_VISIBLE_TOOL_NAMES.length, MODEL_TOOL_DEFINITIONS.length);
  assert.equal(INTERNAL_TOOL_DEFINITIONS.length, 23);
  assert.equal(
    INTERNAL_TOOL_DEFINITIONS.length,
    MCP_TOOL_DEFINITIONS.length - MODEL_TOOL_DEFINITIONS.length,
  );
  assert.equal(
    new Set(MODEL_VISIBLE_TOOL_NAMES).size,
    MODEL_VISIBLE_TOOL_NAMES.length,
    "Model-visible tool names must be unique",
  );
  assert.equal(
    new Set(MODEL_TOOL_DEFINITIONS.map((item) => item.name)).size,
    MODEL_TOOL_DEFINITIONS.length,
    "Model-visible tool definitions must be unique",
  );
  assert.deepEqual(
    [...MODEL_TOOL_DEFINITIONS, ...INTERNAL_TOOL_DEFINITIONS]
      .map((item) => item.name)
      .sort(),
    MCP_TOOL_DEFINITIONS.map((item) => item.name).sort(),
    "Model and internal tool partitions must cover the complete catalog",
  );
  for (const name of MODEL_VISIBLE_TOOL_NAMES) {
    assert.equal(
      MODEL_TOOL_DEFINITIONS.some((item) => item.name === name),
      true,
      `Model-visible tool is missing: ${name}`,
    );
  }
  const openWorkbenchTool = MODEL_TOOL_DEFINITIONS.find((item) => item.name === "remote_open_workbench");
  assert.deepEqual(openWorkbenchTool?._meta?.["openai/ui"]?.entrypoints, [
    { type: "global" },
    { type: "thread" },
  ]);
  assert.deepEqual(openWorkbenchTool?._meta?.["com.google.antigravity/ui"]?.entrypoints, [
    { type: "aux_pane", title: "Remote SSH", hideFloatingComposer: true },
    { type: "global", title: "Remote SSH" },
  ]);
  for (const internalTool of INTERNAL_TOOL_DEFINITIONS) {
    assert.deepEqual(
      internalTool._meta?.ui?.visibility,
      ["app"],
      `Internal tool must declare app-only visibility for Antigravity: ${internalTool.name}`,
    );
  }
  for (const name of [
    "remote_append",
    "remote_exec_list",
    "remote_job_start",
    "remote_snapshot_create",
    "remote_lsp_hover",
    "remote_git_compare",
    "remote_transfer_status",
    "remote_terminal_list",
    "remote_memory_read",
    "remote_audit_list",
    "remote_host_resources",
    "remote_process_list",
  ]) {
    assert.equal(
      MCP_TOOL_DEFINITIONS.some((item) => item.name === name),
      false,
      `Removed low-value tool must not remain in the MCP catalog: ${name}`,
    );
  }
  const fullToolNames = new Set(TOOL_DEFINITIONS.map((item) => item.name));
  for (const name of fullToolNames) {
    assert.doesNotMatch(name, /^remote_(?:lsp_|snapshot_|job_|host_resources$|process_list$|connection_preflight$|append$|terminal_list$)/u,
      "Retired implementation is still registered: " + name);
  }
  const mcpToolNames = new Set(MCP_TOOL_DEFINITIONS.map((item) => item.name));
  for (const name of DIRECT_INTERNAL_TOOL_NAMES) {
    assert.equal(mcpToolNames.has(name), true, `Direct internal tool is missing: ${name}`);
  }
  for (const [groupName, actions] of Object.entries(ACTION_TOOLS)) {
    const group = MCP_TOOL_DEFINITIONS.find((item) => item.name === groupName);
    assert.ok(group, `Grouped internal tool is missing: ${groupName}`);
    assert.deepEqual(
      group.inputSchema.properties.action.enum,
      Object.keys(actions),
      `Grouped action schema mismatch: ${groupName}`,
    );
    for (const handlerName of Object.values(actions)) {
      assert.equal(fullToolNames.has(handlerName), true, `Missing source handler definition: ${handlerName}`);
    }
  }
  assert.equal(
    registeredToolHandlerCount(),
    REGISTERED_HANDLER_NAMES.length,
    "Every active implementation must have exactly one registered handler",
  );
  const handlerNames = registeredToolHandlerNames();
  assert.equal(
    new Set(handlerNames).size,
    handlerNames.length,
    "Registered tool handler names must be unique",
  );
  for (const handlerName of handlerNames) {
    assert.equal(
      fullToolNames.has(handlerName),
      true,
      `Handler has no source tool definition: ${handlerName}`,
    );
  }
  assert.deepEqual(
    [...handlerNames].sort(),
    [...REGISTERED_HANDLER_NAMES].sort(),
    "Registered handlers must exactly match the active implementation set",
  );
  const aliasBlock = html.slice(
    html.indexOf("const CALL_TOOL_ALIASES"),
    html.indexOf("async function callTool"),
  );
  const aliases = JSON.parse(aliasBlock.match(/Object\.freeze\((\{.*\})\);/u)[1]);
  const expectedAliases = Object.fromEntries(Object.entries(ACTION_TOOLS).flatMap(([group, actions]) =>
    Object.entries(actions).map(([action, handler]) => [handler, [group, action]]),
  ));
  assert.deepEqual(aliases, expectedAliases);
  const groupedLegacyNames = Object.keys(aliases);
  const uiToolLiterals = new Set(
    [...html.matchAll(/["'](remote_[a-z0-9_]+)["']/gu)].map((match) => match[1]),
  );
  for (const literal of uiToolLiterals) {
    assert.equal(
      mcpToolNames.has(literal) || groupedLegacyNames.includes(literal),
      true,
      `UI references a tool that is neither exposed nor aliased: ${literal}`,
    );
  }
  assert.equal(
    readme.includes(`${TOOL_DEFINITIONS.length} source implementations`),
    true,
    "README.md must state the source implementation count",
  );
  assert.equal(
    readme.includes(`${MCP_TOOL_DEFINITIONS.length} MCP catalog tools`),
    true,
    "README.md must state the MCP catalog count",
  );
  assert.equal(
    readme.includes(`${MODEL_TOOL_DEFINITIONS.length} model-visible tools`),
    true,
    "README.md must state the model-visible tool count",
  );
  assert.equal(
    readme.includes(`${INTERNAL_TOOL_DEFINITIONS.length} internal tools`),
    true,
    "README.md must state the internal-only tool count",
  );
  assert.equal(
    readmeZh.includes(`源码中维护 ${TOOL_DEFINITIONS.length} 个`),
    true,
    "README.zh-CN.md must state the source implementation count",
  );
  assert.equal(
    readmeZh.includes(`MCP 目录共 ${MCP_TOOL_DEFINITIONS.length} 个`),
    true,
    "README.zh-CN.md must state the MCP catalog count",
  );
  assert.equal(
    readmeZh.includes(`模型可见 ${MODEL_TOOL_DEFINITIONS.length} 个`),
    true,
    "README.zh-CN.md must state the model-visible tool count",
  );
  assert.equal(
    readmeZh.includes(`内部保留 ${INTERNAL_TOOL_DEFINITIONS.length} 个`),
    true,
    "README.zh-CN.md must state the internal-only tool count",
  );
  assert.ok(
    Buffer.byteLength(JSON.stringify(MODEL_TOOL_DEFINITIONS)) <= 60_000,
    "Model-visible MCP tool catalog exceeded its 60 KB serialization budget",
  );
  assert.ok(
    MODEL_TOOL_DEFINITIONS.reduce((total, item) => total + item.description.length, 0) <= 12_000,
    "Model-visible MCP tool descriptions exceeded their 12,000-character budget",
  );
  const names = new Set();
  for (const definition of MCP_TOOL_DEFINITIONS) {
    assert.equal(typeof definition.name, "string");
    assert.equal(names.has(definition.name), false, `duplicate tool name: ${definition.name}`);
    names.add(definition.name);
    assert.equal(Object.isFrozen(definition), true, `${definition.name} definition must be frozen`);
    assert.equal(Object.isFrozen(definition.inputSchema), true, `${definition.name} schema must be frozen`);
    assert.equal(
      Object.prototype.hasOwnProperty.call(definition.annotations || {}, "title"),
      false,
      `${definition.name} must not duplicate its top-level title in annotations`,
    );
  }
  assert.deepEqual(
    resolveToolInvocation("remote_policy", { action: "get", workspaceId: "workspace-a" }),
    {
      handlerName: "remote_get_policy",
      input: { workspaceId: "workspace-a" },
      grouped: true,
      action: "get",
    },
  );
  assert.deepEqual(
    resolveToolInvocation("remote_exec", { workspaceId: "workspace-a", command: "pwd" }),
    {
      handlerName: "remote_exec",
      input: { workspaceId: "workspace-a", command: "pwd" },
      grouped: false,
    },
  );
  assert.throws(
    () => resolveToolInvocation("remote_policy", { action: "unknown" }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(
    () => resolveToolInvocation("remote_add_connection", {}),
    expectCode("UNKNOWN_TOOL"),
  );

  assert.equal(MAX_TOOL_ARGUMENT_BYTES, 32 * 1024 * 1024);
  const deleteTool = MCP_TOOL_DEFINITIONS.find((item) => item.name === "remote_delete_path");
  assert.ok(deleteTool);
  assert.doesNotThrow(() => validateToolInput(deleteTool.inputSchema, {
    connectionId: "connection-1",
    path: "notes.txt",
    confirm: true,
  }));
  assert.throws(
    () => validateToolInput(deleteTool.inputSchema, {
      connectionId: "connection-1",
      path: "notes.txt",
      confirm: true,
      unexpected: true,
    }),
    expectCode("INVALID_ARGUMENT"),
  );
  assert.throws(
    () => validateToolInput(deleteTool.inputSchema, {
      connectionId: "connection-1",
      path: "notes.txt",
      confirm: "yes",
    }),
    expectCode("INVALID_ARGUMENT"),
  );
  const anyOfSchema = {
    type: "object",
    properties: {
      target: {
        anyOf: [
          { type: "string", minLength: 1 },
          {
            type: "object",
            properties: { workspaceId: { type: "string", minLength: 1 } },
            required: ["workspaceId"],
            additionalProperties: false,
          },
        ],
      },
    },
    required: ["target"],
    additionalProperties: false,
  };
  assert.doesNotThrow(() => validateToolInput(anyOfSchema, { target: "ws-1" }));
  assert.doesNotThrow(() => validateToolInput(anyOfSchema, { target: { workspaceId: "ws-1" } }));
  assert.throws(
    () => validateToolInput(anyOfSchema, { target: { connectionId: "ws-1" } }),
    expectCode("INVALID_ARGUMENT"),
  );
  const setPolicy = TOOL_DEFINITIONS.find((item) => item.name === "remote_set_policy");
  assert.ok(setPolicy);
  assert.doesNotThrow(() => validateToolInput(setPolicy.inputSchema, {
    connectionId: "connection-1",
    policyMode: "read-only",
    confirm: true,
    approvalToken: "x".repeat(32),
  }));
  assert.throws(
    () => validateToolInput(setPolicy.inputSchema, {
      connectionId: "connection-1",
      policyMode: "read-only",
      confirm: true,
    }),
    expectCode("INVALID_ARGUMENT"),
  );

  assert.equal(operationCapability("remote_read_file"), "read-only");
  assert.equal(operationCapability("remote_terminal_close"), "safe-recovery");
  for (const name of ["remote_read_file", "remote_exec_wait", "remote_terminal_close"]) {
    assert.equal(assertToolAllowed("read-only", name), "read-only");
  }
  for (const name of [
    "remote_write_file",
    "remote_exec",
    "remote_add_connection",
    "remote_trust_host_key",
    "remote_snapshot_create",
    "remote_terminal_create",
  ]) {
    assert.throws(() => assertToolAllowed("read-only", name), expectCode("SESSION_READ_ONLY"));
  }
  assert.equal(assertToolAllowed("read-only", "remote_set_policy"), "read-only");

  const broker = new AuthBroker();
  try {
    const issued = broker.issuePolicyApproval({
      workspaceId: "workspace-a",
      policyMode: "workspace-write",
    });
    assert.ok(issued.approvalToken.length >= 20);
    assert.deepEqual(broker.consumePolicyApproval(issued.approvalToken, {
      workspaceId: "workspace-a",
      policyMode: "workspace-write",
    }), {
      workspaceId: "workspace-a",
      policyMode: "workspace-write",
    });
    assert.throws(
      () => broker.consumePolicyApproval(issued.approvalToken, {
        workspaceId: "workspace-a",
        policyMode: "workspace-write",
      }),
      expectCode("POLICY_APPROVAL_REQUIRED"),
    );

    const mismatched = broker.issuePolicyApproval({
      workspaceId: "workspace-a",
      policyMode: "workspace-write",
    });
    assert.throws(
      () => broker.consumePolicyApproval(mismatched.approvalToken, {
        workspaceId: "workspace-b",
        policyMode: "workspace-write",
      }),
      expectCode("POLICY_APPROVAL_MISMATCH"),
    );

    const expired = broker.issuePolicyApproval({
      workspaceId: "workspace-a",
      policyMode: "read-only",
    });
    let markedExpired = false;
    for (const approval of broker.policyApprovals.values()) {
      if (approval.workspaceId === "workspace-a" && approval.policyMode === "read-only") {
        approval.expiresAtMs = Date.now() - 1;
        markedExpired = true;
      }
    }
    assert.equal(markedExpired, true);
    assert.throws(
      () => broker.consumePolicyApproval(expired.approvalToken, {
        workspaceId: "workspace-a",
        policyMode: "read-only",
      }),
      expectCode("POLICY_APPROVAL_REQUIRED"),
    );

    for (let index = 0; index < 40; index += 1) {
      broker.issuePolicyApproval({
        workspaceId: `bounded-${index}`,
        policyMode: "read-only",
      });
    }
    assert.equal(broker.policyApprovals.size <= 32, true);
  } finally {
    await broker.close();
  }

  const v183 = GIT_PARSERS_FOR_TEST.parseGitVersion("git version 1.8.3.1\n");
  assert.deepEqual(v183, { major: 1, minor: 8, patch: 3, raw: "1.8.3.1" });
  const caps183 = GIT_PARSERS_FOR_TEST.gitCapabilitiesForVersion(v183);
  assert.equal(caps183.literalPathspecs, false);
  assert.equal(caps183.noOptionalLocks, false);
  assert.equal(caps183.porcelainV2, false);
  assert.equal(caps183.logNoShowSignature, false);
  assert.equal(caps183.logIsoStrict, false);
  assert.equal(caps183.logRefsBare, false);
  assert.equal(caps183.branchFormat, false);
  assert.equal(caps183.worktreePorcelain, false);
  assert.equal(caps183.worktreePorcelainZ, false);

  const parsedV1 = GIT_PARSERS_FOR_TEST.parsePorcelainV1(
    [
      "## master...origin/master [ahead 2, behind 1]",
      "M  staged.txt",
      " M unstaged.txt",
      "MM both.txt",
      "R  new-name.txt",
      "old-name.txt",
      "UU conflict.txt",
      "?? untracked.txt",
      "",
    ].join("\0"),
  );
  assert.deepEqual(parsedV1.branch, {
    head: null,
    branch: "master",
    detached: false,
    upstream: "origin/master",
    ahead: 2,
    behind: 1,
  });
  assert.equal(parsedV1.staged.length, 3);
  assert.equal(parsedV1.staged.find((item) => item.path === "new-name.txt")?.originalPath, "old-name.txt");
  assert.equal(parsedV1.unstaged.length, 2);
  assert.equal(parsedV1.untracked.length, 1);
  assert.equal(parsedV1.conflicted.length, 1);

  assert.equal(
    buildExecCommand({ command: "git", args: ["--version"], mode: "argv", cwd: "/home/user/repo" }),
    "cd '/home/user/repo' && 'git' '--version'",
  );
  assert.equal(
    buildExecCommand({ command: "git", args: ["--version"], mode: "argv", cwd: "-weird" }),
    "cd './-weird' && 'git' '--version'",
  );

  const parsedLog183 = GIT_PARSERS_FOR_TEST.parseLog(
    `* ${"a".repeat(40)}\x1f${"b".repeat(40)}\x1fAlice\x1f2026-01-02 03:04:05 +0800\x1f (HEAD, origin/master, master)\x1fInitial commit\x1e`,
    10,
  );
  assert.equal(parsedLog183.commits.length, 1);
  assert.equal(parsedLog183.commits[0].date, "2026-01-02T03:04:05+08:00");
  assert.deepEqual(parsedLog183.commits[0].refs, ["HEAD", "origin/master", "master"]);

  const parsedWorktreeLines = GIT_PARSERS_FOR_TEST.parseWorktreesPorcelainLines(
    `worktree /srv/repo\nHEAD ${"c".repeat(40)}\nbranch refs/heads/main\n\nworktree /srv/wt2\nHEAD ${"d".repeat(40)}\ndetached\n`,
  );
  assert.equal(parsedWorktreeLines.length, 2);
  assert.equal(parsedWorktreeLines[0].branch, "refs/heads/main");
  assert.equal(parsedWorktreeLines[1].detached, true);

  const gitCalls183 = [];
  const legacyGit = new GitService({
    executor: async (_connectionId, command, options) => {
      assert.equal(command, "git");
      gitCalls183.push(options.args);
      const args = options.args;
      if (args.length === 1 && args[0] === "--version") {
        return { ok: true, exitCode: 0, stdout: "git version 1.8.3.1\n", stderr: "" };
      }
      assert.equal(args.includes("--no-optional-locks"), false, "Git 1.8.3.1 must not receive --no-optional-locks");
      assert.equal(args.includes("--literal-pathspecs"), false, "Git 1.8.3.1 must not receive --literal-pathspecs");
      assert.equal(args.includes("diff.external="), false, "Git must not receive -c diff.external=");
      assert.equal(args.includes("--porcelain=v2"), false, "Git 1.8.3.1 must not receive --porcelain=v2");
      assert.equal(args.includes("--no-show-signature"), false, "Git 1.8.3.1 must not receive --no-show-signature");
      assert.equal(args.includes("worktree"), false, "Git 1.8.3.1 must not invoke git worktree");
      if (args.includes("blame")) {
        assert(!args.includes("--no-progress"));
        assert(args.includes("--no-textconv") && args.includes("--line-porcelain"));
        const hash = "a".repeat(40);
        const stdout = [hash + " 1 1 2", "author Developer", "\tfirst", hash + " 2 2", "author Developer", "\tsecond", ""].join("\n");
        return { ok: true, exitCode: 0, stdout, stderr: "" };
      }
      if (args.includes("rev-parse") && args.includes("--show-toplevel")) {
        return { ok: true, exitCode: 0, stdout: "/srv/repo\n.git\ntrue\n", stderr: "" };
      }
      if (args.includes("rev-parse") && args.includes("HEAD")) {
        return { ok: true, exitCode: 0, stdout: `${"a".repeat(40)}\n`, stderr: "" };
      }
      if (args.includes("rev-parse") && args.includes("@{u}")) {
        return { ok: true, exitCode: 0, stdout: "origin/master\n", stderr: "" };
      }
      if (args.includes("rev-list") && args.includes("--count")) {
        return { ok: true, exitCode: 0, stdout: "2\t1\n", stderr: "" };
      }
      if (args.includes("symbolic-ref")) {
        return { ok: true, exitCode: 0, stdout: "refs/heads/master\n", stderr: "" };
      }
      if (args.includes("status")) {
        assert.equal(args.includes("--branch"), false, "Git 1.8.3.1 status --porcelain must not pass --branch");
        return { ok: true, exitCode: 0, stdout: "M  app.py\0", stderr: "" };
      }
      if (args.includes("log")) {
        const prettyArg = args.find((arg) => arg.startsWith("--pretty=")) || "";
        assert.equal(prettyArg.includes("%aI"), false, "Git 1.8.3.1 must not use %aI");
        assert.equal(prettyArg.includes("%D"), false, "Git 1.8.3.1 must not use %D");
        assert.equal(prettyArg.includes("%x00"), false, "Git 1.8.3.1 log --graph must not use %x00");
        return {
          ok: true,
          exitCode: 0,
          stdout: `* ${"a".repeat(40)}\x1f\x1fCentOS\x1f2026-01-02 03:04:05 +0800\x1f (HEAD, master)\x1fInit\x1e`,
          stderr: "",
        };
      }
      if (args.includes("for-each-ref")) {
        const formatArg = args.find((arg) => arg.startsWith("--format=")) || "";
        assert.equal(formatArg.includes("%(HEAD)"), false, "Git 1.8.3.1 must not use %(HEAD) in for-each-ref");
        return {
          ok: true,
          exitCode: 0,
          stdout: `refs/heads/master\t${"a".repeat(40)}\torigin/master\nrefs/remotes/origin/master\t${"a".repeat(40)}\t\n`,
          stderr: "",
        };
      }
      throw new Error(`Unexpected git args in 1.8.3.1 test: ${args.join(" ")}`);
    },
  });
  const legacyStatus = await legacyGit.status("centos7");
  const blamed = await legacyGit.blame("centos7", { path: "top.sv", maxLines: 2 });
  assert.deepEqual(blamed.entries.map(row => row.content), ["first", "second"]);
  assert.equal(legacyStatus.branch.branch, "master");
  assert.equal(legacyStatus.branch.head, "a".repeat(40));
  assert.equal(legacyStatus.branch.upstream, "origin/master");
  assert.equal(legacyStatus.branch.ahead, 1);
  assert.equal(legacyStatus.branch.behind, 2);
  assert.equal(legacyStatus.staged.length, 1);
  const legacyLog = await legacyGit.log("centos7");
  assert.equal(legacyLog.commits[0].date, "2026-01-02T03:04:05+08:00");
  const legacyBranches = await legacyGit.branches("centos7");
  assert.equal(legacyBranches.branches.find((item) => item.name === "master")?.current, true);
  const legacyCheckouts = await legacyGit.checkouts("centos7");
  assert.equal(legacyCheckouts.checkouts.length, 1);
  assert.equal(legacyCheckouts.checkouts[0].branch, "master");
  assert.equal(gitCalls183.filter((args) => args.length === 1 && args[0] === "--version").length, 1, "Git version should be cached per connection");

  console.log(
    `Remote SSH Workbench validation passed: ${modules.length + 1} scripts, ${TOOL_DEFINITIONS.length} source definitions, ${MCP_TOOL_DEFINITIONS.length} MCP tools, ${MODEL_TOOL_DEFINITIONS.length} model-visible, ${INTERNAL_TOOL_DEFINITIONS.length} internal, version ${VERSION}`,
  );
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
