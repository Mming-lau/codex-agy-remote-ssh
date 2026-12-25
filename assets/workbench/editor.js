async function saveAs(doc) {
  const current = captureView();
  const answer = await openModal({
    title: t("Save as…"),
    fields: [{ name: "path", label: t("New relative path"), value: doc.path }],
  });
  const path = answer?.values.path.trim();
  if (!path || !current() || state.docs.get(doc.path) !== doc) return;
  try {
    const encoding = doc.encoding || "utf8";
    const result = await callTool("remote_write_file", {
      workspaceId: state.activeId, path, content: serializedEditorContent(doc),
      expectedRevision: null, encoding,
    });
    if (!current()) return;
    await refreshTree();
    if (current()) await openFile(result.path || path, true, encoding);
  } catch (error) { if (current()) toast(textError(error), true); }
}

async function revealFile(path) {
  const current = captureView();
  clearSearch();
  if (state.git.visible) setGitPanelVisible(false);
  if (state.service.visible) setServicePanelVisible(false);
  await revealDirectory(dirname(path));
  if (!current()) return;
  let parent = ".";
  for (const segment of path.split("/")) {
    const child = joinPath(parent, segment);
    const index = nodeFor(parent).entries?.findIndex(entry => entry.path === child) ?? -1;
    if (index >= 200) state.treeDirectoryLimits.set(parent, Math.max(index + 1, state.treeDirectoryLimits.get(parent) || 0));
    parent = child;
  }
  selectPath(path);
  renderTree();
  [...$("tree").children].find(row => row.dataset.path === path)?.scrollIntoView({ block: "nearest" });
}

function tabMenu(event, doc) {
  event.preventDefault();
  const items = [
    fileReference(doc.path),
    { label: t("Reveal in tree"), icon: "folder", run: () => void revealFile(doc.path) },
    { label: t("Copy relative path"), icon: "file", run: () => void copyPathText(doc.path) },
    { label: t("Copy location"), icon: "file", run: () => {
      const selection = activeDoc() === doc ? editorLocation()?.selection : null;
      const suffix = selection ? ":" + selection.startLine + (selection.startLine === selection.endLine ? "" : "-" + selection.endLine) : "";
      void copyPathText(doc.path + suffix);
    } },
    { separator: true },
    { label: shareLocation ? t("Stop sharing editor location") : t("Share editor location with {host}", { host: hostBrand() }), icon: "file", disabled: !supportsModelContext(), run: () => {
      shareLocation = !shareLocation;
      clearTimeout(locationTimer);
      void publishWorkspaceContext();
    } },
    { label: t("Save all"), icon: "save", run: () => void saveAll() },
    { label: t("Close saved tabs"), icon: "close", run: async () => {
      const current = captureView();
      for (const item of [...state.docs.values()]) {
        if (!current()) return;
        if (!docIsDirty(item) && !item.saving) await closeDocument(item.path);
      }
    } },
    { label: t("Close other tabs"), icon: "close", run: async () => {
      const current = captureView();
      for (const item of [...state.docs.values()]) {
        if (!current()) return;
        if (item !== doc) await closeDocument(item.path);
      }
    } },
    { label: t("Reopen closed tab"), icon: "file", run: reopenLast },
  ];
  if (!doc.readOnlyBinary) items.splice(4, 0, { label: t("Save as…"), icon: "save", run: () => void saveAs(doc) });
  openActionMenu($("contextMenu"), items, event.clientX, event.clientY);
}

const navigation = new WeakMap();
function currentLocation() {
  const doc = activeDoc();
  if (!doc) return null;
  const editor = $("editor");
  return { path: doc.path, view: doc.view, start: editor.selectionStart, end: editor.selectionEnd,
    scroll: doc.view === "source" ? editor.scrollTop : $("preview").scrollTop };
}

function rememberLocation() {
  const location = currentLocation();
  if (!location) return;
  const history = navigation.get(state.docs) || { back: [], forward: [] };
  history.forward = [];
  history.back.push(location);
  if (history.back.length > 50) history.back.shift();
  navigation.set(state.docs, history);
}

async function navigateLocation(forward) {
  const history = navigation.get(state.docs);
  if (!history) return;
  const from = forward ? history.forward : history.back;
  const to = forward ? history.back : history.forward;
  while (from.length) {
    const { path, view, start, end, scroll } = from.pop();
    const doc = state.docs.get(path);
    if (!doc || doc.readOnlyBinary) continue;
    const previous = currentLocation();
    if (previous) to.push(previous);
    doc.view = view;
    await openFile(doc.path, false);
    if (doc !== activeDoc()) return;
    if (view === "source") {
      $("editor").focus();
      $("editor").setSelectionRange(start, end);
      $("editor").scrollTop = scroll;
    } else $("preview").scrollTop = scroll;
    return;
  }
}

function terminalTabMenu(event, term) {
  event.preventDefault();
  const items = [
    { label: t("New terminal"), icon: "plus", run: () => void createTerminalFlow(term.cwd || ".") },
    { label: t("Clear screen"), icon: "clear", run: () => {
      if (state.activeTerminalId !== term.id || !state.terminalVisible) selectTerminal(term.id);
      clearActiveTerminal();
    } },
    { separator: true },
    { label: t("Close terminal"), icon: "close", run: () => void closeTerminal(term.id) },
    { label: t("Close other tabs"), icon: "close", run: async () => {
      const current = captureView();
      for (const item of [...state.docs.values()]) {
        if (!current()) return;
        await closeDocument(item.path);
      }
      for (const otherId of [...state.terminalOrder]) {
        if (!current()) return;
        if (otherId !== term.id) await closeTerminal(otherId);
      }
    } },
  ];
  openActionMenu($("contextMenu"), items, event.clientX, event.clientY);
}

