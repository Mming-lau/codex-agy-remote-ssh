import { RemoteError } from "../errors.mjs";
import { defineHandlers, requireConfirm } from "./common.mjs";

const exec = ({ runtime, input, context, request }) => {
  if (input.promoteOnTimeout === true) {
    throw new RemoteError(
      "CAPABILITY_UNSUPPORTED",
      "This Codex build exposes explicit background jobs instead of auto-promoting a timed-out foreground command",
      {
        requestedCapability: "promoteOnTimeout",
        alternatives: ["remote_exec_start", "remote_exec_status", "remote_exec_log", "remote_exec_cancel"],
      },
    );
  }
  if (input.run_in_background === true) {
    return runtime.execJobs.start(request.targetId, input.command, {
      mode: input.mode || "shell",
      args: input.args || [],
      cwd: input.cwd || ".",
      timeoutMs: input.timeoutMs,
      maxOutputBytes: input.maxOutputBytes ?? 1024 * 1024,
      env: input.env || {},
      pty: input.pty === true,
    });
  }
  return runtime.manager.exec(request.targetId, input.command, {
    mode: input.mode || "shell",
    args: input.args || [],
    cwd: input.cwd || ".",
    env: input.env || {},
    timeoutMs: input.timeoutMs ?? 30000,
    maxOutputBytes: input.maxOutputBytes ?? 1024 * 1024,
    pty: input.pty === true,
    signal: context.signal,
  });
};

const execStart = ({ runtime, input, request }) => runtime.execJobs.start(
  request.targetId,
  input.command,
  {
    mode: input.mode || "shell",
    args: input.args || [],
    cwd: input.cwd || ".",
    timeoutMs: input.timeoutMs,
    maxOutputBytes: input.maxOutputBytes,
    env: input.env || {},
    pty: input.pty === true,
  },
);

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

const execList = ({ runtime, request }) => runtime.execJobs.list(request.targetId);

const jobStart = async ({ runtime, input, context, request }) => {
  const job = await runtime.remoteSupervisor.start(request.targetId, input.command, {
    label: input.label || null,
    timeoutSeconds: input.timeoutSeconds ?? 86400,
    cwd: input.cwd || null,
    signal: context.signal,
  });
  await runtime.audit.record("remote.job", {
    operation: "start",
    workspaceId: request.targetId,
    jobId: job.jobId,
  });
  return job;
};

const jobStatus = ({ runtime, input, context, request }) => runtime.remoteSupervisor.status(
  request.targetId,
  input.jobId,
  { signal: context.signal },
);

const jobWait = ({ runtime, input, context, request }) => runtime.remoteSupervisor.wait(
  request.targetId,
  input.jobId,
  {
    timeoutMs: input.timeoutMs,
    pollMs: input.pollMs,
    signal: context.signal,
  },
);

const jobLog = ({ runtime, input, context, request }) => runtime.remoteSupervisor.log(
  request.targetId,
  input.jobId,
  {
    offset: input.offset ?? 0,
    signal: context.signal,
  },
);

const jobCancel = async ({ runtime, input, context, request }) => {
  const result = await runtime.remoteSupervisor.cancel(request.targetId, input.jobId, {
    signal: context.signal,
  });
  await runtime.audit.record("remote.job", {
    operation: "cancel",
    workspaceId: request.targetId,
    jobId: input.jobId,
  });
  return result;
};

const jobList = ({ runtime, input, context, request }) => runtime.remoteSupervisor.list(
  request.targetId,
  { signal: context.signal },
);

const jobForget = async ({ runtime, input, context, request }) => {
  requireConfirm(input);
  const result = await runtime.remoteSupervisor.forget(request.targetId, input.jobId, {
    signal: context.signal,
  });
  await runtime.audit.record("remote.job", {
    operation: "forget",
    workspaceId: request.targetId,
    jobId: input.jobId,
  });
  return result;
};

const snapshotCreate = async ({ runtime, input, context, request }) => {
  const result = await runtime.snapshots.create(request.targetId, {
    label: input.label || null,
  }, { signal: context.signal });
  await runtime.audit.record("workspace.snapshot", {
    operation: "create",
    workspaceId: request.targetId,
    snapshotId: result.snapshot?.id || null,
    fileCount: result.snapshot?.files ? Object.keys(result.snapshot.files).length : null,
    totalBytes: result.snapshot?.totalBytes ?? null,
  });
  return result;
};

