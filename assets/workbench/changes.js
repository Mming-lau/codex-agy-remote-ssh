const AUTO_REFRESH_INTERVAL_MS = 2500;
const AUTO_REFRESH_MAX_IDLE_DELAY_MS = 30000;
const MAX_OPEN_FILE_BYTES = 5 * 1024 * 1024;

function hasUnresolvedConflicts() {
  for (const doc of state.docs.values()) {
    if (doc.remoteChange || doc.saveConflict) return true;
  }
  return false;
}

function cancelAutoRefreshTimer() {
  if (state.autoRefreshTimer) {
    clearTimeout(state.autoRefreshTimer);
    state.autoRefreshTimer = null;
  }
  state.autoRefreshGeneration += 1;
}

function scheduleAutoRefresh(delay = AUTO_REFRESH_INTERVAL_MS) {
  if (document.visibilityState === "hidden" || state.autoRefreshTimer) return;
  const generation = state.autoRefreshGeneration;
  state.autoRefreshTimer = setTimeout(() => {
    state.autoRefreshTimer = null;
    void autoRefreshTick(generation);
  }, Math.max(0, delay));
}

function restartAutoRefreshSoon(delay = 120) {
  state.autoRefreshIdleCycles = 0;
  if (state.autoRefreshTimer) clearTimeout(state.autoRefreshTimer);
  state.autoRefreshTimer = null;
  state.autoRefreshGeneration += 1;
  if (document.visibilityState !== "hidden") scheduleAutoRefresh(delay);
}

function wakeAutoRefreshSoon(delay = 120) {
  if (document.visibilityState === "hidden") return;
  if (state.autoRefreshIdleCycles < 2) return;
  const current = activeConnection();
  if (!current?.connected || connectionState(current) !== "connected" || hasUnresolvedConflicts()) return;
  const now = Date.now();
  if (now - state.autoRefreshLastWakeAt < 1500) return;
  state.autoRefreshLastWakeAt = now;
  restartAutoRefreshSoon(delay);
}

const refreshOffsets = new WeakMap();
function refreshSlice(owner, list, limit, priority) {
  const unique = [...new Set(list)];
  if (unique.length <= limit) return unique;
  const result = new Set(priority.filter(item => unique.includes(item)).slice(0, limit - 1));
  let i = refreshOffsets.get(owner) || 0;
  while (result.size < limit) result.add(unique[i++ % unique.length]);
  refreshOffsets.set(owner, i % unique.length);
  return [...result];
}

