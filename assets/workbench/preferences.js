const preferencesByView = new WeakMap();
function currentPreferences() { return preferencesByView.get(state.docs); }

async function loadPreferences() {
  const id = state.activeId, docs = state.docs;
  renderShortcuts();
  if (!id) return null;
  let pref = currentPreferences();
  if (!pref) {
    pref = { id, favorites: [], commands: [], queries: [], restore: "off", width: "auto", ready: false };
    preferencesByView.set(docs, pref);
    pref.loading = callTool("remote_workspace_preferences", { workspaceId: id, readView: true })
      .then(({ view = {} }) => {
        Object.assign(pref, view, { ready: true, queries: view.session?.queries || [] });
        if (view.session?.recent) recentFiles.set(docs, view.session.recent);
      }).catch(() => { preferencesByView.delete(docs); });
  }
  await pref.loading;
  if (docs !== state.docs || id !== state.activeId || !pref.ready) return null;
  renderShortcuts();
  return pref;
}

function savePreferences(pref, patch) {
  const job = preferenceQueue.catch(() => {}).then(() =>
    callTool("remote_workspace_preferences", { workspaceId: pref.id, view: patch }));
  preferenceQueue = job.catch(() => {});
  return job.then(() => {
    Object.assign(pref, patch);
    if (pref === currentPreferences()) renderShortcuts();
  }).catch(error => { if (pref === currentPreferences()) toast(textError(error), true); });
}

async function configureWorkspace() {
  const pref = await loadPreferences();
  if (!pref) return;
  const answer = await openModal({ title: t("Workspace preferences"), message: t("Local session notice"), fields: [
    { type: "select", name: "restore", value: pref.restore, label: t("Restore on connection"),
      options: [["off", "Off"], ["tree", "Tree only"], ["files", "Tree and files"]].map(([value, label]) => ({ value, label: t(label) })) },
    { type: "select", name: "width", value: pref.width, label: t("Sidebar width"),
      options: [["auto", "Auto"], ["narrow", "Narrow"], ["wide", "Wide"]].map(([value, label]) => ({ value, label: t(label) })) },
  ] });
  if (!answer || pref !== currentPreferences()) return;
  await savePreferences(pref, answer.values);
  if (pref.restore === "off") { pref.queries = []; pref.session = null; renderShortcuts(); }
  saveSessionSoon(true);
}

function saveSessionSoon(now = false) {
  const pref = currentPreferences();
  if (!pref?.ready || !pref.restored || pref.restoring || pref.restore === "off" || !activeConnection()?.connected) return;
  clearTimeout(pref.timer);
  if (!now) {
    pref.timer = setTimeout(() => { if (currentPreferences() === pref) saveSessionSoon(true); }, 800);
    return;
  }
  const doc = activeDoc();
  const files = pref.restore === "files" ? [...state.docs.values()].filter(d => !d.readOnlyBinary && !d.range)
    .map(d => d.path) : [];
  const active = files.includes(doc?.path) ? doc.path : "";
  const session = {
    dirs: [...state.nodes].filter(([path, node]) => path !== "." && node.expanded).slice(0, 24).map(([path]) => path),
    files: files.filter(p => p !== active).slice(0, active ? 7 : 8).concat(active ? [active] : []),
    recent: recentFiles.get(state.docs) || [], queries: pref.queries, active,
    source: doc?.view === "source", cursor: $("editor").selectionStart || 0,
    scroll: Math.max(0, Math.round($(doc?.view === "source" ? "editor" : "preview").scrollTop)),
    treeScroll: Math.max(0, Math.round($("tree").scrollTop)),
  };
  if (JSON.stringify(session) !== JSON.stringify(pref.session)) void savePreferences(pref, { session });
}
for (const id of ["editor", "preview", "tree"]) {
  $(id).addEventListener("scroll", () => saveSessionSoon(), { passive: true });
}
for (const event of ["keyup", "pointerup", "select"]) $("editor").addEventListener(event, () => saveSessionSoon());
document.addEventListener("visibilitychange", () => { if (document.hidden) saveSessionSoon(true); });

