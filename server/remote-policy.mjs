import { RemoteError } from "./errors.mjs";

export const POLICY_MODES = Object.freeze([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

const READ_ONLY_ALLOWED = new Set([
  "remote_open_workbench",
  "remote_stat",
  "remote_read_file",
  "remote_list_directory",
  "remote_browse_directories",
  "remote_search",
  "remote_search_start",
  "remote_search_status",
  "remote_search_cancel",
  "remote_search_retry",
  "remote_check_changes",
  "remote_terminal_read",
  "remote_terminal_resize",
  "remote_terminal_close",
  "remote_git_status",
  "remote_git_diff",
  "remote_git_log",
  "remote_git_branches",
  "remote_git_checkouts",
  "remote_transfer_download_start",
  "remote_transfer_download_read",
  "remote_transfer_download_finish",
  "remote_transfer_cancel",
  "remote_transfer_status",
  "remote_snapshot_create",
  "remote_snapshot_list",
  "remote_snapshot_inspect",
  "remote_snapshot_forget",
  "remote_host_resources",
  "remote_lsp_symbols",
  "remote_lsp_diagnostics",
  "remote_path_complete",
  "remote_audit_list",
  "remote_audit_tail",
  "remote_diagnostics_health",
  "remote_get_policy",
  "remote_set_policy",
  "remote_job_status",
  "remote_job_log",
  "remote_job_list",
  "remote_job_cancel",
  "remote_job_forget",
  "remote_list_connections",
  "remote_list_workspaces",
  "remote_connection_status",
  "remote_list_ssh_config",
  "remote_inspect_ssh_config",
  "remote_connect",
  "remote_disconnect",
  "remote_reconnect",
  "remote_cancel_reconnect",
  "remote_trust_host_key",
  "remote_add_connection",
  "remote_update_connection",
  "remote_remove_connection",
  "remote_add_workspace",
  "remote_remove_workspace",
  "remote_close_workspace",
  "remote_clear_saved_credentials",
  "remote_memory_status",
  "remote_memory_search",
  "remote_memory_read",
  "remote_skill_list",
  "remote_skill_read",
  "remote_skill_resource",
  "remote_forward_list",
  "remote_forward_preview",
  "remote_forward_stop",
  "remote_mirror_status",
  "remote_mirror_preview",
  "remote_environment_info",
  "remote_connection_preflight",
  "remote_exec_wait",
  "remote_job_wait",
  "remote_git_show",
  "remote_git_blame",
  "remote_git_compare",
  "remote_terminal_list",
  "remote_transfer_list",
  "remote_lsp_definition",
  "remote_lsp_references",
  "remote_lsp_hover",
  "remote_directory_usage",
  "remote_process_list",
]);

export function normalizePolicyMode(value, fallback = "workspace-write") {
  if (value === undefined || value === null || value === "") return fallback;
  const normalized = String(value).trim();
  if (!POLICY_MODES.includes(normalized)) {
    throw new RemoteError(
      "INVALID_POLICY_MODE",
      `Unknown session policy mode: ${normalized.slice(0, 80)}`,
      { allowed: [...POLICY_MODES] },
    );
  }
  return normalized;
}

export function assertToolAllowed(policyMode, toolName) {
  const mode = normalizePolicyMode(policyMode);
  if (mode !== "read-only") return mode;
  if (READ_ONLY_ALLOWED.has(toolName)) return mode;
  throw new RemoteError(
    "SESSION_READ_ONLY",
    "This remote workspace is in read-only mode; the requested operation could modify remote state or run arbitrary commands",
    {
      tool: toolName,
      policyMode: mode,
      hint: "Set the user-confirmed policy to workspace-write before retrying a mutating operation.",
    },
  );
}

export function describePolicy(mode) {
  const normalized = normalizePolicyMode(mode);
  if (normalized === "read-only") {
    return {
      mode: normalized,
      remoteMutation: false,
      arbitraryCommands: false,
      terminalInput: false,
      workspaceBoundary: "enforced",
    };
  }
  if (normalized === "workspace-write") {
    return {
      mode: normalized,
      remoteMutation: true,
      arbitraryCommands: true,
      terminalInput: true,
      workspaceBoundary: "cwd-and-file-operations-only",
      note: "Remote shell commands run as the SSH user; this mode is not an OS sandbox.",
    };
  }
  return {
    mode: normalized,
    remoteMutation: true,
    arbitraryCommands: true,
    terminalInput: true,
    workspaceBoundary: "ssh-account",
    note: "This mode acknowledges unrestricted SSH-account access; plugin file operations and Git commands still enforce workspace path checks.",
  };
}
