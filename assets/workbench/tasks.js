const runningTask = job => ["starting", "running", "cancelling"].includes(job.state);
let taskRefreshTimer;
function scheduleTaskRefresh(service, jobs = []) {
  clearTimeout(taskRefreshTimer);
  for (const job of jobs) {
    if (!runningTask(job) && service.data.tasks?.jobs?.some(old => old.execId === job.execId && runningTask(old))) {
      toast(job.label + " · " + t(job.state), job.state === "failed");
    }
  }
  if (!jobs.some(runningTask)) return;
  const poll = () => {
    if (service !== state.service || !service.visible || service.tab !== "tasks") return;
    if (document.hidden || modalResolver) taskRefreshTimer = setTimeout(poll, 2000);
    else void refreshServiceActive();
  };
  taskRefreshTimer = setTimeout(poll, 2500);
}

function renderTasks(body, jobs, workspaceId) {
  if (!jobs.length) body.appendChild(serviceCard(t("No background tasks")));
  const readonly = (state.policy?.mode || activeConnection()?.policyMode) === "read-only";
  for (const job of jobs) {
    const actions = [{ icon: "file", tooltip: "View log tail", run: () => watchTask(job, workspaceId) }];
    if (runningTask(job)) actions.push({
      icon: "stop", tooltip: "Cancel task", disabled: readonly || job.state === "cancelling",
      run: () => serviceAction("remote_exec_cancel", { execId: job.execId }),
    });
    else {
      if (job.canRepeat) actions.push({ icon: "refresh", tooltip: "Run again", disabled: readonly,
        run: () => repeatTask(job, workspaceId) });
      actions.push({ icon: "trash", tooltip: "Forget task", disabled: readonly, run: async () => {
        const current = captureView();
        if (await openModal({ title: t("Forget task"), message: job.label, danger: true }) && current()) {
          await serviceAction("remote_exec_forget", { execId: job.execId, confirm: true });
        }
      } });
    }
    const seconds = Math.floor((job.durationMs ?? Math.max(0, Date.now() - job.createdAt)) / 1000);
    const details = [t(job.state), job.exitCode == null ? "" : t("Exit {code}", { code: job.exitCode }),
      job.cwd, Math.floor(seconds / 60) + "m " + seconds % 60 + "s", new Date(job.createdAt).toLocaleTimeString()];
    body.appendChild(serviceCard(job.label || job.execId, details.filter(Boolean).join(" · "), actions));
  }
}

async function repeatTask(job, workspaceId) {
  const current = captureView();
  try {
    const info = await callTool("remote_exec_status", { workspaceId, execId: job.execId });
    if (!current() || !info.canRepeat || info.workspaceId !== workspaceId) return;
    const { mode, args, command, cwdRequested: cwd, pty, timeoutMs, label } = info;
    const message = cwd + "\n" + (mode === "argv" ? JSON.stringify([command, ...args]) : command);
    if (!await openModal({ title: t("Run again"), message }) || !current()) return;
    await serviceAction("remote_exec_start", { mode, command, args, cwd, pty, timeoutMs: timeoutMs || undefined, label });
  } catch (error) { if (current()) toast(textError(error), true); }
}

async function watchTask(job, workspaceId) {
  const current = captureView();
  const pre = document.createElement("pre");
  pre.className = "plain-preview";
  $("diffBody").replaceChildren(pre);
  $("diffTitle").textContent = job.label || job.execId;
  $("diffSummary").textContent = t("View log tail");
  $("diffBackdrop").hidden = false;
  let offset = Math.max(0, job.stdoutBytes + job.stderrBytes - 65536);
  let partial = offset > 0;
  let text = "";
  const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
  const flush = () => decoders.stdout.decode() + decoders.stderr.decode();
  const active = () => current() && pre.isConnected && !$("diffBackdrop").hidden;
  while (active()) {
    if (document.hidden) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      continue;
    }
    try {
      const page = await callTool("remote_exec_log", {
        workspaceId, execId: job.execId, afterOffset: offset, maxBytes: 65536, encoding: "base64",
      });
      if (!active()) break;
      offset = page.nextOffset;
      if (page.missedBytes) text += flush() + "\n…\n";
      for (const entry of page.entries) {
        text += decoders[entry.stream].decode(Uint8Array.from(atob(entry.data), ch => ch.charCodeAt(0)), { stream: true });
      }
      const done = !runningTask(page) && !page.hasMore;
      if (done) text += flush();
      partial ||= !!page.missedBytes || text.length > 262144;
      text = text.slice(-262144);
      const body = $("diffBody");
      const follow = body.scrollHeight - body.scrollTop - body.clientHeight < 40;
      if (page.entries.length || done) renderLinkedText(pre, text, job.cwd);
      $("diffSummary").textContent = t(page.state) + (partial ? " · " + t("Partial log") : "");
      if (follow) body.scrollTop = body.scrollHeight;
      if (done) return;
      await new Promise(resolve => setTimeout(resolve, page.hasMore ? 50 : 1500));
    } catch (error) {
      if (active()) $("diffSummary").textContent = textError(error);
      return;
    }
  }
  if (!current() && pre.isConnected) closeDiffModal();
}
