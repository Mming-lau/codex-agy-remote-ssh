import readline from "node:readline";
import { ConfigStore } from "./config-store.mjs";
import { RemoteManager } from "./remote-client.mjs";
import { WorkbenchTools } from "./tools.mjs";
import { McpServer } from "./mcp-server.mjs";
import { createAuthBroker } from "./auth-broker.mjs";
import { SecureCredentialStore } from "./credential-store.mjs";
import { AuditLog } from "./audit.mjs";
import { projectOptions } from "./project.mjs";
import { VERSION } from "./version.mjs";

const MAX_PENDING_DISPATCHES = 256;
const store = new ConfigStore(projectOptions(process.argv.slice(2)));
if (store.project) await store.projectBinding();
const audit = new AuditLog({ dataDir: store.dataDirectory });
const credentialStore = new SecureCredentialStore({ dataDir: store.dataDirectory });
const authBroker = await createAuthBroker({
  credentialStore, audit,
  manageProject: store.project ? null : input => store.manageProject(input),
});
const manager = new RemoteManager({ store, authProvider: authBroker, credentialStore });
const backend = new WorkbenchTools({
  host: store.host,
  codex: store.host === "codex",
  antigravity: store.host === "antigravity",
  manager,
  configStore: store,
  audit,
  credentialStore,
  operatorApprovals: authBroker,
});
const server = new McpServer({ backend, version: VERSION, authBroker });
const controllers = new Map();
const pendingDispatches = new Set();

function send(message) {
  if (message) process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function dispatch(line) {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }

  if (message?.method === "notifications/cancelled") {
    controllers.get(message.params?.requestId)?.abort();
    return;
  }

  const key = message?.id;
  const controller = key === undefined ? null : new AbortController();
  if (controller) controllers.set(key, controller);
  try {
    const response = await server.handleMessage(message, {
      signal: controller?.signal,
    });
    send(response);
  } catch (error) {
    if (key !== undefined) {
      send({
        jsonrpc: "2.0",
        id: key,
        error: { code: -32603, message: String(error?.message || "Internal error") },
    });
    }
  } finally {
    if (controller) controllers.delete(key);
  }
}

const input = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
input.on("line", (line) => {
  if (!line.trim()) return;
  if (pendingDispatches.size >= MAX_PENDING_DISPATCHES) {
    let message = null;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    if (message && Object.prototype.hasOwnProperty.call(message, "id")) {
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: -32000, message: "MCP dispatch queue is full" },
      });
    }
    return;
  }
  const pending = dispatch(line);
  pendingDispatches.add(pending);
  pending.finally(() => pendingDispatches.delete(pending)).catch(() => {});
});

let shutdownPromise = null;
function shutdown() {
  if (shutdownPromise) return shutdownPromise;
  for (const controller of controllers.values()) controller.abort();
  const backendClosed = Promise.resolve(backend.close?.()).catch(() => {});
  const pending = Promise.allSettled([...pendingDispatches]);
  const grace = new Promise((resolve) => {
    const timer = setTimeout(resolve, 2000);
    timer.unref?.();
  });
  shutdownPromise = Promise.allSettled([
    manager.closeAll(),
    authBroker.close(),
    credentialStore.close(),
    backendClosed,
    Promise.race([pending, grace]),
  ]).then(() => Promise.race([audit.close(), grace]));
  return shutdownPromise;
}

input.on("close", () => {
  void shutdown();
});
process.on("SIGINT", async () => {
  await shutdown();
  process.exit(0);
});
process.on("SIGTERM", async () => {
  await shutdown();
  process.exit(0);
});