async function restoreSession() {
  const current = captureView();
  const pref = await loadPreferences();
  if (!current() || !pref || pref.restored || !activeConnection()?.connected) return;
  pref.restored = true;
  const saved = pref.session;
  if (pref.restore === "off" || !saved || state.docs.size) return;
  pref.restoring = true;
  let sequence = openSequence;
  const valid = () => current() && sequence === openSequence && activeConnection()?.connected;
  try {
    for (const path of saved.dirs || []) {
      if (!valid()) return;
      nodeFor(path).expanded = true;
      await loadDirectory(path);
    }
    if (!valid()) return;
    $("tree").scrollTop = saved.treeScroll || 0;
    if (pref.restore !== "files") return;
    for (const path of saved.files || []) {
      if (!valid()) return;
      sequence++;
      const doc = await openFile(path, false);
      if (!valid()) return;
      if (doc && !doc.readOnlyBinary && saved.active === path) {
        doc.view = saved.source ? "source" : "preview";
        renderEditor();
        if (saved.source) $("editor").setSelectionRange(saved.cursor, saved.cursor);
        $(saved.source ? "editor" : "preview").scrollTop = saved.scroll || 0;
      }
    }
  } finally { pref.restoring = false; }
}

async function toggleFavorite(path, directory) {
  const pref = await loadPreferences();
  if (!pref) return;
  const favorites = pref.favorites.filter(f => f.path !== path);
  if (favorites.length === pref.favorites.length) favorites.push({ path, directory });
  await savePreferences(pref, { favorites });
}

async function saveCommand(cwd) {
  const pref = await loadPreferences();
  if (!pref) return;
  const answer = await openModal({ title: t("Save command"), message: t("Local command notice"), fields: [
    { name: "label", label: t("Name") }, { name: "cwd", label: t("Working directory"), value: cwd },
    { name: "command", label: t("Command"), placeholder: "make lint" },
  ] });
  if (!answer || pref !== currentPreferences()) return;
  const item = answer.values;
  if (!item.label.trim() || !item.command.trim() || !item.cwd.trim()) return;
  if (item.cwd.startsWith("/") || item.cwd.includes("\\") || item.cwd.split("/").includes("..")) {
    return toast(t("Use a workspace-relative path"), true);
  }
  await savePreferences(pref, { commands: [...pref.commands, item] });
}

async function runCommandTemplate(item) {
  const current = captureView();
  const term = activeTerminal();
  if ((state.policy?.mode || activeConnection()?.policyMode) === "read-only") return toast(t("Read-only"), true);
  if (!activeConnection()?.connected) return toast(t("Reconnect before opening remote files."), true);
  const modes = [{ value: "job", label: t("Background tasks") }, { value: "new", label: t("New terminal") }];
  if (term) modes.push({ value: "current", label: t("Current terminal (uses its own directory)") });
  const answer = await openModal({ title: t("Run command"), message: item.cwd + "\n" + item.command,
    fields: [{ name: "mode", type: "select", label: t("Run in"), options: modes }], confirmText: t("Run command") });
  if (!answer || !current() || !activeConnection()?.connected) return;
  if (answer.values.mode === "job") {
    try {
      await callTool("remote_exec_start", { workspaceId: state.activeId, command: item.command, cwd: item.cwd, label: item.label });
      if (current()) { state.service.tab = "tasks"; setServicePanelVisible(true); }
    } catch (error) { if (current()) toast(textError(error), true); }
  } else {
    const target = answer.values.mode === "new" ? await createTerminalFlow(item.cwd) : term;
    if (!target || !current() || !state.terminals.has(target.id)) return;
    selectTerminal(target.id);
    sendTerminalInput(item.command + "\r", target);
  }
}

function renderShortcuts() {
  const pref = currentPreferences();
  const list = $("shortcutList");
  list.replaceChildren();
  $("app").dataset.width = pref?.width || "auto";
  $("workspaceShortcuts").hidden = true;
  if (!pref?.ready) return;
  $("shortcutHeading").textContent = t("Favorites and commands");
  function row(title, open, remove) {
    const line = document.createElement("div");
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = button.title = title;
    button.onclick = open;
    const clear = document.createElement("button");
    clear.type = "button";
    clear.textContent = "×";
    clear.title = t("Remove");
    clear.onclick = remove;
    line.append(button, clear);
    list.append(line);
  }
  for (const f of pref.favorites) row((f.directory ? "▸ " : "★ ") + f.path,
    () => f.directory ? revealDirectory(f.path) : openFile(f.path), () => toggleFavorite(f.path, f.directory));
  for (const item of pref.commands) row("> " + item.label, () => runCommandTemplate(item), () =>
    savePreferences(pref, { commands: pref.commands.filter(value => value !== item) }));
  for (const q of pref.queries) row("⌕ " + q, () => {
    focusSearch("content"); $("searchInput").value = q;
  }, () => { pref.queries = pref.queries.filter(value => value !== q); renderShortcuts(); saveSessionSoon(true); });
  $("workspaceShortcuts").hidden = !list.childElementCount;
}
