import { RemoteError } from "../errors.mjs";
import { describePolicy, normalizePolicyMode } from "../remote-policy.mjs";
import { requireConfirm } from "./common.mjs";

async function exportMemoryMarkdown({ runtime, input, context, request }) {
  const targetId = request.targetId;
  if (input.format !== "markdown") return runtime.memory.exportBundle();
  const exported = await runtime.memory.exportMarkdown(targetId);
  const path = input.path || ".dsh/MEMORY.md";
  let expectedRevision = null;
  try {
    const existing = await runtime.manager.readFile(targetId, path, {
      encoding: "utf8",
      maxBytes: 10 * 1024 * 1024,
      signal: context.signal,
    });
    expectedRevision = existing.revision;
  } catch (error) {
    if (error?.code !== "NOT_FOUND") throw error;
  }
  const written = await runtime.manager.writeFile(targetId, path, exported.markdown, {
    encoding: "utf8",
    expectedRevision,
    createParents: true,
    signal: context.signal,
  });
  await runtime.audit.record("memory.sync", {
    workspaceId: targetId,
    operation: "markdown_export",
    path,
    records: exported.records,
  });
  return {
    format: "markdown",
    workspaceId: targetId,
    path,
    records: exported.records,
    ...written,
  };
}

async function getPolicy({ request }) {
  const binding = await request.getWorkspaceBinding();
  return {
    workspaceId: binding.workspaceId,
    connectionId: binding.connectionId,
    ...describePolicy(request.policyMode),
  };
}

async function setPolicy({ runtime, input, request }) {
  requireConfirm(input);
  const nextPolicy = normalizePolicyMode(input.policyMode);
  if (typeof runtime.operatorApprovals?.consumePolicyApproval !== "function") {
    throw new RemoteError(
      "POLICY_APPROVAL_UNAVAILABLE",
      "Operator approval is unavailable; change the session policy from the sidebar",
    );
  }
  const binding = await request.getWorkspaceBinding();
  runtime.operatorApprovals.consumePolicyApproval(input.approvalToken, {
    workspaceId: binding.workspaceId,
    policyMode: nextPolicy,
  });
  const result = await runtime.store.setWorkspacePolicy(request.targetId, nextPolicy);
  await runtime.audit.record("workspace.policy", {
    workspaceId: result.workspaceId,
    connectionId: result.connectionId,
    policyMode: nextPolicy,
  });
  return {
    ...result,
    ...describePolicy(nextPolicy),
  };
}

export const SERVICE_TOOL_HANDLERS = Object.freeze({
  remote_memory_status: async ({ runtime }) => runtime.memory.status(),
  remote_memory_enable: async ({ runtime, input }) => runtime.memory.enable(input.enabled === true),
  remote_memory_create: async ({ runtime, input, request }) =>
    runtime.memory.create(request.targetId, {
      scope: input.scope || "project",
      scopeId: input.scopeId,
      title: input.title,
      content: input.content,
      tags: input.tags || [],
    }),
  remote_memory_search: async ({ runtime, input, request }) =>
    runtime.memory.search(request.targetId, {
      query: input.query || "",
      scope: input.scope || null,
      scopeId: input.scopeId || null,
      limit: input.limit ?? 50,
      offset: input.offset ?? 0,
    }),
  remote_memory_read: async ({ runtime, input, request }) =>
    runtime.memory.read(request.targetId, input.memoryId),
  remote_memory_update: async ({ runtime, input, request }) =>
    runtime.memory.update(request.targetId, input.memoryId, {
      title: input.title,
      content: input.content,
      tags: input.tags,
      expectedRevision: input.expectedRevision,
    }),
  remote_memory_delete: async ({ runtime, input, request }) =>
    runtime.memory.remove(request.targetId, input.memoryId, { confirm: input.confirm === true }),
  remote_memory_peer_export: exportMemoryMarkdown,
  remote_memory_peer_import: async ({ runtime, input }) =>
    runtime.memory.importBundle(input.bundle, { resolve: input.resolve || "abort" }),

  remote_skill_list: async ({ runtime, input, request }) =>
    runtime.skills.list(request.targetId, { includeResources: input.includeResources === true }),
  remote_skill_read: async ({ runtime, input, request }) =>
    runtime.skills.read(request.targetId, input.path),
  remote_skill_resource: async ({ runtime, input, request }) =>
    runtime.skills.readResource(request.targetId, input.path, input.resource),
  remote_skill_trust: async ({ runtime, input, request }) =>
    runtime.skills.trust(request.targetId, input.path, {
      trusted: input.trusted === true,
      confirm: input.confirm === true,
    }),

  remote_path_complete: async ({ runtime, input, context, request }) =>
    runtime.completions.complete(request.targetId, input.prefix || "", {
      includeHidden: input.includeHidden === true,
      caseSensitive: input.caseSensitive !== false,
      limit: input.limit ?? 40,
      signal: context.signal,
    }),
  remote_diagnostics_health: async ({ runtime, request }) =>
    runtime.diagnostics.health(request.targetId),
  remote_audit_list: async ({ runtime, input }) => runtime.audit.list({
    limit: input.limit ?? 100,
    offset: input.offset ?? 0,
    event: input.event || null,
  }),
  remote_audit_tail: async ({ runtime, input }) => runtime.audit.tail({
    limit: input.limit ?? 100,
    event: input.event || null,
  }),
  remote_audit_clear: async ({ runtime, input }) =>
    runtime.audit.clear({ confirm: input.confirm === true }),

  remote_get_policy: getPolicy,
  remote_set_policy: setPolicy,
});
