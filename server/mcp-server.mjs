import {
  UI_MIME_TYPE,
  UI_URI,
  loadWorkbenchUi,
  uiResourceContents,
} from "./ui-resource.mjs";
import { asRemoteError } from "./errors.mjs";
import { buildInstructions } from "./instructions.mjs";
import { isModelVisibleTool } from "./project.mjs";
import { VERSION } from "./version.mjs";

const SUPPORTED_VERSIONS = [
  "2026-01-26",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

export class McpServer {
  constructor({ backend, uiLoader, version = VERSION, authBroker = null }) {
    this.backend = backend;
    this.authBroker = authBroker;
    const host = backend?.host || "codex";
    this.host = host;
    this.uiLoader = uiLoader || (() => loadWorkbenchUi(authBroker, { host }));
    this.version = version;
    const tools = this.backend.list();
    const visibleCount = Array.isArray(tools) ? tools.filter(isModelVisibleTool).length : 0;
    this.instructions = buildInstructions(visibleCount, this.backend.project);
  }

  async handleMessage(message, context = {}) {
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return rpcError(message?.id, -32600, "Invalid Request");
    }
    const { method, params = {}, id } = message;
    const notification = id === undefined;

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return null;
    }
    if (method === "ping") {
      return notification ? null : { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_VERSIONS[2];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            logging: {},
          },
          serverInfo: { name: "codex-agy-remote-ssh", version: this.version },
          instructions: this.instructions,
        },
      };
    }
    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: this.backend.list() },
      };
    }
    if (method === "tools/call") {
      if (!params?.name || typeof params.name !== "string") {
        return rpcError(id, -32602, "Missing tool name");
      }
      if (
        params.arguments !== undefined &&
        (params.arguments === null || typeof params.arguments !== "object" || Array.isArray(params.arguments))
      ) {
        return rpcError(id, -32602, "Tool arguments must be an object");
      }
      try {
        const result = await this.backend.call(
          params.name,
          params.arguments || {},
          { signal: context.signal },
        );
        return { jsonrpc: "2.0", id, result };
      } catch (error) {
        const remoteError = asRemoteError(error);
        return rpcError(id, -32603, remoteError.message, {
          code: remoteError.code,
          details: remoteError.details,
        });
      }
    }
    if (method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: UI_URI,
              name: "remote-workbench",
              title: "Remote SSH Workbench",
              description: "Sidebar app for browsing and editing remote files over SSH/SFTP.",
              mimeType: UI_MIME_TYPE,
            },
          ],
        },
      };
    }
    if (method === "resources/templates/list") {
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    }
    if (method === "resources/read") {
      if (params?.uri !== UI_URI) {
        return rpcError(id, -32002, "Resource not found", { uri: params?.uri });
      }
      const html = await this.uiLoader();
      return {
        jsonrpc: "2.0",
        id,
        result: { contents: uiResourceContents(UI_URI, html, this.authBroker, { host: this.host }) },
      };
    }
    if (method === "completion/complete") {
      return {
        jsonrpc: "2.0",
        id,
        result: { completion: { values: [], hasMore: false } },
      };
    }
    if (method === "logging/setLevel") {
      return notification ? null : { jsonrpc: "2.0", id, result: {} };
    }
    if (notification) return null;
    return rpcError(id, -32601, "Method not found");
  }
}
