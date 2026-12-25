function gitErrorMessage(error) {
  const messages = {
    GIT_NOT_REPOSITORY: "This workspace is not a Git repository.",
    GIT_UNAVAILABLE: "Git is unavailable on the remote server.",
    GIT_REPOSITORY_CORRUPT: "The remote Git repository is damaged.",
    GIT_REPOSITORY_OUTSIDE_WORKSPACE: "The Git repository is outside the active workspace.",
    GIT_REPOSITORY_UNSAFE: "Git cannot access this repository safely.",
    GIT_TIMEOUT: "Git command timed out.",
    CANCELLED: "Git command was cancelled.",
    SSH_CONNECTION_LOST: "SSH disconnected while reading Git.",
    GIT_COMMAND_FAILED: "Git command failed.",
    GIT_DIFF_FAILED: "Git command failed.",
  };
  return t(messages[error?.code] || "Git command failed.");
}

function gitScopeLabel(scope = state.git.scope) {
  return scope === "staged" ? t("Staged diff") : t("Working tree diff");
}

function gitActiveWorkspaceId() {
  const connection = activeConnection();
  return connection?.workspaceId || connection?.id || null;
}

function gitInspectionTarget() {
  const activeWorkspaceId = gitActiveWorkspaceId();
  const target = state.git.checkoutTarget;
  if (!target || !activeWorkspaceId) {
    return { workspaceId: activeWorkspaceId, checkoutPath: null };
  }
  return target;
}

function gitTargetKey(target) {
  const checkoutPath = target?.checkoutPath && target.checkoutPath !== "."
    ? String(target.checkoutPath).replace(/\/+$/u, "")
    : "";
  return `${target?.workspaceId || ""}\u0000${checkoutPath}`;
}

function gitTargetLabel(target = gitInspectionTarget()) {
  if (!target?.checkoutPath || target.checkoutPath === ".") return t("Current workspace");
  const workspace = target.workspaceName || target.workspaceId || "";
  return `${workspace}/${target.checkoutPath}`;
}

function gitSourcePathForActiveWorkspace(path) {
  const target = gitInspectionTarget();
  const activeWorkspaceId = gitActiveWorkspaceId();
  if (!path || !activeWorkspaceId || target.workspaceId !== activeWorkspaceId) return null;
  const prefix = target.checkoutPath && target.checkoutPath !== "." ? String(target.checkoutPath).replace(/\/+$/u, "") : "";
  return prefix ? `${prefix}/${String(path).replace(/^\/+/u, "")}` : path;
}

function gitCheckoutChoices() {
  const activeWorkspaceId = gitActiveWorkspaceId();
  const current = activeConnection();
  if (!activeWorkspaceId || !current) return [];
  const choices = [{
    workspaceId: activeWorkspaceId,
    checkoutPath: null,
    path: current.rootReal || current.root || ".",
    workspaceName: current.name || current.host || activeWorkspaceId,
  }];
  const seen = new Set([gitTargetKey(choices[0])]);
  for (const checkout of state.git.checkouts || []) {
    if (!checkout?.authorized || checkout.bare || checkout.kind === "bare" || !checkout.workspaceId) continue;
    const choice = {
      workspaceId: checkout.workspaceId,
      checkoutPath: checkout.relativePath || ".",
      path: checkout.path || null,
      workspaceName: checkout.workspaceName || checkout.workspaceId,
      branch: checkout.branch || null,
      head: checkout.head || null,
      detached: checkout.detached === true,
      current: checkout.current === true,
    };
    const key = gitTargetKey(choice);
    if (seen.has(key)) continue;
    seen.add(key);
    choices.push(choice);
  }
  const selected = state.git.checkoutTarget;
  if (selected && !choices.some((choice) => gitTargetKey(choice) === gitTargetKey(selected))) {
    state.git.checkoutTarget = null;
  }
  return choices;
}

