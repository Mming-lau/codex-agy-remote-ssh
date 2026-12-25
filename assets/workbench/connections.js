let pendingHostError = null;

function showBanner(message, { action = null, warn = false, kind = null } = {}) {
  bannerKind = kind || (action ? "host-key" : "error");
  bannerMessage = resolveLocalizedMessage(message) || { literal: message };
  bannerActionMessage = action
    ? resolveLocalizedMessage(action.label) || { literal: action.label || "" }
    : null;
  $("bannerText").textContent = localizedMessageText(bannerMessage);
  $("connectionBanner").classList.remove("hidden");
  $("connectionBanner").classList.toggle("warn", warn);
  $("bannerAction").classList.toggle("hidden", !action);
  $("bannerAction").textContent = localizedMessageText(bannerActionMessage);
  $("bannerAction").onclick = action?.run || null;
}

function hideBanner() {
  bannerKind = null;
  bannerMessage = null;
  bannerActionMessage = null;
  $("connectionBanner").classList.add("hidden");
  $("bannerAction").onclick = null;
}

function refreshLocalizedBanner() {
  if (bannerMessage) $("bannerText").textContent = localizedMessageText(bannerMessage);
  if (bannerActionMessage) $("bannerAction").textContent = localizedMessageText(bannerActionMessage);
}

function policyModeLabel(mode) {
  if (mode === "read-only") return t("Read-only");
  if (mode === "danger-full-access") return t("Full access");
  return t("Workspace write");
}

function renderPolicyBadge() {
  const current = activeConnection();
  const button = $("policyButton");
  const policy = current && state.policy?.workspaceId === current.id ? state.policy : null;
  const label = policy
    ? t("Session policy: {mode}", { mode: policyModeLabel(policy.mode) })
    : t("Session policy");
  button.disabled = !current || state.busy;
  button.classList.toggle("readonly", policy?.mode === "read-only");
  button.dataset.tooltip = label;
  button.setAttribute("aria-label", label);
  button.title = label;
}

async function refreshPolicy() {
  const current = activeConnection();
  if (!current) {
    state.policy = null;
    renderPolicyBadge();
    return false;
  }
  let loaded = false;
  try {
    const result = await callTool("remote_get_policy", { workspaceId: current.id });
    if (activeConnection()?.id !== current.id) return false;
    state.policy = {
      workspaceId: result.workspaceId || current.id,
      connectionId: result.connectionId || current.connectionId || null,
      mode: result.mode || result.policyMode || "workspace-write",
      ...result,
    };
    state.policy.workspaceId = result.workspaceId || current.id;
    state.policy.mode = result.mode || result.policyMode || "workspace-write";
    loaded = true;
  } catch (error) {
    if (activeConnection()?.id === current.id) state.policy = null;
    toast(textError(error), true);
  }
  renderPolicyBadge();
  return loaded;
}

async function changePolicy() {
  const current = activeConnection();
  if (!current) return;
  if (state.policy?.workspaceId !== current.id && !(await refreshPolicy())) return;
  const currentMode = state.policy?.workspaceId === current.id
    ? state.policy.mode
    : "workspace-write";
  const nextMode = currentMode === "read-only" ? "workspace-write" : "read-only";
  if (nextMode !== "read-only") {
    const answer = await openModal({
      title: t("Return to workspace-write mode?"),
      message: t("Workspace-write allows remote commands as the SSH user. It is not an operating-system sandbox."),
      confirmText: t("Switch policy"),
    });
    if (!answer) return;
  } else {
    const answer = await openModal({
      title: t("Switch to read-only mode?"),
      message: t("Read-only blocks terminal input, arbitrary remote commands, and remote file mutations for this workspace."),
      confirmText: t("Switch policy"),
    });
    if (!answer) return;
  }
  try {
    const approval = await authChannelRequest("/policy/approve", {
      workspaceId: current.id,
      policyMode: nextMode,
    });
    if (!approval?.approvalToken) {
      const error = new Error(t("Policy changes require confirmation from the sidebar policy control."));
      error.code = "POLICY_APPROVAL_REQUIRED";
      throw error;
    }
    const result = await callTool("remote_set_policy", {
      workspaceId: current.id,
      policyMode: nextMode,
      confirm: true,
      approvalToken: approval.approvalToken,
    });
    state.policy = {
      ...result,
      workspaceId: result.workspaceId || current.id,
      mode: result.policyMode || nextMode,
    };
    renderPolicyBadge();
    current.policyMode = state.policy.mode;
    void publishWorkspaceContext();
    toast(t("Session policy: {mode}", { mode: policyModeLabel(state.policy.mode) }), false);
  } catch (error) {
    toast(textError(error), true);
  }
}

