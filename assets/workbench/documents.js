// A late response may populate a background tab, but cannot steal focus.
let openSequence = 0;
const inFlightOpens = new WeakMap();

function readFileOnce(docs, key, loader) {
  let pending = inFlightOpens.get(docs);
  if (!pending) {
    pending = new Map();
    inFlightOpens.set(docs, pending);
  }
  if (!pending.has(key)) {
    const promise = Promise.resolve().then(loader).finally(() => {
      if (pending.get(key) === promise) pending.delete(key);
    });
    pending.set(key, promise);
  }
  return pending.get(key);
}

async function openFile(path, remember = true, encoding = "utf8") {
  const sequence = ++openSequence;
  const current = captureView();
  const connection = activeConnection();
  const targetEncoding = encoding || "utf8";
  if (!state.docs.has(path)) {
    if (!connection?.connected || connectionState(connection) !== "connected") {
      toast(t("Reconnect before opening remote files."), true);
      return;
    }
    setStatus(t("Reading {path}...", { path }));
    try {
      const imageMime = imagePreviewMime(path);
      if (imageMime) {
        const image = await readFileOnce(state.docs, `${path}\0base64`, () => callTool("remote_read_file", {
          workspaceId: connection.workspaceId || connection.id,
          path,
          encoding: "base64",
          maxBytes: 8 * 1024 * 1024,
        }));
        if (!current()) return;
        if (!state.docs.has(path)) {
          state.docs.set(path, {
            path,
            content: "",
            original: "",
            revision: image.revision,
            size: image.size,
            mtimeMs: image.mtimeMs ?? null,
            dirty: false,
            view: "preview",
            remoteChange: null,
            saveConflict: null,
            acknowledgedRevision: null,
            acknowledgedDeleted: false,
            format: null,
            formatDirty: false,
            indentMode: null,
            indentLabel: "",
            readOnlyBinary: true,
            image: { mime: imageMime, data: image.content },
            history: { undo: [], redo: [], lastValue: "", bytes: 0 },
          });
        }
        setStatus(t("Opened {path}", { path }));
      } else {
        const result = await readFileOnce(state.docs, `${path}\0${targetEncoding}`, () => callTool("remote_read_file", {
          workspaceId: connection.workspaceId || connection.id,
          path,
          encoding: targetEncoding,
          maxBytes: 5 * 1024 * 1024,
        }));
        if (!current()) return;
        if (!state.docs.has(path)) {
          state.docs.set(path, {
            path,
            encoding: result.encoding || targetEncoding,
            content: result.content,
            original: result.content,
            revision: result.revision,
            size: result.size,
            mtimeMs: result.mtimeMs ?? null,
            dirty: false,
            view: "preview",
            remoteChange: null,
            saveConflict: null,
            acknowledgedRevision: null,
            acknowledgedDeleted: false,
            format: result.textFormat
              ? {
                  bom: result.textFormat.bom === true,
                  eol: result.textFormat.eol || "lf",
                  trailingNewline: result.textFormat.trailingNewline === true,
                }
              : null,
            formatDirty: false,
            indentMode: null,
            indentLabel: "",
            history: { undo: [], redo: [], lastValue: result.content, bytes: 0 },
          });
          ensureEditorState(state.docs.get(path), result);
        }
        setStatus(t("Opened {path}", { path }));
      }
    } catch (error) {
      if (!current()) return;
      if (sequence !== openSequence) return;
      if (error.code === "FILE_TOO_LARGE" && !imagePreviewMime(path)) return openLog(path);
      toast(textError(error), true);
      setStatus(t("Open failed"));
      return;
    }
  }
  if (!current()) return;
  if (sequence !== openSequence) { registerTab("file", path); renderTabs(); return; }
  if (remember && state.activePath !== path) rememberLocation();
  registerTab("file", path);
  state.activePath = path;
  noteRecent(path);
  state.selectedPath = path;
  if (!state.terminalDocked) state.terminalVisible = false;
  setStatus(t("Opened {path}", { path }));
  renderTabs();
  renderEditor();
  renderTerminalUi();
  renderConnectionControls();
  return activeDoc();
}

function saveActive() {
  return saveDocument(activeDoc());
}

async function saveDocument(doc, overwrite = null) {
  const connection = activeConnection();
  if (!doc || !connection?.connected || doc.readOnlyBinary || (!docIsDirty(doc) && !doc.saving)) return;
  if (doc.saving) {
    doc.saveAgain = true;
    return doc.saving;
  }
  const { docs } = state;
  const current = captureView();
  const workspaceId = connection.workspaceId || connection.id;
  doc.saving = (async () => {
    do {
      doc.saveAgain = false;
      const { path, content, revision } = doc;
      const format = { ...doc.format };
      const expectedRevision = overwrite ? overwrite.currentRevision ?? null : revision;
      overwrite = null;
      if (current()) setStatus(t("Saving {path}...", { path }));
      try {
        const result = await callTool("remote_write_file", {
          workspaceId, path, content: serializedEditorContent({ content, format }),
          encoding: doc.encoding || "utf8", expectedRevision,
        });
        if (docs.get(path) !== doc || doc.revision !== revision) return;
        doc.revision = result.revision;
        doc.size = result.size;
        doc.mtimeMs = result.mtimeMs ?? null;
        doc.original = content;
        doc.dirty = doc.content !== content;
        doc.formatDirty = doc.format?.bom !== format.bom || doc.format?.eol !== format.eol;
        doc.remoteChange = doc.saveConflict = doc.acknowledgedRevision = null;
        doc.acknowledgedDeleted = false;
        if (current()) {
          restartAutoRefreshSoon(200);
          refreshGitAfterMutation();
          setStatus(t(docIsDirty(doc) ? "New edits pending in {path}" : "Saved {path}", { path }));
        }
      } catch (error) {
        if (error.code === "REVISION_CONFLICT" && docs.get(path) === doc) {
          doc.saveConflict = { expectedRevision, currentRevision: error.details?.currentRevision ?? null, at: Date.now() };
          if (current()) cancelAutoRefreshTimer();
        }
        if (current() && (!doc.saveConflict || !doc.saveConflict.currentRevision)) {
          toast(doc.saveConflict ? t("Save conflict") : textError(error), true);
          setStatus(t(doc.saveConflict ? "Save conflict" : "Save failed"));
        }
        return;
      }
    } while (doc.saveAgain && docIsDirty(doc) && current() && !doc.saveConflict);
  })();
  try {
    await doc.saving;
  } finally {
    doc.saving = null;
    const conflictBeforeMerge = doc.saveConflict;
    if (current() && docs.get(doc.path) === doc && conflictBeforeMerge?.currentRevision) {
      await mergeRemote(doc);
      if (current() && docs.get(doc.path) === doc && doc.saveConflict === conflictBeforeMerge) {
        toast(t("Save conflict"), true);
        setStatus(t("Save conflict"));
      }
    }
    if (current()) {
      renderTabs();
      renderEditorControls();
      renderConflictBar();
    }
  }
}

async function saveAll() {
  const current = captureView();
  for (const doc of [...state.docs.values()]) {
    if (!current()) break;
    if (!doc.saveConflict && !doc.remoteChange) await saveDocument(doc);
  }
}