function renderGitCheckoutSelect() {
  const select = $("gitCheckoutSelect");
  const choices = gitCheckoutChoices();
  select.replaceChildren();
  for (const choice of choices) {
    const option = document.createElement("option");
    option.value = JSON.stringify({
      workspaceId: choice.workspaceId,
      checkoutPath: choice.checkoutPath,
    });
    const branch = choice.branch || (choice.detached ? t("Detached HEAD") : "");
    option.textContent = choice.checkoutPath && choice.checkoutPath !== "."
      ? `${choice.workspaceName}/${choice.checkoutPath}${branch ? ` · ${branch}` : ""}`
      : t("Current workspace");
    option.title = `${choice.path || choice.workspaceName}${branch ? ` · ${branch}` : ""}${
      choice.head ? ` · ${choice.head.slice(0, 8)}` : ""
    }`;
    select.appendChild(option);
  }
  const target = gitInspectionTarget();
  select.value = JSON.stringify({
    workspaceId: target.workspaceId,
    checkoutPath: target.checkoutPath || null,
  });
  select.classList.toggle("hidden", choices.length <= 1 || !state.git.visible);
  select.dataset.tooltip = t("Git checkout being viewed");
  select.setAttribute("aria-label", t("Git checkout being viewed"));
  select.title = choices.length
    ? `${t("Git checkout being viewed")}: ${gitTargetLabel()}${target.path ? ` · ${target.path}` : ""}`
    : t("Git checkout being viewed");
}

async function refreshGitCheckouts() {
  const workspaceId = gitActiveWorkspaceId();
  const connection = activeConnection();
  if (!state.git.visible || !workspaceId || !connection?.connected || connectionState(connection) !== "connected") {
    renderGitCheckoutSelect();
    renderGitControls();
    return null;
  }
  const token = ++state.git.checkoutRequestToken;
  try {
    const result = await callTool("remote_git_checkouts", { workspaceId });
    if (token !== state.git.checkoutRequestToken || state.activeId !== connection.id) return null;
    state.git.checkouts = Array.isArray(result.checkouts)
      ? result.checkouts.filter((checkout) => checkout.authorized && !checkout.bare).map((checkout) => ({ ...checkout }))
      : [];
    state.git.checkoutsAnchorWorkspaceId = workspaceId;
    renderGitControls();
    return result;
  } catch {
    if (token === state.git.checkoutRequestToken && state.activeId === connection.id) {
      state.git.checkouts = [];
      state.git.checkoutsAnchorWorkspaceId = workspaceId;
      renderGitControls();
    }
    return null;
  }
}

function selectGitCheckout(value) {
  let selected;
  try {
    selected = JSON.parse(value);
  } catch {
    return;
  }
  const choice = gitCheckoutChoices().find((item) =>
    gitTargetKey(item) === gitTargetKey({
      workspaceId: selected?.workspaceId,
      checkoutPath: selected?.checkoutPath || null,
    }),
  );
  if (!choice) return;
  const activeWorkspaceId = gitActiveWorkspaceId();
  state.git.checkoutTarget = choice.workspaceId === activeWorkspaceId && (!choice.checkoutPath || choice.checkoutPath === ".")
    ? null
    : choice;
  state.git.status = null;
  state.git.diff = null;
  state.git.log = null;
  state.git.branches = null;
  state.git.error = null;
  state.git.stale = true;
  state.git.requestToken += 1;
  renderGitUi();
  renderConnectionControls();
  void refreshGitActive(true);
}

function gitMarkFor(entry) {
  if (entry.unmerged) return "U";
  if (entry.status === "untracked") return "?";
  if (entry.status === "added") return "A";
  if (entry.status === "deleted") return "D";
  if (entry.status === "renamed") return "R";
  if (entry.status === "copied") return "C";
  if (entry.status === "type-changed") return "T";
  return "M";
}

function gitStatusName(entry) {
  return entry.unmerged ? "unmerged" : entry.status || "modified";
}