function renderTabs() {
  saveSessionSoon();
  const holder = $("tabs");
  holder.replaceChildren();
  const entries = syncTabOrder();
  for (const entry of entries) {
    if (entry.kind === "terminal") {
      const term = state.terminals.get(entry.id);
      if (!term) continue;
      const isActive = state.terminalVisible && term.id === state.activeTerminalId;
      const effective = terminalEffectiveState(term);
      const connection = terminalConnection(term);
      const cwdSuffix = term.cwd && term.cwd !== "." ? ` · ${term.cwd}` : "";
      const description = `${terminalLabel(term)}${cwdSuffix} · ${connection?.name || term.connectionId} · ${terminalStateLabel(effective)}`;
      const tab = document.createElement("div");
      tab.className = `tab tab-terminal${isActive ? " active" : ""}`;
      tab.dataset.terminalId = term.id;
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-selected", isActive ? "true" : "false");
      tab.addEventListener("contextmenu", (event) => terminalTabMenu(event, term));
      tab.appendChild(iconSvg("terminal"));
      const dot = document.createElement("span");
      dot.className = `term-dot ${effective}`;
      tab.appendChild(dot);
      const title = document.createElement("button");
      title.type = "button";
      title.className = "tab-title";
      title.style.border = "0";
      title.style.background = "transparent";
      title.textContent = terminalLabel(term);
      title.title = description;
      title.addEventListener("click", () => selectTerminal(term.id));
      tab.appendChild(title);
      const close = document.createElement("button");
      close.type = "button";
      close.className = "tab-close";
      close.appendChild(iconSvg("close"));
      close.setAttribute("data-tooltip", t("Close terminal"));
      close.setAttribute("aria-label", t("Close terminal"));
      close.addEventListener("click", (event) => {
        event.stopPropagation();
        void closeTerminal(term.id);
      });
      tab.appendChild(close);
      holder.appendChild(tab);
      continue;
    }
    const doc = state.docs.get(entry.id);
    if (!doc) continue;
    const isActive = editorVisible() && doc.path === state.activePath;
    const tab = document.createElement("div");
    tab.className = `tab${isActive ? " active" : ""}`;
    tab.dataset.path = doc.path;
    tab.addEventListener("contextmenu", event => tabMenu(event, doc));
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", isActive ? "true" : "false");
    const tabIconMeta = fileIconMeta(basename(doc.path));
    const tabIcon = document.createElement("span");
    tabIcon.className = `file-icon${tabIconMeta.tone ? ` ${tabIconMeta.tone}` : ""}`;
    tabIcon.appendChild(iconSvg(tabIconMeta.icon));
    tab.appendChild(tabIcon);
    const title = document.createElement("button");
    title.type = "button";
    title.className = "tab-title";
    title.style.border = "0";
    title.style.background = "transparent";
    title.textContent = basename(doc.path);
    title.title = doc.path;
    title.addEventListener("click", () => void openFile(doc.path));
    tab.appendChild(title);
    if (docIsDirty(doc)) {
      const dot = document.createElement("span");
      dot.className = "dirty-dot";
      dot.title = t("Unsaved changes");
      tab.appendChild(dot);
    }
    if (doc.saveConflict || doc.remoteChange) {
      const conflictDot = document.createElement("span");
      conflictDot.className = "dirty-dot conflict-dot";
      conflictDot.title = t("This tab has a remote conflict");
      tab.appendChild(conflictDot);
    }
    const close = document.createElement("button");
    close.type = "button";
    close.className = "tab-close";
    close.appendChild(iconSvg("close"));
    close.setAttribute("data-tooltip", t("Close file"));
    close.setAttribute("aria-label", t("Close file"));
    close.addEventListener("click", (event) => {
      event.stopPropagation();
      void closeDocument(doc.path);
    });
    tab.appendChild(close);
    holder.appendChild(tab);
  }
  holder.querySelector(".tab.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function updateTabDirtyIndicator(doc) {
  const tab = [...$("tabs").children].find((item) => item.dataset.path === doc.path);
  if (!tab) return;
  const existing = [...tab.children].find((item) =>
    item.classList.contains("dirty-dot") && !item.classList.contains("conflict-dot"));
  if (docIsDirty(doc)) {
    if (existing) return;
    const dot = document.createElement("span");
    dot.className = "dirty-dot";
    dot.title = t("Unsaved changes");
    const anchor = [...tab.children].find((item) =>
      item.classList.contains("conflict-dot") || item.classList.contains("tab-close"));
    tab.insertBefore(dot, anchor || null);
  } else {
    existing?.remove();
  }
}

const pendingEditorInputDocs = new Set();
let editorInputFrame = 0;

function flushEditorInputPresentation() {
  editorInputFrame = 0;
  for (const doc of pendingEditorInputDocs) {
    if (state.docs.get(doc.path) !== doc) continue;
    doc.size = new TextEncoder().encode(doc.content).length;
    updateTabDirtyIndicator(doc);
  }
  pendingEditorInputDocs.clear();
  const doc = activeDoc();
  if (doc && doc.view === "source") updateEditorLineNumbers();
  renderEditorControls();
}

function scheduleEditorInputPresentation(doc) {
  pendingEditorInputDocs.add(doc);
  updateTabDirtyIndicator(doc);
  if (editorInputFrame) return;
  editorInputFrame = requestAnimationFrame(flushEditorInputPresentation);
}

function renderEditor() {
  scheduleFollow();
  const doc = activeDoc();
  const editor = $("editor");
  const preview = $("preview");
  const code = $("editorCode");
  $("emptyState").classList.toggle("hidden", Boolean(doc));
  if (!doc) {
    code.classList.remove("active");
    $("editorTools").classList.add("hidden");
    preview.classList.add("hidden");
    preview.replaceChildren();
  } else if (doc.view === "source") {
    code.classList.add("active");
    $("editorTools").classList.remove("hidden");
    preview.classList.add("hidden");
    if (editor.value !== doc.content) editor.value = doc.content;
    editor.scrollTop = doc.editorScrollTop || editor.scrollTop;
    editor.scrollLeft = doc.editorScrollLeft || editor.scrollLeft;
    updateEditorLineNumbers();
    syncEditorGutter();
  } else {
    code.classList.remove("active");
    $("editorTools").classList.add("hidden");
    preview.classList.remove("hidden");
    if (doc.range) renderWindow(preview, doc);
    else {
      preview.innerHTML = renderPreview(doc.path, doc.content, doc);
      preview.scrollTop = 0;
    }
  }
  renderEditorControls();
  renderConflictBar();
}

function renderEditorBreadcrumb(path) {
  const host = $("editorPath");
  if (!path) {
    host.textContent = t("No file open");
    host.title = "";
    return;
  }
  host.title = path;
  const parts = String(path).split("/").filter(Boolean);
  if (parts.length <= 1) {
    const leaf = document.createElement("span");
    leaf.className = "crumb-leaf";
    leaf.textContent = path;
    host.replaceChildren(leaf);
    return;
  }
  const frag = document.createDocumentFragment();
  parts.forEach((part, index) => {
    if (index > 0) {
      const sep = document.createElement("span");
      sep.className = "crumb-sep";
      sep.textContent = "›";
      frag.appendChild(sep);
    }
    const span = document.createElement("span");
    span.className = index === parts.length - 1 ? "crumb-leaf" : "crumb-dir";
    span.textContent = part;
    frag.appendChild(span);
  });
  host.replaceChildren(frag);
}

function renderEditorControls() {
  queueEditorLocation();
  const doc = activeDoc();
  const online = Boolean(activeConnection()?.connected);
  document.querySelector(".main")?.classList.toggle("no-active-doc", !doc);
  renderEditorBreadcrumb(doc ? doc.path : "");
  const dirty = docIsDirty(doc);
  const dirtyBadge = $("editorDirtyBadge");
  if (dirtyBadge) {
    dirtyBadge.classList.toggle("hidden", !dirty);
    dirtyBadge.textContent = t("Modified");
  }
  const canSave = Boolean(doc) && dirty && online && !doc.saving;
  $("saveButton").disabled = !canSave;
  $("saveButton").classList.toggle("has-changes", canSave);
  $("editorTools").classList.toggle("hidden", !doc || doc.view !== "source");
  const editButton = $("editViewButton");
  const previewButton = $("previewViewButton");
  editButton.disabled = !doc || doc.readOnlyBinary === true;
  previewButton.disabled = !doc;
  const isSource = doc?.view === "source";
  editButton.classList.toggle("active", Boolean(doc) && isSource);
  previewButton.classList.toggle("active", Boolean(doc) && !isSource);
  editButton.dataset.tooltip = t("Edit source");
  editButton.setAttribute("aria-label", t("Edit source"));
  previewButton.dataset.tooltip = t("Rendered preview");
  previewButton.setAttribute("aria-label", t("Rendered preview"));
  $("saveButton").dataset.tooltip = t("Save file (Ctrl+S)");
  $("saveButton").setAttribute("aria-label", t("Save file"));
  const encoding = encodingLabel(doc?.encoding || "utf8");
  const eol = doc?.format?.eol === "crlf" ? "CRLF" : doc?.format?.eol === "cr" ? "CR" : "LF";
  const bom = doc?.format?.bom ? " · BOM" : "";
  const indentation = doc ? indentLabel(doc.indentMode || "spaces2") : "";
  $("editorFormat").textContent = doc ? `${encoding} · ${eol}${bom} · ${indentation}` : "";
  $("editorEncodingButton").disabled = !doc || doc.readOnlyBinary === true || Boolean(doc.range);
  $("editorEncodingButton").dataset.tooltip = t("Encoding: {encoding}. Click to reopen with another encoding.", { encoding });
  $("editorEncodingButton").setAttribute("aria-label", $("editorEncodingButton").dataset.tooltip);
  $("editorEolButton").dataset.tooltip = t("Line endings: {eol}. Click to change.", { eol });
  $("editorEolButton").setAttribute("aria-label", $("editorEolButton").dataset.tooltip);
  $("editorIndentButton").dataset.tooltip = t("Indentation: {value}", { value: indentation || t("2 spaces") });
  $("editorIndentButton").setAttribute("aria-label", $("editorIndentButton").dataset.tooltip);
  $("editorUndoButton").disabled = !doc?.history?.undo?.length;
  $("editorRedoButton").disabled = !doc?.history?.redo?.length;
  for (const [id, label] of [
    ["editorFindButton", "Find in file (Ctrl+F)"],
    ["editorFindPreviousButton", "Previous match"],
    ["editorFindNextButton", "Next match"],
    ["editorReplaceToggleButton", "Replace in file (Ctrl+H)"],
    ["editorReplaceOneButton", "Replace match"],
    ["editorReplaceAllButton", "Replace all matches"],
    ["editorGotoButton", "Go to line (Ctrl+G)"],
    ["editorUndoButton", "Undo"],
    ["editorRedoButton", "Redo"],
  ]) {
    $(id).dataset.tooltip = t(label);
    $(id).setAttribute("aria-label", t(label));
  }
  $("editorReplaceInput").placeholder = t("Replace with");
  $("editorReplaceOneButton").textContent = t("Replace");
  $("editorReplaceAllButton").textContent = t("All");
  if (!$("editorFindBox").classList.contains("hidden")) {
    updateEditorFindCount($("editorFindInput").value);
  }
  $("statusRevision").textContent = doc?.range ? t("Read-only") : doc
    ? `${formatBytes(doc.size)} · ${doc.dirty || doc.formatDirty ? t("modified") : t("saved")} · ${doc.revision.slice(0, 10)}`
    : "";
}

function inferIndent(content) {
  const samples = String(content || "").split("\n").slice(0, 300);
  let tabs = 0;
  let two = 0;
  let four = 0;
  for (const line of samples) {
    if (/^\t/u.test(line)) tabs += 1;
    else if (/^ {4}/u.test(line) && !/^ {2}/u.test(line.slice(3) + "x")) four += 1;
    else if (/^ {2}/u.test(line)) two += 1;
  }
  if (tabs >= two && tabs >= four && tabs > 0) return "tabs";
  if (four > two) return "spaces4";
  return "spaces2";
}

function indentText(mode) {
  if (mode === "tabs") return "\t";
  if (mode === "spaces4") return "    ";
  return "  ";
}

function indentLabel(mode) {
  if (mode === "tabs") return t("Tabs");
  if (mode === "spaces4") return t("4 spaces");
  return t("2 spaces");
}

function ensureEditorState(doc, result = {}) {
  if (!doc) return;
  if (typeof result.content === "string" && result.textFormat) {
    doc.content = doc.original = editorText(result.content);
    if (doc.history) doc.history.lastValue = doc.content;
  }
  const fallbackFormat = {
    bom: false,
    eol: String(doc.content || "").includes("\r\n") ? "crlf" : "lf",
    trailingNewline: /(?:\r?\n|\r)$/u.test(doc.content || ""),
  };
  doc.format = result?.textFormat
    ? {
        bom: result.textFormat.bom === true,
        eol: ["lf", "crlf", "cr"].includes(result.textFormat.eol) ? result.textFormat.eol : "lf",
        trailingNewline: result.textFormat.trailingNewline === true,
        mixedEol: result.textFormat.mixedEol === true,
      }
    : doc.format || fallbackFormat;
  doc.formatDirty = doc.formatDirty === true;
  doc.indentMode = doc.indentMode || inferIndent(doc.content);
  doc.indentLabel = indentLabel(doc.indentMode);
  doc.history = doc.history || { undo: [], redo: [], lastValue: doc.content, bytes: 0 };
  doc.lastValue = doc.content;
  doc.editorScrollTop = editorScrollTopForDoc(doc);
}

function editorScrollTopForDoc(doc) {
  return Number.isFinite(doc?.editorScrollTop) ? doc.editorScrollTop : 0;
}

function historyFor(doc) {
  if (!doc.history) doc.history = { undo: [], redo: [], lastValue: doc.content, bytes: 0 };
  return doc.history;
}

function trimHistory(history) {
  const limit = 30;
  while (history.undo.length > limit) {
    const removed = history.undo.shift();
    history.bytes = Math.max(0, history.bytes - (removed?.size || 0));
  }
  while (history.bytes > 12 * 1024 * 1024 && history.undo.length > 1) {
    const removed = history.undo.shift();
    history.bytes = Math.max(0, history.bytes - (removed?.size || 0));
  }
}

function recordEditorHistory(doc, previousValue, selection, next = $("editor").value) {
  if (previousValue === next) return;
  const history = historyFor(doc);
  const entry = {
    value: previousValue,
    selectionStart: selection?.start ?? 0,
    selectionEnd: selection?.end ?? 0,
    size: new Blob([previousValue]).size,
  };
  history.undo.push(entry);
  history.bytes += entry.size;
  history.redo = [];
  history.lastValue = next;
  trimHistory(history);
}

function applyEditorHistory(doc, direction) {
  const history = historyFor(doc);
  const source = direction === "redo" ? history.redo : history.undo;
  const target = direction === "redo" ? history.undo : history.redo;
  const entry = source.pop();
  if (!entry) return;
  target.push({
    value: doc.content,
    selectionStart: $("editor").selectionStart,
    selectionEnd: $("editor").selectionEnd,
    size: new Blob([doc.content]).size,
  });
  doc.content = entry.value;
  history.lastValue = entry.value;
  doc.dirty = doc.content !== doc.original;
  $("editor").value = doc.content;
  $("editor").setSelectionRange(entry.selectionStart, entry.selectionEnd);
  scheduleEditorInputPresentation(doc);
}

function updateEditorLineNumbers() {
  const editor = $("editor");
  const lines = editor.value.split("\n").length;
  let text = "";
  for (let line = 1; line <= lines; line += 1) text += `${line}\n`;
  $("editorLineNumbers").textContent = text;
  $("editorLineNumbers").style.minWidth = `${Math.max(34, String(lines).length * 8 + 18)}px`;
}

function syncEditorGutter() {
  $("editorLineNumbers").scrollTop = $("editor").scrollTop;
}

const EDITOR_ENCODINGS = [
  { value: "utf8", label: "UTF-8" },
  { value: "gbk", label: "GBK" },
  { value: "gb18030", label: "GB18030" },
  { value: "big5", label: "Big5" },
  { value: "utf16le", label: "UTF-16LE" },
  { value: "utf16be", label: "UTF-16BE" },
  { value: "shift_jis", label: "Shift_JIS" },
  { value: "euc-kr", label: "EUC-KR" },
  { value: "latin1", label: "Latin-1 (ISO-8859-1)" },
];

function encodingLabel(encoding = "utf8") {
  const normalized = String(encoding || "utf8").trim().toLowerCase();
  const found = EDITOR_ENCODINGS.find((item) => item.value === normalized);
  return found ? found.label : normalized.toUpperCase();
}

async function promptEncoding(initial = "utf8", title = t("File encoding"), message = "") {
  const answer = await openModal({
    title,
    message,
    fields: [{
      name: "encoding",
      label: t("File encoding"),
      type: "select",
      value: String(initial || "utf8").toLowerCase(),
      options: EDITOR_ENCODINGS,
    }],
    confirmText: t("Reopen"),
  });
  return answer?.values?.encoding || null;
}

async function reopenWithEncoding(doc = activeDoc()) {
  if (!doc || doc.readOnlyBinary || doc.range) return;
  const connection = activeConnection();
  if (!connection?.connected || connectionState(connection) !== "connected") {
    toast(t("Reconnect before opening remote files."), true);
    return;
  }
  const current = captureView();
  const selected = await promptEncoding(doc.encoding || "utf8", t("Reopen with encoding"), doc.path);
  if (!selected || !current() || state.docs.get(doc.path) !== doc) return;
  if (selected === (doc.encoding || "utf8")) return;
  if (docIsDirty(doc)) {
    const discard = await openModal({
      title: t("Discard unsaved changes?"),
      message: t("{path} has unsaved edits that will be lost.", { path: doc.path }),
      confirmText: t("Discard"),
      danger: true,
    });
    if (!discard || !current() || state.docs.get(doc.path) !== doc) return;
  }
  setStatus(t("Reading {path}...", { path: doc.path }));
  try {
    const result = await callTool("remote_read_file", {
      workspaceId: connection.workspaceId || connection.id,
      path: doc.path,
      encoding: selected,
      maxBytes: MAX_OPEN_FILE_BYTES,
    });
    if (!current() || state.docs.get(doc.path) !== doc) return;
    doc.encoding = result.encoding || selected;
    doc.content = result.content;
    doc.original = result.content;
    doc.revision = result.revision;
    doc.size = result.size;
    doc.mtimeMs = result.mtimeMs ?? null;
    doc.dirty = false;
    doc.formatDirty = false;
    doc.remoteChange = null;
    doc.saveConflict = null;
    doc.acknowledgedRevision = null;
    doc.acknowledgedDeleted = false;
    doc.history = { undo: [], redo: [], lastValue: result.content, bytes: 0 };
    ensureEditorState(doc, result);
    renderTabs();
    if (editorVisible()) renderEditor();
    renderConflictBar();
    setStatus(t("Opened {path}", { path: doc.path }));
  } catch (error) {
    if (current()) {
      toast(textError(error), true);
      setStatus(t("Open failed"));
    }
  }
}

async function openFileWithEncodingFlow(path) {
  const existing = state.docs.get(path);
  if (existing && !existing.readOnlyBinary && !existing.range) {
    await reopenWithEncoding(existing);
    return;
  }
  const selected = await promptEncoding("gbk", t("Open with encoding"), path);
  if (!selected) return;
  await openFile(path, true, selected);
}

function closeEditorToolBoxes() {
  $("editorFindBox").classList.add("hidden");
  $("editorReplaceBox").classList.add("hidden");
  $("editorGotoBox").classList.add("hidden");
  $("editorFindCount").textContent = "";
  const doc = activeDoc();
  if (doc && doc.view === "source" && editorVisible()) $("editor").focus();
}

function openEditorFind(withReplace = false) {
  const doc = activeDoc();
  if (!doc || doc.readOnlyBinary) return;
  if (doc.view !== "source") setEditorView("source");
  const editor = $("editor");
  const start = editor.selectionStart ?? 0;
  const end = editor.selectionEnd ?? start;
  const selectedText = end > start ? editor.value.slice(start, end) : "";
  if (selectedText && !selectedText.includes("\n") && selectedText.length <= 200) {
    $("editorFindInput").value = selectedText;
  }
  $("editorFindBox").classList.remove("hidden");
  $("editorReplaceBox").classList.toggle("hidden", !withReplace);
  updateEditorFindCount($("editorFindInput").value);
  if (withReplace && $("editorFindInput").value) {
    $("editorReplaceInput").focus();
    $("editorReplaceInput").select();
  } else {
    $("editorFindInput").focus();
    $("editorFindInput").select();
  }
}

function openEditorGoto() {
  const doc = activeDoc();
  if (!doc || doc.readOnlyBinary) return;
  if (doc.view !== "source") setEditorView("source");
  $("editorGotoBox").classList.remove("hidden");
  $("editorGotoInput").focus();
  $("editorGotoInput").select();
}

function editorFindMatches(query) {
  const value = $("editor").value;
  if (!query) return [];
  const haystack = value.toLocaleLowerCase();
  const needle = query.toLocaleLowerCase();
  const matches = [];
  let from = 0;
  while (matches.length < 5000) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) break;
    matches.push(at);
    from = at + Math.max(1, needle.length);
  }
  return matches;
}