function renderConnectionControls() {
  const current = activeConnection();
  const status = connectionState(current);
  const online = Boolean(current?.connected) && status === "connected";
  const stateLabel = connectionStateLabel(status);
  const knownRoot = current?.rootReal || current?.root || null;
  const root = online ? current.rootReal || current.root || "~" : knownRoot || "";
  const autoRoot = current?.rootMode === "auto" || !current?.root;
  $("remotePickerHost").textContent = current ? current.name : t("Choose SSH host...");
  $("remotePickerPath").textContent = current
    ? knownRoot
      ? autoRoot
        ? t("Home {path}", { path: knownRoot })
        : knownRoot
      : status === "disconnected"
        ? t("Offline")
        : t("Remote workspace")
    : t("Remote workspace");
  $("remotePickerButton").disabled = state.busy;
  const connectionTooltip = current
    ? `${current.name} (${current.host}) · ${root} · ${stateLabel}`
    : t("Choose SSH host and remote workspace");
  $("remotePickerButton").dataset.tooltip = connectionTooltip;
  $("remotePickerButton").setAttribute("aria-label", connectionTooltip);
  $("remotePickerButton").title = connectionTooltip;
  for (const dot of [$("connectionDot"), $("connectionButtonDot")]) {
    dot.classList.remove("online", "connecting", "reconnecting", "error");
    if (online) dot.classList.add("online");
    else if (status === "connecting") dot.classList.add("connecting");
    else if (status === "reconnecting") dot.classList.add("reconnecting");
    else if (current?.lastError) dot.classList.add("error");
  }
  const footerSummary = current
    ? `${current.name} · ${stateLabel}`
    : state.sshAliases.length
      ? t("{count} SSH hosts discovered", { count: state.sshAliases.length })
      : t("No SSH host selected");
  $("connectionFooter").textContent = footerSummary;
  $("connectionFooter").title = current?.lastError?.message
    || (current
      ? `${current.resolvedUser || current.username || ""}@${current.resolvedHost || current.host}`
      : footerSummary);
  if (!current) {
    state.policy = null;
    renderPolicyBadge();
  } else if (state.policy?.workspaceId !== current.id) {
    state.policy = null;
    renderPolicyBadge();
    void refreshPolicy();
  } else {
    renderPolicyBadge();
  }
  const reconnectButton = $("reconnectFooterButton");
  const cancelReconnectButton = $("cancelReconnectFooterButton");
  const showReconnect = Boolean(current) && (status === "disconnected" || status === "reconnecting");
  reconnectButton.classList.toggle("hidden", !showReconnect);
  reconnectButton.disabled = state.busy || state.reconnectInFlight;
  const hadConnection = Boolean(current?.connectedAt || current?.resolvedHost || current?.lastError);
  const reconnectLabel = status === "reconnecting" ? t("Reconnect now") : hadConnection ? t("Reconnect") : t("Connect");
  reconnectButton.dataset.tooltip = reconnectLabel;
  reconnectButton.setAttribute("aria-label", reconnectLabel);
  const showCancelReconnect = Boolean(current) && status === "reconnecting";
  cancelReconnectButton.classList.toggle("hidden", !showCancelReconnect);
  cancelReconnectButton.disabled = state.busy;
  cancelReconnectButton.dataset.tooltip = t("Cancel reconnect");
  cancelReconnectButton.setAttribute("aria-label", t("Cancel reconnect"));
  $("terminalButton").dataset.tooltip = t("New terminal");
  $("terminalButton").setAttribute("aria-label", t("New terminal"));
  $("terminalButton").disabled = !current || state.busy;
  $("terminalButton").classList.toggle("active", state.terminalVisible);
  renderWorkspaceSwitcher();
  $("statusConnection").textContent = online
    ? t("Remote workspace: {path}", { path: root })
    : current
      ? stateLabel
      : "";
  $("remotePickerHost").title = current?.host || "";
  renderEditorControls();
  renderGitControls();
  renderServiceControls();
}