function renderGitControls() {
  const visible = state.git.visible;
  const current = activeConnection();
  const online = Boolean(current?.connected) && connectionState(current) === "connected";
  $("sidebar").classList.toggle("git-active", visible);
  $("gitPanel").classList.toggle("hidden", !visible);
  $("gitPanel").setAttribute("aria-label", t("Remote Git"));
  $("gitButton").classList.toggle("active", visible);
  $("gitButton").disabled = !current || state.busy;
  $("gitButton").dataset.tooltip = t("Remote Git");
  $("gitButton").setAttribute("aria-label", t("Remote Git"));
  $("gitCloseButton").dataset.tooltip = t("Close Git panel");
  $("gitCloseButton").setAttribute("aria-label", t("Close Git panel"));
  const viewButtons = [
    ["gitStatusButton", "status", "Git status"],
    ["gitDiffButton", "diff", "Git diff"],
    ["gitHistoryButton", "history", "Git history"],
    ["gitBranchesButton", "branches", "Git branches"],
  ];
  for (const [id, view, label] of viewButtons) {
    const button = $(id);
    button.classList.toggle("active", state.git.view === view);
    button.setAttribute("aria-selected", state.git.view === view ? "true" : "false");
    button.dataset.tooltip = t(label);
    button.setAttribute("aria-label", t(label));
    button.disabled = !current || !online;
  }
  $("gitScopes").classList.toggle("hidden", state.git.view !== "diff");
  $("gitWorktreeButton").classList.toggle("active", state.git.scope === "worktree");
  $("gitStagedButton").classList.toggle("active", state.git.scope === "staged");
  $("gitWorktreeButton").dataset.tooltip = t("Unstaged changes");
  $("gitWorktreeButton").setAttribute("aria-label", t("Unstaged changes"));
  $("gitStagedButton").dataset.tooltip = t("Staged changes");
  $("gitStagedButton").setAttribute("aria-label", t("Staged changes"));
  $("gitWorktreeButton").disabled = !current || !online;
  $("gitStagedButton").disabled = !current || !online;
  renderGitCheckoutSelect();
  let summary = "";
  if (state.git.loading) summary = t("Reading Git repository...");
  else if (state.git.error) summary = gitErrorMessage(state.git.error);
  else if (state.git.view === "diff" && state.git.diff?.isRepository !== false) {
    summary = gitScopeLabel(state.git.scope);
  } else if (state.git.view === "history") {
    summary = t("Git history");
  } else if (state.git.view === "branches") {
    summary = t("Git branches");
  } else if (state.git.status?.isRepository) {
    const status = state.git.status;
    const branch = status.branch?.branch || (status.branch?.detached ? t("Detached HEAD") : "Git");
    const head = status.branch?.head ? status.branch.head.slice(0, 8) : "";
    summary = `${branch}${head ? ` · ${head}` : ""}${status.clean ? ` · ${t("Clean")}` : ` · ${t("{count} changed", { count: status.changes.length })}`}`;
  }
  const target = gitInspectionTarget();
  if (target?.checkoutPath && target.checkoutPath !== "." && summary) {
    summary = `${gitTargetLabel(target)} · ${summary}`;
  }
  $("gitSummary").textContent = summary;
  $("gitSummary").title = summary;
  $("gitScopes").setAttribute("aria-label", t("Git diff"));
  $("gitPanel").dataset.stale = state.git.stale ? "true" : "false";
}

function gitErrorDetail(error) {
  if (!error) return "";
  const parts = [];
  if (error.details?.operation) parts.push(error.details.operation);
  if (Number.isInteger(error.details?.exitCode)) parts.push(`exit ${error.details.exitCode}`);
  const stderr = String(error.details?.stderr || "").trim();
  const detail = stderr || (error.message && error.message !== gitErrorMessage(error) ? String(error.message).trim() : "");
  if (!detail && !parts.length) return "";
  const header = parts.length ? `[${parts.join(" · ")}] ` : "";
  return `${header}${detail}`.slice(0, 600);
}

function appendGitNote(message, mono = false) {
  const note = document.createElement("div");
  note.className = "git-note";
  if (mono) {
    note.style.fontFamily = "var(--mono)";
    note.style.fontSize = "var(--ui-font-size-xs)";
    note.style.whiteSpace = "pre-wrap";
  }
  note.textContent = message;
  $("gitBody").appendChild(note);
}