function scrollEditorToOffset(position) {
  const editor = $("editor");
  const line = editor.value.slice(0, position).split("\n").length;
  const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 20;
  editor.scrollTop = Math.max(0, (line - 4) * lineHeight);
  syncEditorGutter();
  return line;
}

function updateEditorFindCount(query, activeIndex = -1, knownMatches = null) {
  const badge = $("editorFindCount");
  if (!query) {
    badge.textContent = "";
    return [];
  }
  const matches = knownMatches || editorFindMatches(query);
  if (!matches.length) {
    badge.textContent = "0/0";
    return matches;
  }
  const editor = $("editor");
  let index = activeIndex;
  if (index < 0) {
    const selStart = editor.selectionStart ?? 0;
    index = matches.indexOf(selStart);
  }
  const suffix = matches.length >= 5000 ? "+" : "";
  badge.textContent = `${index >= 0 ? index + 1 : 0}/${matches.length}${suffix}`;
  return matches;
}

function findInEditor(query, direction = 1, { focusEditor = true, silent = false, fromStart = false } = {}) {
  const editor = $("editor");
  const matches = editorFindMatches(query);
  if (!matches.length) {
    updateEditorFindCount(query, -1, matches);
    if (!silent) toast(t("No matches in this file."));
    return -1;
  }
  const cursorStart = fromStart ? editor.selectionStart : editor.selectionEnd;
  let matchIndex;
  if (direction < 0) {
    matchIndex = matches.length - 1;
    for (let i = matches.length - 1; i >= 0; i -= 1) {
      if (matches[i] < editor.selectionStart) {
        matchIndex = i;
        break;
      }
    }
  } else {
    matchIndex = matches.findIndex((position) => position >= cursorStart);
    if (matchIndex < 0) matchIndex = 0;
  }
  const match = matches[matchIndex];
  if (focusEditor) editor.focus();
  editor.setSelectionRange(match, match + query.length);
  const line = scrollEditorToOffset(match);
  updateEditorFindCount(query, matchIndex, matches);
  setStatus(t("Match {current}/{total} at line {line}", {
    current: matchIndex + 1,
    total: matches.length >= 5000 ? "5000+" : String(matches.length),
    line,
  }));
  return matchIndex;
}

