function closePickerFlow() {
  clearPickerCompletions();
  state.picker.open = false;
  state.picker.busy = false;
  state.picker.error = null;
  $("pickerBackdrop").hidden = true;
  renderConnectionControls();
}

function clearPickerCompletions() {
  state.picker.completionToken += 1;
  if (state.picker.completionTimer) {
    clearTimeout(state.picker.completionTimer);
    state.picker.completionTimer = null;
  }
  state.picker.completions = [];
  $("pickerPathSuggestions").replaceChildren();
}

function schedulePickerCompletions() {
  state.picker.completionToken += 1;
  const token = state.picker.completionToken;
  if (state.picker.completionTimer) clearTimeout(state.picker.completionTimer);
  state.picker.completionTimer = setTimeout(() => {
    state.picker.completionTimer = null;
    void updatePickerCompletions(token);
  }, 180);
}

async function updatePickerCompletions(token) {
  const connection = activeConnection();
  const input = $("pickerPathInput").value;
  const list = $("pickerPathSuggestions");
  if (
    token !== state.picker.completionToken ||
    !connection?.connected ||
    state.picker.busy ||
    !input ||
    input.startsWith("~") ||
    input.endsWith("/") && input === "/"
  ) {
    list.replaceChildren();
    return;
  }
  try {
    const result = await callTool("remote_path_complete", {
      connectionId: connection.workspaceId || connection.id,
      prefix: input,
      includeHidden: true,
      caseSensitive: false,
      limit: 30,
    });
    if (token !== state.picker.completionToken || !state.picker.open) return;
    const root = String(connection.rootReal || connection.root || "/").replace(/\/+$/u, "");
    const absoluteInput = input.startsWith("/");
    const suggestions = (result.entries || []).slice(0, 30).map((entry) => {
      let value = absoluteInput
        ? `${root === "" ? "" : root}/${String(entry.path || entry.name || "").replace(/^\/+/u, "")}`
        : String(entry.insertText || entry.path || entry.name || "");
      if (entry.directory && value && !value.endsWith("/")) value += "/";
      return value;
    }).filter(Boolean);
    state.picker.completions = [...new Set(suggestions)];
    list.replaceChildren();
    for (const value of state.picker.completions) {
      const option = document.createElement("option");
      option.value = value;
      list.appendChild(option);
    }
  } catch {
    if (token === state.picker.completionToken) {
      state.picker.completions = [];
      list.replaceChildren();
    }
  }
}

function pickerHostValue() {
  if (state.activeId) return `connection:${state.activeId}`;
  if (state.connections[0]) return `connection:${state.connections[0].id}`;
  if (state.sshAliases[0]) return `alias:${state.sshAliases[0]}`;
  return "";
}

