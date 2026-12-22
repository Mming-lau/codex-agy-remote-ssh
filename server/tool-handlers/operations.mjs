import { RemoteError } from "../errors.mjs";
import { defineHandlers } from "./common.mjs";

function validateTransferWorkspace(runtime, targetId, transferId) {
  const job = runtime.transfers.jobs.get(transferId);
  if (!job) return;
  if (job.workspaceId !== targetId) {
    throw new RemoteError(
      "TRANSFER_WORKSPACE_MISMATCH",
      "The transfer belongs to a different remote workspace",
      {
        transferId,
        workspaceId: targetId,
        actualWorkspaceId: job.workspaceId,
        connectionId: job.connectionId,
      },
    );
  }
}

const mirrorCreate = ({ runtime, input, request }) => runtime.mirrors.create(
  request.targetId,
  {
    localPath: input.localPath,
    ignorePatterns: input.ignorePatterns,
    confirm: input.confirm === true,
  },
);

const mirrorStatus = ({ runtime, request }) => runtime.mirrors.status(request.targetId);

const mirrorPull = ({ runtime, input, request }) => runtime.mirrors.pull(
  request.targetId,
  {
    dryRun: input.dryRun === true,
    maxFiles: input.maxFiles,
  },
);

const mirrorPush = ({ runtime, input, request }) => runtime.mirrors.push(
  request.targetId,
  {
    dryRun: input.dryRun === true,
    maxFiles: input.maxFiles,
  },
);

const mirrorPreview = ({ runtime, input, request }) => runtime.mirrors.previewConflict(
  request.targetId,
  input.path,
);

const mirrorResolve = ({ runtime, input, request }) => runtime.mirrors.resolve(
  request.targetId,
  input.path,
  {
    action: input.action,
    confirm: input.confirm === true,
  },
);

const mirrorRemove = ({ runtime, input, request }) => runtime.mirrors.remove(
  request.targetId,
  {
    confirm: input.confirm === true,
    deleteLocal: input.deleteLocal === true,
  },
);

const mirrorWatch = ({ runtime, input, request }) => {
  if (input.action === "status") return runtime.mirrors.watchStatus(request.targetId);
  if (input.action === "start") {
    return runtime.mirrors.watchStart(request.targetId, {
      debounceMs: input.debounceMs,
      autoPush: input.autoPush !== false,
    });
  }
  return runtime.mirrors.watchControl(request.targetId, { action: input.action });
};

const forwardStart = ({ runtime, input, request }) => runtime.forwards.start(
  request.targetId,
  {
    direction: input.direction || "local",
    bindHost: input.bindHost || "127.0.0.1",
    bindPort: input.bindPort,
    targetHost: input.targetHost,
    targetPort: input.targetPort,
    confirm: input.confirm === true,
    autoRestart: input.autoRestart !== false,
  },
);

const forwardStop = ({ runtime, input, request }) => runtime.forwards.stop(
  input.forwardId,
  request.targetId,
);

const forwardRestart = ({ runtime, input, request }) => runtime.forwards.restart(
  input.forwardId,
  request.targetId,
);

const forwardList = ({ runtime, request }) => {
  const forwards = runtime.forwards.list(request.targetId);
  return { workspaceId: request.targetId, forwards, count: forwards.length };
};

const forwardPreview = ({ runtime, input, request }) => runtime.forwards.preview(
  input.forwardId,
  request.targetId,
  input.path || "/",
);

const transferUploadStart = ({ runtime, input, context, request }) => runtime.transfers.uploadStart(
  request.targetId,
  input.path,
  {
    expectedRevision: input.expectedRevision,
    overwrite: input.overwrite === true,
    size: input.size,
    maxBytes: input.maxBytes,
    signal: context.signal,
  },
);

const transferUploadChunk = ({ runtime, input, request }) => {
  validateTransferWorkspace(runtime, request.targetId, input.transferId);
  return runtime.transfers.uploadChunk(input.transferId, input.data);
};

const transferUploadFinish = ({ runtime, input, request }) => {
  validateTransferWorkspace(runtime, request.targetId, input.transferId);
  return runtime.transfers.uploadFinish(input.transferId, { sha256: input.sha256 });
};

const transferDownloadStart = ({ runtime, input, context, request }) => runtime.transfers.downloadStart(
  request.targetId,
  input.path,
  {
    maxBytes: input.maxBytes,
    signal: context.signal,
  },
);

const transferDownloadRead = ({ runtime, input, request }) => {
  validateTransferWorkspace(runtime, request.targetId, input.transferId);
  return runtime.transfers.downloadRead(input.transferId, {
    length: input.length ?? 1024 * 1024,
  });
};

const transferDownloadFinish = ({ runtime, input, request }) => {
  validateTransferWorkspace(runtime, request.targetId, input.transferId);
  return runtime.transfers.downloadFinish(input.transferId);
};

const transferCancel = ({ runtime, input, request }) => {
  validateTransferWorkspace(runtime, request.targetId, input.transferId);
  return runtime.transfers.cancel(input.transferId);
};

const transferStatus = async ({ runtime, input, request }) => {
  if (input.transferId) {
    validateTransferWorkspace(runtime, request.targetId, input.transferId);
    return runtime.transfers.status(input.transferId);
  }
  await runtime.transfers.cleanupPending(request.targetId);
  const transfers = runtime.transfers.list({ workspaceId: request.targetId });
  return { workspaceId: request.targetId, transfers, count: transfers.length };
};

const transferList = async ({ runtime, request }) => {
  const binding = await runtime.store.getConnectionForWorkspace(request.targetId);
  const transfers = runtime.transfers.list({ workspaceId: binding.workspaceId });
  return {
    connectionId: binding.connectionId,
    workspaceId: binding.workspaceId,
    transfers,
    count: transfers.length,
  };
};

export const OPERATION_TOOL_HANDLERS = defineHandlers([
  ["remote_mirror_create", mirrorCreate],
  ["remote_mirror_status", mirrorStatus],
  ["remote_mirror_pull", mirrorPull],
  ["remote_mirror_push", mirrorPush],
  ["remote_mirror_preview", mirrorPreview],
  ["remote_mirror_resolve", mirrorResolve],
  ["remote_mirror_remove", mirrorRemove],
  ["remote_mirror_watch", mirrorWatch],
  ["remote_forward_start", forwardStart],
  ["remote_forward_stop", forwardStop],
  ["remote_forward_restart", forwardRestart],
  ["remote_forward_list", forwardList],
  ["remote_forward_preview", forwardPreview],
  ["remote_transfer_upload_start", transferUploadStart],
  ["remote_transfer_upload_chunk", transferUploadChunk],
  ["remote_transfer_upload_finish", transferUploadFinish],
  ["remote_transfer_download_start", transferDownloadStart],
  ["remote_transfer_download_read", transferDownloadRead],
  ["remote_transfer_download_finish", transferDownloadFinish],
  ["remote_transfer_cancel", transferCancel],
  ["remote_transfer_status", transferStatus],
  ["remote_transfer_list", transferList],
]);
