import { RemoteError } from "./errors.mjs";
import { assertToolAllowed } from "./remote-policy.mjs";

export class ToolRequestContext {
  constructor({
    store,
    toolName,
    input,
    targetScoped = false,
  }) {
    this.store = store;
    this.toolName = toolName;
    this.input = input;
    this.targetScoped = targetScoped === true;
    this.targetId = null;
    this.workspaceId = null;
    this.connectionId = null;
    this.workspaceBinding = null;
    this.policyMode = null;
  }

  async prepare() {
    await this._resolveTarget();
    if (!this.targetId) return this;
    this.policyMode = typeof this.store.getWorkspacePolicy === "function"
      ? await this.store.getWorkspacePolicy(this.targetId)
      : "workspace-write";
    assertToolAllowed(this.policyMode, this.toolName);
    return this;
  }

  async getWorkspaceBinding() {
    if (this.workspaceBinding) return this.workspaceBinding;
    if (!this.targetId || typeof this.store.getConnectionForWorkspace !== "function") return null;
    this.workspaceBinding = await this.store.getConnectionForWorkspace(this.targetId);
    return this.workspaceBinding;
  }

  async _resolveTarget() {
    if (!this.targetScoped) return;
    if (this.input.workspaceId) {
      const binding = await this.store.getConnectionForWorkspace(this.input.workspaceId);
      if (this.input.connectionId && this.input.connectionId !== binding.connectionId) {
        throw new RemoteError(
          "WORKSPACE_CONNECTION_MISMATCH",
          "workspaceId and connectionId refer to different SSH connection profiles",
          {
            workspaceId: this.input.workspaceId,
            connectionId: this.input.connectionId,
            actualConnectionId: binding.connectionId,
          },
        );
      }
      this.targetId = this.input.workspaceId;
      this.workspaceId = binding.workspaceId;
      this.connectionId = binding.connectionId;
      this.workspaceBinding = binding;
      return;
    }
    if (this.input.connectionId) {
      const connections = await this.store.listConnections();
      if (connections.some((connection) => connection.id === this.input.connectionId)) {
        this.targetId = this.input.connectionId;
        this.connectionId = this.input.connectionId;
        return;
      }
      if (this.store.getConnectionForWorkspace) {
        const workspace = await this.store
          .getConnectionForWorkspace(this.input.connectionId)
          .catch(() => null);
        if (workspace) {
          throw new RemoteError(
            "WORKSPACE_ID_REQUIRED",
            "This identifier is a remote workspace, not an SSH connection profile; pass it as workspaceId",
            {
              workspaceId: workspace.workspaceId,
              connectionId: workspace.connectionId,
            },
          );
        }
      }
      this.targetId = this.input.connectionId;
      this.connectionId = this.input.connectionId;
      return;
    }
    throw new RemoteError(
      "TARGET_REQUIRED",
      "Specify workspaceId or connectionId; operations are never routed to the most recently used workspace",
    );
  }
}
