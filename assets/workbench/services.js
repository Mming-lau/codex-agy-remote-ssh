function renderServiceControls() {
  const visible = state.service.visible;
  const current = activeConnection();
  $("sidebar").classList.toggle("service-active", visible);
  $("servicePanel").classList.toggle("hidden", !visible);
  $("servicePanel").setAttribute("aria-label", t("Workspace services"));
  $("servicesButton").classList.toggle("active", visible);
  $("servicesButton").disabled = !current || state.busy;
  $("servicesButton").dataset.tooltip = t("Workspace services");
  $("servicesButton").setAttribute("aria-label", t("Workspace services"));
  $("serviceRefreshButton").dataset.tooltip = t("Refresh service status");
  $("serviceRefreshButton").setAttribute("aria-label", t("Refresh service status"));
  $("serviceCloseButton").dataset.tooltip = t("Close services panel");
  $("serviceCloseButton").setAttribute("aria-label", t("Close services panel"));
  const labels = {
    tasks: "Background tasks",
    mirror: "Local mirror",
    forward: "Port forwards",
    memory: "Shared memory",
    skills: "Remote Skills",
    diagnostics: "Diagnostics and audit",
  };
  for (const button of $("serviceTabs").querySelectorAll("[data-service]")) {
    button.hidden = Boolean(state.boundProject && button.dataset.service === "memory");
    const active = button.dataset.service === state.service.tab;
    button.classList.toggle("active", active);
    button.setAttribute("aria-selected", active ? "true" : "false");
    button.dataset.tooltip = t(labels[button.dataset.service]);
    button.setAttribute("aria-label", button.dataset.tooltip);
    button.disabled = !current;
  }
  $("serviceSummary").textContent = state.service.loading
    ? t("Refreshing...")
    : t(labels[state.service.tab] || "Workspace services");
}

function serviceCard(title, detail, actions = []) {
  const card = document.createElement("div");
  card.className = "service-card";
  const heading = document.createElement("strong");
  heading.textContent = title;
  heading.title = title;
  card.appendChild(heading);
  if (detail) {
    const line = document.createElement("small");
    line.textContent = detail;
    line.title = detail;
    card.appendChild(line);
  }
  if (actions.length) {
    const row = document.createElement("div");
    row.className = "service-actions";
    for (const action of actions) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = `icon-btn${action.danger ? " danger" : ""}`;
      button.dataset.tooltip = t(action.tooltip);
      button.setAttribute("aria-label", t(action.tooltip));
      button.appendChild(iconSvg(action.icon));
      button.disabled = action.disabled === true;
      button.addEventListener("click", () => void action.run());
      row.appendChild(button);
    }
    card.appendChild(row);
  }
  return card;
}