function replaceInEditor(all = false) {
  const doc = activeDoc();
  if (!doc || doc.view !== "source" || doc.readOnlyBinary) return;
  const query = $("editorFindInput").value;
  if (!query) return;
  const replacement = $("editorReplaceInput").value;
  const editor = $("editor");
  const needle = query.toLocaleLowerCase();
  if (!all) {
    const start = editor.selectionStart ?? 0;
    const end = editor.selectionEnd ?? start;
    const selected = editor.value.slice(start, end);
    if (selected.toLocaleLowerCase() !== needle) {
      if (findInEditor(query, 1, { focusEditor: false, fromStart: true }) < 0) return;
    }
    const replaceStart = editor.selectionStart;
    const replaceEnd = editor.selectionEnd;
    if (editor.value.slice(replaceStart, replaceEnd).toLocaleLowerCase() !== needle) return;
    replaceEditorRange(doc, replaceStart, replaceEnd, replacement);
    findInEditor(query, 1, { focusEditor: false, silent: true, fromStart: true });
    $("editorReplaceInput").focus();
    return;
  }
  const source = editor.value;
  const lower = source.toLocaleLowerCase();
  let from = 0;
  let count = 0;
  let output = "";
  for (;;) {
    const at = lower.indexOf(needle, from);
    if (at < 0) break;
    output += source.slice(from, at) + replacement;
    from = at + query.length;
    count += 1;
  }
  if (!count) {
    updateEditorFindCount(query, -1, []);
    toast(t("No matches in this file."));
    return;
  }
  output += source.slice(from);
  replaceEditorRange(doc, 0, source.length, output);
  updateEditorFindCount(query, -1);
  setStatus(t("Replaced {count} matches", { count }));
  $("editorReplaceInput").focus();
}

