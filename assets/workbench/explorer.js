function setDirectoryPage(node, result) {
  node.cursor = result.cursor ?? null;
  node.entryCount = result.count ?? (result.hasMore ? null : node.entries.length);
  node.directoryMtimeMs = result.directoryMtimeMs;
  node.streamed = result.hasMore || (result.order === "server" && node.entries.length > 200);
  node.entriesSignature = directoryEntriesSignature(node.entries);
}

async function loadDirectory(path, { force = false } = {}) {
  const connection = activeConnection();
  if (!connection?.connected) return;
  const current = captureView();
  const node = nodeFor(path);
  if (node.loading || (!force && node.loaded)) return;
  node.loading = true;
  node.error = null;
  if (!node.loaded) renderTree();
  try {
    const result = await callTool("remote_list_directory", {
      workspaceId: connection.workspaceId || connection.id,
      path,
      limit: Math.min(2000, Math.max(200, state.treeDirectoryLimits.get(path) || 200)),
      includeHidden: true,
    });
    if (!current() || state.nodes.get(path) !== node) return;
    node.entries = result.entries || [];
    setDirectoryPage(node, result);
    node.loaded = true;
  } catch (error) {
    if (!current() || state.nodes.get(path) !== node) return;
    if (!node.loaded) node.error = error;
    toast(textError(error), true);
  } finally {
    node.loading = false;
    if (current()) renderTree();
  }
}

function selectPath(path) {
  state.selectedPath = path;
  renderTree();
  renderConnectionControls();
}

async function toggleDirectory(path) {
  const node = nodeFor(path);
  if (!node.loaded) await loadDirectory(path);
  node.expanded = !node.expanded;
  saveSessionSoon();
  renderTree();
}

function directoryEntriesSignature(entries) {
  let signature = "";
  for (const entry of entries || []) {
    signature += JSON.stringify([
      entry.name,
      entry.path,
      entry.type,
      entry.isDirectory === true,
      entry.size ?? null,
      entry.mtimeMs ?? null,
      entry.permissions ?? null,
      entry.linkTarget ?? null,
    ]) + "\n";
  }
  return signature;
}

function treeRowSignature(entry, depth) {
  const expanded = entry.isDirectory && nodeFor(entry.path).expanded === true;
  return JSON.stringify([
    entry.path,
    entry.name,
    entry.type,
    entry.isDirectory === true,
    entry.size ?? null,
    entry.mtimeMs ?? null,
    entry.permissions ?? null,
    entry.linkTarget ?? null,
    depth,
    expanded,
  ]);
}

function reconcileTreeContents(tree, desired) {
  for (let index = 0; index < desired.length; index += 1) {
    const current = tree.children[index] || null;
    if (current !== desired[index]) tree.insertBefore(desired[index], current);
  }
  while (tree.children.length > desired.length) {
    tree.lastElementChild.remove();
  }
}

function fileIconMeta(filename) {
  const lower = String(filename || "").toLowerCase();
  const ext = lower.includes(".") ? lower.split(".").pop() : "";
  if (["sv", "svh", "svi", "svp", "v", "vh", "veo"].includes(ext)) return { icon: "fileChip", tone: "ext-hdl" };
  if (["sh", "bash", "zsh", "tcl", "py", "pyw", "mk"].includes(ext) || lower === "makefile") return { icon: "fileScript", tone: "ext-script" };
  if (["md", "markdown", "mdown", "mkd", "txt", "rst"].includes(ext)) return { icon: "fileDoc", tone: "ext-doc" };
  if (lower.startsWith(".git")) return { icon: "fileGit", tone: "ext-git" };
  if (["json", "jsonc", "toml", "yml", "yaml", "xml", "ini", "cfg", "conf"].includes(ext) || lower.startsWith(".env")) return { icon: "fileConfig", tone: "ext-config" };
  if (["db", "sqlite", "sqlite3", "bin", "dat"].includes(ext)) return { icon: "fileDb", tone: "ext-db" };
  if (["log", "out", "rpt", "err", "trace"].includes(ext)) return { icon: "fileLog", tone: "ext-log" };
  if (["js", "mjs", "cjs", "jsx", "ts", "tsx", "c", "h", "cc", "cpp", "hpp", "rs", "go", "java", "css", "scss", "html", "htm", "vue", "sql"].includes(ext)) return { icon: "fileCode", tone: "ext-code" };
  return { icon: "file", tone: "" };
}

function createTreeRow(entry, depth, existingRows) {
  const signature = treeRowSignature(entry, depth);
  const existing = existingRows.get(entry.path);
  if (existing && existing.dataset.renderSignature === signature) {
    existing.classList.toggle("selected", state.selectedPath === entry.path);
    return existing;
  }
  const row = document.createElement("div");
  row.className = `tree-row${state.selectedPath === entry.path ? " selected" : ""}`;
  row.dataset.path = entry.path;
  row.dataset.renderSignature = signature;
  row.setAttribute("role", "treeitem");
  row.style.setProperty("--tree-depth", String(depth));
  row.style.paddingLeft = `${6 + depth * 12}px`;
  const twisty = document.createElement("button");
  twisty.className = "twisty";
  twisty.type = "button";
  if (entry.isDirectory) {
    twisty.appendChild(iconSvg(nodeFor(entry.path).expanded ? "chevronDown" : "chevronRight"));
  } else {
    twisty.classList.add("spacer");
  }
  twisty.disabled = !entry.isDirectory;
  twisty.setAttribute("aria-label", entry.isDirectory ? t("Toggle folder") : "");
  twisty.addEventListener("click", (event) => {
    event.stopPropagation();
    void toggleDirectory(entry.path);
  });
  const label = document.createElement("button");
  label.className = "file-label";
  label.type = "button";
  const fileMeta = entry.isDirectory || entry.type === "symlink" ? null : fileIconMeta(entry.name);
  const icon = document.createElement("span");
  icon.className = `file-icon${entry.isDirectory ? " directory" : entry.type === "symlink" ? " symlink" : fileMeta?.tone ? ` ${fileMeta.tone}` : ""}`;
  icon.appendChild(
    iconSvg(
      entry.isDirectory
        ? nodeFor(entry.path).expanded
          ? "folderOpen"
          : "folder"
        : entry.type === "symlink"
          ? "link"
          : fileMeta.icon,
    ),
  );
  const name = document.createElement("span");
  name.className = "file-name";
  name.textContent = entry.name;
  label.append(icon, name);
  label.addEventListener("click", () => {
    selectPath(entry.path);
    if (entry.isDirectory) void toggleDirectory(entry.path);
    else if (entry.type === "file") void openFile(entry.path);
    else toast(t("Symlink selected; use the context menu to manage it"), false);
  });
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    selectPath(entry.path);
    openTreeContextMenu(event.clientX, event.clientY, entry);
  });
  row.append(twisty, label);
  return row;
}

