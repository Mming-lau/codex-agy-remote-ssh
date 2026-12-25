// One explicit routing, binding and policy decision per implementation.
const rows = [
  ["remote_open_workbench", "model", "global", "read-only"],
  ["remote_list_workspaces", "model", "global", "read-only"],
  ["remote_list_directory", "model", "workspace", "read-only"],
  ["remote_read_file", "model", "workspace", "read-only"],
  ["remote_stat", "model", "workspace", "read-only"],
  ["remote_search", "model", "workspace", "read-only"],
  ["remote_environment_info", "model", "workspace", "read-only"],
  ["remote_directory_usage", "model", "workspace", "read-only"],
  ["remote_write_file", "model", "workspace", "mutation"],
  ["remote_edit", "model", "workspace", "mutation"],
  ["remote_edit_batch", "model", "workspace", "mutation"],
  ["remote_create_directory", "model", "workspace", "mutation"],
  ["remote_copy_path", "model", "workspace", "mutation"],
  ["remote_delete_path", "model", "workspace", "mutation"],
  ["remote_exec", "model", "workspace", "mutation"],
  ["remote_exec_start", "model", "workspace", "mutation"],
  ["remote_exec_status", "model", "workspace", "read-only"],
  ["remote_exec_log", "model", "workspace", "read-only"],
  ["remote_exec_cancel", "model", "workspace", "mutation"],
  ["remote_exec_wait", "model", "workspace", "read-only"],
  ["remote_git_status", "model", "workspace", "read-only"],
  ["remote_git_diff", "model", "workspace", "read-only"],
  ["remote_git_log", "model", "workspace", "read-only"],
  ["remote_git_branches", "model", "workspace", "read-only"],
  ["remote_git_show", "model", "workspace", "read-only"],
  ["remote_git_blame", "model", "workspace", "read-only"],
  ["remote_check_changes", "internal", "workspace", "read-only"],
  ["remote_move_path", "internal", "workspace", "mutation"],
  ["remote_browse_directories", "internal", "workspace", "read-only"],
  ["remote_path_complete", "internal", "workspace", "read-only"],
  ["remote_terminal_read", "internal", "global", "read-only"],
  ["remote_terminal_write", "internal", "global", "mutation"],
  ["remote_terminal_resize", "internal", "global", "safe-recovery"],
  ["remote_git_checkouts", "internal", "workspace", "read-only"],
  ["remote_mirror_watch", "internal", "workspace", "mutation"],
  ["remote_mirror_resolve", "internal", "workspace", "mutation"],
  ["remote_search_start", "remote_search_job.start", "workspace", "read-only"],
  ["remote_search_status", "remote_search_job.status", "workspace", "read-only"],
  ["remote_search_cancel", "remote_search_job.cancel", "workspace", "safe-recovery"],
  ["remote_search_retry", "remote_search_job.retry", "workspace", "read-only"],
  ["remote_list_connections", "remote_connection_info.list", "global", "read-only"],
  ["remote_connection_status", "remote_connection_info.status", "workspace", "read-only"],
  ["remote_list_ssh_config", "remote_connection_info.listSshConfig", "global", "read-only"],
  ["remote_diagnostics_health", "remote_connection_info.diagnostics", "workspace", "read-only"],
  ["remote_connect", "remote_connection_control.connect", "workspace", "safe-recovery"],
  ["remote_disconnect", "remote_connection_control.disconnect", "workspace", "safe-recovery"],
  ["remote_reconnect", "remote_connection_control.reconnect", "workspace", "safe-recovery"],
  ["remote_cancel_reconnect", "remote_connection_control.cancelReconnect", "workspace", "safe-recovery"],
  ["remote_add_connection", "remote_connection_admin.add", "global", "mutation"],
  ["remote_update_connection", "remote_connection_admin.update", "global", "mutation"],
  ["remote_remove_connection", "remote_connection_admin.remove", "global", "mutation"],
  ["remote_clear_saved_credentials", "remote_connection_admin.clearSavedCredentials", "global", "mutation"],
  ["remote_trust_host_key", "remote_connection_admin.trustHostKey", "workspace", "mutation"],
  ["remote_add_workspace", "remote_workspace_admin.add", "global", "mutation"],
  ["remote_workspace_preferences", "remote_workspace_admin.preferences", "global", "safe-recovery"],
  ["remote_close_workspace", "remote_workspace_admin.close", "global", "safe-recovery"],
  ["remote_remove_workspace", "remote_workspace_admin.forget", "global", "mutation"],
  ["remote_exec_list", "remote_workspace_admin.tasks", "workspace", "read-only"],
  ["remote_exec_forget", "remote_workspace_admin.forgetTask", "workspace", "mutation"],
  ["remote_get_policy", "remote_policy.get", "workspace", "read-only"],
  ["remote_set_policy", "remote_policy.set", "workspace", "mutation"],
  ["remote_terminal_create", "remote_terminal_control.create", "workspace", "mutation"],
  ["remote_terminal_close", "remote_terminal_control.close", "global", "safe-recovery"],
  ["remote_mirror_create", "remote_mirror.create", "workspace", "mutation"],
  ["remote_mirror_status", "remote_mirror.status", "workspace", "read-only"],
  ["remote_mirror_pull", "remote_mirror.pull", "workspace", "mutation"],
  ["remote_mirror_push", "remote_mirror.push", "workspace", "mutation"],
  ["remote_mirror_preview", "remote_mirror.preview", "workspace", "read-only"],
  ["remote_mirror_remove", "remote_mirror.remove", "workspace", "mutation"],
  ["remote_forward_list", "remote_forward.list", "workspace", "read-only"],
  ["remote_forward_start", "remote_forward.start", "workspace", "mutation"],
  ["remote_forward_stop", "remote_forward.stop", "workspace", "safe-recovery"],
  ["remote_forward_restart", "remote_forward.restart", "workspace", "mutation"],
  ["remote_forward_preview", "remote_forward.preview", "workspace", "read-only"],
  ["remote_transfer_upload_start", "remote_transfer.uploadStart", "workspace", "mutation"],
  ["remote_transfer_upload_chunk", "remote_transfer.uploadChunk", "workspace", "mutation"],
  ["remote_transfer_upload_finish", "remote_transfer.uploadFinish", "workspace", "mutation"],
  ["remote_transfer_download_start", "remote_transfer.downloadStart", "workspace", "read-only"],
  ["remote_transfer_download_read", "remote_transfer.downloadRead", "workspace", "read-only"],
  ["remote_transfer_download_finish", "remote_transfer.downloadFinish", "workspace", "read-only"],
  ["remote_transfer_cancel", "remote_transfer.cancel", "workspace", "safe-recovery"],
  ["remote_memory_status", "remote_memory.status", "workspace", "read-only"],
  ["remote_memory_enable", "remote_memory.enable", "workspace", "mutation"],
  ["remote_memory_create", "remote_memory.create", "workspace", "mutation"],
  ["remote_memory_search", "remote_memory.search", "workspace", "read-only"],
  ["remote_memory_update", "remote_memory.update", "workspace", "mutation"],
  ["remote_memory_delete", "remote_memory.delete", "workspace", "mutation"],
  ["remote_memory_peer_export", "remote_memory.peerExport", "workspace", "mutation"],
  ["remote_memory_peer_import", "remote_memory.peerImport", "workspace", "mutation"],
  ["remote_skill_list", "remote_skill.list", "workspace", "read-only"],
  ["remote_skill_read", "remote_skill.read", "workspace", "read-only"],
  ["remote_skill_trust", "remote_skill.trust", "workspace", "mutation"],
  ["remote_audit_tail", "remote_audit.tail", "global", "read-only"],
  ["remote_audit_clear", "remote_audit.clear", "global", "mutation"],
];

const registry = new Map();
const actions = Object.create(null);
const visible = [];
const internal = [];
for (const [name, route, scope, capability] of rows) {
  if (registry.has(name) || !["workspace", "global"].includes(scope) ||
      !["read-only", "safe-recovery", "mutation"].includes(capability)) {
    throw new Error("Invalid tool registration: " + name);
  }
  registry.set(name, Object.freeze({ name, route, scope, capability }));
  if (route === "model") visible.push(name);
  else if (route === "internal") internal.push(name);
  else {
    const [group, action] = route.split(".");
    const map = actions[group] ??= Object.create(null);
    if (!group.startsWith("remote_") || !action || map[action]) throw new Error("Invalid route: " + route);
    map[action] = name;
  }
}
for (const map of Object.values(actions)) Object.freeze(map);
export const ACTION_TOOLS = Object.freeze(actions);
export const MODEL_VISIBLE_TOOL_NAMES = Object.freeze(visible);
export const DIRECT_INTERNAL_TOOL_NAMES = Object.freeze(internal);
export const REGISTERED_HANDLER_NAMES = Object.freeze([...registry.keys()]);
export const toolRegistration = name => registry.get(name);