async function autoRefreshTick(generation) {
  if (generation !== state.autoRefreshGeneration) return;
  if (state.autoRefreshInFlight) {
    scheduleAutoRefresh(250);
    return;
  }
  if (document.visibilityState === "hidden") return;
  const current = activeConnection();
  if (!current?.connected || connectionState(current) !== "connected") return;
  if (hasUnresolvedConflicts()) return;
  const connectionId = current.id;
  const directories = ["."];
  for (const [path, node] of state.nodes) {
    if (path !== "." && (node.loaded || node.expanded)) directories.push(path);
  }
  const uniqueDirectories = refreshSlice(state.nodes, directories, 64, [".", selectedDirectory()]);
  const tracked = [...state.docs.values()].filter(doc => !doc.range && !doc.saving);
  const files = refreshSlice(state.docs, tracked.map(doc => doc.path), 128,
    [state.activePath, ...tracked.filter(docIsDirty).map(doc => doc.path)]);
  state.autoRefreshInFlight = true;
  let observedChange = false;
  try {
    const result = await callTool("remote_check_changes", {
      workspaceId: connectionId,
      directories: uniqueDirectories,
      directoryLimit: 200,
      metadataOnly: uniqueDirectories.filter(path => state.nodes.get(path)?.streamed || !state.nodes.get(path)?.loaded),
      files,
    });
    if (state.activeId !== connectionId || generation !== state.autoRefreshGeneration) return;
    if (!result || (!Array.isArray(result.directories) && !Array.isArray(result.files))) return;
    observedChange = result.changed === true;
    const wasIncomplete = state.refreshIncomplete;
    state.refreshIncomplete = result.complete === false || directories.length > 64 || tracked.length > 128;
    state.refreshNotice = state.refreshIncomplete
      ? (Array.isArray(result.notices) ? result.notices.join("; ") : "")
      : null;
    if (state.refreshIncomplete && !wasIncomplete) {
      toast(t("Remote change check was incomplete; some changes may not be visible yet."), true);
    }
    if (wasIncomplete !== state.refreshIncomplete && !state.searchActive && !state.service.visible && !state.git.visible) {
      const scrollTop = $("tree").scrollTop;
      renderTree();
      $("tree").scrollTop = scrollTop;
    }
    await applyRemoteChanges(connectionId, result);
  } catch (error) {
    // Connection failures are surfaced by connection status polling.
  } finally {
    state.autoRefreshInFlight = false;
    const latest = activeConnection();
    if (
      generation === state.autoRefreshGeneration &&
      document.visibilityState !== "hidden" &&
      latest?.connected &&
      connectionState(latest) === "connected" &&
      !hasUnresolvedConflicts()
    ) {
      state.autoRefreshIdleCycles = observedChange
        ? 0
        : Math.min(5, (state.autoRefreshIdleCycles || 0) + 1);
      const delay = observedChange
        ? AUTO_REFRESH_INTERVAL_MS
        : Math.min(
            AUTO_REFRESH_MAX_IDLE_DELAY_MS,
            AUTO_REFRESH_INTERVAL_MS * (2 ** Math.min(state.autoRefreshIdleCycles, 4)),
          );
      scheduleAutoRefresh(delay);
    }
  }
}