function appendFolder(desired, path, depth, existingRows) {
  const pageSize = 200;
  const node = nodeFor(path);
  const entries = node.entries || [];
  const limit = Math.max(pageSize, Number(state.treeDirectoryLimits.get(path)) || pageSize);
  for (const entry of entries.slice(0, limit)) {
    desired.push(createTreeRow(entry, depth, existingRows));
    if (entry.isDirectory && nodeFor(entry.path).expanded) {
      appendFolder(desired, entry.path, depth + 1, existingRows);
    }
  }
  const remaining = Math.max(entries.length, node.entryCount || 0) - Math.min(entries.length, limit);
  if (remaining > 0 || node.cursor) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "tree-note tree-more";
    more.style.paddingLeft = `${6 + depth * 12}px`;
    more.textContent = node.cursor ? t("Load more files") : t("Load more files ({count} remaining)", { count: remaining });
    more.disabled = node.loading;
    more.addEventListener("click", async () => {
      if (node.loading) return;
      const current = captureView();
      if (entries.length <= limit && (node.cursor || node.entryCount > entries.length)) {
        node.loading = true;
        more.disabled = true;
        try {
          const page = await callTool("remote_list_directory", {
            workspaceId: state.activeId, path, ...(node.cursor ? { cursor: node.cursor } : { offset: entries.length }),
            limit: pageSize, includeHidden: true,
          });
          if (!current() || node.entries !== entries) return;
          const known = new Set(entries.map(item => item.path));
          if ((!node.cursor && page.count !== node.entryCount) || page.entries.some(item => known.has(item.path))) {
            node.loaded = false;
            node.loading = false;
            await loadDirectory(path);
            return;
          }
          node.entries = entries.concat(page.entries);
          setDirectoryPage(node, page);
        } catch (error) {
          if (current() && error.code === "DIRECTORY_CURSOR_EXPIRED" && node.entries === entries) {
            node.loading = node.loaded = false;
            state.treeDirectoryLimits.set(path, Math.min(2000, limit + pageSize));
            await loadDirectory(path);
          } else if (current()) toast(textError(error), true);
          return;
        } finally {
          node.loading = false;
          more.disabled = false;
        }
      }
      state.treeDirectoryLimits.set(path, limit + pageSize);
      renderTree();
    });
    desired.push(more);
  }
}

function renderTree() {
  const tree = $("tree");
  const scrollTop = tree.scrollTop;
  const existingRows = new Map();
  for (const row of tree.children) {
    if (row.classList?.contains("tree-row") && row.dataset.path) {
      existingRows.set(row.dataset.path, row);
    }
  }
  const desired = [];
  if (state.refreshIncomplete) {
    const notice = document.createElement("div");
    notice.className = "tree-note refresh-warning";
    notice.textContent = t("Remote change check was incomplete; some changes may not be visible yet.");
    notice.title = state.refreshNotice || "";
    desired.push(notice);
  }
  const connection = activeConnection();
  if (!connection) {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = t("Select an SSH host to open its remote workspace.");
    const hint = document.createElement("span");
    hint.className = "hint";
    hint.textContent = t("Right-click files or empty space to manage them.");
    note.appendChild(hint);
    desired.push(note);
    reconcileTreeContents(tree, desired);
    return;
  }
  const online = connectionState(connection) === "connected" && Boolean(connection.connected);
  tree.classList.toggle("offline", !online);
  const root = nodeFor(".");
  if (!root.loaded && !root.loading && !root.error) {
    if (online) {
      const note = document.createElement("div");
      note.className = "tree-note";
      note.textContent = t("Loading remote directory...");
      desired.push(note);
      reconcileTreeContents(tree, desired);
      void loadDirectory(".");
    } else {
      const note = document.createElement("div");
      note.className = "tree-note";
      note.textContent = t("Disconnected. Reconnect to open remote files.");
      desired.push(note);
      reconcileTreeContents(tree, desired);
    }
    return;
  }
  if (root.loading && !root.loaded) {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = t("Loading remote directory...");
    desired.push(note);
    reconcileTreeContents(tree, desired);
    return;
  }
  if (root.error) {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = textError(root.error);
    desired.push(note);
    reconcileTreeContents(tree, desired);
    return;
  }
  if (!root.entries.length && !root.cursor) {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = t("This remote folder is empty. Right-click here to create a file or folder, or upload files.");
    desired.push(note);
    reconcileTreeContents(tree, desired);
    return;
  }
  appendFolder(desired, ".", 0, existingRows);
  reconcileTreeContents(tree, desired);
  tree.scrollTop = scrollTop;
}