function gotoEditorLine(lineNumber) {
  const editor = $("editor");
  const value = editor.value;
  const lines = value.split("\n");
  const line = Math.max(1, Math.min(lines.length, Number.parseInt(lineNumber, 10) || 1));
  let position = 0;
  for (let index = 0; index < line - 1; index += 1) position += lines[index].length + 1;
  editor.focus();
  editor.setSelectionRange(position, position);
  const lineHeight = parseFloat(getComputedStyle(editor).lineHeight) || 20;
  editor.scrollTop = Math.max(0, (line - 4) * lineHeight);
  syncEditorGutter();
  setStatus(t("Line {line}", { line }));
}

function serializedEditorContent(doc) {
  const eol = doc.format?.eol === "crlf" ? "\r\n" : doc.format?.eol === "cr" ? "\r" : "\n";
  let text = doc.content.replace(/\r\n|\r/gu, "\n");
  if (eol !== "\n") text = text.replace(/\n/gu, eol);
  return `${doc.format?.bom ? "\uFEFF" : ""}${text}`;
}

const closedDocuments = new WeakMap();
function reopenLast() {
  const path = closedDocuments.get(state.docs)?.pop();
  if (path) return openFile(path);
}

function switchTab(step) {
  const tabs = syncTabOrder();
  if (!tabs.length) return;
  const currentIndex = state.terminalVisible
    ? tabs.findIndex((item) => item.kind === "terminal" && item.id === state.activeTerminalId)
    : tabs.findIndex((item) => item.kind === "file" && item.id === state.activePath);
  const baseIndex = currentIndex >= 0 ? currentIndex : 0;
  const target = tabs[(baseIndex + tabs.length + step) % tabs.length];
  if (!target) return;
  if (target.kind === "terminal") {
    selectTerminal(target.id);
    return;
  }
  return openFile(target.id);
}