async function applyRemoteChanges(connectionId, result) {
  const treeScrollTop = $("tree").scrollTop;
  const dirResults = Array.isArray(result.directories) ? result.directories : [];
  let treeChanged = false;
  for (const item of dirResults) {
    if (!item || typeof item.path !== "string") continue;
    const path = item.path || ".";
    if (item.exists === false) {
      if (path !== ".") state.nodes.delete(path);
      treeChanged = true;
      continue;
    }
    if (item.metadataOnly) {
      const node = nodeFor(path);
      if (!node.loaded || item.reload || item.mtimeMs !== node.directoryMtimeMs) {
        await loadDirectory(path, { force: true });
        treeChanged = true;
        if (state.activeId !== connectionId) return;
      }
      continue;
    }
    if (Array.isArray(item.entries)) {
      const node = nodeFor(path);
      const nextSignature = directoryEntriesSignature(item.entries);
      if (node.loaded && node.entriesSignature === nextSignature) continue;
      node.cursor = null;
      node.streamed = false;
      node.entryCount = item.entries.length;
      node.entries = item.entries;
      node.entriesSignature = nextSignature;
      node.loaded = true;
      node.loading = false;
      node.error = null;
      treeChanged = true;
    }
  }
  if (treeChanged) {
    pruneNodes();
    if (!state.searchActive) renderTree();
    $("tree").scrollTop = treeScrollTop;
  }
  const fileResults = Array.isArray(result.files) ? result.files : [];
  let docsChanged = false;
  for (const item of fileResults) {
    if (!item || typeof item.path !== "string") continue;
    const doc = state.docs.get(item.path);
    if (!doc || doc.saving || doc.range) continue;
    if (state.activeId !== connectionId) return;
    if (item.exists === false || item.type !== "file") {
      if (doc.acknowledgedDeleted || doc.remoteChange?.deleted) continue;
      doc.remoteChange = { deleted: true, revision: null, size: null, mtimeMs: null };
      docsChanged = true;
      continue;
    }
    const observedRevision = doc.revision;
    let remoteRevision = item.revision || null;
    let prefetched = null;
    if (!remoteRevision) {
      if (doc.mtimeMs != null && item.mtimeMs === doc.mtimeMs && item.size === doc.size && !item.metadataChanged) continue;
      try {
        prefetched = await callTool("remote_read_file", {
          workspaceId: connectionId,
          path: doc.path,
          encoding: doc.image ? "base64" : (doc.encoding || "utf8"),
          maxBytes: doc.image ? 8 * 1024 * 1024 : MAX_OPEN_FILE_BYTES,
        });
      } catch (error) {
        if (error.code === "NOT_FOUND" && !doc.acknowledgedDeleted && !doc.remoteChange?.deleted) {
          doc.remoteChange = { deleted: true };
          docsChanged = true;
        }
        continue;
      }
      if (state.activeId !== connectionId || state.docs.get(item.path) !== doc ||
          doc.saving || doc.revision !== observedRevision) continue;
      remoteRevision = prefetched.revision;
    }
    if (remoteRevision === doc.revision) {
      if (doc.mtimeMs == null && Number.isFinite(item.mtimeMs)) doc.mtimeMs = item.mtimeMs;
      continue;
    }
    if (!docIsDirty(doc)) {
      let read = prefetched;
      if (!read) {
        try {
          read = await callTool("remote_read_file", {
            workspaceId: connectionId,
            path: doc.path,
            encoding: doc.image ? "base64" : (doc.encoding || "utf8"),
            maxBytes: doc.image ? 8 * 1024 * 1024 : MAX_OPEN_FILE_BYTES,
          });
        } catch (error) {
          if (error.code === "NOT_FOUND" && !doc.acknowledgedDeleted && !doc.remoteChange?.deleted) {
            doc.remoteChange = { deleted: true };
            docsChanged = true;
          }
          continue;
        }
      }
      if (state.activeId !== connectionId || state.docs.get(item.path) !== doc) continue;
      if (doc.saving || doc.revision !== observedRevision) continue;
      if (docIsDirty(doc)) {
        const nextRevision = read.revision || remoteRevision;
        if (doc.acknowledgedRevision !== nextRevision) {
          doc.remoteChange = {
            deleted: false,
            revision: nextRevision,
            size: read.size ?? item.size,
            mtimeMs: read.mtimeMs ?? item.mtimeMs,
          };
          docsChanged = true;
          await mergeRemote(doc, read);
          if (state.activeId !== connectionId) return;
        }
        continue;
      }
      if (read.revision === doc.revision) {
        doc.mtimeMs = read.mtimeMs ?? item.mtimeMs ?? doc.mtimeMs;
        continue;
      }
      if (doc.image) {
        doc.image.data = read.content;
        doc.content = "";
        doc.original = "";
      } else {
        doc.content = read.content;
        doc.original = read.content;
      }
      doc.revision = read.revision;
      doc.size = read.size;
      doc.mtimeMs = read.mtimeMs ?? item.mtimeMs ?? null;
      doc.dirty = false;
      doc.formatDirty = false;
      if (!doc.image) ensureEditorState(doc, read);
      doc.remoteChange = null;
      doc.saveConflict = null;
      doc.acknowledgedRevision = null;
      doc.acknowledgedDeleted = false;
      docsChanged = true;
    } else if (doc.acknowledgedRevision !== remoteRevision) {
      doc.remoteChange = {
        deleted: false,
        revision: remoteRevision,
        size: item.size,
        mtimeMs: item.mtimeMs,
      };
      docsChanged = true;
      await mergeRemote(doc, prefetched);
      if (state.activeId !== connectionId) return;
    }
  }
  if (docsChanged) {
    renderTabs();
    if (editorVisible()) renderEditor();
    renderConflictBar();
  }
  if (docsChanged && hasUnresolvedConflicts()) cancelAutoRefreshTimer();
}
