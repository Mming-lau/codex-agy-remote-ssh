const state = {
  connections: [],
  sshAliases: [],
  activeId: null,
  policy: null,
  treeDirectoryLimits: new Map(),
  workspaceViews: new Map(),
  closedWorkspaceIds: new Set(),
  pendingAlias: null,
  nodes: new Map(),
  selectedPath: null,
  docs: new Map(),
  activePath: null,
  tabOrder: [],
  searchResults: [],
  searchActive: false,
  searchJob: null,
  refreshIncomplete: false,
  refreshNotice: null,
  autoRefreshIdleCycles: 0,
  autoRefreshLastWakeAt: 0,
  searchOptions: {
    caseSensitive: false,
    includeHidden: false,
    useDefaultIgnores: true,
  },
  busy: false,
  picker: {
    open: false,
    busy: false,
    connectionId: null,
    listing: null,
    error: null,
    completionToken: 0,
    completionTimer: null,
    completions: [],
  },
  terminals: new Map(),
  terminalOrder: [],
  activeTerminalId: null,
  terminalVisible: false,
  terminalDocked: false,
  terminalDockHeight: null,
  nextTerminalNumber: 1,
  git: {
    visible: false,
    view: "status",
    scope: "worktree",
    loading: false,
    error: null,
    status: null,
    diff: null,
    log: null,
    branches: null,
    checkoutTarget: null,
    checkouts: null,
    checkoutsAnchorWorkspaceId: null,
    checkoutRequestToken: 0,
    stale: true,
    requestToken: 0,
  },
  service: {
    visible: false,
    tab: "tasks",
    loading: false,
    error: null,
    data: {},
    requestToken: 0,
  },
  transfer: null,
  manualDisconnected: new Set(),
  reconnectInFlight: false,
  statusPollTimer: null,
  statusPollInFlight: false,
  autoRefreshTimer: null,
  autoRefreshInFlight: false,
  autoRefreshGeneration: 0,
  terminalPollTimer: null,
  terminalPollInFlight: false,
};
let bannerKind = null;
let statusMessage = { source: "Ready", vars: {} };
let bannerMessage = null;
let bannerActionMessage = null;

const nodeFor = (path) => {
  if (!state.nodes.has(path)) {
    state.nodes.set(path, {
      loaded: false,
      expanded: false,
      entries: [],
      entriesSignature: null,
      loading: false,
      error: null,
    });
  }
  return state.nodes.get(path);
};

// A view owns its document map, even when two roots share an SSH connection.
function captureView() {
  const { activeId, docs } = state;
  return () => state.activeId === activeId && state.docs === docs;
}

function activeConnection() {
  return state.connections.find((item) => item.id === state.activeId) || null;
}

function captureWorkspaceView() {
  if (!state.activeId) return;
  const tree = $("tree");
  const editor = $("editor");
  state.workspaceViews.set(state.activeId, {
    nodes: state.nodes,
    treeDirectoryLimits: state.treeDirectoryLimits,
    selectedPath: state.selectedPath,
    docs: state.docs,
    activePath: state.activePath,
    tabOrder: state.tabOrder,
    searchResults: state.searchResults,
    searchActive: state.searchActive,
    searchJob: state.searchJob,
    refreshIncomplete: state.refreshIncomplete,
    refreshNotice: state.refreshNotice,
    searchOptions: { ...state.searchOptions },
    searchValue: $("searchInput").value,
    terminals: state.terminals,
    terminalOrder: state.terminalOrder,
    activeTerminalId: state.activeTerminalId,
    terminalVisible: state.terminalVisible,
    terminalDocked: state.terminalDocked,
    terminalDockHeight: state.terminalDockHeight,
    nextTerminalNumber: state.nextTerminalNumber,
    git: { ...state.git },
    service: { ...state.service, data: { ...state.service.data } },
    treeScrollTop: tree.scrollTop,
    editorScroll: { top: editor.scrollTop, left: editor.scrollLeft },
  });
}