function renderPicker() {
  if (!state.picker.open) return;
  const current = activeConnection();
  const select = $("pickerHostSelect");
  const selectedValue = state.picker.hostValue || pickerHostValue();
  select.replaceChildren();
  const placeholder = document.createElement("option");
  placeholder.value = "";
  placeholder.textContent = state.connections.length || state.sshAliases.length
    ? t("Choose an SSH host...")
    : t("No SSH hosts found");
  select.appendChild(placeholder);
  for (const connection of state.connections) {
    const option = document.createElement("option");
    option.value = `connection:${connection.id}`;
    option.textContent = connection.name;
    select.appendChild(option);
  }
  for (const alias of state.sshAliases) {
    if (savedConnectionForAlias(alias)) continue;
    const option = document.createElement("option");
    option.value = `alias:${alias}`;
    option.textContent = `${alias} ${t("(SSH config)")}`;
    select.appendChild(option);
  }
  const manual = document.createElement("option");
  manual.value = "__manual__";
  manual.textContent = t("Add another SSH host...");
  select.appendChild(manual);
  select.value = selectedValue;
  select.disabled = state.picker.busy;
  const stateText = $("pickerHostState");
  stateText.className = `picker-host-state${current?.connected ? " online" : ""}`;
  stateText.textContent = state.picker.busy
    ? t("Connecting to {host}... please wait", { host: current?.host || "" })
    : current?.connected
      ? `● ${t("Connected")}`
      : current
        ? t("Offline")
        : "";

  const pathInput = $("pickerPathInput");
  if (state.picker.listing?.path && document.activeElement !== pathInput && !state.picker.busy) {
    pathInput.value = state.picker.listing.path;
  }
  pathInput.disabled = state.picker.busy || !current?.connected;
  $("pickerGoButton").disabled = state.picker.busy || !current?.connected;

  const crumbs = $("pickerCrumbs");
  crumbs.replaceChildren();
  const listingPath = state.picker.listing?.path || "";
  if (listingPath) {
    const segments = listingPath.split("/").filter(Boolean);
    const rootButton = document.createElement("button");
    rootButton.type = "button";
    rootButton.textContent = "/";
    rootButton.addEventListener("click", () => void loadPickerDirectory("/"));
    crumbs.appendChild(rootButton);
    let accumulated = "";
    for (const segment of segments) {
      accumulated += `/${segment}`;
      const separator = document.createElement("span");
      separator.textContent = "›";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = segment;
      const target = accumulated;
      button.addEventListener("click", () => void loadPickerDirectory(target));
      crumbs.append(separator, button);
    }
  }

  const folders = $("pickerFolders");
  folders.replaceChildren();
  if (state.picker.busy) {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = listingPath
      ? t("Reading remote folders at {path}...", { path: listingPath })
      : t("Connecting to {host}... please wait", { host: current?.host || "" });
    folders.appendChild(note);
  } else if (!state.picker.listing) {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = t("Choose a host to browse its folders");
    folders.appendChild(note);
  } else {
    const listing = state.picker.listing;
    if (listing.parent) {
      const parent = document.createElement("button");
      parent.type = "button";
      parent.className = "folder-row parent";
      const icon = document.createElement("span");
      icon.appendChild(iconSvg("folder"));
      const name = document.createElement("span");
      name.className = "grow";
      name.textContent = "..";
      const meta = document.createElement("span");
      meta.className = "muted";
      meta.textContent = t("Parent folder");
      parent.append(icon, name, meta);
      parent.addEventListener("click", () => void loadPickerDirectory(listing.parent));
      folders.appendChild(parent);
    }
    if (!listing.directories.length) {
      const note = document.createElement("div");
      note.className = "tree-note";
      note.textContent = t("No subfolders here");
      folders.appendChild(note);
    }
    for (const entry of listing.directories) {
      const row = document.createElement("button");
      row.type = "button";
      row.className = "folder-row";
      const icon = document.createElement("span");
      icon.appendChild(iconSvg("folder"));
      const name = document.createElement("span");
      name.className = "grow";
      name.textContent = entry.name;
      row.append(icon, name);
      row.addEventListener("click", () => void loadPickerDirectory(entry.path));
      folders.appendChild(row);
    }
  }
  const error = $("pickerError");
  error.hidden = !state.picker.error;
  error.textContent = state.picker.error || "";
  $("pickerNote").textContent = `${t("Click a folder to enter it. Paste a deep path and press Enter to jump directly.")} ${t("Confirming saves both the connection and workspace.")}`;
  const unavailable = state.picker.busy || !state.picker.listing;
  $("pickerSaveOnly").disabled = unavailable;
  $("pickerUseButton").disabled = unavailable;
}

async function loadPickerDirectory(inputPath) {
  const connection = activeConnection();
  if (!connection?.connected || state.picker.busy) return;
  state.picker.busy = true;
  state.picker.error = null;
  renderPicker();
  setStatus(t("Reading remote folders at {path}...", { path: inputPath || "~" }));
  try {
    const listing = await callTool("remote_browse_directories", {
      connectionId: connection.connectionId || connection.id,
      path: inputPath || "~",
    });
    if (!state.picker.open) return;
    state.picker.listing = listing;
    state.picker.connectionId = connection.id;
    state.picker.hostValue = `connection:${connection.id}`;
    $("pickerPathInput").value = listing.path;
  } catch (error) {
    state.picker.error = textError(error);
  } finally {
    state.picker.busy = false;
    if (state.picker.open) renderPicker();
    setStatus(t("Ready"));
  }
}

