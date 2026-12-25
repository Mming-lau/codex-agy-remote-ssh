import { toolRegistration } from "./tool-registry.mjs";
import { RemoteError } from "./errors.mjs";

export const POLICY_MODES = Object.freeze([
  "read-only",
  "workspace-write",
  "danger-full-access",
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
  return toolRegistration(toolName)?.capability ?? "mutation";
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
