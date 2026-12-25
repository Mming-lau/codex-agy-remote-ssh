function bytesToBase64(bytes) {
  let binary = "";
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

function renderTransferControl() {
  $("transferCancelButton").classList.toggle("hidden", !state.transfer);
}

async function beginTransfer(workspaceId, kind, transferId, path, size = 0) {
  state.transfer = {
    workspaceId,
    kind,
    transferId,
    path,
    size: Number(size || 0),
    done: 0,
    cancelled: false,
  };
  renderTransferControl();
  return state.transfer;
}

function finishTransfer(transfer) {
  if (state.transfer === transfer) {
    state.transfer = null;
    renderTransferControl();
  }
}

const MAX_IN_MEMORY_DOWNLOAD_BYTES = 8 * 1024 * 1024;
const MAX_TRANSFER_BYTES = 32 * 1024 * 1024 * 1024;
const activeDownloadTemps = new Set();

window.addEventListener("pagehide", () => {
  for (const cleanup of [...activeDownloadTemps]) void cleanup();
  activeDownloadTemps.clear();
});

function triggerDownload(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function createDownloadSink(fileName) {
  if (typeof window.showSaveFilePicker === "function") {
    try {
      const handle = await window.showSaveFilePicker({ suggestedName: fileName });
      const writable = await handle.createWritable();
      let finalized = false;
      return {
        kind: "file",
        write: async (bytes) => writable.write(bytes),
        commit: async () => {
          await writable.close();
          finalized = true;
        },
        abort: async () => {
          if (finalized) return;
          finalized = true;
          await writable.abort().catch(() => {});
        },
      };
    } catch (error) {
      if (error?.name === "AbortError") return { kind: "cancelled" };
    }
  }
  if (navigator.storage?.getDirectory) {
    let directory = null;
    let fileHandle = null;
    let temporaryName = null;
    let cleanup = null;
    try {
      const root = await navigator.storage.getDirectory();
      directory = await root.getDirectoryHandle("remote-ssh-downloads", { create: true });
      temporaryName = `download-${crypto.randomUUID ? crypto.randomUUID() : Date.now()}.part`;
      fileHandle = await directory.getFileHandle(temporaryName, { create: true });
      const writable = await fileHandle.createWritable();
      cleanup = async () => {
        activeDownloadTemps.delete(cleanup);
        if (!directory || !temporaryName) return;
        await directory.removeEntry(temporaryName).catch(() => {});
      };
      activeDownloadTemps.add(cleanup);
      let finalized = false;
      return {
        kind: "opfs",
        write: async (bytes) => writable.write(bytes),
        commit: async () => {
          await writable.close();
          finalized = true;
          const file = await fileHandle.getFile();
          triggerDownload(file, fileName);
          setTimeout(() => void cleanup(), 60000);
        },
        abort: async () => {
          if (!finalized) {
            finalized = true;
            await writable.abort().catch(() => {});
          }
          await cleanup();
        },
      };
    } catch {
      if (cleanup) await cleanup();
      else if (fileHandle && temporaryName) {
        await directory.removeEntry(temporaryName).catch(() => {});
      }
    }
  }
  return {
    kind: "memory",
    parts: [],
    async write(bytes) {
      this.parts.push(bytes);
    },
    async commit() {
      const blob = this.parts.length === 1
        ? new Blob([this.parts[0]], { type: "application/octet-stream" })
        : new Blob(this.parts, { type: "application/octet-stream" });
      this.parts.length = 0;
      triggerDownload(blob, fileName);
    },
    async abort() {
      this.parts.length = 0;
    },
  };
}

async function downloadPath(path, knownDoc = null) {
  const doc = knownDoc || state.docs.get(path) || null;
  const connection = activeConnection();
  if (!path || !connection?.connected) return;
  if (docIsDirty(doc)) {
    const answer = await openModal({
      title: t("Download saved remote file?"),
      message: t("Unsaved editor changes are not included. Save the file first to download them."),
      confirmText: t("Download saved version"),
    });
    if (!answer) return;
  }
  const target = await createDownloadSink(basename(path));
  if (target.kind === "cancelled") {
    setStatus(t("Download cancelled"));
    return;
  }
  setStatus(t("Downloading {path}...", { path }));
  let transfer = null;
  let committed = false;
  let remoteFinished = false;
  try {
    const workspaceId = connection.workspaceId || connection.id;
    const metadata = await callTool("remote_stat", { workspaceId, path });
    const totalBytes = Number(metadata?.size || 0);
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 0 || totalBytes > MAX_TRANSFER_BYTES) {
      throw new Error(t("Download failed"));
    }
    if (target.kind === "memory" && totalBytes > MAX_IN_MEMORY_DOWNLOAD_BYTES) {
      throw Object.assign(
        new Error(t("This host cannot stream this large download; use the remote transfer tools.")),
        { code: "DOWNLOAD_STREAM_UNAVAILABLE" },
      );
    }
    const started = await callTool("remote_transfer_download_start", {
      workspaceId,
      path,
      maxBytes: Math.max(1, totalBytes),
    });
    transfer = await beginTransfer(workspaceId, "download", started.transferId, path, started.totalBytes);
    while (transfer.done < transfer.size) {
      if (transfer.cancelled) throw Object.assign(new Error(t("Transfer cancelled")), { code: "CANCELLED" });
      const chunk = await callTool("remote_transfer_download_read", {
        workspaceId,
        transferId: transfer.transferId,
        length: 1024 * 1024,
      });
      if (chunk.data) {
        const bytes = Uint8Array.from(atob(chunk.data), (char) => char.charCodeAt(0));
        await target.write(bytes);
        transfer.done += bytes.length;
      } else if (!chunk.eof) {
        throw new Error(t("Download failed"));
      }
      setStatus(t("Downloading {path}... {percent}%", {
        path,
        percent: transfer.size ? Math.round((transfer.done / transfer.size) * 100) : 100,
      }));
      if (chunk.eof) break;
    }
    if (transfer.cancelled) throw Object.assign(new Error(t("Transfer cancelled")), { code: "CANCELLED" });
    await callTool("remote_transfer_download_finish", { workspaceId, transferId: transfer.transferId });
    remoteFinished = true;
    await target.commit();
    committed = true;
    setStatus(t("Downloaded {path}", { path }));
  } catch (error) {
    if (transfer?.transferId && !remoteFinished) {
      await callTool("remote_transfer_cancel", {
        workspaceId: transfer.workspaceId,
        transferId: transfer.transferId,
      }).catch(() => {});
    }
    if (error.code !== "CANCELLED") {
      toast(textError(error), true);
      setStatus(t("Download failed"));
    }
  } finally {
    if (!committed) await target.abort().catch(() => {});
    finishTransfer(transfer);
  }
}

async function refreshOpenDocumentAfterUpload(path, file, uploaded) {
  const doc = state.docs.get(path);
  if (!doc) return false;
  const revision = uploaded?.result?.sha256 || uploaded?.revision || uploaded?.sha256 || null;
  const size = uploaded?.result?.size ?? file.size;
  if (docIsDirty(doc) || doc.saving || doc.readOnlyBinary || !revision || file.size > MAX_OPEN_FILE_BYTES) {
    doc.remoteChange = { deleted: false, revision, size, mtimeMs: null, binary: true };
    return true;
  }
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
  } catch {
    doc.remoteChange = { deleted: false, revision, size, mtimeMs: null, binary: true };
    return true;
  }
  if (text.includes("\0")) {
    doc.remoteChange = { deleted: false, revision, size, mtimeMs: null, binary: true };
    return true;
  }
  const bom = text.startsWith("\uFEFF");
  const withoutBom = bom ? text.slice(1) : text;
  const crlf = (withoutBom.match(/\r\n/gu) || []).length;
  const cr = (withoutBom.match(/\r(?!\n)/gu) || []).length;
  const lf = (withoutBom.match(/(?<!\r)\n/gu) || []).length;
  const eol = crlf > 0 && lf === 0 && cr === 0 ? "crlf" : cr > 0 && lf === 0 && crlf === 0 ? "cr" : "lf";
  const normalized = withoutBom.replace(/\r\n|\r/gu, "\n");
  if (docIsDirty(doc) || doc.saving) {
    doc.remoteChange = { deleted: false, revision, size };
    return true;
  }
  const wasDirty = docIsDirty(doc);
  doc.original = normalized;
  doc.revision = revision;
  doc.size = size;
  doc.mtimeMs = null;
  doc.remoteChange = null;
  doc.saveConflict = null;
  doc.acknowledgedRevision = null;
  doc.acknowledgedDeleted = false;
  if (!wasDirty) {
    doc.content = normalized;
    doc.format = { bom, eol, trailingNewline: /(?:\r\n|\r|\n)$/u.test(withoutBom) };
    doc.formatDirty = false;
    doc.history = { undo: [], redo: [], lastValue: normalized, bytes: 0 };
  }
  doc.dirty = doc.content !== doc.original;
  ensureEditorState(doc, { textFormat: { ...(doc.format || {}), eol } });
  return true;
}