async function reloadConnections() {
  let data;
  try {
    data = await callTool("remote_list_workspaces");
  } catch {
    data = await callTool("remote_list_connections");
  }
  state.boundProject = data.bound === true;
  const previous = new Map(state.connections.map((item) => [item.id, item]));
  state.connections = (data.workspaces || data.connections || [])
    .filter((item) => !state.closedWorkspaceIds.has(item.id))
    .map((item) => ({
      ...(previous.get(item.id) || {}),
      ...item,
    }));
  if (state.activeId && !state.connections.some((item) => item.id === state.activeId)) {
    state.activeId = null;
  }
  if (!state.activeId && state.connections.length) {
    state.activeId = [...state.connections].sort(byRecent)[0].id;
    restoreWorkspaceView(state.activeId);
  }
  renderConnectionControls();
}

const SSH_CONFIG_POLL_MS = 30000;
let sshConfigScanAt = 0;
let sshConfigScanPromise = null;
let sshConfigPollTimer = null;

function scheduleSshConfigScan(delay = SSH_CONFIG_POLL_MS) {
  if (state.boundProject) return;
  if (sshConfigPollTimer) clearTimeout(sshConfigPollTimer);
  sshConfigPollTimer = null;
  if (document.visibilityState === "hidden") return;
  sshConfigPollTimer = setTimeout(() => {
    sshConfigPollTimer = null;
    void scanSshHosts({ reason: "poll" })
      .catch(() => {})
      .finally(() => scheduleSshConfigScan(SSH_CONFIG_POLL_MS));
  }, Math.max(0, delay));
}

async function scanSshHosts({ reason = "manual" } = {}) {
  if (state.boundProject) return;
  if (sshConfigScanPromise) return sshConfigScanPromise;
  sshConfigScanPromise = (async () => {
    const result = await callTool("remote_list_ssh_config");
    if (!Array.isArray(result.aliases)) {
      throw new Error("SSH config scan did not return an alias list");
    }
    const next = [...result.aliases];
    const changed = next.length !== state.sshAliases.length ||
      next.some((alias, index) => alias !== state.sshAliases[index]);
    if (changed || result.changed === true) {
      state.sshAliases = next;
      renderConnectionControls();
      if (state.picker.open) renderPicker();
    }
    sshConfigScanAt = Date.now();
    return state.sshAliases;
  })();
  try {
    return await sshConfigScanPromise;
  } catch (error) {
    if (reason === "picker") {
      // Keep the last successful host list; the picker remains usable offline.
      return state.sshAliases;
    }
    throw error;
  } finally {
    sshConfigScanPromise = null;
  }
}

