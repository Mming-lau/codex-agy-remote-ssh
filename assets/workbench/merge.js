// Half-open base-line intervals. Trim matching edges before building the LCS.
// For very large changes, a single conservative replacement cannot invent matches.
function editHunks(base, next) {
  let start = 0, end = base.length, stop = next.length;
  while (start < end && start < stop && base[start] === next[start]) start++;
  while (start < end && start < stop && base[end - 1] === next[stop - 1]) { end--; stop--; }
  if (start === end && start === stop) return [];
  const width = stop - start + 1;
  if (start === end || start === stop || width * (end - start + 1) > 1500000) {
    return [{ start, end, lines: next.slice(start, stop) }];
  }
  const table = new Uint32Array(width * (end - start + 1));
  const at = (i, j) => (i - start) * width + j - start;
  for (let i = end - 1; i >= start; i--) {
    for (let j = stop - 1; j >= start; j--) {
      table[at(i, j)] = base[i] === next[j] ? 1 + table[at(i + 1, j + 1)]
        : Math.max(table[at(i + 1, j)], table[at(i, j + 1)]);
    }
  }
  const hunks = [];
  let change;
  for (let i = start, j = start; i < end || j < stop;) {
    if (i < end && j < stop && base[i] === next[j]) {
      i++; j++; change = null;
      continue;
    }
    if (!change) {
      change = { start: i, end: i, lines: [] };
      hunks.push(change);
    }
    if (j === stop || (i < end && table[at(i + 1, j)] >= table[at(i, j + 1)])) change.end = ++i;
    else change.lines.push(next[j++]);
  }
  return hunks;
}

function mergeText(base, local, remote) {
  if (local === base || local === remote) return remote;
  if (remote === base) return local;
  if ([base, local, remote].some(text => text.split("\n", 100001).length > 100000)) return null;
  const lines = base.split("\n");
  const edits = [...editHunks(lines, local.split("\n")), ...editHunks(lines, remote.split("\n"))]
    .sort((a, b) => a.start - b.start || a.end - b.end);
  let pos = 0, previous;
  const merged = [];
  for (const edit of edits) {
    if (previous && previous.start === edit.start && previous.end === edit.end &&
        previous.lines.length === edit.lines.length && previous.lines.every((line, i) => line === edit.lines[i])) continue;
    if (edit.start < pos || previous?.start === edit.start) return null;
    for (; pos < edit.start; pos++) merged.push(lines[pos]);
    for (const line of edit.lines) merged.push(line);
    pos = edit.end;
    previous = edit;
  }
  return merged.concat(lines.slice(pos)).join("\n");
}

function editorText(value) {
  return value.replace(/^\uFEFF/u, "").replace(/\r\n|\r/gu, "\n");
}

// A successful merge only rebases the local buffer. Save still uses expectedRevision.
async function mergeRemote(doc, prefetched, manual = false) {
  if (doc.merging || doc.saving || doc.readOnlyBinary || !doc.revision ||
      doc.remoteChange?.deleted || doc.remoteChange?.binary) return;
  const current = captureView();
  const { content, revision, remoteChange, saveConflict } = doc;
  const snapshot = serializedEditorContent(doc);
  doc.merging = true;
  try {
    const read = prefetched || await callTool("remote_read_file", {
      workspaceId: state.activeId, path: doc.path, encoding: doc.encoding || "utf8", maxBytes: MAX_OPEN_FILE_BYTES,
    });
    if (!current() || state.docs.get(doc.path) !== doc || doc.saving || doc.revision !== revision ||
        doc.remoteChange !== remoteChange || doc.saveConflict !== saveConflict ||
        serializedEditorContent(doc) !== snapshot || !read.revision) return;
    const remote = editorText(read.content);
    const merged = doc.format?.mixedEol || read.textFormat?.mixedEol || doc.formatDirty
      ? null
      : mergeText(doc.original, content, remote);
    if (merged === null) {
      if (manual) toast(t("Cannot merge safely. Compare the changes."), true);
      return;
    }
    const active = doc === activeDoc();
    recordEditorHistory(doc, content, active ? { start: $("editor").selectionStart, end: $("editor").selectionEnd } : null, merged);
    Object.assign(doc, { content: merged, original: remote, dirty: merged !== remote,
      revision: read.revision, size: read.size, mtimeMs: read.mtimeMs, remoteChange: null,
      saveConflict: null, acknowledgedRevision: null, acknowledgedDeleted: false });
    ensureEditorState(doc, { textFormat: read.textFormat });
    if (doc.dirty) doc.size = new TextEncoder().encode(serializedEditorContent(doc)).length;
    renderTabs();
    if (active && editorVisible()) renderEditor();
    renderConflictBar();
    restartAutoRefreshSoon(250);
    const message = t(doc.dirty ? "Merged {path}. Review and save." : "Already up to date: {path}", { path: doc.path });
    setStatus(message);
    toast(message);
  } catch (error) {
    if (current() && manual) toast(textError(error), true);
  } finally {
    doc.merging = false;
  }
}