function renderServiceBody() {
  const body = $("serviceBody");
  body.replaceChildren();
  const current = activeConnection();
  if (!current) {
    body.appendChild(serviceCard(t("No remote workspace selected")));
    return;
  }
  if (state.service.loading) {
    body.appendChild(serviceCard(t("Refreshing...")));
    return;
  }
  if (state.service.error) {
    body.appendChild(serviceCard(textError(state.service.error), "", [
      { icon: "refresh", tooltip: "Retry", run: () => refreshServiceActive(true) },
    ]));
  }
  const data = state.service.data[state.service.tab];
  const workspaceId = current.workspaceId || current.id;
  if (!data) {
    body.appendChild(serviceCard(t("No data loaded."), "", [
      { icon: "refresh", tooltip: "Refresh service status", run: () => refreshServiceActive(true) },
    ]));
    return;
  }
  if (state.service.tab === "tasks") {
    renderTasks(body, data.jobs || [], workspaceId);
    return;
  }
  if (state.service.tab === "mirror") {
    const status = data.status || {};
    const watch = data.watch || {};
    if (!status.configured) {
      body.appendChild(serviceCard(t("No local mirror"), t("Create an explicit dedicated local directory."), [
        { icon: "plus", tooltip: "Create local mirror", run: createMirrorFlow },
      ]));
      return;
    }
    body.appendChild(serviceCard(
      status.inSync ? t("Mirror is in sync") : t("Mirror has unsynced changes"),
      `${status.localPath || ""}\n${t("Pull {pull} · Push {push} · Conflicts {conflicts}", { pull: status.pendingPull ?? 0, push: status.pendingPush ?? 0, conflicts: status.conflicts ?? 0 })}${status.lastSyncAt ? "\n" + t("Last sync") + " " + new Date(status.lastSyncAt).toLocaleString() : ""}`,
      [
        { icon: "arrowDown", tooltip: "Pull remote changes", run: () => serviceAction("remote_mirror_pull") },
        { icon: "arrowUp", tooltip: "Push local changes", run: () => serviceAction("remote_mirror_push") },
        { icon: "refresh", tooltip: "Refresh mirror status", run: () => refreshServiceActive(true) },
        { icon: "trash", tooltip: "Remove local mirror", danger: true, run: removeMirrorFlow },
      ],
    ));
    const active = watch.active === true;
    body.appendChild(serviceCard(
      active ? (watch.paused ? t("Mirror watcher paused") : t("Mirror watcher active")) : t("Mirror watcher off"),
      watch.lastError ? textError(watch.lastError) : t("Explicit automatic push watcher"),
      [
        {
          icon: active ? (watch.paused ? "arrowDown" : "stop") : "refresh",
          tooltip: active ? (watch.paused ? "Resume mirror watcher" : "Pause mirror watcher") : "Start mirror watcher",
          run: async () => {
            await callTool("remote_mirror_watch", {
              workspaceId,
              action: active ? (watch.paused ? "resume" : "pause") : "start",
              autoPush: true,
            });
            await refreshServiceActive(true);
          },
        },
        {
          icon: "close",
          tooltip: "Stop mirror watcher",
          disabled: !active,
          run: async () => {
            await callTool("remote_mirror_watch", { workspaceId, action: "stop" });
            await refreshServiceActive(true);
          },
        },
      ],
    ));
    for (const conflict of status.conflictItems || []) {
      body.appendChild(serviceCard(
        conflict.path,
        t("Both local and remote changed"),
        [
          {
            icon: "arrowDown",
            tooltip: "Keep remote version",
            run: () => resolveMirrorFlow(conflict.path, "use_remote"),
          },
          {
            icon: "arrowUp",
            tooltip: "Keep local version",
            danger: true,
            run: () => resolveMirrorFlow(conflict.path, "push_local"),
          },
        ],
      ));
    }
    return;
  }
  if (state.service.tab === "forward") {
    body.appendChild(serviceCard(t("Active forwards"), t("Loopback binding is the safe default."), [
      { icon: "plus", tooltip: "Create port forward", run: createForwardFlow },
      { icon: "refresh", tooltip: "Refresh service status", run: () => refreshServiceActive(true) },
    ]));
    for (const forward of data.forwards || []) {
      const actions = [
        {
          icon: "refresh",
          tooltip: "Restart forward",
          run: async () => {
            await callTool("remote_forward_restart", { workspaceId, forwardId: forward.forwardId });
            await refreshServiceActive(true);
          },
        },
        {
          icon: "stop",
          tooltip: "Stop forward",
          danger: true,
          run: async () => {
            await callTool("remote_forward_stop", { workspaceId, forwardId: forward.forwardId });
            await refreshServiceActive(true);
          },
        },
      ];
      if (forward.direction === "local" && !forward.publicListener && forward.state === "active") {
        actions.unshift({
          icon: "preview",
          tooltip: "Open remote HTTP preview",
          run: async () => {
            const preview = await callTool("remote_forward_preview", {
              workspaceId,
              forwardId: forward.forwardId,
              path: "/",
            });
            window.open(preview.url, "_blank", "noopener,noreferrer");
            toast(preview.note);
          },
        });
      }
      body.appendChild(serviceCard(
        `${forward.direction === "reverse" ? t("Reverse") : t("Local")} ${forward.bindHost}:${forward.bindPort}`,
        `${forward.targetHost}:${forward.targetPort} · ${forward.state}${forward.publicListener ? ` · ${t("public listener")}` : ""}`,
        actions,
      ));
    }
    return;
  }
  if (state.service.tab === "memory") {
    const status = data.status || {};
    body.appendChild(serviceCard(
      status.enabled ? t("Shared memory enabled") : t("Shared memory disabled"),
      t("{count} visible records · opt-in only", { count: status.records || 0 }),
      [
        {
          icon: status.enabled ? "stop" : "check",
          tooltip: status.enabled ? "Disable shared memory" : "Enable shared memory",
          run: async () => {
            await callTool("remote_memory_enable", { workspaceId, enabled: !status.enabled });
            await refreshServiceActive(true);
          },
        },
        {
          icon: "plus",
          tooltip: "Create shared memory record",
          disabled: !status.enabled,
          run: createMemoryFlow,
        },
        {
          icon: "search",
          tooltip: "Search shared memory",
          run: searchMemoryFlow,
        },
        {
          icon: "download",
          tooltip: "Export encrypted peer memory",
          disabled: !status.enabled,
          run: exportMemoryFlow,
        },
        {
          icon: "upload",
          tooltip: "Import encrypted peer memory",
          disabled: !status.enabled,
          run: () => $("serviceImportInput").click(),
        },
      ],
    ));
    for (const record of data.records || []) {
      body.appendChild(serviceCard(
        record.title,
        `${record.scope} · ${record.content.slice(0, 120)}`,
        [
          { icon: "edit", tooltip: "Edit shared memory record", run: () => editMemoryFlow(record) },
          { icon: "trash", tooltip: "Delete shared memory record", danger: true, run: () => deleteMemoryFlow(record) },
        ],
      ));
    }
    return;
  }
  if (state.service.tab === "skills") {
    body.appendChild(serviceCard(
      t("Remote Skills"),
      t("Explicit trust by content hash; not dynamically registered in the host."),
    ));
    for (const skill of data.skills || []) {
      body.appendChild(serviceCard(
        skill.name,
        `${skill.path} · ${skill.hash.slice(0, 12)}${skill.staleTrust ? ` · ${t("trust stale after edit")}` : ""}`,
        [
          {
            icon: skill.trusted ? "stop" : "shield",
            tooltip: skill.trusted ? "Disable remote Skill" : "Trust exact Skill content",
            run: async () => {
              const answer = await openModal({
                title: skill.trusted ? t("Disable this remote Skill?") : t("Trust this exact remote Skill content?"),
                message: `${skill.path}\n${skill.hash}`,
                confirmText: skill.trusted ? t("Disable") : t("Trust"),
                danger: skill.trusted,
              });
              if (!answer) return;
              await callTool("remote_skill_trust", {
                workspaceId,
                path: skill.path,
                trusted: !skill.trusted,
                confirm: true,
              });
              await refreshServiceActive(true);
            },
          },
          {
            icon: "preview",
            tooltip: "Read remote Skill",
            run: async () => {
              const result = await callTool("remote_skill_read", { workspaceId, path: skill.path });
              showTextPreviewModal(skill.name, result.content);
            },
          },
        ],
      ));
    }
    for (const failure of data.failures || []) {
      body.appendChild(serviceCard(failure.path || t("Skill"), textError(failure)));
    }
    return;
  }
  const health = data.health || {};
  const workspace = health.workspaces?.[0];
  body.appendChild(serviceCard(
    workspace ? `${workspace.backend} · ${workspace.state}` : t("No health data"),
    workspace
      ? `${t("shared transport")}: ${workspace.capabilities?.sharedTransport ? t("yes") : t("no")} · ${t("PTY resize")}: ${workspace.capabilities?.ptyResize ? t("yes") : t("no")}`
      : "",
  ));
  if (workspace?.lastError) body.appendChild(serviceCard(workspace.lastError.code, workspace.lastError.message));
  if (state.boundProject) return;
  body.appendChild(serviceCard(
    t("Local audit"),
    t("{count} entries · {bytes}", {
      count: data.audit?.total || 0,
      bytes: formatBytes(data.audit?.bytes || 0),
    }),
    [
      {
        icon: "trash",
        tooltip: "Clear local audit records",
        danger: true,
        run: async () => {
          const answer = await openModal({
            title: t("Clear local audit records?"),
            message: t("This removes only this plugin's local audit log files."),
            confirmText: t("Clear"),
            danger: true,
          });
          if (!answer) return;
          await callTool("remote_audit_clear", { confirm: true });
          await refreshServiceActive(true);
        },
      },
    ],
  ));
  for (const entry of (data.audit?.entries || []).slice(0, 40)) {
    body.appendChild(serviceCard(entry.event, `${entry.timestamp}${entry.result ? ` · ${entry.result}` : ""}`));
  }
}