async function connectActive() {
  const connection = activeConnection();
  if (!connection) return;
  await publishWorkspaceContext();
  state.busy = true;
  state.manualDisconnected.delete(connection.id);
  connection.connected = false;
  connection.connectionState = "connecting";
  connection.lastError = null;
  hideBanner();
  renderConnectionControls();
  renderTerminalUi();
  state.git.status = null;
  state.git.diff = null;
  state.git.log = null;
  state.git.branches = null;
  state.git.error = null;
  state.git.stale = true;
  renderGitUi();
  setStatus(t("Connecting to {host}...", { host: connection.host }));
  try {
    const result = await callTool("remote_connect", {
      workspaceId: connection.workspaceId || connection.id,
    });
    const updated = applyConnectionStatus({
      ...result,
      id: connection.id,
      connectionState: result.connectionState || "connected",
    }) || connection;
    updated.connected = true;
    void updatePreference(updated.id, { visited: true });
    state.manualDisconnected.delete(updated.id);
    hideBanner();
    setStatus(t("Connected to {host}", { host: updated.resolvedHost || updated.host }));
    await afterConnectionReady(updated);
    await publishWorkspaceContext();
  } catch (error) {
    connection.connected = false;
    connection.connectionState = "disconnected";
    connection.lastError = {
      code: error.code || "SSH_CONNECTION_FAILED",
      message: error.message || String(error),
      details: error.details,
    };
    pendingHostError = error.code === "HOST_KEY_UNKNOWN" ? error : null;
    const fingerprint = error.details?.fingerprint;
    if (error.code === "HOST_KEY_UNKNOWN" && fingerprint) {
      showBanner(t("Unknown host key: {fingerprint}", { fingerprint }), {
        warn: true,
        kind: "host-key",
        action: {
          label: t("Verify fingerprint"),
          run: async () => {
            const answer = await openModal({
              title: t("Trust this SSH host?"),
              message: t("Compare this SHA-256 fingerprint with the server administrator's value. {fingerprint}", { fingerprint }),
              confirmText: t("Trust and connect"),
            });
            if (!answer) return;
            try {
              await callTool("remote_trust_host_key", {
                workspaceId: connection.workspaceId || connection.id,
                fingerprint,
                hopIndex: error.details?.hopIndex,
                publicKey: error.details?.publicKey,
                keyType: error.details?.keyType,
                confirm: true,
              });
              await connectActive();
            } catch (trustError) {
              toast(textError(trustError), true);
            }
          },
        },
      });
    } else if (error.code === "CANCELLED") {
      hideBanner();
      setStatus(t("Disconnected"));
    } else {
      showBanner(textError(error), { kind: "error" });
      setStatus(t("Connection failed"));
    }
  } finally {
    state.busy = false;
    renderConnectionControls();
    renderTerminalUi();
    scheduleStatusPoll(180);
  }
}

async function disconnectActive() {
  saveSessionSoon(true);
  const connection = activeConnection();
  if (!connection) return;
  const profileId = connection.connectionId || connection.id;
  try {
    const result = await callTool("remote_disconnect", { workspaceId: connection.id });
    applyConnectionStatus({
      ...(result || {}),
      id: connection.id,
      connectionId: profileId,
      connected: false,
      connectionState: "disconnected",
      reconnectAttempt: 0,
      reconnectDelayMs: 0,
      nextRetryAt: null,
      lastError: null,
    });
    for (const sibling of state.connections) {
      if ((sibling.connectionId || sibling.id) === profileId) {
        state.manualDisconnected.add(sibling.id);
      }
    }
    bumpTerminalEpochs(profileId);
    cancelAutoRefreshTimer();
    hideBanner();
    setStatus(t("Disconnected"));
    renderTree();
    renderTabs();
    renderEditor();
    renderTerminalUi();
    scheduleStatusPoll(180);
    renderConnectionControls();
    await publishWorkspaceContext();
  } catch (error) {
    toast(textError(error), true);
  }
}

