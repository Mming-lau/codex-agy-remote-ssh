function setGitPanelVisible(visible) {
  state.git.visible = visible;
  if (visible && state.service.visible) {
    state.service.visible = false;
    renderServiceUi();
  }
  state.git.requestToken += 1;
  state.git.checkoutRequestToken += 1;
  state.git.loading = false;
  renderGitUi();
  renderConnectionControls();
  if (visible) {
    void refreshGitCheckouts();
    void refreshGitActive(true);
  }
}

function selectGitView(view) {
  if (!["status", "diff", "history", "branches"].includes(view)) return;
  state.git.view = view;
  state.git.error = null;
  renderGitUi();
  void refreshGitActive(true);
}

function selectGitScope(scope) {
  if (!["worktree", "staged"].includes(scope)) return;
  state.git.scope = scope;
  renderGitUi();
  if (state.git.view === "diff") void refreshGitActive(true);
}

async function refreshGitActive(force = false) {
  if (!state.git.visible) return null;
  const connection = activeConnection();
  if (!connection?.connected || connectionState(connection) !== "connected") {
    state.git.error = { code: "NOT_CONNECTED", message: t("Connect before reading Git data.") };
    state.git.loading = false;
    renderGitUi();
    renderConnectionControls();
    return null;
  }
  if (!force && !state.git.stale && state.git[state.git.view]) return state.git[state.git.view];
  const gitView = state.git;
  const token = ++gitView.requestToken;
  state.git.loading = true;
  state.git.error = null;
  renderGitUi();
  try {
    const target = gitInspectionTarget();
    const checkoutPath = target.checkoutPath && target.checkoutPath !== "." ? target.checkoutPath : undefined;
    let result;
    if (state.git.view === "status") {
      result = await callTool("remote_git_status", {
        workspaceId: target.workspaceId,
        ...(checkoutPath ? { checkoutPath } : {}),
      });
      if (state.git !== gitView || token !== gitView.requestToken) return null;
      state.git.status = result;
    } else if (state.git.view === "diff") {
      result = await callTool("remote_git_diff", {
        workspaceId: target.workspaceId,
        ...(checkoutPath ? { checkoutPath } : {}),
        scope: state.git.scope,
        maxOutputBytes: 1024 * 1024,
      });
      if (state.git !== gitView || token !== gitView.requestToken) return null;
      state.git.diff = result;
    } else if (state.git.view === "history") {
      result = await callTool("remote_git_log", {
        workspaceId: target.workspaceId,
        ...(checkoutPath ? { checkoutPath } : {}),
        limit: 30,
      });
      if (state.git !== gitView || token !== gitView.requestToken) return null;
      state.git.log = result;
    } else {
      result = await callTool("remote_git_branches", {
        workspaceId: target.workspaceId,
        ...(checkoutPath ? { checkoutPath } : {}),
      });
      if (state.git !== gitView || token !== gitView.requestToken) return null;
      state.git.branches = result;
    }
    state.git.stale = false;
    return result;
  } catch (error) {
    if (state.git !== gitView || token !== gitView.requestToken) return null;
    state.git.error = error;
    return null;
  } finally {
    if (state.git === gitView && token === gitView.requestToken) {
      state.git.loading = false;
      renderGitUi();
      renderConnectionControls();
    }
  }
}

function refreshGitAfterMutation() {
  if (!state.git.visible) return;
  state.git.stale = true;
  if (state.git.view === "status") {
    void refreshGitActive(true);
  } else {
    renderGitUi();
  }
}