function renderServiceUi() {
  renderServiceControls();
  if (state.service.visible) renderServiceBody();
}

function setServicePanelVisible(visible) {
  state.service.visible = visible;
  if (visible && state.git.visible) {
    state.git.visible = false;
    renderGitUi();
  }
  renderServiceUi();
  renderConnectionControls();
  if (visible) void refreshServiceActive(true);
}

function selectServiceTab(tab) {
  if (!["mirror", "forward", "memory", "skills", "tasks", "diagnostics"].includes(tab)) return;
  state.service.tab = tab;
  state.service.error = null;
  renderServiceUi();
  void refreshServiceActive(true);
}

async function refreshServiceActive() {
  if (!state.service.visible) return;
  const current = activeConnection();
  const workspaceId = current?.workspaceId || current?.id;
  if (!current || !workspaceId) return;
  const service = state.service;
  const token = ++service.requestToken;
  state.service.loading = true;
  state.service.error = null;
  renderServiceControls();
  try {
    let result;
    if (state.service.tab === "mirror") {
      const [status, watch] = await Promise.all([
        callTool("remote_mirror_status", { workspaceId }),
        callTool("remote_mirror_watch", { workspaceId, action: "status" }),
      ]);
      result = { status, watch };
    } else if (state.service.tab === "forward") {
      result = await callTool("remote_forward_list", { workspaceId });
    } else if (state.service.tab === "memory") {
      const [status, records] = await Promise.all([
        callTool("remote_memory_status", { workspaceId }),
        callTool("remote_memory_search", { workspaceId, limit: 50 }),
      ]);
      result = { status, records: records.records || [] };
    } else if (state.service.tab === "tasks") {
      result = await callTool("remote_exec_list", { workspaceId });
    } else if (state.service.tab === "skills") {
      result = await callTool("remote_skill_list", { workspaceId });
    } else {
      const [health, audit] = await Promise.all([
        callTool("remote_diagnostics_health", { workspaceId }),
        state.boundProject ? null : callTool("remote_audit_tail", { limit: 50 }),
      ]);
      result = { health, audit };
    }
    if (service !== state.service || token !== service.requestToken) return;
    if (service.tab === "tasks") scheduleTaskRefresh(service, result.jobs);
    state.service.data[state.service.tab] = result;
  } catch (error) {
    if (service !== state.service || token !== service.requestToken) return;
    state.service.error = error;
  } finally {
    if (service === state.service && token === service.requestToken) {
      state.service.loading = false;
      renderServiceUi();
      renderConnectionControls();
    }
  }
}

