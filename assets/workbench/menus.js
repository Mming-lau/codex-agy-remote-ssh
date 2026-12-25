function closeActionMenus() {
  $("contextMenu").hidden = true;
  $("connectionMenu").hidden = true;
}

function openActionMenu(menu, items, x, y) {
  closeActionMenus();
  menu.replaceChildren();
  for (const item of items) {
    if (item.separator) {
      const separator = document.createElement("div");
      separator.className = "menu-separator";
      menu.appendChild(separator);
      continue;
    }
    const button = document.createElement("button");
    button.type = "button";
    button.className = `menu-item${item.danger ? " danger" : ""}`;
    button.disabled = Boolean(item.disabled);
    button.setAttribute("role", "menuitem");
    const label = document.createElement("span");
    label.className = "menu-label";
    label.textContent = item.label;
    button.append(iconSvg(item.icon), label);
    if (item.shortcut) {
      const shortcut = document.createElement("span");
      shortcut.className = "menu-shortcut";
      shortcut.textContent = item.shortcut;
      button.appendChild(shortcut);
    }
    button.addEventListener("click", () => {
      if (button.disabled) return;
      closeActionMenus();
      item.run();
    });
    menu.appendChild(button);
  }
  menu.hidden = false;
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - rect.height - 8))}px`;
}

function openConnectionControlMenu() {
  const current = activeConnection();
  if (!current) {
    void openPickerFlow();
    return;
  }
  const status = connectionState(current);
  const hadConnection = Boolean(current.connectedAt || current.resolvedHost || current.lastError);
  const primary = status === "reconnecting"
    ? {
        label: t("Cancel reconnect"),
        icon: "stop",
        run: () => void cancelReconnectActive(),
      }
    : status === "connected" || status === "connecting"
      ? {
          label: t("Disconnect"),
          icon: "disconnect",
          run: () => void disconnectActive(),
        }
      : {
          label: hadConnection ? t("Reconnect") : t("Connect"),
          icon: "plug",
          run: () => void (hadConnection ? reconnectActive() : connectActive()),
        };
  const rect = $("remotePickerButton").getBoundingClientRect();
  openActionMenu(
    $("connectionMenu"),
    [
      primary,
      { label: t("Workspace preferences"), icon: "edit", run: () => void configureWorkspace() },
      ...(!state.boundProject ? [{ label: t("SSH project entry"), icon: "folder", run: () => void manageProjectEntry() }] : []),
      { label: t("Save command"), icon: "terminal", run: () => void saveCommand(".") },
      { label: t(current.pinned ? "Unpin workspace" : "Pin workspace"), icon: "pin",
        run: () => void updatePreference(current.id, { pinned: !current.pinned }) },
      ...(state.boundProject ? [] : [
        { separator: true },
        {
          label: t("Choose SSH host and remote workspace"),
          icon: "server",
          run: () => void openPickerFlow(),
        },
        { separator: true },
        { label: t("Edit connection"), icon: "edit", run: () => void editConnectionFlow() },
        { separator: true },
        ...(activeConnection()?.isDefault === false ? [{
          label: t("Forget workspace"), icon: "trash", danger: true, run: () => void closeActiveWorkspace(true),
        }] : []),
        { label: t("Remove connection"), icon: "trash", danger: true, run: () => void removeConnectionFlow() },
      ]),
    ],
    rect.left,
    rect.bottom + 4,
  );
}

async function copyPathText(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    if (!await copyTextFallback(value)) {
      await openModal({ title: t("Copy path"), fields: [{ name: "path", label: t("Path"), value }] });
    }
  }
}

async function showProperties(path) {
  const current = captureView();
  try {
    const stat = await callTool("remote_stat", { workspaceId: state.activeId, path });
    if (current()) await openModal({ title: t("Properties"), message:
      [path, stat.type, formatBytes(stat.size), new Date(stat.mtimeMs).toLocaleString(),
        stat.permissions?.toString(8)].join("\n"), confirmText: t("OK") });
  } catch (error) {
    if (current()) toast(textError(error), true);
  }
}

async function duplicateEntry(entry) {
  const current = captureView();
  const answer = await openModal({
    title: t("Copy to…"), message: entry.path,
    fields: [{ name: "path", label: t("New relative path"), value: entry.path + ".copy" }],
  });
  if (!current() || !answer?.values.path.trim()) return;
  try {
    await callTool("remote_copy_path", { workspaceId: state.activeId, source: entry.path,
      target: answer.values.path.trim(), recursive: entry.isDirectory === true, overwrite: false });
    if (current()) await refreshTree();
  } catch (error) {
    if (current()) toast(textError(error), true);
  }
}

function openTreeContextMenu(x, y, entry = null) {
  const current = activeConnection();
  if (!current?.connected) return;
  const directory = entry ? (entry.isDirectory ? entry.path : dirname(entry.path)) : ".";
  const items = [];
  if (!entry || entry.isDirectory) {
    items.push(
      { label: t("New file"), icon: "plusFile", run: () => void newFileFlow(directory) },
      { label: t("New folder"), icon: "plusFolder", run: () => void newFolderFlow(directory) },
      {
        label: t("Upload files here"),
        icon: "upload",
        run: () => {
          $("uploadInput").dataset.parent = directory;
          $("uploadInput").click();
        },
      },
    );
  }
  if (entry?.type === "file") {
    if (items.length) items.push({ separator: true });
    items.push(
      { label: t("Open"), icon: "file", run: () => void openFile(entry.path) },
      { label: t("Open with encoding…"), icon: "file", run: () => void openFileWithEncodingFlow(entry.path) },
      fileReference(entry.path),
      { label: t("View log tail"), icon: "file", run: () => void openLog(entry.path) },
      { label: t("Download"), icon: "download", run: () => void downloadPath(entry.path) },
    );
  }
  items.push(
    { separator: true },
    { label: t("Save command"), icon: "terminal", run: () => void saveCommand(directory) },
    { label: t("Open terminal here"), icon: "terminal", run: () => void createTerminalFlow(directory) },
    { label: t("Search in folder"), icon: "search", run: () => focusSearch("content", directory) },
    { label: t("Refresh folder"), icon: "refresh", run: () => {
      nodeFor(directory).loaded = false;
      void loadDirectory(directory);
    } },
  );
  if (entry) {
    if (entry.isDirectory || entry.type === "file") items.push({
      label: t(currentPreferences()?.favorites.some(f => f.path === entry.path) ? "Remove favorite" : "Add favorite"),
      icon: "pin", run: () => void toggleFavorite(entry.path, !!entry.isDirectory),
    });
    const root = current.rootReal || current.root;
    items.push(
      { separator: true },
      { label: t("Copy relative path"), icon: "file", run: () => void copyPathText(entry.path) },
      { label: t("Copy file name"), icon: "file", run: () => void copyPathText(basename(entry.path)) },
      ...(root ? [{ label: t("Copy absolute path"), icon: "file", run: () => void copyPathText(root.replace(/\/$/u, "") + "/" + entry.path) }] : []),
      ...(entry.isDirectory || entry.type === "file" ? [{ label: t("Copy to…"), icon: "plusFile", run: () => void duplicateEntry(entry) }] : []),
      { label: t("Properties"), icon: "file", run: () => void showProperties(entry.path) },
      { separator: true },
      { label: t("Rename or move"), icon: "edit", run: () => void renameFlow(entry.path) },
      { label: t("Delete"), icon: "trash", danger: true, run: () => void deleteFlow(entry.path) },
    );
  } else {
    items.push(
      { separator: true },
      { label: t("Refresh tree"), icon: "refresh", run: () => void refreshTree() },
    );
  }
  openActionMenu($("contextMenu"), items, x, y);
}

async function copyEditorText(text, restoreSelection = null) {
  let copied = false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      copied = true;
    }
  } catch {
    // Fall through to execCommand fallback.
  }
  if (!copied) copied = Boolean(copyTextFallback(text));
  if (restoreSelection) {
    const editor = $("editor");
    editor.focus();
    editor.setSelectionRange(restoreSelection.start, restoreSelection.end);
  }
  return copied;
}

function replaceEditorRange(doc, start, end, replacement) {
  const editor = $("editor");
  editor.focus();
  doc.selectionStartBeforeInput = start;
  doc.selectionEndBeforeInput = end;
  editor.setRangeText(replacement, start, end, "end");
  editor.dispatchEvent(new Event("input", { bubbles: true }));
  delete doc.selectionStartBeforeInput;
  delete doc.selectionEndBeforeInput;
}

async function pasteIntoEditor(doc, start, end) {
  const editor = $("editor");
  try {
    if (navigator.clipboard && typeof navigator.clipboard.readText === "function") {
      const text = await navigator.clipboard.readText();
      if (activeDoc() !== doc || doc.view !== "source") return;
      replaceEditorRange(doc, start, end, text.replace(/\r\n|\r/gu, "\n"));
      return;
    }
  } catch {
    // Clipboard read permission may be blocked by the host webview; try execCommand fallback.
  }
  editor.focus();
  editor.setSelectionRange(start, end);
  try {
    if (document.execCommand("paste")) return;
  } catch {
    // Fall through to user hint.
  }
  toast(t("Clipboard read is blocked here; press Ctrl+V to paste."));
}

function openEditorContextMenu(event) {
  const doc = activeDoc();
  if (!doc || doc.view !== "source") return;
  event.preventDefault();
  const editor = $("editor");
  const start = editor.selectionStart ?? 0;
  const end = editor.selectionEnd ?? start;
  const hasSelection = end > start;
  const selectedText = hasSelection ? editor.value.slice(start, end) : "";
  const online = Boolean(activeConnection()?.connected);
  const canSave = docIsDirty(doc) && online && !doc.saving;
  const items = [
    fileReference(doc.path),
    { label: t("Share selected text with {host}", { host: hostBrand() }), icon: "file", disabled: !selectedText || !supportsModelContext(),
      run: () => addReference(doc.path, selectedText, editorLocation()?.selection) },
    { separator: true },
    {
      label: t("Undo"),
      icon: "undo",
      shortcut: "Ctrl+Z",
      disabled: !doc.history?.undo?.length,
      run: () => {
        applyEditorHistory(doc, "undo");
        editor.focus();
      },
    },
    {
      label: t("Redo"),
      icon: "redo",
      shortcut: "Ctrl+Y",
      disabled: !doc.history?.redo?.length,
      run: () => {
        applyEditorHistory(doc, "redo");
        editor.focus();
      },
    },
    { separator: true },
    {
      label: t("Cut"),
      icon: "cut",
      shortcut: "Ctrl+X",
      disabled: !hasSelection,
      run: () => {
        void copyEditorText(selectedText).finally(() => {
          if (activeDoc() === doc && doc.view === "source") {
            replaceEditorRange(doc, start, end, "");
          }
        });
      },
    },
    {
      label: t("Copy"),
      icon: "copy",
      shortcut: "Ctrl+C",
      disabled: !hasSelection,
      run: () => void copyEditorText(selectedText, { start, end }),
    },
    {
      label: t("Paste"),
      icon: "paste",
      shortcut: "Ctrl+V",
      run: () => void pasteIntoEditor(doc, start, end),
    },
    {
      label: t("Select all"),
      icon: "selectAll",
      shortcut: "Ctrl+A",
      run: () => {
        editor.focus();
        editor.setSelectionRange(0, editor.value.length);
      },
    },
    { separator: true },
    {
      label: t("Find in file"),
      icon: "search",
      shortcut: "Ctrl+F",
      run: () => openEditorFind(false),
    },
    {
      label: t("Replace in file"),
      icon: "edit",
      shortcut: "Ctrl+H",
      run: () => openEditorFind(true),
    },
    {
      label: t("Go to line"),
      icon: "list",
      shortcut: "Ctrl+G",
      run: () => openEditorGoto(),
    },
    { separator: true },
    {
      label: t("Save file"),
      icon: "save",
      shortcut: "Ctrl+S",
      disabled: !canSave,
      run: () => void saveDocument(doc),
    },
    {
      label: t("Copy location"),
      icon: "file",
      run: () => {
        const startLine = editor.value.slice(0, start).split("\n").length;
        const endPos = Math.max(start, end - 1);
        const endLine = startLine + editor.value.slice(start, endPos).split("\n").length - 1;
        const suffix = `:${startLine}${startLine === endLine ? "" : `-${endLine}`}`;
        void copyPathText(doc.path + suffix);
      },
    },
    {
      label: t("Rendered preview"),
      icon: "preview",
      run: () => setEditorView("preview"),
    },
  ];
  openActionMenu($("contextMenu"), items, event.clientX, event.clientY);
}

function openPreviewContextMenu(event) {
  const doc = activeDoc();
  if (!doc || doc.view !== "preview") return;
  event.preventDefault();
  const selected = window.getSelection();
  const selection = $("preview").contains(selected?.anchorNode) && $("preview").contains(selected?.focusNode)
    ? selected.toString() : "";
  const items = [
    fileReference(doc.path),
    { label: t("Share selected text with {host}", { host: hostBrand() }), icon: "file", disabled: !selection || !supportsModelContext(),
      run: () => addReference(doc.path, selection) },
    {
      label: t("Copy"),
      icon: "copy",
      shortcut: "Ctrl+C",
      disabled: !selection,
      run: () => void copyEditorText(selection),
    },
    {
      label: t("Select all"),
      icon: "selectAll",
      shortcut: "Ctrl+A",
      run: () => {
        const sel = window.getSelection();
        if (!sel) return;
        const range = document.createRange();
        range.selectNodeContents($("preview"));
        sel.removeAllRanges();
        sel.addRange(range);
      },
    },
    { separator: true },
  ];
  if (!doc.readOnlyBinary) {
    items.push({
      label: t("Edit source"),
      icon: "edit",
      run: () => {
        setEditorView("source");
        $("editor").focus();
      },
    });
  }
  items.push(
    { label: t("Copy relative path"), icon: "file", run: () => void copyPathText(doc.path) },
    { label: t("Reveal in tree"), icon: "folder", run: () => void revealFile(doc.path) },
  );
  if (!doc.range) {
    items.push({ label: t("Download"), icon: "download", run: () => void downloadPath(doc.path) });
  }
  openActionMenu($("contextMenu"), items, event.clientX, event.clientY);
}

async function manageProjectEntry() {
  const workspace = activeConnection();
  if (!workspace || state.boundProject) return;
  const current = captureView();
  const request = (action, extra = {}) =>
    authChannelRequest("/project", { workspaceId: workspace.id, action, ...extra });
  try {
    const info = await request("status");
    if (!current()) return;
    if (!info) return toast(t("Project controls require the local sidebar channel."), true);
    const target = [workspace.host, workspace.root || "~"].join("  ·  ");
    if (info.path) {
      const choice = await openModal({
        title: t("SSH project entry"),
        message: [target, info.path,
          [t("Entry version"), info.entryVersion || t("Unknown version"), " · ", t("Workbench version"), info.currentVersion].join(" "),
          info.stale && !info.canUpgrade ? t("Project settings changed. Create a replacement.") : ""]
          .filter(Boolean).join("\n"),
        fields: [{ name: "action", type: "select", label: t("Action"), options: [
          { value: "copy", label: t("Copy path") },
          ...(info.canUpgrade ? [{ value: "upgrade", label: t("Update entry in place") }] : []),
          ...(info.canRestore ? [{ value: "restore", label: t("Restore previous entry") }] : []),
          { value: "replace", label: t("Rename or replace entry") },
          { value: "unlink", label: t("Unlink project") },
        ] }],
        confirmText: t("Continue"),
      });
      if (!choice || !current()) return;
      if (choice.values.action === "copy") return copyPathText(info.path);
      const action = choice.values.action;
      if (action === "upgrade" || action === "restore") {
        const restore = action === "restore";
        const label = restore ? t("Restore previous entry") : t("Update entry in place");
        const version = restore ? info.previousVersion : info.currentVersion;
        const isAgyLauncher = (info.host || (typeof hostKind === "string" ? hostKind : "codex")) === "antigravity";
        const yes = await openModal({
          title: label, confirmText: label,
          message: [info.path, (info.entryVersion || t("Unknown version")) + " → " + (version || t("Unknown version")),
            restore ? t("Restore the previous configuration from its backup. The previous plugin must still be installed.")
              : t(isAgyLauncher
                ? "Back up and update .agents/plugins/codex-agy-remote-ssh/mcp_config.json. The folder and SSH target stay the same."
                : "Back up and update .codex/config.toml. The folder and SSH target stay the same.")].join("\n"),
        });
        if (!yes || !current()) return;
        await request(action, { revision: info.revision, confirm: true });
        if (current()) toast(t("Entry updated. Start a new chat in this project."));
        return;
      }
      if (choice.values.action === "unlink") {
        const yes = await openModal({
          title: t("Unlink project"), message: t("The old entry will stop working. Both local and remote files will be kept."), danger: true, confirmText: t("Unlink"),
        });
        if (!yes || !current()) return;
        await request("unlink", { revision: info.revision, confirm: true });
        toast(t("Project unlinked"));
        return;
      }
    }
    let name = info.path ? info.name.slice(0, 60) + " (2)" : info.name;
    let issue = "";
    const isAgyLauncher = (info.host || (typeof hostKind === "string" ? hostKind : "codex")) === "antigravity";
    while (current()) {
      const form = await openModal({
        title: t("Create SSH project entry"),
        message: [target, info.directory, t(isAgyLauncher
          ? "Create local AGENTS.md and .agents/plugins/codex-agy-remote-ssh/ only. Connect on demand without downloading sources."
          : "Create local AGENTS.md and .codex/config.toml only. Connect on demand without downloading sources."), info.path ? t("Creating a replacement revokes the old entry and keeps its folder.") : "", issue]
          .filter(Boolean).join("\n"),
        fields: [{ name: "name", label: t("Project name after [SSH]"), value: name }],
        confirmText: t("Create"),
      });
      if (!form || !current()) return;
      name = form.values.name.trim();
      try {
        const created = await request("create", { name, revision: info.revision, confirm: true });
        if (!current()) return;
        const copy = await openModal({
          title: t("SSH project entry created"),
          message: created.path + "\n\n" + t(isAgyLauncher
            ? "Open this folder as a workspace in Antigravity, then start a new conversation in it."
            : "Add and trust this folder in the Codex project picker, then start a new chat in it."),
          confirmText: t("Copy path"),
        });
        if (copy) await copyPathText(created.path);
        return;
      } catch (error) {
        if (!["PROJECT_EXISTS", "INVALID_PROJECT_NAME"].includes(error.code)) throw error;
        issue = t(error.message);
      }
    }
  } catch (error) {
    if (current()) toast(t(error.message), true);
  }
}