async function closeDocument(path) {
  const doc = state.docs.get(path);
  if (!doc) return;
  if (doc.saving) await doc.saving;
  if (state.docs.get(path) !== doc) return;
  if (docIsDirty(doc)) {
    const answer = await openModal({
      title: t("Discard unsaved changes?"),
      message: t("{path} has unsaved edits that will be lost.", { path }),
      confirmText: t("Discard"),
      danger: true,
    });
    if (!answer) return;
  }
  if (state.docs.get(path) !== doc) return;
  closedDocuments.set(state.docs, [...(closedDocuments.get(state.docs) || []), path].slice(-20));
  const wasActiveFile = editorVisible() && state.activePath === path;
  const paths = [...state.docs.keys()];
  const docIndex = paths.indexOf(path);
  state.docs.delete(path);
  const removedTabIndex = unregisterTab("file", path);
  if (wasActiveFile) {
    const next = neighborTabAt(removedTabIndex);
    if (next?.kind === "terminal") {
      state.activePath = paths[docIndex - 1] || paths[docIndex + 1] || null;
      if (state.activePath === path) state.activePath = null;
      selectTerminal(next.id);
      restartAutoRefreshSoon(200);
      return;
    }
    state.activePath = next?.kind === "file" ? next.id : null;
  } else if (state.activePath === path) {
    state.activePath = paths[docIndex - 1] || paths[docIndex + 1] || null;
    if (state.activePath === path) state.activePath = null;
  }
  renderTabs();
  if (editorVisible()) renderEditor();
  renderTerminalUi();
  renderConnectionControls();
  restartAutoRefreshSoon(200);
}

