import { createHash } from "node:crypto";
import { requireConfirm } from "./common.mjs";
import { RemoteError } from "../errors.mjs";

async function openWorkbench({ input, runtime }) {
  const workspaceId = input.workspaceId || runtime.project?.workspaceId || null;
  const binding = workspaceId ? await runtime.store.getConnectionForWorkspace(workspaceId) : null;
  if (binding && input.connectionId && input.connectionId !== binding.connectionId) {
    throw new RemoteError("WORKSPACE_CONNECTION_MISMATCH", "Workspace and connection do not match");
  }
  return {
    opened: true,
    workspaceId,
    connectionId: binding?.connectionId || input.connectionId || null,
    path: input.path || null,
  };
}

async function listSshConfig({ runtime }) {
  try {
    const scanned = await runtime.sshAliases();
    const result = Array.isArray(scanned)
      ? {
          aliases: [...scanned],
          truncated: false,
          reasons: [],
          fingerprint: createHash("sha256").update(JSON.stringify(scanned)).digest("hex"),
        }
      : {
          ...scanned,
          aliases: Array.isArray(scanned?.aliases) ? [...scanned.aliases] : [],
        };
    if (!result.fingerprint) {
      result.fingerprint = createHash("sha256").update(JSON.stringify(result.aliases)).digest("hex");
    }
    const previous = runtime.sshConfigCache;
    result.changed = Boolean(previous && previous.fingerprint !== result.fingerprint);
    result.unchanged = Boolean(previous && !result.changed);
    runtime.sshConfigCache = {
      ...result,
      refreshedAt: new Date().toISOString(),
    };
    return result;
  } catch (error) {
    if (!runtime.sshConfigCache) throw error;
    return {
      ...runtime.sshConfigCache,
      stale: true,
      changed: false,
      unchanged: true,
      refreshError: {
        code: error?.code || "SSH_CONFIG_FAILED",
        message: error?.message || "Failed to rescan SSH config; keeping the last known hosts",
      },
    };
  }
}

export const CONNECTION_TOOL_HANDLERS = Object.freeze({
  remote_open_workbench: openWorkbench,

  remote_list_connections: async ({ runtime }) => runtime.manager.listConnections(),

  remote_list_workspaces: async ({ runtime }) => {
    const result = await runtime.manager.listWorkspaces();
    return runtime.project ? { ...result, bound: true } : result;
  },

  remote_add_workspace: async ({ runtime, input }) => {
    const workspace = await runtime.store.addWorkspace(input);
    return { workspace, created: !workspace.existing };
  },

  remote_remove_workspace: async ({ runtime, input }) => {
    requireConfirm(input);
    const binding = await runtime.store.getConnectionForWorkspace(input.workspaceId);
    if (binding.workspace?.isDefault) return runtime.store.removeWorkspace(input.workspaceId);
    await CONNECTION_TOOL_HANDLERS.remote_close_workspace({ runtime, input });
    return runtime.store.removeWorkspace(input.workspaceId);
  },

  remote_workspace_preferences: ({ runtime, input }) => runtime.store.updateWorkspacePreferences(input),

  remote_close_workspace: async ({ runtime, input }) => {
    requireConfirm(input);
    runtime.execJobs.abortWorkspace(input.workspaceId);
    runtime.searchJobs.abortWorkspace(input.workspaceId);
    runtime.mirrors.watchStop(input.workspaceId);
    await Promise.all([
      runtime.forwards.closeWorkspace(input.workspaceId),
      runtime.transfers.abortWorkspace(input.workspaceId),
    ]);
    return runtime.manager.closeWorkspace(input.workspaceId);
  },

  remote_add_connection: async ({ runtime, input }) => ({
    connection: await runtime.store.addConnection(input),
    created: true,
  }),

  remote_update_connection: async ({ runtime, input }) => {
    await runtime.store.getConnection(input.connectionId);
    await runtime.manager.disconnect(input.connectionId);
    const connection = await runtime.store.updateConnection(input.connectionId, input);
    return { connection, updated: true };
  },

  remote_remove_connection: async ({ runtime, input }) => {
    requireConfirm(input);
    await runtime.store.getConnection(input.connectionId);
    await runtime.manager.disconnect(input.connectionId);
    return runtime.store.removeConnection(input.connectionId);
  },

  remote_clear_saved_credentials: async ({ runtime, input }) => {
    requireConfirm(input);
    await runtime.store.getConnection(input.connectionId);
    const result = await runtime.manager.clearSavedCredentials(input.connectionId);
    await runtime.audit.record("credential.clear", {
      connectionId: input.connectionId,
      removed: Number(result?.removed || 0),
    });
    return {
      connectionId: input.connectionId,
      cleared: true,
      removed: Number(result?.removed || 0),
    };
  },

  remote_list_ssh_config: listSshConfig,

  remote_connect: async ({ runtime, request }) => runtime.manager.connect(request.targetId),

  remote_disconnect: async ({ runtime, request }) => runtime.manager.disconnect(request.targetId),

  remote_connection_status: async ({ runtime, request }) =>
    runtime.manager.connectionStatus(request.targetId),

  remote_reconnect: async ({ runtime, request }) => runtime.manager.reconnect(request.targetId),

  remote_cancel_reconnect: async ({ runtime, request }) =>
    runtime.manager.cancelReconnect(request.targetId),

  remote_trust_host_key: async ({ runtime, input, request }) => {
    requireConfirm(input);
    const trusted = await runtime.manager.trustHostKey(request.targetId, input.fingerprint, {
      hopIndex: input.hopIndex,
      publicKey: input.publicKey,
      keyType: input.keyType,
    });
    await runtime.audit.record("ssh.host_key_trust", {
      workspaceId: trusted.workspaceId,
      connectionId: trusted.connectionId,
      hopIndex: trusted.hopIndex,
      host: trusted.host,
      port: trusted.port,
      fingerprint: trusted.fingerprint,
    });
    return trusted;
  },
});