async function uploadFiles(fileList, parent = selectedDirectory()) {
  const connection = activeConnection();
  if (!connection?.connected || !fileList?.length) return;
  const workspaceId = connection.workspaceId || connection.id;
  const current = captureView();
  let uploadedCount = 0;
  let docsTouched = false;
  for (const file of [...fileList]) {
    if (!current()) break;
    let transfer = null;
    try {
      setStatus(t("Uploading {name}...", { name: file.name }));
      const targetPath = joinPath(parent, file.name);
      let started;
      try {
        started = await callTool("remote_transfer_upload_start", {
          workspaceId,
          path: targetPath,
          expectedRevision: null,
          size: file.size,
          maxBytes: Math.max(1, file.size),
        });
      } catch (error) {
        if (!current() || error.code !== "REVISION_CONFLICT") throw error;
        const answer = await openModal({
          title: t("Replace remote file?"),
          message: t("{path} already exists. Replace its contents with the uploaded file?", { path: targetPath }),
          confirmText: t("Replace file"),
          danger: true,
        });
        if (!answer) continue;
        started = await callTool("remote_transfer_upload_start", {
          workspaceId,
          path: targetPath,
          expectedRevision: error.details?.currentRevision ?? null,
          size: file.size,
          maxBytes: Math.max(1, file.size),
        });
      }
      transfer = await beginTransfer(workspaceId, "upload", started.transferId, targetPath, file.size);
      let offset = 0;
      while (offset < file.size) {
        if (transfer.cancelled) {
          throw Object.assign(new Error(t("Transfer cancelled")), { code: "CANCELLED" });
        }
        const part = new Uint8Array(await file.slice(offset, offset + 1024 * 1024).arrayBuffer());
        await callTool("remote_transfer_upload_chunk", {
          workspaceId,
          transferId: transfer.transferId,
          data: bytesToBase64(part),
        });
        offset += part.length;
        transfer.done = offset;
        setStatus(t("Uploading {name}... {percent}%", {
          name: file.name,
          percent: file.size ? Math.round((offset / file.size) * 100) : 100,
        }));
      }
      if (transfer.cancelled) {
        throw Object.assign(new Error(t("Transfer cancelled")), { code: "CANCELLED" });
      }
      const uploadResult = await callTool("remote_transfer_upload_finish", {
        workspaceId,
        transferId: transfer.transferId,
      });
      uploadedCount += 1;
      if (!current()) break;
      if (state.docs.has(targetPath)) docsTouched = await refreshOpenDocumentAfterUpload(targetPath, file, uploadResult) || docsTouched;
    } catch (error) {
      if (error.code !== "CANCELLED") toast(`${file.name}: ${textError(error)}`, true);
    } finally {
      finishTransfer(transfer);
    }
  }
  if (uploadedCount && current()) {
    await refreshTree();
    if (docsTouched) {
      renderTabs();
      renderEditorControls();
      renderConflictBar();
    }
    restartAutoRefreshSoon(200);
    refreshGitAfterMutation();
    setStatus(t(uploadedCount === 1 ? "Uploaded {count} file" : "Uploaded {count} files", { count: uploadedCount }));
  }
  $("uploadInput").value = "";
}