async function activatePickerHost(value) {
  if (!value || state.picker.busy) return;
  if (value === "__manual__") {
    closePickerFlow();
    await addConnectionFlow();
    return;
  }
  state.picker.hostValue = value;
  state.picker.busy = true;
  state.picker.error = null;
  state.picker.listing = null;
  renderPicker();
  try {
    let connection;
    if (value.startsWith("alias:")) {
      const alias = value.slice("alias:".length);
      connection = savedConnectionForAlias(alias);
      if (!connection) {
        setStatus(t("Importing {alias}...", { alias }));
        const added = await callTool("remote_add_connection", {
          name: alias,
          host: alias,
          useSshConfig: true,
        });
        await reloadConnections();
        connection = added.connection;
      }
    } else if (value.startsWith("connection:")) {
      connection = state.connections.find((item) => item.id === value.slice("connection:".length));
    }
    if (!connection) throw new Error(t("No SSH hosts found"));
    const changed = state.activeId !== connection.id;
    if (changed) await switchWorkspace(connection.id);
    state.activeId = connection.id;
    state.picker.connectionId = connection.id;
    state.picker.hostValue = `connection:${connection.id}`;
    hideBanner();
    renderConnectionControls();
    if (!connection.connected) {
      await connectActive();
      connection = activeConnection();
      if (!connection?.connected) {
        closePickerFlow();
        return;
      }
    }
    state.picker.busy = false;
    await loadPickerDirectory(connection.rootReal || connection.root || "~");
  } catch (error) {
    state.picker.error = textError(error);
    setStatus(t("Ready"));
  } finally {
    state.picker.busy = false;
    if (state.picker.open) renderPicker();
    renderConnectionControls();
  }
}

async function goPickerPath() {
  const value = $("pickerPathInput").value.trim();
  if (!value) return;
  await loadPickerDirectory(value);
}

async function applyPickerWorkspace(connectAfter) {
  const connection = activeConnection();
  if (!connection || !state.picker.listing || state.picker.busy) return;
  const typedPath = $("pickerPathInput").value.trim();
  if (typedPath && typedPath !== state.picker.listing.path) {
    await loadPickerDirectory(typedPath);
    if (state.picker.error || !state.picker.listing) return;
  }
  const selected = state.picker.listing?.path;
  if (!selected) return;
  state.picker.busy = true;
  state.picker.error = null;
  renderPicker();
  setStatus(t("Switching workspace to {path}...", { path: selected }));
  try {
    const added = await callTool("remote_add_workspace", {
      connectionId: connection.connectionId || connection.id,
      root: selected,
      name: basename(selected),
    });
    state.closedWorkspaceIds.delete(added.workspace?.id);
    await reloadConnections();
    const target = state.connections.find((item) =>
      item.id === added.workspace?.id ||
      ((item.connectionId || item.id) === (connection.connectionId || connection.id) &&
        (item.root || "") === selected),
    );
    if (target) await switchWorkspace(target.id);
    closePickerFlow();
    if (connectAfter) await connectActive();
    else {
      setStatus(t("Connection saved"));
      await publishWorkspaceContext();
    }
  } catch (error) {
    state.picker.busy = false;
    state.picker.error = textError(error);
    if (state.picker.open) renderPicker();
    setStatus(t("Ready"));
  }
}

async function openPickerFlow() {
  if (state.busy) return;
  await scanSshHosts({ reason: "picker" }).catch(() => {});
  clearPickerCompletions();
  state.picker.open = true;
  state.picker.busy = false;
  state.picker.error = null;
  state.picker.listing = null;
  state.picker.connectionId = state.activeId;
  const value = pickerHostValue();
  state.picker.hostValue = value;
  const current = activeConnection();
  $("pickerPathInput").value = current?.connected ? current.rootReal || current.root || "~" : "~";
  $("pickerBackdrop").hidden = false;
  renderPicker();
  if (value) await activatePickerHost(value);
  else $("pickerHostSelect").focus();
}