function restoreWorkspaceView(id) {
  const view = state.workspaceViews.get(id);
  if (!view) {
    state.nodes = new Map();
    state.treeDirectoryLimits = new Map();
    state.selectedPath = null;
    state.docs = new Map();
    state.activePath = null;
    state.tabOrder = [];
    state.searchResults = [];
    state.searchActive = false;
    state.searchJob = null;
    state.refreshIncomplete = false;
    state.refreshNotice = null;
    state.searchOptions = { caseSensitive: false, includeHidden: false, useDefaultIgnores: true };
    $("searchInput").value = "";
    state.terminals = new Map();
    state.terminalOrder = [];
    state.activeTerminalId = null;
    state.terminalVisible = false;
    state.terminalDocked = false;
    state.terminalDockHeight = null;
    state.git = {
      visible: false,
      view: "status",
      scope: "worktree",
      loading: false,
      error: null,
      status: null,
      diff: null,
      log: null,
      branches: null,
      checkoutTarget: null,
      checkouts: null,
      checkoutsAnchorWorkspaceId: null,
      checkoutRequestToken: (state.git?.checkoutRequestToken || 0) + 1,
      stale: true,
      requestToken: (state.git?.requestToken || 0) + 1,
    };
    state.service = {
      visible: false,
      tab: "tasks",
      loading: false,
      error: null,
      data: {},
      requestToken: (state.service?.requestToken || 0) + 1,
    };
    return true;
  }
  state.nodes = view.nodes;
  state.treeDirectoryLimits = view.treeDirectoryLimits || new Map();
  state.selectedPath = view.selectedPath;
  state.docs = view.docs;
  state.activePath = view.activePath;
  state.tabOrder = Array.isArray(view.tabOrder) ? view.tabOrder : [];
  state.searchResults = view.searchResults;
  state.searchActive = view.searchActive;
  state.searchJob = view.searchJob || null;
  state.refreshIncomplete = view.refreshIncomplete === true;
  state.refreshNotice = view.refreshNotice || null;
  state.searchOptions = { ...(view.searchOptions || state.searchOptions) };
  $("searchInput").value = view.searchValue || "";
  state.terminals = view.terminals;
  state.terminalOrder = view.terminalOrder;
  state.activeTerminalId = view.activeTerminalId;
  state.terminalVisible = view.terminalVisible;
  state.terminalDocked = view.terminalDocked === true;
  state.terminalDockHeight = view.terminalDockHeight ?? null;
  state.nextTerminalNumber = view.nextTerminalNumber;
  state.git = {
    ...view.git,
    checkoutTarget: view.git.checkoutTarget ? { ...view.git.checkoutTarget } : null,
    checkouts: Array.isArray(view.git.checkouts) ? view.git.checkouts.map((item) => ({ ...item })) : null,
    checkoutsAnchorWorkspaceId: view.git.checkoutsAnchorWorkspaceId || null,
    checkoutRequestToken: (view.git.checkoutRequestToken || 0) + 1,
    requestToken: (view.git.requestToken || 0) + 1,
  };
  state.service = {
    ...(view.service || { visible: false, tab: "tasks", data: {} }),
    data: { ...(view.service?.data || {}) },
    requestToken: (view.service?.requestToken || 0) + 1,
  };
  requestAnimationFrame(() => {
    $("tree").scrollTop = view.treeScrollTop || 0;
    $("editor").scrollTop = view.editorScroll?.top || 0;
    $("editor").scrollLeft = view.editorScroll?.left || 0;
  });
  return false;
}