function showGitComparison(data, focusPath = null) {
  if (!data) return;
  const body = $("diffBody");
  const summary = $("diffSummary");
  body.replaceChildren();
  const target = gitInspectionTarget();
  const checkoutSuffix = target.checkoutPath && target.checkoutPath !== "."
    ? ` · ${t("Git checkout being viewed")}: ${gitTargetLabel(target)}`
    : "";
  $("diffTitle").textContent = `${t("Read-only comparison")} · ${gitScopeLabel(data.scope)}${checkoutSuffix}`;
  const files = focusPath
    ? data.files.filter((file) => file.path === focusPath || file.oldPath === focusPath)
    : data.files;
  const additions = files.reduce(
    (count, file) => count + file.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.type === "add").length,
      0,
    ),
    0,
  );
  const deletions = files.reduce(
    (count, file) => count + file.hunks.reduce(
      (sum, hunk) => sum + hunk.lines.filter((line) => line.type === "del").length,
      0,
    ),
    0,
  );
  summary.textContent = `${files.length} · +${additions} -${deletions}${data.truncated ? ` · ${t("Output truncated; retained diff is incomplete.")}` : ""}`;
  let firstChanged = null;
  if (!files.length) {
    const note = document.createElement("div");
    note.className = "diff-line same";
    note.textContent = t("No changes to compare.");
    body.appendChild(note);
  }
  for (const file of files) {
    const sourcePath = gitSourcePathForActiveWorkspace(file.path || data.path);
    const header = document.createElement("div");
    header.className = "diff-line head";
    const flags = [];
    if (file.binary) flags.push(t("Binary file"));
    if (file.status === "untracked") flags.push(t("Untracked file"));
    if (file.status === "renamed") flags.push(file.oldPath && file.oldPath !== file.path
      ? t("Renamed from {path}", { path: file.oldPath }) : t("Renamed"));
    if (file.status === "copied" && file.oldPath && file.oldPath !== file.path) {
      flags.push(t("Copied from {path}", { path: file.oldPath }));
    }
    if (file.status === "deleted") flags.push(t("Deleted"));
    if (file.status === "added") flags.push(t("Added"));
    if (file.modeChanged) flags.push(t("Mode change"));
    if (file.submodule) flags.push(t("Submodule"));
    header.textContent = `${file.path || t("Untracked file")}${flags.length ? ` · ${flags.join(" · ")}` : ""}`;
    body.appendChild(header);
    if (file.binary) {
      const binary = document.createElement("div");
      binary.className = "diff-line same";
      binary.textContent = t("Binary file — no text diff is shown.");
      body.appendChild(binary);
    }
    for (const hunk of file.hunks || []) {
      const head = document.createElement("div");
      head.className = "git-diff-hunk-head";
      head.textContent = `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@${hunk.header ? ` ${hunk.header}` : ""}`;
      body.appendChild(head);
      for (const item of hunk.lines) {
        const line = document.createElement("div");
        line.className = `diff-line ${item.type}`;
        const oldNo = document.createElement("span");
        oldNo.className = "line-no";
        oldNo.textContent = Number.isInteger(item.oldLine) ? String(item.oldLine) : "";
        let newNo;
        if (Number.isInteger(item.newLine) && item.type !== "del" && sourcePath) {
          newNo = document.createElement("button");
          newNo.type = "button";
          newNo.className = "line-no";
          newNo.textContent = String(item.newLine);
          newNo.dataset.tooltip = t("Open line {line} in source", { line: item.newLine });
          newNo.setAttribute("aria-label", newNo.dataset.tooltip);
          newNo.addEventListener("click", () => {
            void openGitSourceLine(sourcePath, item.newLine);
          });
        } else {
          newNo = document.createElement("span");
          newNo.className = "line-no";
          newNo.textContent = Number.isInteger(item.newLine) ? String(item.newLine) : "";
        }
        const sign = document.createElement("span");
        sign.className = "sign";
        sign.textContent = item.type === "add" ? "+" : item.type === "del" ? "-" : " ";
        const text = document.createElement("span");
        text.textContent = item.text || " ";
        if (item.lineTruncated) text.title = t("Long line truncated.");
        line.append(oldNo, newNo, sign, text);
        body.appendChild(line);
        if (!firstChanged && (item.type === "add" || item.type === "del")) firstChanged = line;
      }
    }
  }
  $("diffBackdrop").hidden = false;
  if (firstChanged) {
    requestAnimationFrame(() => firstChanged.scrollIntoView({ block: "nearest" }));
  }
}

async function openGitDiffForPath(path, scope = "worktree") {
  const connection = activeConnection();
  if (!connection?.connected || connectionState(connection) !== "connected") return;
  setStatus(t("Reading Git repository..."));
  try {
    const target = gitInspectionTarget();
    const checkoutPath = target.checkoutPath && target.checkoutPath !== "." ? target.checkoutPath : undefined;
    const result = await callTool("remote_git_diff", {
      workspaceId: target.workspaceId,
      ...(checkoutPath ? { checkoutPath } : {}),
      path,
      scope,
      maxOutputBytes: 1024 * 1024,
    });
    showGitComparison(result, path);
    setStatus(t("Ready"));
  } catch (error) {
    toast(gitErrorMessage(error), true);
    setStatus(t("Ready"));
  }
}


async function openGitSourceLine(path, line) {
  $("diffBackdrop").hidden = true;
  await openAtLocation(path, line);
}
