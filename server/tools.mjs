import { RemoteError, errorResult } from "./errors.mjs";
import { scanSshConfigAliases } from "./ssh-config.mjs";
import { GitService } from "./git.mjs";
import { TransferService } from "./transfers.mjs";
import { SearchJobService } from "./search-jobs.mjs";
import { ExecJobService } from "./exec-jobs.mjs";
import { MirrorService } from "./mirrors.mjs";
import { ForwardService } from "./forwards.mjs";
import { AuditLog } from "./audit.mjs";
import { MemoryService } from "./memory.mjs";
import { SkillService } from "./skills.mjs";
import { CompletionService } from "./completion.mjs";
import { DiagnosticService } from "./diagnostics.mjs";
import { RemoteEnvironmentService } from "./environment-info.mjs";
import { validateToolInput } from "./input-validation.mjs";
import { antigravityTools, bindInput, codexTools } from "./project.mjs";
import { ToolRequestContext } from "./request-context.mjs";
import { antigravityToolResultText, projectResult, toolResultText } from "./tool-results.mjs";
import { findToolHandler } from "./tool-handlers/index.mjs";
import {
  ACTION_TOOLS,
  MODEL_VISIBLE_TOOL_NAMES,
  toolRegistration,
  resolveToolInvocation,
} from "./tool-surface.mjs";

import { TOOL_DEFINITIONS, MODEL_TOOL_DEFINITIONS, MCP_TOOL_DEFINITIONS } from "./tool-schemas.mjs";
export * from "./tool-schemas.mjs";

const sourceDefinitions = new Map(TOOL_DEFINITIONS.map(item => [item.name, item]));
const mcpDefinitions = new Map(MCP_TOOL_DEFINITIONS.map(item => [item.name, item]));
const modelVisibleTools = new Set(MODEL_VISIBLE_TOOL_NAMES);
for (const name of sourceDefinitions.keys()) {
  if (!toolRegistration(name) || !findToolHandler(name)) throw new Error("Unregistered tool: " + name);
}

export { projectResult };

export class WorkbenchTools {
  constructor({
    manager,
    configStore,
    sshAliases = scanSshConfigAliases,
    audit = null,
    credentialStore = null,
    operatorApprovals = null,
    env = process.env,
    codex = false,
    antigravity = false,
    host = null,
  }) {
    this.manager = manager;
    this.store = configStore || manager.store;
    this.project = this.store.project || null;
    this.host = host || (antigravity ? "antigravity" : codex ? "codex" : this.store?.host || "codex");
    this.catalog = this.host === "antigravity"
      ? antigravityTools(MCP_TOOL_DEFINITIONS, Boolean(this.project), { includeAppOnly: true })
      : this.project || codex
        ? codexTools(MODEL_TOOL_DEFINITIONS, Boolean(this.project))
        : MODEL_TOOL_DEFINITIONS;
    this.sshAliases = sshAliases;
    this.sshConfigCache = null;
    this.audit = audit || new AuditLog({ dataDir: this.store.dataDirectory });
    this.operatorApprovals = operatorApprovals;
    this.git = new GitService({ manager });
    this.transfers = new TransferService({ manager });
    this.searchJobs = new SearchJobService({ manager });
    this.execJobs = new ExecJobService({ manager });
    this.environment = new RemoteEnvironmentService({ manager });
    this.memory = new MemoryService({
      dataDir: this.store.dataDirectory,
      env,
      audit: this.audit,
    });
    this.skills = new SkillService({
      manager,
      dataDir: this.store.dataDirectory,
      audit: this.audit,
    });
    this.completions = new CompletionService({ manager });
    this.mirrors = new MirrorService({
      manager,
      store: this.store,
      transfers: this.transfers,
      audit: this.audit,
    });
    this.forwards = new ForwardService({ manager, audit: this.audit });
    this.diagnostics = new DiagnosticService({
      manager,
      credentialStore: credentialStore || manager.credentialStore || null,
      audit: this.project ? null : this.audit,
      transfers: this.transfers,
      searchJobs: this.searchJobs,
      execJobs: this.execJobs,
      mirrors: this.mirrors,
      forwards: this.forwards,
      memory: this.project ? null : this.memory,
    });
    this.auditLifecycleUnsubscribe = manager.onLifecycle?.((event) => {
      if (event.type === "connected") {
        void this.audit.record("ssh.connection", {
          result: "connected",
          connectionId: event.connectionId || event.session?.connectionId || null,
          backend: event.session?.backend || event.backend || null,
          capabilities: {
            sftp: event.session?.capabilities?.sftp !== false,
            exec: event.session?.capabilities?.exec !== false,
            pty: event.session?.capabilities?.pty !== false,
            ptyResize: event.session?.capabilities?.ptyResize === true,
            interactiveAuth: event.session?.capabilities?.interactiveAuth === true,
            sharedTransport: event.session?.capabilities?.sharedTransport === true,
            sharedChannels: Array.isArray(event.session?.capabilities?.sharedChannels)
              ? [...event.session.capabilities.sharedChannels]
              : [],
          },
          interactiveAuth: event.session?.capabilities?.interactiveAuth === true,
          reconnected: event.reconnected === true,
        });
      } else if (event.type === "connectionFailed") {
        void this.audit.record("ssh.connection", {
          result: "failed",
          connectionId: event.connectionId || null,
          errorCode: event.errorCode || "SSH_CONNECTION_FAILED",
          phase: event.phase || null,
          stage: event.stage || null,
          backend: event.backend || null,
          authenticationFailure: event.errorCode === "SSH_AUTH_FAILED" ||
            event.errorCode === "SSH_KEY_PASSPHRASE_INVALID" ||
            event.errorCode === "AUTH_TIMEOUT",
          hostKeyFailure: event.errorCode === "HOST_KEY_MISMATCH" ||
            event.errorCode === "HOST_KEY_UNKNOWN" ||
            event.errorCode === "HOST_KEY_VERIFICATION_FAILED",
          retryScheduled: event.retryScheduled === true,
        });
      } else if (event.type === "disconnected") {
        void this.audit.record("ssh.connection", {
          result: "disconnected",
          connectionId: event.connectionId || null,
          manual: event.manual === true,
        });
      }
    }) || (() => {});
  }

