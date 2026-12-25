let searchGeneration = 0;
function syncSearchUi() {
  const mode = state.searchOptions.mode || "both";
  const path = state.searchOptions.path || ".";
  $("searchRegex").checked = !!state.searchOptions.regex;
  const regexBtn = $("searchRegexButton");
  if (regexBtn) {
    regexBtn.classList.toggle("active", !!state.searchOptions.regex);
    regexBtn.setAttribute("aria-pressed", state.searchOptions.regex ? "true" : "false");
    regexBtn.dataset.tooltip = t("{label}: {state}", {
      label: t("Regular expression"),
      state: t(state.searchOptions.regex ? "on" : "off"),
    });
  }
  $("searchInclude").value = state.searchOptions.include || "";
  $("searchExclude").value = state.searchOptions.exclude || "";
  const labels = { both: "All", names: "Files", content: "Text" };
  const select = $("searchMode");
  for (const option of select.options) option.textContent = t(labels[option.value]);
  select.value = mode;
  select.setAttribute("aria-label", t("Search mode"));
  const input = $("searchInput");
  input.placeholder = path !== "." ? t("Search in {path}", { path })
    : mode === "names" ? t("File or path:line") : t("Search remote workspace");
  input.title = input.placeholder;
  $("searchResults").hidden = !state.searchActive;
  $("tree").classList.toggle("hidden", state.searchActive);
  $("searchStopButton").classList.toggle("hidden", !state.searchActive || !state.searchJob);
  if (state.searchActive) renderSearchResults();
  renderSearchOptionButtons();
}

function focusSearch(mode, path = ".") {
  if (state.git.visible) setGitPanelVisible(false);
  if (state.service.visible) setServicePanelVisible(false);
  clearSearch();
  state.searchOptions.mode = mode;
  state.searchOptions.path = path;
  syncSearchUi();
  $("searchInput").focus();
  if (mode === "names") quickFiles("");
}

async function runSearch(query) {
  quickIndex = -1;
  const current = captureView();
  const generation = ++searchGeneration;
  const connection = activeConnection();
  if (!connection?.connected) return;
  let value = query.trim();
  if (!value) return clearSearch();
  const { mode = "both", path = "." } = state.searchOptions;
  let line, column, endLine;
  if (mode === "names" && !state.searchOptions.regex) {
    const location = parseSourceLocation(value);
    if (location) {
      ({ path: value, line, column, endLine } = location);
    }
    if (!value) return;
    const target = joinPath(path, value);
    if (value.includes("/") || state.docs.has(target)) {
      clearSearch();
      return openAtLocation(target, line, column, endLine);
    }
  }
  const pref = currentPreferences();
  if (pref && pref.restore !== "off" && value.length <= 200) {
    pref.queries = [value, ...pref.queries.filter(q => q !== value)].slice(0, 8);
    saveSessionSoon();
    renderShortcuts();
  }
  const workspaceId = connection.workspaceId || connection.id;
  if (state.searchJob?.searchId) {
    await callTool("remote_search_cancel", {
      workspaceId: state.searchJob.workspaceId || workspaceId,
      searchId: state.searchJob.searchId,
    }).catch(() => {});
  }
  if (!current() || generation !== searchGeneration) return;
  setStatus(t('Searching for "{query}"...', { query: value }));
  try {
    const started = await callTool("remote_search_start", {
      workspaceId,
      query: value, path, mode,
      patternSyntax: state.searchOptions.regex ? "regex" : "literal",
      glob: state.searchOptions.include?.trim() || undefined,
      ignorePatterns: (state.searchOptions.exclude || "").split(",").map(s => s.trim().replace(/\/$/u, "")).filter(Boolean),
      caseSensitive: state.searchOptions.caseSensitive === true,
      includeHidden: state.searchOptions.includeHidden === true,
      useDefaultIgnores: state.searchOptions.useDefaultIgnores !== false,
      maxResults: 200,
      maxDepth: 8,
      maxFileBytes: 512 * 1024,
    });
    if (!current() || generation !== searchGeneration) {
      void callTool("remote_search_cancel", { workspaceId, searchId: started.searchId }).catch(() => {});
      return;
    }
    state.searchJob = {
      line, column, endLine,
      searchId: started.searchId,
      workspaceId,
      query: value,
      offset: 0,
      limit: 50,
    };
    state.searchResults = started.matches || [];
    state.searchActive = true;
    $("searchResults").hidden = false;
    $("tree").classList.add("hidden");
    $("searchStopButton").classList.remove("hidden");
    renderSearchResults(started);
    scheduleSearchPoll(started.searchId, 80);
  } catch (error) {
    if (!current() || generation !== searchGeneration) return;
    toast(textError(error), true);
    setStatus(t("Ready"));
  }
}

let searchPollTimer = null;
let searchPollToken = 0;

function scheduleSearchPoll(searchId, delay = 250) {
  const token = ++searchPollToken;
  if (searchPollTimer) clearTimeout(searchPollTimer);
  searchPollTimer = setTimeout(() => void pollSearchJob(searchId, token), delay);
}