async function closeActiveWorkspace(forget = false) {
  if (state.boundProject) return;
  saveSessionSoon(true);
  const current = activeConnection();
  if (!current || state.busy) return;
  if ([...state.docs.values()].some(doc => doc.saving)) return toast(t("Save in progress"), true);
  const dirty = [...state.docs.values()].filter(docIsDirty).length;
  const terminals = state.terminalOrder.length;
  if (dirty || terminals || forget) {
    const answer = await openModal({
      title: t(forget ? "Forget saved workspace?" : "Close this workspace?"),
      message: (forget ? (current.rootReal || current.root || "~") + "\n" + t("Only the saved directory is removed. Remote files and the SSH profile are kept.") + "\n" : "") + t("Unsaved files and active terminals in this workspace will be closed. The SSH connection stays open if another workspace uses it.", {
        dirty,
        terminals,
      }),
      confirmText: t(forget ? "Forget workspace" : "Close workspace"),
      danger: true,
    });
    if (!answer) return;
  }
  captureWorkspaceView();
  try {
    await callTool(forget ? "remote_remove_workspace" : "remote_close_workspace", { workspaceId: current.id, confirm: true });
  } catch (error) {
    toast(textError(error), true);
    return;
  }
  if (state.activeId !== current.id) {
    for (const term of state.workspaceViews.get(current.id)?.terminals.values() || []) disposeTerminalInstance(term);
    state.workspaceViews.delete(current.id);
    state.closedWorkspaceIds.add(current.id);
    await reloadConnections();
    return;
  }
  for (const term of state.terminals.values()) disposeTerminalInstance(term);
  const index = state.connections.findIndex((item) => item.id === current.id);
  state.closedWorkspaceIds.add(current.id);
  state.workspaceViews.delete(current.id);
  state.connections = state.connections.filter((item) => item.id !== current.id);
  cancelAutoRefreshTimer();
  if (state.connections.length) {
    const nextId = state.connections[Math.min(Math.max(index, 0), state.connections.length - 1)].id;
    state.activeId = null;
    await switchWorkspace(nextId);
  } else {
    state.activeId = null;
    restoreWorkspaceView("__empty__");
    renderWorkspaceSwitcher();
    renderConnectionControls();
    renderTree();
    renderTabs();
    renderEditor();
    renderGitUi();
    renderTerminalUi();
    await publishWorkspaceContext();
  }
}

function resetWorkspace() {
  cancelAutoRefreshTimer();
  state.nodes = new Map();
  state.treeDirectoryLimits = new Map();
  state.selectedPath = null;
  state.docs = new Map();
  state.activePath = null;
  state.tabOrder = (state.tabOrder || []).filter((item) => item.kind === "terminal" && state.terminals.has(item.id));
  $("conflictBar").classList.add("hidden");
  $("conflictBar").replaceChildren();
  closeDiffModal();
  state.searchResults = [];
  state.searchActive = false;
  state.searchJob = null;
  state.refreshIncomplete = false;
  state.refreshNotice = null;
  state.service = {
    visible: false,
    tab: "tasks",
    loading: false,
    error: null,
    data: {},
    requestToken: (state.service?.requestToken || 0) + 1,
  };
  $("searchInput").value = "";
  $("searchResults").hidden = true;
  $("tree").classList.remove("hidden");
  renderTree();
  renderTabs();
  renderEditor();
  renderTerminalUi();
  state.git.status = null;
  state.git.diff = null;
  state.git.log = null;
  state.git.branches = null;
  state.git.checkoutTarget = null;
  state.git.checkouts = null;
  state.git.checkoutsAnchorWorkspaceId = null;
  state.git.checkoutRequestToken += 1;
  state.git.error = null;
  state.git.stale = true;
  renderGitUi();
  renderServiceUi();
}