function splitDiffLines(text) {
  const value = String(text ?? "").replace(/\r\n?/g, "\n");
  if (!value) return [];
  const lines = value.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function buildDiffRows(localText, remoteText) {
  const local = splitDiffLines(localText);
  const remote = splitDiffLines(remoteText);
  let start = 0;
  while (start < local.length && start < remote.length && local[start] === remote[start]) start += 1;
  let endLocal = local.length;
  let endRemote = remote.length;
  while (endLocal > start && endRemote > start && local[endLocal - 1] === remote[endRemote - 1]) {
    endLocal -= 1;
    endRemote -= 1;
  }
  const middleLocal = local.slice(start, endLocal);
  const middleRemote = remote.slice(start, endRemote);
  const middle = [];
  if (middleLocal.length * middleRemote.length > 1000000) {
    for (const line of middleLocal) middle.push({ type: "del", text: line });
    for (const line of middleRemote) middle.push({ type: "add", text: line });
  } else {
    const rows = middleLocal.length;
    const cols = middleRemote.length;
    const stride = cols + 1;
    const dp = new Uint32Array((rows + 1) * stride);
    for (let i = rows - 1; i >= 0; i -= 1) {
      for (let j = cols - 1; j >= 0; j -= 1) {
        dp[i * stride + j] = middleLocal[i] === middleRemote[j]
          ? dp[(i + 1) * stride + j + 1] + 1
          : Math.max(dp[(i + 1) * stride + j], dp[i * stride + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows && j < cols) {
      if (middleLocal[i] === middleRemote[j]) {
        middle.push({ type: "same", text: middleLocal[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
        middle.push({ type: "del", text: middleLocal[i] });
        i += 1;
      } else {
        middle.push({ type: "add", text: middleRemote[j] });
        j += 1;
      }
    }
    while (i < rows) {
      middle.push({ type: "del", text: middleLocal[i] });
      i += 1;
    }
    while (j < cols) {
      middle.push({ type: "add", text: middleRemote[j] });
      j += 1;
    }
  }
  return [
    ...local.slice(0, start).map((text) => ({ type: "same", text })),
    ...middle,
    ...remote.slice(endRemote).map((text) => ({ type: "same", text })),
  ];
}

function showDiffForDoc(doc, remoteContent, errorMessage = "", mode = "localRemote") {
  const body = $("diffBody");
  const summary = $("diffSummary");
  body.replaceChildren();
  $("diffTitle").textContent = `${doc.path} · ${t("Remote changes")}`;
  if (errorMessage) {
    summary.textContent = errorMessage;
    const line = document.createElement("div");
    line.className = "diff-line head";
    line.textContent = errorMessage;
    body.appendChild(line);
    $("diffBackdrop").hidden = false;
    return;
  }
  const variants = {
    localRemote: [doc.content, remoteContent, "Local → remote"],
    baseLocal: [doc.original, doc.content, "Base → local"],
    baseRemote: [doc.original, remoteContent, "Base → remote"],
  };
  const selector = document.createElement("select");
  selector.setAttribute("aria-label", t("Compare versions"));
  selector.style.cssText = "position:sticky;top:0;padding:4px;color:inherit;background:var(--panel);max-width:100%";
  for (const [key, [, , label]] of Object.entries(variants)) selector.add(new Option(t(label), key));
  selector.value = mode;
  selector.addEventListener("change", () => showDiffForDoc(doc, remoteContent, "", selector.value));
  body.appendChild(selector);
  const [left, right, label] = variants[mode];
  const rows = buildDiffRows(left, right);
  const changed = rows.filter((row) => row.type !== "same").length;
  summary.textContent = changed
    ? `${t(label)} · ${changed}`
    : t("No differences");
  if (!changed) {
    const line = document.createElement("div");
    line.className = "diff-line same";
    line.textContent = t("No differences");
    body.appendChild(line);
    $("diffBackdrop").hidden = false;
    return;
  }
  const keep = new Set();
  for (let index = 0; index < rows.length; index += 1) {
    if (rows[index].type === "same") continue;
    for (let near = Math.max(0, index - 2); near <= Math.min(rows.length - 1, index + 2); near += 1) {
      keep.add(near);
    }
  }
  const indexes = [...keep].sort((left, right) => left - right).slice(0, 4000);
  let previous = -2;
  for (const index of indexes) {
    if (index > previous + 1) {
      const gap = document.createElement("div");
      gap.className = "diff-line head";
      gap.textContent = "…";
      body.appendChild(gap);
    }
    const row = rows[index];
    const line = document.createElement("div");
    line.className = `diff-line ${row.type}`;
    const sign = document.createElement("span");
    sign.className = "sign";
    sign.textContent = row.type === "add" ? "+" : row.type === "del" ? "-" : " ";
    const text = document.createElement("span");
    text.textContent = row.text || " ";
    line.append(sign, text);
    body.appendChild(line);
    previous = index;
  }
  $("diffBackdrop").hidden = false;
}

function closeDiffModal() {
  $("diffBackdrop").hidden = true;
  $("diffBody").replaceChildren();
}

function renderConflictBar() {
  const bar = $("conflictBar");
  const doc = activeDoc();
  const change = doc?.remoteChange || null;
  const conflict = doc?.saveConflict || null;
  if (!doc || (!change && !conflict)) {
    bar.classList.add("hidden");
    bar.replaceChildren();
    return;
  }
  const label = document.createElement("span");
  label.className = "conflict-text";
  const deleted = Boolean(change?.deleted);
  label.textContent = conflict
    ? t("Save conflict: {path} changed on the server.", { path: doc.path })
    : deleted
      ? t("Remote file was deleted: {path}", { path: doc.path })
      : change?.binary
        ? t("Remote file changed to a binary or oversized file: {path}. Local edits were kept.", { path: doc.path })
        : t("Remote file changed: {path}. Local edits were kept.", { path: doc.path });
  label.title = label.textContent;
  bar.replaceChildren(label);
  const addButton = (icon, tooltip, run, danger = false) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `icon-btn${danger ? " danger" : ""}`;
    button.dataset.tooltip = tooltip;
    button.setAttribute("aria-label", tooltip);
    button.appendChild(iconSvg(icon));
    button.addEventListener("click", run);
    bar.appendChild(button);
  };
  addButton("refresh", deleted ? t("Close tab") : t("Reload remote file"), () => void reloadConflictedDoc(doc));
  if (!deleted && !change?.binary && doc.revision && !doc.readOnlyBinary) {
    addButton("gitBranch", t("Auto-merge"), () => void mergeRemote(doc, null, true));
  }
  addButton("preview", t("View differences"), () => void openDiffForDoc(doc));
  addButton("check", t("Keep local edits"), () => keepLocalConflict(doc));
  if (conflict) addButton("upload", t("Overwrite remote…"), () => void overwriteRemoteConflict(doc), true);
  bar.classList.remove("hidden");
}

async function openDiffForDoc(doc) {
  const connection = activeConnection();
  if (!connection?.connected || connectionState(connection) !== "connected") {
    toast(t("Reconnect before opening remote files."), true);
    return;
  }
  if (doc.remoteChange?.binary) {
    showDiffForDoc(doc, "", t("Remote file is binary or too large for text comparison."));
    return;
  }
  setStatus(t("Loading remote file..."));
  try {
    const remote = await callTool("remote_read_file", {
      workspaceId: connection.workspaceId || connection.id,
      path: doc.path,
      encoding: doc.encoding || "utf8",
      maxBytes: MAX_OPEN_FILE_BYTES,
    });
    if (state.docs.get(doc.path) !== doc) return;
    showDiffForDoc(doc, editorText(remote.content));
    setStatus(t("Ready"));
  } catch (error) {
    if (error.code === "NOT_FOUND") {
      showDiffForDoc(doc, "", t("Remote file no longer exists on the server."));
      setStatus(t("Ready"));
    } else {
      toast(textError(error), true);
      setStatus(t("Ready"));
    }
  }
}

function removeDocumentEntry(path) {
  const paths = [...state.docs.keys()];
  const index = paths.indexOf(path);
  if (index < 0) return;
  const wasActiveFile = editorVisible() && state.activePath === path;
  state.docs.delete(path);
  const removedTabIndex = unregisterTab("file", path);
  if (wasActiveFile) {
    const next = neighborTabAt(removedTabIndex);
    if (next?.kind === "terminal") {
      state.activePath = paths[index - 1] || paths[index + 1] || null;
      if (state.activePath === path) state.activePath = null;
      selectTerminal(next.id);
      restartAutoRefreshSoon(200);
      return;
    }
    state.activePath = next?.kind === "file" ? next.id : null;
  } else if (state.activePath === path) {
    state.activePath = null;
    const before = paths[index - 1];
    const after = paths[index + 1];
    if (before && state.docs.has(before)) state.activePath = before;
    else if (after && state.docs.has(after)) state.activePath = after;
  }
  renderTabs();
  if (editorVisible()) renderEditor();
  renderTerminalUi();
  renderConflictBar();
  restartAutoRefreshSoon(200);
}

function keepLocalConflict(doc) {
  const change = doc.remoteChange || null;
  const conflict = doc.saveConflict || null;
  if (conflict) {
    const deletedRemote = conflict.currentRevision == null && conflict.expectedRevision != null;
    doc.acknowledgedDeleted = deletedRemote;
    doc.acknowledgedRevision = deletedRemote ? null : conflict.currentRevision ?? doc.acknowledgedRevision ?? null;
    doc.saveConflict = null;
    doc.remoteChange = null;
  } else if (change) {
    if (change.deleted) {
      doc.acknowledgedDeleted = true;
      doc.acknowledgedRevision = null;
    } else {
      doc.acknowledgedDeleted = false;
      doc.acknowledgedRevision = change.revision ?? doc.acknowledgedRevision ?? null;
    }
    doc.remoteChange = null;
  }
  renderTabs();
  if (editorVisible()) renderEditor();
  renderConflictBar();
  restartAutoRefreshSoon(150);
  setStatus(t("Unsaved changes"));
}

async function reloadConflictedDoc(doc) {
  const snapshot = serializedEditorContent(doc);
  const connection = activeConnection();
  if (!connection?.connected || connectionState(connection) !== "connected") {
    toast(t("Reconnect before opening remote files."), true);
    return;
  }
  const deleted = Boolean(doc.remoteChange?.deleted);
  if (docIsDirty(doc) || deleted) {
    const answer = await openModal({
      title: deleted ? t("Remote file was deleted: {path}", { path: doc.path }) : t("Reload remote file?"),
      message: deleted
        ? t("The remote file no longer exists on the server. Close this tab?")
        : t("{path} has local edits. Reloading the server version will discard them.", { path: doc.path }),
      confirmText: deleted ? t("Close tab") : t("Reload"),
      danger: true,
    });
    if (!answer) return;
  }
  if (deleted) {
    removeDocumentEntry(doc.path);
    return;
  }
  setStatus(t("Loading remote file..."));
  try {
    const result = await callTool("remote_read_file", {
      workspaceId: connection.workspaceId || connection.id,
      path: doc.path,
      encoding: doc.encoding || "utf8",
      maxBytes: MAX_OPEN_FILE_BYTES,
    });
    if (state.docs.get(doc.path) !== doc || serializedEditorContent(doc) !== snapshot || doc.saving) return;
    doc.content = result.content;
    doc.original = result.content;
    doc.revision = result.revision;
    doc.size = result.size;
    doc.mtimeMs = result.mtimeMs ?? null;
    doc.dirty = false;
    doc.remoteChange = null;
    doc.saveConflict = null;
    doc.acknowledgedRevision = null;
    doc.acknowledgedDeleted = false;
    doc.formatDirty = false;
    doc.history = { undo: [], redo: [], lastValue: result.content, bytes: 0 };
    ensureEditorState(doc, result);
    renderTabs();
    if (editorVisible()) renderEditor();
    renderConflictBar();
    restartAutoRefreshSoon(200);
    setStatus(t("Opened {path}", { path: doc.path }));
  } catch (error) {
    if (error.code === "NOT_FOUND") {
      doc.remoteChange = { deleted: true, revision: null, size: null, mtimeMs: null };
      renderTabs();
      renderConflictBar();
    } else {
      toast(textError(error), true);
      setStatus(t("Ready"));
    }
  }
}

async function overwriteRemoteConflict(doc) {
  const connection = activeConnection();
  if (!connection?.connected || connectionState(connection) !== "connected") {
    toast(t("Reconnect before opening remote files."), true);
    return;
  }
  const conflict = doc.saveConflict;
  if (!conflict) return;
  const answer = await openModal({
    title: t("Overwrite remote file?"),
    message: t("The server copy of {path} changed after you edited it. Overwriting replaces the remote contents with your local version.", {
      path: doc.path,
    }),
    confirmText: t("Overwrite"),
    danger: true,
  });
  if (!answer || activeDoc() !== doc || doc.saveConflict !== conflict) return;
  await saveDocument(doc, conflict);
}