function appendGitSection(title, entries, { staged = false } = {}) {
  if (!Array.isArray(entries) || !entries.length) return;
  const heading = document.createElement("div");
  heading.className = "git-section-title";
  heading.textContent = title;
  $("gitBody").appendChild(heading);
  for (const entry of entries) {
    const row = document.createElement("div");
    row.className = "git-row";
    row.dataset.path = entry.path;
    const mark = document.createElement("span");
    const statusName = gitStatusName(entry);
    mark.className = `git-status-mark ${statusName}${staged || entry.staged ? " staged" : ""}`;
    mark.textContent = gitMarkFor(entry);
    mark.title = statusName;
    const file = document.createElement("button");
    file.type = "button";
    file.className = "git-file";
    file.textContent = entry.path;
    const sourcePath = gitSourcePathForActiveWorkspace(entry.path);
    const fileLabel = entry.originalPath ? `${entry.originalPath} → ${entry.path}` : entry.path;
    file.dataset.tooltip = sourcePath ? fileLabel : t("Read-only comparison");
    file.setAttribute("aria-label", fileLabel);
    file.addEventListener("click", () => {
      if (sourcePath) void openFile(sourcePath);
      else void openGitDiffForPath(entry.path, entry.staged || staged ? "staged" : "worktree");
    });
    const diffButton = document.createElement("button");
    diffButton.type = "button";
    diffButton.className = "icon-btn";
    diffButton.dataset.tooltip = t("Show diff");
    diffButton.setAttribute("aria-label", t("Show diff"));
    diffButton.appendChild(iconSvg("gitDiff"));
    diffButton.addEventListener("click", () => {
      void openGitDiffForPath(entry.path, entry.staged || staged ? "staged" : "worktree");
    });
    row.append(mark, file, diffButton);
    $("gitBody").appendChild(row);
  }
}

function renderGitStatusView() {
  const status = state.git.status;
  if (!status) return;
  if (!status.isRepository) {
    appendGitNote(t("This workspace is not a Git repository."));
    return;
  }
  appendGitSection(t("Staged ({count})", { count: status.staged.length }), status.staged, { staged: true });
  appendGitSection(t("Unstaged ({count})", { count: status.unstaged.length }), status.unstaged);
  appendGitSection(t("Untracked ({count})", { count: status.untracked.length }), status.untracked);
  appendGitSection(t("Conflicts ({count})", { count: status.conflicted.length }), status.conflicted);
  if (status.clean) appendGitNote(t("Working tree clean"));
  if (status.truncated) appendGitNote(t("Output truncated; retained diff is incomplete."));
}

function renderGitDiffView() {
  const data = state.git.diff;
  if (!data) return;
  if (data.isRepository === false) {
    appendGitNote(t("This workspace is not a Git repository."));
    return;
  }
  if (!data.files.length) {
    appendGitNote(t("No changes to compare."));
    return;
  }
  for (const file of data.files) {
    const header = document.createElement("div");
    header.className = "git-diff-file git-diff-header";
    header.dataset.path = file.path || data.path || "";
    const fileButton = document.createElement("button");
    fileButton.type = "button";
    fileButton.className = "git-file";
    fileButton.textContent = file.path || data.path || t("Untracked file");
    fileButton.dataset.tooltip = t("Read-only comparison");
    fileButton.setAttribute("aria-label", fileButton.textContent);
    fileButton.addEventListener("click", () => showGitComparison(data, file.path));
    const additions = file.hunks.reduce(
      (count, hunk) => count + hunk.lines.filter((line) => line.type === "add").length,
      0,
    );
    const deletions = file.hunks.reduce(
      (count, hunk) => count + hunk.lines.filter((line) => line.type === "del").length,
      0,
    );
    const counts = document.createElement("span");
    counts.className = "git-diff-badge";
    counts.textContent = file.binary ? "BIN" : `+${additions} -${deletions}`;
    const sourceButton = document.createElement("button");
    sourceButton.type = "button";
    sourceButton.className = "icon-btn";
    sourceButton.dataset.tooltip = t("Open source");
    sourceButton.setAttribute("aria-label", t("Open source"));
    sourceButton.appendChild(iconSvg("file"));
    const sourcePath = gitSourcePathForActiveWorkspace(file.path || data.path);
    sourceButton.disabled = file.status === "deleted" || !sourcePath;
    if (!sourcePath) {
      sourceButton.dataset.tooltip = t("Source belongs to another Git checkout. Select that workspace to edit it.");
    }
    sourceButton.addEventListener("click", () => {
      if (sourcePath) void openFile(sourcePath);
    });
    header.append(fileButton, counts, sourceButton);
    $("gitBody").appendChild(header);
  }
  if (data.truncated) appendGitNote(t("Output truncated; retained diff is incomplete."));
}