async function afterConnectionReady(connection) {
  if (!connection) return;
  state.manualDisconnected.delete(connection.id);
  updateReconnectBanner();
  renderConnectionControls();
  renderTerminalUi();
  renderTabs();
  renderEditorControls();
  scheduleFollow();
  if (state.activeId === connection.id) {
    const root = state.nodes.get(".");
    if (!root?.loaded) {
      await loadDirectory(".");
    } else if (state.nodes.size || state.docs.size) {
      await refreshTree({ silent: true });
    }
    if (state.activeId === connection.id) await restoreSession();
    restartAutoRefreshSoon(120);
  }
  resumeTerminalPolling(0);
  syncActiveTerminalSize(true);
  if (state.git.visible && state.activeId === connection.id) {
    state.git.stale = true;
    void refreshGitCheckouts();
    void refreshGitActive(true);
  }
  if (state.service.visible && state.activeId === connection.id) {
    void refreshServiceActive(true);
  }
}

async function reconnectActive() {
  const connection = activeConnection();
  if (!connection || state.busy || state.reconnectInFlight) return;
  state.reconnectInFlight = true;
  state.busy = true;
  state.manualDisconnected.delete(connection.id);
  connection.connected = false;
  connection.connectionState = "reconnecting";
  cancelAutoRefreshTimer();
  bumpTerminalEpochs(connection.connectionId || connection.id);
  hideBanner();
  renderTerminalUi();
  renderConnectionControls();
  setStatus(t("Reconnecting to {host}…", { host: connection.host }));
  try {
    const result = await callTool("remote_reconnect", {
      workspaceId: connection.workspaceId || connection.id,
    });
    const updated = applyConnectionStatus({
      ...result,
      id: connection.id,
      connectionState: result.connectionState || "connected",
    }) || connection;
    updated.connected = true;
    hideBanner();
    setStatus(t("Connected to {host}", { host: updated.resolvedHost || updated.host }));
    await afterConnectionReady(updated);
    await publishWorkspaceContext();
  } catch (error) {
    connection.connected = false;
    if (error.code === "CANCELLED") {
      connection.connectionState = "disconnected";
      setStatus(t("Disconnected"));
      hideBanner();
    } else {
      connection.connectionState = "disconnected";
      connection.lastError = {
        code: error.code || "SSH_CONNECTION_FAILED",
        message: error.message || String(error),
        details: error.details,
      };
      showBanner(textError(error), { kind: "error" });
      setStatus(t("Reconnect failed"));
    }
  } finally {
    state.reconnectInFlight = false;
    state.busy = false;
    renderConnectionControls();
    renderTerminalUi();
    updateReconnectBanner();
    scheduleStatusPoll(180);
  }
}

async function cancelReconnectActive() {
  const connection = activeConnection();
  if (!connection) return;
  try {
    const result = await callTool("remote_cancel_reconnect", {
      workspaceId: connection.workspaceId || connection.id,
    });
    const updated = applyConnectionStatus({
      ...result,
      id: connection.id,
      connectionState: result.connectionState || "disconnected",
    }) || connection;
    updated.connected = false;
    updated.connectionState = "disconnected";
    updated.lastError = null;
    updated.reconnectAttempt = 0;
    updated.reconnectDelayMs = 0;
    updated.nextRetryAt = null;
    const profileId = updated.connectionId || updated.id;
    for (const sibling of state.connections) {
      if ((sibling.connectionId || sibling.id) === profileId) {
        state.manualDisconnected.add(sibling.id);
      }
    }
    bumpTerminalEpochs(profileId);
    cancelAutoRefreshTimer();
    hideBanner();
    setStatus(t("Disconnected"));
    renderConnectionControls();
    renderTerminalUi();
    renderTabs();
    renderEditorControls();
    await publishWorkspaceContext();
  } catch (error) {
    toast(textError(error), true);
  } finally {
    scheduleStatusPoll(180);
  }
}

const STATUS_POLL_RECONNECT_MS = 700;
const STATUS_POLL_CONNECTING_MS = 1000;
const STATUS_POLL_CONNECTED_MS = 4000;
const STATUS_POLL_IDLE_MS = 8000;