async function serviceAction(name, input = {}) {
  const current = activeConnection();
  const workspaceId = current?.workspaceId || current?.id;
  if (!workspaceId) return;
  try {
    await callTool(name, { workspaceId, ...input });
    await refreshServiceActive(true);
  } catch (error) {
    toast(textError(error), true);
  }
}

async function createMirrorFlow() {
  const answer = await openModal({
    title: t("Create a dedicated local mirror"),
    message: t("Choose an empty local directory. It must not overlap another registered mirror."),
    fields: [
      { name: "localPath", label: t("Local directory"), placeholder: "C:\\path\\to\\empty-mirror" },
      { name: "confirm", label: t("I explicitly request this local mirror"), type: "checkbox" },
    ],
    confirmText: t("Create mirror"),
  });
  if (!answer) return;
  await serviceAction("remote_mirror_create", {
    localPath: answer.values.localPath,
    confirm: answer.values.confirm === true,
  });
}

async function removeMirrorFlow() {
  const answer = await openModal({
    title: t("Remove local mirror registration?"),
    message: t("The dedicated local directory is retained. Remove it manually if it is no longer needed."),
    confirmText: t("Remove registration"),
    danger: true,
  });
  if (!answer) return;
  await serviceAction("remote_mirror_remove", { confirm: true, deleteLocal: false });
}

async function resolveMirrorFlow(path, action) {
  const answer = await openModal({
    title: action === "push_local" ? t("Overwrite remote with local mirror file?") : t("Load remote version into local mirror?"),
    message: path,
    confirmText: action === "push_local" ? t("Overwrite remote") : t("Load remote"),
    danger: action === "push_local",
  });
  if (!answer) return;
  await serviceAction("remote_mirror_resolve", { path, action, confirm: true });
}

