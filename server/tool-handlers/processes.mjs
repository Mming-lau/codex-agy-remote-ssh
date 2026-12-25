import { defineHandlers } from "./common.mjs";

function commandOptions(input) {
  return {
    mode: input.mode || "shell",
    args: input.args || [],
    cwd: input.cwd || ".",
    env: input.env || {},
    pty: input.pty === true,
  };
}

const exec = ({ runtime, input, context, request }) =>
  runtime.manager.exec(request.targetId, input.command, {
    ...commandOptions(input),
    timeoutMs: input.timeoutMs ?? 30000,
    maxOutputBytes: input.maxOutputBytes ?? 1024 * 1024,
    signal: context.signal,
  });

const execStart = ({ runtime, input, request }) =>
  runtime.execJobs.start(request.targetId, input.command, {
    ...commandOptions(input),
    label: input.label,
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
  });

const execStatus = ({ runtime, input, request }) => runtime.execJobs.status(
  request.targetId,
  input.execId,
);

const execWait = ({ runtime, input, context, request }) => runtime.execJobs.wait(
  request.targetId,
  input.execId,
  {
    timeoutMs: input.timeoutMs,
    signal: context.signal,
  },
);

const execLog = ({ runtime, input, request }) => runtime.execJobs.log(
  request.targetId,
  input.execId,
  {
    afterOffset: input.afterOffset ?? 0,
    maxBytes: input.maxBytes ?? 65536,
    encoding: input.encoding || "utf8",
  },
);

const execCancel = ({ runtime, input, request }) => runtime.execJobs.cancel(
  request.targetId,
  input.execId,
);

const execList = ({ runtime, request }) => {
  const jobs = runtime.execJobs.list(request.targetId).jobs
    .filter(job => job.workspaceId === request.targetId)
    .map(({ execId, state, exitCode, createdAt, stdoutBytes, stderrBytes, cwdRequested, durationMs,
      label, command, canRepeat }) => ({
      execId, state, exitCode, createdAt, stdoutBytes, stderrBytes, cwd: cwdRequested, durationMs, canRepeat,
      label: label || command.match(/^[a-zA-Z0-9_.-]{1,48}(?=\s|$)/u)?.[0] || execId,
    }));
  return { workspaceId: request.targetId, jobs, count: jobs.length };
};

const environmentInfo = ({ runtime, input, context, request }) => runtime.environment.info(
  request.targetId,
  {
    timeoutMs: input.timeoutMs ?? 15000,
    signal: context.signal,
  },
);

const directoryUsage = ({ runtime, input, context, request }) => runtime.manager.directoryUsage(
  request.targetId,
  input.path || ".",
  {
    maxDepth: input.maxDepth ?? 4,
    maxEntries: input.maxEntries ?? 5000,
    maxTop: input.maxTop ?? 20,
    signal: context.signal,
  },
);

export const PROCESS_TOOL_HANDLERS = defineHandlers([
  ["remote_exec", exec],
  ["remote_exec_list", execList],
  ["remote_exec_forget", ({ runtime, request, input }) => runtime.execJobs.forget(request.targetId, input.execId)],
  ["remote_exec_start", execStart],
  ["remote_exec_status", execStatus],
  ["remote_exec_wait", execWait],
  ["remote_exec_log", execLog],
  ["remote_exec_cancel", execCancel],
  ["remote_environment_info", environmentInfo],
  ["remote_directory_usage", directoryUsage],
]);
