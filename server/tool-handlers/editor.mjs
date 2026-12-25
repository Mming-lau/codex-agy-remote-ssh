import { RemoteError } from "../errors.mjs";
import { assertToolAllowed } from "../remote-policy.mjs";
import { defineHandlers } from "./common.mjs";

function validateTerminalWorkspace(runtime, input) {
  if (!input.workspaceId) return;
  const terminal = runtime.manager.terminals.get(input.terminalId);
  if (!terminal) return;
  if (terminal.workspaceId !== input.workspaceId) {
    throw new RemoteError(
      "TERMINAL_WORKSPACE_MISMATCH",
      "The terminal belongs to a different remote workspace",
      {
        terminalId: input.terminalId,
        workspaceId: input.workspaceId,
        actualWorkspaceId: terminal.workspaceId,
      },
    );
  }
}

const terminalCreate = ({ runtime, input, request }) => runtime.manager.createTerminal(
  request.targetId,
  {
    cwd: input.cwd || ".",
    cols: input.cols ?? 80,
    rows: input.rows ?? 24,
    term: input.term || "xterm-256color",
  },
);

const terminalRead = ({ runtime, input, context }) => {
  validateTerminalWorkspace(runtime, input);
  return runtime.manager.readTerminal(input.terminalId, {
    afterSeq: input.afterSeq ?? 0,
    maxBytes: input.maxBytes ?? 131072,
    waitMs: input.waitMs ?? 0,
    signal: context.signal,
  });
};

const terminalWrite = async ({ runtime, input }) => {
  validateTerminalWorkspace(runtime, input);
  const terminal = runtime.manager.terminals.get(input.terminalId);
  if (!terminal) throw new RemoteError("TERMINAL_NOT_FOUND", "Remote terminal was not found");
  if (runtime.store.getWorkspacePolicy) {
    assertToolAllowed(await runtime.store.getWorkspacePolicy(terminal.workspaceId), "remote_terminal_write");
  }
  return runtime.manager.writeTerminal(input.terminalId, input.data, {
    encoding: input.encoding || "base64",
  });
};

const terminalResize = ({ runtime, input }) => {
  validateTerminalWorkspace(runtime, input);
  return runtime.manager.resizeTerminal(input.terminalId, {
    cols: input.cols,
    rows: input.rows,
  });
};

const terminalClose = ({ runtime, input }) => {
  validateTerminalWorkspace(runtime, input);
  return runtime.manager.closeTerminal(input.terminalId);
};

const checkChanges = ({ runtime, input, context, request }) => runtime.manager.checkChanges(
  request.targetId,
  {
    directories: input.directories || ["."],
    metadataOnly: input.metadataOnly || [],
    directoryLimit: input.directoryLimit,
    files: input.files || [],
  },
  { signal: context.signal },
);

const gitStatus = ({ runtime, input, context, request }) => runtime.git.status(
  request.targetId,
  {
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
    checkoutPath: input.checkoutPath,
    signal: context.signal,
  },
);

const gitDiff = ({ runtime, input, context, request }) => runtime.git.diff(
  request.targetId,
  {
    path: input.path,
    scope: input.scope || "worktree",
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
    checkoutPath: input.checkoutPath,
    signal: context.signal,
  },
);

const gitLog = ({ runtime, input, context, request }) => runtime.git.log(
  request.targetId,
  {
    limit: input.limit ?? 30,
    skip: input.skip ?? 0,
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
    checkoutPath: input.checkoutPath,
    signal: context.signal,
  },
);

const gitBranches = ({ runtime, input, context, request }) => runtime.git.branches(
  request.targetId,
  {
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
    checkoutPath: input.checkoutPath,
    signal: context.signal,
  },
);

const gitCheckouts = ({ runtime, input, context, request }) => runtime.git.checkouts(
  request.targetId,
  {
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
    checkoutPath: input.checkoutPath,
    signal: context.signal,
  },
);

const gitShow = ({ runtime, input, context, request }) => runtime.git.show(
  request.targetId,
  {
    revision: input.revision ?? "HEAD",
    path: input.path,
    startLine: input.startLine,
    endLine: input.endLine,
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
    checkoutPath: input.checkoutPath,
    signal: context.signal,
  },
);

const gitBlame = ({ runtime, input, context, request }) => runtime.git.blame(
  request.targetId,
  {
    path: input.path,
    revision: input.revision,
    startLine: input.startLine ?? 1,
    maxLines: input.maxLines ?? 100,
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
    checkoutPath: input.checkoutPath,
    signal: context.signal,
  },
);

export const EDITOR_TOOL_HANDLERS = defineHandlers([
  ["remote_terminal_create", terminalCreate],
  ["remote_terminal_read", terminalRead],
  ["remote_terminal_write", terminalWrite],
  ["remote_terminal_resize", terminalResize],
  ["remote_terminal_close", terminalClose],
  ["remote_check_changes", checkChanges],
  ["remote_git_status", gitStatus],
  ["remote_git_diff", gitDiff],
  ["remote_git_log", gitLog],
  ["remote_git_branches", gitBranches],
  ["remote_git_checkouts", gitCheckouts],
  ["remote_git_show", gitShow],
  ["remote_git_blame", gitBlame],
]);