  close() {
    if (this.closing) return this.closing;
    this.auditLifecycleUnsubscribe?.();
    const services = [this.searchJobs, this.execJobs, this.forwards, this.mirrors];
    this.closing = Promise.allSettled(services.map(async service => service.close()));
    return this.closing;
  }

  list() {
    return this.catalog;
  }

  async call(name, args = {}, context = {}) {
    try {
      if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
        throw new RemoteError("INVALID_ARGUMENT", "Tool arguments must be an object");
      }
      const input = args || {};
      const definition = mcpDefinitions.get(name);
      // Group envelopes and their resolved action have distinct schemas.
      // Direct calls are validated once in _dispatch.
      if (definition && ACTION_TOOLS[name]) validateToolInput(definition.inputSchema, input);
      const result = projectResult(name, input, await this._dispatch(name, input, context));
      const isAntigravity = this.host === "antigravity";
      const text = isAntigravity && modelVisibleTools.has(name)
        ? antigravityToolResultText(name, input, result)
        : toolResultText(name, input, result);
      return {
        isError: false,
        content: [{ type: "text", text }],
        structuredContent: result,
      };
    } catch (error) {
      return errorResult(error, { includeDetails: this.host === "antigravity" });
    }
  }

  async _dispatch(name, input, context) {
    const invocation = resolveToolInvocation(name, input);
    const handlerName = invocation.handlerName;
    const targetScoped = toolRegistration(handlerName)?.scope === "workspace";
    const normalizedInput = this.project
      ? bindInput(await this.store.projectBinding(), handlerName, invocation.input, targetScoped)
      : invocation.input;
    const sourceDefinition = sourceDefinitions.get(handlerName);
    if (sourceDefinition) {
      if (targetScoped && !normalizedInput.workspaceId && !normalizedInput.connectionId) {
        throw new RemoteError("TARGET_REQUIRED", "Specify workspaceId or connectionId");
      }
      validateToolInput(sourceDefinition.inputSchema, normalizedInput);
    }
    if (name === "remote_git_status" && [input.summaryOnly, input.details,
      input.offset != null || input.limit != null].filter(Boolean).length > 1) {
      throw new RemoteError("INVALID_ARGUMENT", "Choose summaryOnly, details or pagination");
    }
    const request = await new ToolRequestContext({
      store: this.store,
      toolName: handlerName,
      input: normalizedInput,
      targetScoped,
    }).prepare();
    const registered = findToolHandler(handlerName);
    if (registered) {
      return registered({ runtime: this, input: normalizedInput, context, request });
    }
    throw new RemoteError("UNKNOWN_TOOL", `Unknown tool: ${handlerName}`);
  }
}