function renderGitHistoryView() {
  const data = state.git.log;
  if (!data) return;
  if (data.isRepository === false) {
    appendGitNote(t("This workspace is not a Git repository."));
    return;
  }
  if (!data.commits.length) {
    appendGitNote(t("No commits yet."));
    return;
  }
  for (const commit of data.commits) {
    const row = document.createElement("div");
    row.className = "git-history-row";
    row.dataset.hash = commit.hash;
    row.dataset.tooltip = commit.parents.length
      ? t("Parents: {hash}", { hash: commit.parents.join(" ") })
      : t("Root commit");
    const graph = document.createElement("pre");
    graph.className = "git-graph";
    graph.textContent = commit.graph || "* ";
    const meta = document.createElement("div");
    meta.className = "git-commit-meta";
    const subject = document.createElement("div");
    subject.className = "git-commit-subject";
    for (const ref of commit.refs) {
      const badge = document.createElement("span");
      badge.className = "git-ref";
      badge.textContent = ref;
      subject.append(badge, document.createTextNode(" "));
    }
    subject.append(document.createTextNode(commit.subject));
    const detail = document.createElement("div");
    detail.className = "git-commit-detail";
    detail.textContent = `${commit.shortHash} · ${commit.author} · ${commit.date}`;
    meta.append(subject, detail);
    row.append(graph, meta);
    $("gitBody").appendChild(row);
  }
  if (data.truncated) appendGitNote(t("Output truncated; retained diff is incomplete."));
}

function renderGitBranchesView() {
  const data = state.git.branches;
  if (!data) return;
  if (data.isRepository === false) {
    appendGitNote(t("This workspace is not a Git repository."));
    return;
  }
  if (!data.branches.length) {
    appendGitNote(t("No branches."));
    return;
  }
  for (const branch of data.branches) {
    const row = document.createElement("div");
    row.className = `git-branch-row${branch.current ? " current" : ""}`;
    row.dataset.ref = branch.refname;
    row.dataset.tooltip = branch.current
      ? t("Current branch")
      : branch.remote ? t("Remote branch") : branch.refname;
    const mark = document.createElement("span");
    mark.textContent = branch.current ? "●" : branch.remote ? "◇" : "○";
    const name = document.createElement("span");
    name.className = "grow";
    name.textContent = branch.name;
    const hash = document.createElement("span");
    hash.className = "hash";
    hash.textContent = branch.commit ? branch.commit.slice(0, 8) : "";
    row.append(mark, name, hash);
    $("gitBody").appendChild(row);
  }
}

function renderGitUi() {
  renderGitControls();
  if (!state.git.visible) return;
  const body = $("gitBody");
  body.replaceChildren();
  const connection = activeConnection();
  if (!connection) {
    appendGitNote(t("No remote workspace is connected."));
    return;
  }
  if (!connection.connected || connectionState(connection) !== "connected") {
    appendGitNote(t("Connect before reading Git data."));
    return;
  }
  if (state.git.loading && !state.git[state.git.view]) {
    appendGitNote(t("Reading Git repository..."));
    return;
  }
  if (state.git.error) {
    appendGitNote(gitErrorMessage(state.git.error));
    const detail = gitErrorDetail(state.git.error);
    if (detail) appendGitNote(detail, true);
    return;
  }
  if (state.git.view === "status") renderGitStatusView();
  else if (state.git.view === "diff") renderGitDiffView();
  else if (state.git.view === "history") renderGitHistoryView();
  else if (state.git.view === "branches") renderGitBranchesView();
  if (state.git.stale && !state.git.loading && state.git[state.git.view]) {
    const hint = document.createElement("div");
    hint.className = "git-note";
    hint.textContent = t("Git data is stale; refresh or switch views.");
    body.appendChild(hint);
  }
}
