import { RemoteError } from "./errors.mjs";

export const POLICY_MODES = Object.freeze([
  "read-only",
  "workspace-write",
  "danger-full-access",
]);

const READ_ONLY_OPERATIONS = new Set([
  "remote_open_workbench",
  "remote_stat",
  "remote_read_file",
  "remote_list_directory",
  "remote_browse_directories",
  "remote_search",
  "remote_search_start",
  "remote_search_status",
  "remote_search_retry",
  "remote_check_changes",
  "remote_terminal_read",
  "remote_terminal_list",
  "remote_git_status",
  "remote_git_diff",
  "remote_git_log",
  "remote_git_branches",
  "remote_git_checkouts",
  "remote_git_show",
  "remote_git_blame",
  "remote_git_compare",
  "remote_transfer_download_start",
  "remote_transfer_download_read",
  "remote_transfer_download_finish",
  "remote_transfer_status",
  "remote_transfer_list",
  "remote_snapshot_list",
  "remote_snapshot_inspect",
  "remote_host_resources",
  "remote_lsp_symbols",
  "remote_lsp_diagnostics",
  "remote_lsp_definition",
  "remote_lsp_references",
  "remote_lsp_hover",
  "remote_path_complete",
  "remote_audit_list",
  "remote_audit_tail",
  "remote_diagnostics_health",
  "remote_get_policy",
  "remote_job_status",
  "remote_job_log",
  "remote_job_list",
  "remote_list_connections",
  "remote_list_workspaces",
  "remote_connection_status",
  "remote_list_ssh_config",
  "remote_inspect_ssh_config",
  "remote_memory_status",
  "remote_memory_search",
  "remote_memory_read",
  "remote_skill_list",
  "remote_skill_read",
  "remote_skill_resource",
  "remote_forward_list",
  "remote_forward_preview",
  "remote_mirror_status",
  "remote_mirror_preview",
  "remote_environment_info",
  "remote_connection_preflight",
  "remote_exec_wait",
  "remote_job_wait",
  "remote_directory_usage",
  "remote_process_list",
]);

const RECOVERY_OPERATIONS = new Set([
  "remote_search_cancel",
  "remote_terminal_resize",
  "remote_terminal_close",
  "remote_transfer_cancel",
  "remote_job_cancel",
  "remote_job_forget",
  "remote_cancel_reconnect",
  "remote_disconnect",
  "remote_close_workspace",
  "remote_forward_stop",
]);

const OPERATOR_APPROVAL_TOOLS = new Set(["remote_set_policy"]);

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

export function operationCapability(toolName) {
  if (READ_ONLY_OPERATIONS.has(toolName)) return "read-only";
  if (RECOVERY_OPERATIONS.has(toolName)) return "safe-recovery";
  return "mutation";
}

export function assertToolAllowed(policyMode, toolName) {
  const mode = normalizePolicyMode(policyMode);
  if (mode !== "read-only") return mode;
  const capability = operationCapability(toolName);
  if (capability === "read-only" || capability === "safe-recovery") return mode;
  if (OPERATOR_APPROVAL_TOOLS.has(toolName)) return mode;
  throw new RemoteError(
    "SESSION_READ_ONLY",
    "This remote workspace is in read-only mode; the requested operation could modify remote state or run arbitrary commands",
    {
      tool: toolName,
      policyMode: mode,
      capability,
      hint: "Use the sidebar's user-confirmed policy control to change the session policy before retrying.",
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
      capabilities: ["read-only", "safe-recovery"],
      policyElevation: "operator-only",
    };
  }
  if (normalized === "workspace-write") {
    return {
      mode: normalized,
      remoteMutation: true,
      arbitraryCommands: true,
      terminalInput: true,
      workspaceBoundary: "cwd-and-file-operations-only",
      policyElevation: "operator-only",
      note: "Remote shell commands run as the SSH user; this mode is not an OS sandbox.",
    };
  }
  return {
    mode: normalized,
    remoteMutation: true,
    arbitraryCommands: true,
    terminalInput: true,
    workspaceBoundary: "ssh-account",
    policyElevation: "operator-only",
    note: "This mode acknowledges unrestricted SSH-account access; plugin file operations and Git commands still enforce workspace path checks.",
  };
}
