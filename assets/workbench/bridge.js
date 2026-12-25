function rpcNotify(method, params) {
  window.parent.postMessage({ jsonrpc: "2.0", method, params }, "*");
}

function rpcRequest(method, params, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const id = ++rpcId;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      reject(new Error(`Request timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    pendingRequests.set(id, { resolve, reject, timer });
    window.parent.postMessage({ jsonrpc: "2.0", id, method, params }, "*");
  });
}

window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  const message = event.data;
  if (!message || message.jsonrpc !== "2.0") return;
  if (message.id !== undefined) {
    const pending = pendingRequests.get(message.id);
    if (!pending) return;
    pendingRequests.delete(message.id);
    clearTimeout(pending.timer);
    if (message.error) {
      const error = new Error(message.error.message || "Tool request failed");
      error.code = message.error.data?.code;
      error.details = message.error.data?.details;
      pending.reject(error);
    } else {
      pending.resolve(message.result);
    }
    return;
  }
  if (message.method === "ui/notifications/host-context-changed") {
    applyHostContext(message.params || {});
    return;
  }
  if (message.method === "ui/notifications/tool-result") {
    handleHostToolResult(message.params);
  }
});

async function initializeBridge() {
  const versions = ["2026-01-26", "2025-06-18"];
  let lastError;
  for (const protocolVersion of versions) {
    try {
      const result = await rpcRequest(
        "ui/initialize",
        {
          appInfo: { name: "codex-remote-ssh", version: "__REMOTE_SSH_VERSION__" },
          appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] },
          protocolVersion,
        },
        6000,
      );
      applyHostContext(result?.hostContext || {});
      rpcNotify("ui/notifications/initialized", {});
      return result;
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("MCP Apps bridge is unavailable");
}

const bridgeReady = initializeBridge();
bridgeReady.catch(() => {});

const CALL_TOOL_ALIASES = Object.freeze(__REMOTE_TOOL_ALIASES__);

async function callTool(name, args = {}) {
  await bridgeReady;
  if (["remote_list_workspaces", "remote_list_directory", "remote_git_status", "remote_git_diff",
    "remote_exec_status", "remote_exec_log"].includes(name)) args = { ...args, details: true };
  if (state.boundProject && args.connectionId && args.connectionId === state.activeId) {
    args = { ...args, workspaceId: state.activeId };
    delete args.connectionId;
  }
  const alias = CALL_TOOL_ALIASES[name];
  if (alias) {
    name = alias[0];
    args = { ...args, action: alias[1] };
  }
  const response = await rpcRequest("tools/call", { name, arguments: args });
  if (response?.isError) {
    const info = response.structuredContent?.error || {};
    const error = new Error(info.message || response.content?.[0]?.text || "Remote tool failed");
    error.code = info.code;
    error.details = info.details;
    throw error;
  }
  if (response?.structuredContent !== undefined) return response.structuredContent;
  const text = response?.content?.find((item) => item.type === "text")?.text;
  if (!text) return response;
  try {
    return JSON.parse(text);
  } catch {
    return { text };
  }
}