async function addConnectionFlow() {
  const answer = await openModal({
    title: t("Manual SSH connection"),
    message: t("For servers not listed in ~/.ssh/config. Leave the workspace root empty to use the remote home directory automatically. Passwords and passphrases are never saved to disk."),
    fields: [
      { name: "name", label: t("Display name"), placeholder: t("My server") },
      { name: "host", label: t("Hostname or SSH config alias"), placeholder: "prod-box" },
      { name: "port", label: t("Port (optional)"), placeholder: t("22 or from ~/.ssh/config") },
      { name: "username", label: t("User (optional)"), placeholder: t("From ~/.ssh/config") },
      { name: "root", label: t("Remote workspace root (optional)"), placeholder: t("Blank = remote home directory") },
      { name: "identityFile", label: t("Private key file (optional)"), placeholder: "~/.ssh/id_ed25519" },
    ],
    confirmText: t("Add connection"),
  });
  if (!answer) return;
  const values = answer.values;
  if (!values.host.trim()) {
    toast(t("Host is required"), true);
    return;
  }
  try {
    const result = await callTool("remote_add_connection", {
      name: values.name.trim() || undefined,
      host: values.host.trim(),
      port: values.port.trim() ? Number(values.port) : undefined,
      username: values.username.trim() || undefined,
      root: values.root.trim() || undefined,
      identityFile: values.identityFile.trim() || undefined,
      useSshConfig: true,
    });
    await reloadConnections();
    await switchWorkspace(result.connection.id);
    renderConnectionControls();
    await connectActive();
  } catch (error) {
    toast(textError(error), true);
  }
}

function profileHasEdits(connection) {
  const id = connection.connectionId || connection.id;
  return state.connections.some(item => {
    if ((item.connectionId || item.id) !== id) return false;
    const docs = item.id === state.activeId ? state.docs : state.workspaceViews.get(item.id)?.docs;
    return docs && [...docs.values()].some(doc => docIsDirty(doc) || doc.saving);
  });
}

async function editConnectionFlow() {
  const connection = activeConnection();
  if (!connection) return;
  if (profileHasEdits(connection)) return toast(t("Save edits in all workspaces using this connection first."), true);
  const answer = await openModal({
    title: t("Edit SSH connection"),
    message: t("Saving changes disconnects the current session. Passwords and passphrases are never saved to disk."),
    fields: [
      { name: "name", label: t("Display name"), value: connection.name || "" },
      { name: "host", label: t("Hostname or SSH config alias"), value: connection.host || "" },
      { name: "port", label: t("Port (optional)"), value: connection.port ?? "" },
      { name: "username", label: t("User (optional)"), value: connection.username || "" },
      { name: "root", label: t("Remote workspace root (optional)"), value: connection.root || "", placeholder: t("Blank = remote home directory") },
      { name: "identityFile", label: t("Private key file (optional)"), value: connection.identityFile || "" },
    ],
    confirmText: t("Save connection"),
  });
  if (!answer) return;
  const values = answer.values;
  if (!values.host.trim()) {
    toast(t("Host is required"), true);
    return;
  }
  const wasConnected = Boolean(connection.connected);
  try {
    await callTool("remote_update_connection", {
      connectionId: connection.connectionId || connection.id,
      name: values.name.trim(),
      host: values.host.trim(),
      port: values.port.trim() ? Number(values.port) : undefined,
      username: values.username.trim(),
      root: values.root.trim(),
      identityFile: values.identityFile.trim(),
    });
    await reloadConnections();
    state.activeId = connection.id;
    resetWorkspace();
    renderConnectionControls();
    if (wasConnected) await connectActive();
    else setStatus(t("Connection saved"));
  } catch (error) {
    toast(textError(error), true);
  }
}

async function removeConnectionFlow() {
  const connection = activeConnection();
  if (!connection) return;
  if (profileHasEdits(connection)) return toast(t("Save edits in all workspaces using this connection first."), true);
  const connectionId = connection.connectionId || connection.id;
  const workspaceCount = state.connections.filter(
    (item) => (item.connectionId || item.id) === connectionId,
  ).length;
  const answer = await openModal({
    title: t("Remove SSH connection?"),
    message: t("Removing {name} ({host}) also removes {count} saved workspace(s) from this plugin. Remote files are not changed.", {
      name: connection.name,
      host: connection.host,
      count: workspaceCount,
    }),
    confirmText: t("Remove profile"),
    danger: true,
  });
  if (!answer) return;
  try {
    await callTool("remote_remove_connection", {
      connectionId,
      confirm: true,
    });
    for (const item of state.connections) {
      if ((item.connectionId || item.id) === connectionId) state.workspaceViews.delete(item.id);
    }
    state.activeId = null;
    await reloadConnections();
    if (!state.activeId) resetWorkspace();
    else { syncSearchUi(); renderTree(); renderTabs(); renderEditor(); renderTerminalUi(); }
    hideBanner();
    setStatus(t("Connection profile removed"));
    renderConnectionControls();
    await publishWorkspaceContext();
  } catch (error) {
    toast(textError(error), true);
  }
}