const snapshotList = ({ runtime, context, request }) => runtime.snapshots.list(
  request.targetId,
  { signal: context.signal },
);

const snapshotInspect = ({ runtime, input, context, request }) => runtime.snapshots.inspect(
  request.targetId,
  input.snapshotId,
  { signal: context.signal },
);

const snapshotRestore = async ({ runtime, input, context, request }) => {
  requireConfirm(input);
  const result = await runtime.snapshots.restore(request.targetId, input.snapshotId, {
    mode: input.mode || "all",
    paths: input.paths || [],
    hunks: input.hunks || [],
    expectedCurrentTreeRevision: input.expectedCurrentTreeRevision,
    confirm: input.confirm === true,
  }, { signal: context.signal });
  await runtime.audit.record("workspace.snapshot", {
    operation: "restore",
    workspaceId: request.targetId,
    snapshotId: input.snapshotId,
    mode: input.mode || "all",
    restoredCount: result.count ?? result.restoredPaths?.length ?? 0,
  });
  return result;
};

const snapshotForget = async ({ runtime, input, context, request }) => {
  requireConfirm(input);
  const result = await runtime.snapshots.forget(request.targetId, input.snapshotId, {
    confirm: input.confirm === true,
  }, { signal: context.signal });
  await runtime.audit.record("workspace.snapshot", {
    operation: "forget",
    workspaceId: request.targetId,
    snapshotId: input.snapshotId,
  });
  return result;
};

const hostResources = ({ runtime, input, context, request }) => runtime.resources.sample(
  request.targetId,
  {
    timeoutMs: input.timeoutMs ?? 10000,
    signal: context.signal,
  },
);

const environmentInfo = ({ runtime, input, context, request }) => runtime.environment.info(
  request.targetId,
  {
    timeoutMs: input.timeoutMs ?? 15000,
    signal: context.signal,
  },
);

const connectionPreflight = ({ runtime, input, request }) => runtime.environment.preflight(
  request.targetId,
  { includeEnvironment: input.includeEnvironment !== false },
);

const directoryUsage = ({ runtime, input, context, request }) => runtime.inspection.directoryUsage(
  request.targetId,
  input.path || ".",
  {
    maxDepth: input.maxDepth ?? 4,
    maxEntries: input.maxEntries ?? 5000,
    maxTop: input.maxTop ?? 20,
    signal: context.signal,
  },
);

const processList = ({ runtime, input, context, request }) => runtime.inspection.processList(
  request.targetId,
  {
    includeCommandLine: input.includeCommandLine === true,
    sort: input.sort || "cpu",
    maxEntries: input.maxEntries ?? 200,
    timeoutMs: input.timeoutMs ?? 15000,
    signal: context.signal,
  },
);

export const PROCESS_TOOL_HANDLERS = defineHandlers([
  ["remote_exec", exec],
  ["remote_exec_start", execStart],
  ["remote_exec_status", execStatus],
  ["remote_exec_wait", execWait],
  ["remote_exec_log", execLog],
  ["remote_exec_cancel", execCancel],
  ["remote_exec_list", execList],
  ["remote_job_start", jobStart],
  ["remote_job_status", jobStatus],
  ["remote_job_wait", jobWait],
  ["remote_job_log", jobLog],
  ["remote_job_cancel", jobCancel],
  ["remote_job_list", jobList],
  ["remote_job_forget", jobForget],
  ["remote_snapshot_create", snapshotCreate],
  ["remote_snapshot_list", snapshotList],
  ["remote_snapshot_inspect", snapshotInspect],
  ["remote_snapshot_restore", snapshotRestore],
  ["remote_snapshot_forget", snapshotForget],
  ["remote_host_resources", hostResources],
  ["remote_environment_info", environmentInfo],
  ["remote_connection_preflight", connectionPreflight],
  ["remote_directory_usage", directoryUsage],
  ["remote_process_list", processList],
]);