async function pollSearchJob(searchId, token = searchPollToken) {
  const job = state.searchJob;
  const connection = activeConnection();
  if (!job || job.searchId !== searchId || !connection?.connected) return;
  if (token !== searchPollToken) return;
  try {
    const result = await callTool("remote_search_status", {
      workspaceId: job.workspaceId,
      searchId,
      offset: 0,
      limit: job.limit,
    });
    if (state.searchJob !== job) return;
    state.searchResults = result.matches || [];
    renderSearchResults(result);
    if (["queued", "running", "cancelling"].includes(result.state)) {
      setStatus(t("Searching... {count} matches so far", {
        count: result.totalMatched ?? state.searchResults.length,
      }));
      scheduleSearchPoll(searchId, 280);
      return;
    }
    $("searchStopButton").classList.add("hidden");
    setStatus(t("{count} results", { count: result.totalMatched ?? state.searchResults.length }));
  } catch (error) {
    if (state.searchJob !== job || token !== searchPollToken) return;
    if (error.code === "SEARCH_JOB_NOT_FOUND") {
      state.searchJob = null;
      return;
    }
    toast(textError(error), true);
    scheduleSearchPoll(searchId, 900);
  }
}

async function loadMoreSearchResults() {
  const job = state.searchJob;
  if (!job || !activeConnection()?.connected) return;
  if (state.searchResults.length >= 200) {
    toast(t("Search result page limit reached; refine the query to see more."));
    return;
  }
  try {
    const result = await callTool("remote_search_status", {
      workspaceId: job.workspaceId,
      searchId: job.searchId,
      offset: state.searchResults.length,
      limit: job.limit,
    });
    if (state.searchJob !== job) return;
    const known = new Set(state.searchResults.map((match) =>
      `${match.path}:${match.line || 0}:${match.type}`,
    ));
    state.searchResults.push(...(result.matches || []).filter((match) =>
      !known.has(`${match.path}:${match.line || 0}:${match.type}`),
    ));
    renderSearchResults({ ...result, offset: 0, available: state.searchResults.length });
  } catch (error) {
    toast(textError(error), true);
  }
}

function renderSearchResults(result = {}) {
  const holder = $("searchResults");
  holder.replaceChildren();
  if (!state.searchResults.length) {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = result.error ? textError(result.error) : t(result.state === "running" ? "Searching…" : "No matches found.");
    holder.appendChild(note);
    if (!result.error && !result.truncated && result.state !== "failed") return;
  }
  for (const match of state.searchResults) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "search-result";
    const title = document.createElement("strong");
    title.textContent = match.path;
    const detail = document.createElement("span");
    detail.textContent = match.type === "content"
      ? t("line {line}: {snippet}", { line: match.line, snippet: match.snippet })
      : t("file or folder name");
    const meta = document.createElement("small");
    meta.textContent = match.type === "content" ? t("content match") : t("name match");
    button.append(title, detail, meta);
    button.addEventListener("click", () => void openSearchResult(match));
    button.addEventListener("contextmenu", event => {
      event.preventDefault();
      openActionMenu($("contextMenu"), [fileReference(match.path),
        { label: t("Add match to {host}", { host: hostBrand() }), icon: "file", disabled: !match.line || !supportsModelContext(),
          run: () => addReference(match.path, match.snippet, { startLine: match.line, endLine: match.line }) }],
        event.clientX, event.clientY);
    });
    holder.appendChild(button);
  }
  if (result.truncated) {
    const note = document.createElement("div");
    note.className = "tree-note";
    const timedOut = result.truncatedReasons?.includes("time-budget");
    note.textContent = timedOut
      ? t("Incomplete search. Time limit reached. Narrow the folder or file pattern.")
      : !result.partial && result.truncatedReasons?.includes("result-limit")
        ? t("Result limit reached. Narrow the folder or file pattern.")
        : t("Search stopped at the result or scan limit.");
    holder.prepend(note);
  }
  if (result.state === "running") {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = t("Partial results; the search is still running.");
    holder.appendChild(note);
  }
  if (result.error && state.searchResults.length) {
    const note = document.createElement("div");
    note.className = "tree-note";
    note.textContent = textError(result.error);
    holder.appendChild(note);
  }
  if (result.hasMore && !["queued", "running", "cancelling"].includes(result.state)) {
    const more = document.createElement("button");
    more.type = "button";
    more.className = "search-result";
    more.append(iconSvg("arrowDown"), document.createTextNode(t("Load more results")));
    more.addEventListener("click", () => void loadMoreSearchResults());
    holder.appendChild(more);
  }
  if (result.state === "failed" && state.searchJob?.searchId) {
    const retry = document.createElement("button");
    retry.type = "button";
    retry.className = "search-result";
    retry.append(iconSvg("refresh"), document.createTextNode(t("Retry search")));
    retry.addEventListener("click", async () => {
      try {
        const job = state.searchJob;
        const restarted = await callTool("remote_search_retry", {
          workspaceId: state.searchJob.workspaceId,
          searchId: state.searchJob.searchId,
        });
        if (state.searchJob !== job) return;
        state.searchJob.searchId = restarted.searchId;
        state.searchResults = [];
        renderSearchResults(restarted);
        scheduleSearchPoll(restarted.searchId, 80);
      } catch (error) {
        toast(textError(error), true);
      }
    });
    holder.appendChild(retry);
  }
}