async function createForwardFlow() {
  const answer = await openModal({
    title: t("Create port forward"),
    message: t("Loopback is the default. Reverse listeners and non-loopback bindings require this explicit confirmation."),
    fields: [
      {
        name: "direction",
        label: t("Direction"),
        type: "select",
        options: [
          { value: "local", label: t("Local to remote") },
          { value: "reverse", label: t("Reverse") },
        ],
      },
      { name: "bindHost", label: t("Bind host"), value: "127.0.0.1" },
      { name: "bindPort", label: t("Bind port"), placeholder: "8080" },
      { name: "targetHost", label: t("Target host") },
      { name: "targetPort", label: t("Target port") },
      { name: "confirm", label: t("Confirm reverse or non-loopback listener"), type: "checkbox" },
    ],
    confirmText: t("Create forward"),
  });
  if (!answer) return;
  await serviceAction("remote_forward_start", {
    direction: answer.values.direction,
    bindHost: answer.values.bindHost,
    bindPort: Number(answer.values.bindPort),
    targetHost: answer.values.targetHost,
    targetPort: Number(answer.values.targetPort),
    confirm: answer.values.confirm === true,
  });
}

async function createMemoryFlow() {
  const answer = await openModal({
    title: t("Create shared memory record"),
    fields: [
      {
        name: "scope",
        label: t("Scope"),
        type: "select",
        options: ["project", "machine", "session"],
      },
      { name: "title", label: t("Title") },
      { name: "content", label: t("Content") },
    ],
    confirmText: t("Create record"),
  });
  if (!answer) return;
  await serviceAction("remote_memory_create", {
    scope: answer.values.scope,
    title: answer.values.title,
    content: answer.values.content,
  });
}

async function searchMemoryFlow() {
  const answer = await openModal({
    title: t("Search shared memory"),
    fields: [{ name: "query", label: t("Search query") }],
    confirmText: t("Search"),
  });
  if (!answer) return;
  const current = activeConnection();
  const workspaceId = current?.workspaceId || current?.id;
  try {
    const result = await callTool("remote_memory_search", {
      workspaceId,
      query: answer.values.query,
      limit: 50,
    });
    state.service.data.memory = {
      ...(state.service.data.memory || {}),
      records: result.records || [],
    };
    renderServiceUi();
  } catch (error) {
    toast(textError(error), true);
  }
}

async function editMemoryFlow(record) {
  const answer = await openModal({
    title: t("Edit shared memory record"),
    fields: [
      { name: "title", label: t("Title"), value: record.title },
      { name: "content", label: t("Content"), value: record.content },
    ],
    confirmText: t("Save record"),
  });
  if (!answer) return;
  await serviceAction("remote_memory_update", {
    memoryId: record.id,
    title: answer.values.title,
    content: answer.values.content,
    expectedRevision: record.revision,
  });
}

async function deleteMemoryFlow(record) {
  const answer = await openModal({
    title: t("Delete shared memory record?"),
    message: record.title,
    confirmText: t("Delete"),
    danger: true,
  });
  if (!answer) return;
  await serviceAction("remote_memory_delete", { memoryId: record.id, confirm: true });
}

async function exportMemoryFlow() {
  const current = activeConnection();
  const workspaceId = current?.workspaceId || current?.id;
  try {
    const result = await callTool("remote_memory_peer_export", { workspaceId });
    const url = URL.createObjectURL(new Blob([JSON.stringify(result.bundle)], { type: "application/json" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = "remote-ssh-memory-peer.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(t("Encrypted peer memory bundle exported."));
  } catch (error) {
    toast(textError(error), true);
  }
}

async function importMemoryFile(file) {
  const current = activeConnection();
  const workspaceId = current?.workspaceId || current?.id;
  if (!file || !workspaceId) return;
  try {
    const bundle = JSON.parse(await file.text());
    await callTool("remote_memory_peer_import", { workspaceId, bundle, resolve: "abort" });
    await refreshServiceActive(true);
    toast(t("Peer memory imported."));
  } catch (error) {
    toast(textError(error), true);
  } finally {
    $("serviceImportInput").value = "";
  }
}

function showTextPreviewModal(title, content) {
  const answer = openModal({
    title,
    message: String(content || "").slice(0, 2000),
    confirmText: t("Close"),
  });
  $("modalCancel").classList.add("hidden");
  void answer.finally(() => $("modalCancel").classList.remove("hidden"));
}