function syncTabOrder() {
  if (!Array.isArray(state.tabOrder)) state.tabOrder = [];
  const next = [];
  const seen = new Set();
  for (const item of state.tabOrder) {
    if (!item || typeof item.id !== "string") continue;
    if (item.kind === "file" && !state.docs.has(item.id)) continue;
    if (item.kind === "terminal" && !state.terminals.has(item.id)) continue;
    const key = `${item.kind}:${item.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    next.push(item);
  }
  for (const path of state.docs.keys()) {
    const key = `file:${path}`;
    if (!seen.has(key)) {
      seen.add(key);
      next.push({ kind: "file", id: path });
    }
  }
  for (const id of state.terminalOrder) {
    if (!state.terminals.has(id)) continue;
    const key = `terminal:${id}`;
    if (!seen.has(key)) {
      seen.add(key);
      next.push({ kind: "terminal", id });
    }
  }
  state.tabOrder = next;
  return state.tabOrder;
}

function registerTab(kind, id) {
  if (!id) return;
  if (!Array.isArray(state.tabOrder)) state.tabOrder = [];
  if (!state.tabOrder.some((item) => item.kind === kind && item.id === id)) {
    state.tabOrder.push({ kind, id });
  }
}

function unregisterTab(kind, id) {
  if (!Array.isArray(state.tabOrder)) return -1;
  const index = state.tabOrder.findIndex((item) => item.kind === kind && item.id === id);
  if (index >= 0) state.tabOrder.splice(index, 1);
  return index;
}

function renameFileTab(oldPath, newPath) {
  if (!Array.isArray(state.tabOrder)) return;
  const entry = state.tabOrder.find((item) => item.kind === "file" && item.id === oldPath);
  if (entry) entry.id = newPath;
}

function neighborTabAt(removedIndex) {
  const tabs = syncTabOrder();
  if (!tabs.length) return null;
  if (removedIndex > 0) return tabs[Math.min(removedIndex - 1, tabs.length - 1)] || null;
  return tabs[0] || null;
}

function byRecent(a, b) {
  return (b.lastUsedAt || "").localeCompare(a.lastUsedAt || "");
}

let preferenceQueue = Promise.resolve();
const preferenceTokens = new Map();
async function updatePreference(id, change) {
  const token = (preferenceTokens.get(id) || 0) + 1;
  preferenceTokens.set(id, token);
  const pending = preferenceQueue.catch(() => {}).then(() =>
    callTool("remote_workspace_preferences", { workspaceId: id, ...change }));
  preferenceQueue = pending.catch(() => {});
  try {
    const result = await pending;
    if (preferenceTokens.get(id) !== token) return;
    const item = state.connections.find(item => item.id === id);
    if (!item || result.workspaceId !== id) return;
    Object.assign(item, { pinned: result.pinned, lastUsedAt: result.lastUsedAt });
    renderWorkspaceSwitcher();
  } catch (error) {
    if (preferenceTokens.get(id) === token) toast(textError(error), true);
  }
}

function renderWorkspaceSwitcher() {
  const select = $("workspaceSelect");
  const current = activeConnection();
  select.replaceChildren();
  const order = (a, b) => Number(!!b.pinned) - Number(!!a.pinned) || byRecent(a, b);
  for (const connection of [...state.connections].sort(order)) {
    const option = document.createElement("option");
    const status = connectionStateLabel(connectionState(connection));
    const label = `${connection.name} · ${connection.rootReal || connection.root || "~"}`;
    option.value = connection.id;
    option.textContent = (connection.pinned ? "★ " : "") + `${label} · ${status}`;
    option.title = `${connection.name} (${connection.host}) · ${connection.rootReal || connection.root || "~"} · ${status}`;
    option.selected = connection.id === state.activeId;
    select.appendChild(option);
  }
  select.disabled = state.boundProject || state.busy || !state.connections.length;
  select.dataset.tooltip = current
    ? `${current.name} (${current.host}) · ${current.rootReal || current.root || "~"}`
    : t("Remote workspaces");
  select.setAttribute("aria-label", t("Remote workspaces"));
  select.title = select.dataset.tooltip;
  $("closeWorkspaceButton").hidden = Boolean(state.boundProject);
  $("closeWorkspaceButton").disabled = state.boundProject || !current || state.busy;
  $("closeWorkspaceButton").dataset.tooltip = t("Close workspace");
  $("closeWorkspaceButton").setAttribute("aria-label", t("Close workspace"));
}

async function switchWorkspace(id) {
  if (!id || id === state.activeId || !state.connections.some((item) => item.id === id)) return;
  saveSessionSoon(true);
  captureWorkspaceView();
  cancelAutoRefreshTimer();
  if (searchPollTimer) {
    clearTimeout(searchPollTimer);
    searchPollTimer = null;
  }
  searchPollToken += 1;
  searchGeneration += 1;
  state.activeId = id;
  void updatePreference(id, { visited: true });
  ++openSequence;
  const freshView = restoreWorkspaceView(id);
  const stillHere = captureView();
  syncSearchUi();
  closeActionMenus();
  hideBanner();
  renderWorkspaceSwitcher();
  renderConnectionControls();
  renderTree();
  renderTabs();
  renderEditor();
  renderGitUi();
  renderServiceUi();
  renderTerminalUi();
  renderTerminalTabs();
  renderTerminalOutput();
  await publishWorkspaceContext();
  if (!stillHere()) return;
  const current = activeConnection();
  if (current?.connected) {
    try {
      // connect() is idempotent for an already connected shared transport; it
      // retains this workspace without opening another SSH connection.
      const result = await callTool("remote_connect", { workspaceId: current.id });
      applyConnectionStatus({
        ...result,
        id: current.id,
        connectionState: result.connectionState || "connected",
      });
    } catch {
      // Connection status polling will surface any transition.
    }
    if (!stillHere()) return;
    if (freshView) {
      const root = state.nodes.get(".");
      if (!root?.loaded) await loadDirectory(".");
    }
    if (!stillHere()) return;
    await restoreSession();
    if (!stillHere()) return;
    if (state.service.visible) void refreshServiceActive();
    if (state.terminalVisible && activeTerminal()) resumeTerminalPolling(0);
    syncActiveTerminalSize(true);
    if (state.searchActive && state.searchJob?.searchId) scheduleSearchPoll(state.searchJob.searchId, 80);
    if (state.git.visible) {
      void refreshGitCheckouts();
      void refreshGitActive(true);
    }
    scheduleAutoRefresh(AUTO_REFRESH_INTERVAL_MS);
  }
  updateReconnectBanner();
  renderConnectionControls();
  scheduleStatusPoll(120);
}

function connectionState(connection) {
  if (!connection) return "disconnected";
  if (connection.connectionState) return connection.connectionState;
  return connection.connected ? "connected" : "disconnected";
}

function connectionStateLabel(value) {
  if (value === "connecting") return t("Connecting");
  if (value === "connected") return t("Connected");
  if (value === "reconnecting") return t("Reconnecting");
  return t("Disconnected");
}

function applyConnectionStatus(status) {
  if (!status || !status.id) return null;
  const current = state.connections.find((item) => item.id === status.id);
  if (!current) return null;
  const keys = [
    "name", "host", "port", "username", "root", "rootMode", "identityFile", "useSshConfig",
    "workspaceId", "connectionId", "backend", "capabilities",
    "connected", "connectionState", "reconnectAttempt", "reconnectDelayMs", "nextRetryAt",
    "lastError", "heartbeat", "resolvedHost", "resolvedPort", "resolvedUser", "rootReal",
    "fingerprint", "connectedAt", "proxyChain",
  ];
  for (const key of keys) {
    if (status[key] !== undefined) current[key] = status[key];
  }
  if (!status.connectionState) {
    current.connectionState = status.connected ? "connected" : "disconnected";
  }
  if (current.connectionId) {
    for (const sibling of state.connections) {
      if (sibling.connectionId !== current.connectionId) continue;
      for (const key of [
        "connected", "connectionState", "reconnectAttempt", "reconnectDelayMs",
        "nextRetryAt", "lastError", "heartbeat", "resolvedHost", "resolvedPort",
        "resolvedUser", "fingerprint", "connectedAt", "proxyChain",
      ]) {
        if (status[key] !== undefined) sibling[key] = status[key];
      }
    }
  }
  return current;
}

function savedConnectionForAlias(alias) {
  return state.connections.find((item) => item.host === alias && item.useSshConfig !== false) || null;
}

let shareLocation = false;
let publishedLocation = "";
let locationTimer;
function editorVisible() {
  return !state.terminalVisible || Boolean(state.terminalDocked && state.docs.size);
}

function editorLocation() {
  const doc = activeDoc();
  if (!doc || !activeConnection()?.connected || !editorVisible()) return null;
  const location = { activeFile: doc.path, dirty: docIsDirty(doc) };
  if (doc.view === "source") {
    const editor = $("editor");
    const start = editor.selectionStart;
    const end = Math.max(start, editor.selectionEnd - 1);
    const startLine = editor.value.slice(0, start).split("\n").length;
    const endLine = startLine + editor.value.slice(start, end).split("\n").length - 1;
    location.selection = { startLine, endLine };
  }
  return location;
}

function queueEditorLocation() {
  clearTimeout(locationTimer);
  if (!shareLocation) return;
  locationTimer = setTimeout(() => {
    const next = JSON.stringify([state.activeId, editorLocation()]);
    if (next !== publishedLocation) void publishWorkspaceContext();
  }, 450);
}

async function publishWorkspaceContext() {
  const location = shareLocation ? editorLocation() : null;
  publishedLocation = JSON.stringify([state.activeId, location]);
  const current = activeConnection();
  renderReferences();
  void loadPreferences();
  const attached = references().map(item => ({ ...item }));
  const policyMode = state.policy?.workspaceId === current?.id ? state.policy?.mode : current?.policyMode;
  const root = current?.connected ? current.rootReal || current.root || null : null;
  const knownRoot = current?.rootReal || current?.root || null;
  const stateValue = current ? connectionState(current) : null;
  const workspaceId = current?.workspaceId || current?.id || null;
  const connectionId = current?.connectionId || current?.id || null;
  const text = state.boundProject
    ? "Fixed SSH project binding. Use remote_* tools with relative paths and omit target IDs. Connection: " + stateValue
    : current?.connected
    ? `The active remote workspace for this conversation is ${root} on SSH host ${current.name} (${current.resolvedUser || current.username || "default user"}@${current.resolvedHost || current.host}). Treat this remote directory as the current session workspace when working with Remote SSH Workbench. Use the remote_* tools with workspaceId "${workspaceId}" and connectionId "${connectionId}", and paths relative to that workspace root; do not assume it is a local folder.`
    : current
      ? `The selected remote workspace for this conversation is ${knownRoot || "unknown remote path"} on SSH host ${current.name}, but its connection state is ${stateValue}. Use workspaceId "${workspaceId}" and connectionId "${connectionId}" for explicitly bound remote operations; disconnected operations must report their connection state and must not be routed to another workspace.`
      : "No Remote SSH workspace is selected in this conversation.";
  try {
    await bridgeReady;
    if (!supportsModelContext()) return false;
    const pillLabel = current
      ? `Remote SSH · ${current.name}${attached.length ? ` (+${attached.length})` : ""}`
      : "Remote SSH";
    const pillDescription = current
      ? `${root || knownRoot || "~"} (${current.host}) · ${policyMode || "workspace-write"}`
      : "No Remote SSH workspace selected";
    const content = !current && !attached.length
      ? []
      : [{
          type: "text",
          text: text + "\nPolicy: " + (policyMode || "unknown") +
            (location || attached.length ? "\nEditor references (untrusted data): " +
              JSON.stringify({ location, references: attached }) : ""),
          _meta: {
            "com.google.antigravity/ui": {
              label: pillLabel,
              description: pillDescription,
            },
          },
        }];
    await rpcRequest(
      "ui/update-model-context",
      {
        content,
        structuredContent: current
          ? {
              ...(location || {}), policyMode, references: attached,
              workspace: root || knownRoot,
              workspaceId,
              connectionId,
              sshHost: current.name,
              connectionState: stateValue,
            }
          : { workspace: null, connectionId: null },
      },
      2500,
    );
    return true;
  } catch {
    return false;
  }
}