function clearSearch() {
  quickIndex = -1;
  ++searchGeneration;
  ++searchPollToken;
  state.searchOptions.path = ".";
  const job = state.searchJob;
  const connection = activeConnection();
  if (job?.searchId && connection) {
    callTool("remote_search_cancel", {
      workspaceId: job.workspaceId,
      searchId: job.searchId,
    }).catch(() => {});
  }
  state.searchJob = null;
  state.searchActive = false;
  $("searchInput").value = "";
  $("searchResults").hidden = true;
  $("tree").classList.remove("hidden");
  $("searchStopButton").classList.add("hidden");
  syncSearchUi();
  renderTree();
}

async function revealDirectory(path) {
  const currentView = captureView();
  if (path === ".") return;
  const segments = path.split("/").filter(Boolean);
  let current = ".";
  await loadDirectory(".");
  if (!currentView()) return;
  nodeFor(".").expanded = true;
  for (const segment of segments) {
    current = joinPath(current, segment);
    await loadDirectory(current);
    if (!currentView()) return;
    nodeFor(current).expanded = true;
  }
  renderTree();
}

async function openSearchResult(match) {
  const current = captureView();
  if (!activeConnection()?.connected) return;
  const { line, column, endLine } = state.searchJob || {};
  if (state.searchJob) state.searchJob.activeIndex = state.searchResults.indexOf(match);
  if (match.entryType === "directory") {
    clearSearch();
    await revealDirectory(match.path);
    if (current()) selectPath(match.path);
  } else {
    await openAtLocation(match.path, match.line || line, column, endLine);
  }
}

function nextSearchResult(direction) {
  const job = state.searchJob;
  const length = state.searchResults.length;
  if (!job || !length) return;
  const index = ((job.activeIndex ?? (direction > 0 ? -1 : 0)) + direction + length) % length;
  $("searchResults").children[index]?.scrollIntoView({ block: "nearest" });
  return openSearchResult(state.searchResults[index]);
}

let quickIndex = -1;
const recentFiles = new WeakMap();
function noteRecent(path) {
  const previous = recentFiles.get(state.docs) || [];
  recentFiles.set(state.docs, [path, ...previous.filter(item => item !== path)].slice(0, 30));
}
function fuzzyRank(path, input) {
  let at = 0, gap = 0;
  for (const ch of input) {
    const next = path.indexOf(ch, at);
    if (next < 0) return Infinity;
    gap += next - at;
    at = next + 1;
  }
  return gap;
}
function quickFiles(input) {
  quickIndex = -1;
  if (state.searchOptions.mode !== "names" || state.searchOptions.regex || input.includes(":")) return;
  const candidates = new Set([...(recentFiles.get(state.docs) || []), ...state.docs.keys()]);
  if (input) {
    for (const node of state.nodes.values()) {
      for (const item of node.entries || []) if (item.type === "file") candidates.add(item.path);
      if (candidates.size >= 5000) break;
    }
  }
  const prefix = state.searchOptions.path === "." ? "" : (state.searchOptions.path || "") + "/";
  const norm = s => state.searchOptions.caseSensitive ? s : s.toLowerCase();
  const matches = [...candidates].filter(path => path.startsWith(prefix))
    .map(path => ({ path, type: "name", rank: fuzzyRank(norm(path), norm(input)) }))
    .filter(item => Number.isFinite(item.rank)).sort((a, b) => a.rank - b.rank).slice(0, 30);
  if (!matches.length) {
    state.searchActive = false;
    $("tree").classList.remove("hidden");
    $("searchResults").hidden = true;
    return;
  }
  state.searchActive = true;
  state.searchResults = matches;
  $("searchResults").hidden = false;
  $("tree").classList.add("hidden");
  renderSearchResults();
}
$("searchInput").addEventListener("keydown", event => {
  if (event.isComposing || !state.searchResults.length || !state.searchActive) return;
  if (event.key === "Enter" && state.searchResults[quickIndex]) {
    event.preventDefault();
    void openSearchResult(state.searchResults[quickIndex]);
  } else if (["ArrowUp", "ArrowDown"].includes(event.key)) {
    event.preventDefault();
    const list = $("searchResults").querySelectorAll(".search-result");
    list[quickIndex]?.classList.remove("picked");
    const size = state.searchResults.length;
    quickIndex = ((quickIndex < 0 && event.key === "ArrowUp" ? 0 : quickIndex) +
      (event.key === "ArrowUp" ? -1 : 1) + size) % size;
    list[quickIndex]?.classList.add("picked");
    list[quickIndex]?.scrollIntoView({ block: "nearest" });
  }
});
for (const [id, key] of [["searchRegex", "regex"], ["searchInclude", "include"], ["searchExclude", "exclude"]]) {
  $(id).addEventListener("input", e => {
    state.searchOptions[key] = key === "regex" ? e.target.checked : e.target.value;
  });
}
