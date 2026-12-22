import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AuthBroker } from "../server/auth-broker.mjs";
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
import { TOOL_DEFINITIONS } from "../server/tools.mjs";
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

async function main() {
  assert.match(VERSION, /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u);
  const [packageJson, pluginJson, codexPluginJson, readme, limits, html] = await Promise.all([
    readJson("package.json"),
    readJson("plugin.json"),
    readJson(".codex-plugin/plugin.json"),
    fs.readFile(path.join(root, "README.md"), "utf8"),
    fs.readFile(path.join(root, "docs/limits.md"), "utf8"),
    loadWorkbenchUi(),
  ]);
  assert.equal(packageJson.version, VERSION, "package.json version must match server/version.mjs");
  assert.equal(pluginJson.version, VERSION, "plugin.json version must match server/version.mjs");
  assert.equal(codexPluginJson.version, VERSION, ".codex-plugin/plugin.json version must match server/version.mjs");
  assert.equal(readme.includes(`当前版本：\`${VERSION}\``), true);
  assert.equal(limits.startsWith(`# Remote SSH 资源上限\n\n本文列出 ${VERSION} `), true);
  assert.equal(html.includes("__REMOTE_SSH_VERSION__"), false, "UI version placeholder must be rendered");
  assert.equal(html.includes(`version: "${VERSION}"`), true);

  const modules = (await fs.readdir(path.join(root, "server")))
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => path.join(root, "server", name));
  modules.push(...(await fs.readdir(path.join(root, "server", "tool-handlers")))
    .filter((name) => name.endsWith(".mjs"))
    .map((name) => path.join(root, "server", "tool-handlers", name)));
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
  assert.equal(TOOL_DEFINITIONS.length, 121);
  assert.equal(
    registeredToolHandlerCount(),
    TOOL_DEFINITIONS.length,
    "Every MCP tool must have exactly one registered handler",
  );
  const definedToolNames = new Set(TOOL_DEFINITIONS.map((item) => item.name));
  const handlerNames = registeredToolHandlerNames();
  assert.equal(
    new Set(handlerNames).size,
    handlerNames.length,
    "Registered tool handler names must be unique",
  );
  for (const handlerName of handlerNames) {
    assert.equal(
      definedToolNames.has(handlerName),
      true,
      `Handler has no MCP tool definition: ${handlerName}`,
    );
  }
  assert.equal(readme.includes(`插件提供 ${TOOL_DEFINITIONS.length} 个`), true);
  assert.ok(
    Buffer.byteLength(JSON.stringify(TOOL_DEFINITIONS)) <= 115_000,
    "MCP tool catalog exceeded its 115 KB serialization budget",
  );
  assert.ok(
    TOOL_DEFINITIONS.reduce((total, item) => total + item.description.length, 0) <= 18_000,
    "MCP tool descriptions exceeded their 18,000-character budget",
  );
  const names = new Set();
  for (const definition of TOOL_DEFINITIONS) {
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

  assert.equal(MAX_TOOL_ARGUMENT_BYTES, 32 * 1024 * 1024);
  const deleteTool = TOOL_DEFINITIONS.find((item) => item.name === "remote_delete_path");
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

  console.log(
    `Remote SSH Workbench validation passed: ${modules.length + 1} scripts, ${TOOL_DEFINITIONS.length} tools, version ${VERSION}`,
  );
}

main().catch((error) => {
  console.error(error?.stack || error);
  process.exitCode = 1;
});