function statusPollDelay() {
  let connected = false;
  let connecting = false;
  for (const connection of state.connections) {
    const status = connectionState(connection);
    if (status === "reconnecting") return STATUS_POLL_RECONNECT_MS;
    if (status === "connecting") connecting = true;
    if (status === "connected") connected = true;
  }
  if (connecting) return STATUS_POLL_CONNECTING_MS;
  return connected ? STATUS_POLL_CONNECTED_MS : STATUS_POLL_IDLE_MS;
}

function scheduleStatusPoll(delay = statusPollDelay()) {
  if (state.statusPollTimer) clearTimeout(state.statusPollTimer);
  state.statusPollTimer = null;
  if (document.visibilityState === "hidden") return;
  state.statusPollTimer = setTimeout(() => {
    state.statusPollTimer = null;
    void pollConnectionStatus();
  }, Math.max(0, delay));
}

async function pollConnectionStatus() {
  if (state.statusPollInFlight || document.visibilityState === "hidden") return;
  if (!state.connections.length) {
    scheduleStatusPoll(STATUS_POLL_IDLE_MS);
    return;
  }
  const groups = new Map();
  for (const connection of state.connections) {
    const profileId = connection.connectionId || connection.id;
    if (!groups.has(profileId)) groups.set(profileId, connection);
  }
  state.statusPollInFlight = true;
  let activeChanged = false;
  try {
    for (const [profileId, representative] of groups) {
      const before = connectionState(representative);
      const result = await callTool("remote_connection_status", {
        workspaceId: representative.id,
      });
      if (!result || result.id !== representative.id) continue;
      const updated = applyConnectionStatus(result);
      if (!updated) continue;
      const after = connectionState(updated);
      const changed = before !== after;
      const isActive = state.activeId === representative.id;
      if (changed && before === "connected" && after !== "connected") {
        bumpTerminalEpochs(profileId);
      }
      if (after === "connected") {
        for (const item of state.connections) {
          if ((item.connectionId || item.id) === profileId) {
            state.manualDisconnected.delete(item.id);
          }
        }
        if (isActive && changed) {
          updated.connected = true;
          await afterConnectionReady(updated);
        }
      } else if (after === "reconnecting") {
        updated.connected = false;
        if (isActive) {
          cancelAutoRefreshTimer();
        }
      } else if (after === "disconnected") {
        updated.connected = false;
        if (isActive) cancelAutoRefreshTimer();
      }
      if (changed && isActive) activeChanged = true;
    }
    updateReconnectBanner();
    renderConnectionControls();
    if (activeChanged) {
      renderTerminalUi();
      renderTabs();
      renderEditorControls();
    }
  } catch (error) {
    // Keep the last known state on transient bridge failures.
  } finally {
    state.statusPollInFlight = false;
    scheduleStatusPoll(statusPollDelay());
  }
}

function updateReconnectBanner() {
  const current = activeConnection();
  if (!current) return;
  const status = connectionState(current);
  if (status === "reconnecting") {
    const canReplace = bannerKind === null || bannerKind === "reconnect" || bannerKind === "error";
    if (canReplace) {
      const attempt = current.reconnectAttempt || 0;
      const seconds = current.nextRetryAt
        ? Math.max(0, Math.ceil((Number(current.nextRetryAt) - Date.now()) / 1000))
        : 0;
      const message = attempt && seconds
        ? t("Reconnecting to {host} · attempt {attempt} · next retry in {seconds}s", {
            host: current.name,
            attempt,
            seconds,
          })
        : t("Reconnecting to {host}…", { host: current.name });
      showBanner(message, { warn: true, kind: "reconnect" });
    }
  } else if (status === "connected") {
    if (bannerKind === "reconnect") hideBanner();
  } else if (status === "disconnected") {
    if (bannerKind === "reconnect") {
      if (state.manualDisconnected.has(current.id)) hideBanner();
      else if (current.lastError) {
        showBanner(
          t("Connection lost: {message}. Automatic reconnect stopped.", {
            message: current.lastError.message,
          }),
          { kind: "error" },
        );
      } else {
        hideBanner();
      }
    }
  }
}
