const XTERM_CLASSES = {
  Terminal: typeof window.Terminal === "function" ? window.Terminal : window.Terminal?.Terminal,
  FitAddon: typeof window.FitAddon === "function" ? window.FitAddon : window.FitAddon?.FitAddon,
  Unicode11Addon:
    typeof window.Unicode11Addon === "function"
      ? window.Unicode11Addon
      : window.Unicode11Addon?.Unicode11Addon,
};
const TERMINAL_ENGINE_AVAILABLE = Object.values(XTERM_CLASSES).every(
  (value) => typeof value === "function",
);
const TERMINAL_SCROLLBACK_LINES = 5000;

function parseCssColor(value) {
  const match = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/u.exec(
    String(value || "").trim(),
  );
  if (!match) return null;
  return {
    r: Number(match[1]),
    g: Number(match[2]),
    b: Number(match[3]),
    a: match[4] === undefined ? 1 : Number(match[4]),
  };
}

function colorWithAlpha(value, alpha) {
  const color = parseCssColor(value);
  if (!color) return value;
  return `rgba(${Math.round(color.r)}, ${Math.round(color.g)}, ${Math.round(color.b)}, ${alpha})`;
}

function terminalTheme() {
  const shellStyle = getComputedStyle($("terminalShell"));
  const background = shellStyle.backgroundColor || "#171717";
  const foreground = shellStyle.color || "#f4f4f5";
  const rootStyle = getComputedStyle(document.documentElement);
  const accent = rootStyle.getPropertyValue("--accent").trim() || "#2563eb";
  const danger = rootStyle.getPropertyValue("--danger").trim() || "#d92d20";
  const warn = rootStyle.getPropertyValue("--warn").trim() || "#9a5b00";
  const color = parseCssColor(background);
  const luminance = color
    ? (0.2126 * color.r + 0.7152 * color.g + 0.0722 * color.b) / 255
    : 0.1;
  const dark = luminance < 0.5;
  return {
    background,
    foreground,
    cursor: accent,
    cursorAccent: background,
    selectionBackground: colorWithAlpha(accent, dark ? 0.35 : 0.24),
    selectionInactiveBackground: colorWithAlpha(accent, dark ? 0.2 : 0.14),
    black: dark ? "#1b1d23" : "#24292f",
    red: danger,
    green: dark ? "#7ee787" : "#116329",
    yellow: warn,
    blue: accent,
    magenta: dark ? "#f778ba" : "#8250df",
    cyan: dark ? "#56d4dd" : "#1b7c83",
    white: dark ? "#d0d7de" : "#57606a",
    brightBlack: dark ? "#6e7781" : "#8c959f",
    brightRed: dark ? "#ffa198" : "#cf222e",
    brightGreen: dark ? "#aff5b4" : "#1a7f37",
    brightYellow: dark ? "#f2cc60" : "#9a6700",
    brightBlue: dark ? "#79c0ff" : "#0969da",
    brightMagenta: dark ? "#ff9bce" : "#bf3989",
    brightCyan: dark ? "#8be9fd" : "#3192aa",
    brightWhite: dark ? "#ffffff" : "#8c959f",
  };
}

function allTerminalStates() {
  const seen = new Set();
  const maps = [state.terminals];
  for (const view of state.workspaceViews.values()) {
    if (view?.terminals) maps.push(view.terminals);
  }
  const terminals = [];
  for (const map of maps) {
    if (seen.has(map)) continue;
    seen.add(map);
    for (const term of map.values()) terminals.push(term);
  }
  return terminals;
}

function syncTerminalAppearance() {
  if (!uiBooted) return;
  if (!TERMINAL_ENGINE_AVAILABLE) return;
  const editorStyle = getComputedStyle($("editor"));
  const family = editorStyle.fontFamily || getComputedStyle($("terminalShell")).fontFamily;
  const parsedSize = parseFloat(editorStyle.fontSize);
  const size = Number.isFinite(parsedSize) && parsedSize >= 6 ? parsedSize : 13;
  const theme = terminalTheme();
  for (const term of allTerminalStates()) {
    if (!term.xterm) continue;
    term.xterm.options.fontFamily = family;
    term.xterm.options.fontSize = size;
    term.xterm.options.theme = theme;
  }
}

function writeTerminalNotice(term, message, color = "yellow") {
  if (!message || !term.xterm) return;
  const code = color === "red" ? "31" : color === "cyan" ? "36" : "33";
  term.xterm.write(`\r\n\x1b[${code}m[${message}]\x1b[0m\r\n`);
}

function writeTerminalEpochSeparator(term, epoch) {
  if (term.renderedEpoch === epoch) return;
  if (term.renderedEpoch > 0) {
    term.decoder = new TextDecoder("utf-8");
    if (term.xterm) {
      term.xterm.write("\x1b[?1049l\x1b[?1000l\x1b[?1006l\x1b[?2004l\x1b[r\x1b[0m");
    }
    writeTerminalNotice(
      term,
      t("Connection closed. A new remote PTY session was opened; earlier input was not replayed."),
    );
  }
  term.renderedEpoch = epoch;
}

function disposeTerminalInstance(term) {
  if (!term) return;
  try {
    term.xterm?.dispose();
  } catch {
    // The terminal may already be disposed during page teardown.
  }
  term.xterm = null;
  term.fitAddon = null;
  term.mount?.remove();
  term.mount = null;
}

function disposeAllTerminalInstances() {
  if (state.terminalPollTimer) {
    clearTimeout(state.terminalPollTimer);
    state.terminalPollTimer = null;
  }
  for (const term of allTerminalStates()) {
    void rpcRequest("tools/call", {
      name: "remote_terminal_control",
      arguments: { action: "close", terminalId: term.id },
    }).catch(() => {});
    disposeTerminalInstance(term);
  }
  const maps = [state.terminals];
  for (const view of state.workspaceViews.values()) {
    if (view?.terminals) maps.push(view.terminals);
  }
  for (const map of new Set(maps)) map.clear();
  state.terminalOrder = [];
  state.activeTerminalId = null;
  state.tabOrder = (state.tabOrder || []).filter((item) => item.kind !== "terminal");
  for (const view of state.workspaceViews.values()) {
    view.terminalOrder = [];
    view.activeTerminalId = null;
    view.terminalVisible = false;
    if (Array.isArray(view.tabOrder)) {
      view.tabOrder = view.tabOrder.filter((item) => item.kind !== "terminal");
    }
  }
}

function copyTextFallback(text) {
  const area = document.createElement("textarea");
  area.value = text;
  area.setAttribute("readonly", "");
  area.style.position = "fixed";
  area.style.left = "-9999px";
  area.style.top = "0";
  area.style.opacity = "0";
  document.body.appendChild(area);
  try {
    area.focus({ preventScroll: true });
    area.select();
    return document.execCommand("copy");
  } catch {
    // Clipboard fallback availability depends on the host document's permissions.
  } finally {
    area.remove();
  }
}

function copyTerminalSelection(term) {
  if (!term?.xterm) return;
  const selection = term.xterm.getSelection();
  if (!selection) return;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      void navigator.clipboard.writeText(selection).catch(() => copyTextFallback(selection));
      return;
    }
  } catch {
    // Fall through to the permission-independent copy path.
  }
  copyTextFallback(selection);
}

function ensureTerminalInstance(term) {
  if (!term || term.xterm) return;
  const mount = document.createElement("div");
  mount.className = "terminal-instance";
  mount.dataset.terminalId = term.id;
  $("terminalMount").appendChild(mount);
  term.mount = mount;
  const xterm = new XTERM_CLASSES.Terminal({
    allowProposedApi: true,
    cols: Math.max(2, term.cols || 80),
    rows: Math.max(1, term.rows || 24),
    scrollback: TERMINAL_SCROLLBACK_LINES,
    cursorBlink: false,
    convertEol: false,
    rightClickSelectsWord: true,
    macOptionIsMeta: true,
    fontFamily: getComputedStyle($("editor")).fontFamily,
    fontSize: parseFloat(getComputedStyle($("editor")).fontSize) || 13,
    theme: terminalTheme(),
  });
  const fitAddon = new XTERM_CLASSES.FitAddon();
  xterm.loadAddon(fitAddon);
  const unicodeAddon = new XTERM_CLASSES.Unicode11Addon();
  xterm.loadAddon(unicodeAddon);
  try {
    xterm.unicode.activeVersion = "11";
  } catch {
    // Unicode 11 is bundled; keep the terminal usable if a host blocks proposed APIs.
  }
  term.xterm = xterm;
  xterm.open(mount);
  registerTerminalLinks(term);
  term.fitAddon = fitAddon;
  xterm.onData((data) => sendTerminalInput(data, term));
  xterm.onResize(({ cols, rows }) => {
    term.cols = cols;
    term.rows = rows;
    const connection = terminalConnection(term);
    if (connection && connectionState(connection) === "connected" && term.state === "connected") {
      callTool("remote_terminal_resize", { terminalId: term.id, cols, rows }).catch(() => {});
    }
  });
  xterm.onWriteParsed(() => {
    if (term.localTruncated || !term.xterm) return;
    const totalLines = term.xterm.buffer.active.length;
    const maxLines = TERMINAL_SCROLLBACK_LINES + term.xterm.rows;
    if (totalLines < maxLines) return;
    term.localTruncated = true;
    term.xterm.write(
      `\r\n\x1b[33m[${t("Terminal buffer truncated: only recent output is retained.")}]\x1b[0m\r\n`,
    );
  });
  xterm.attachCustomKeyEventHandler((event) => {
    if (event.type !== "keydown") return true;
    const key = String(event.key || "").toLowerCase();
    const primary = event.ctrlKey || event.metaKey;
    if (primary && key === "c" && (event.shiftKey || xterm.hasSelection())) {
      if (xterm.hasSelection()) copyTerminalSelection(term);
      return false;
    }
    if (primary && event.shiftKey && key === "v") {
      try {
        void navigator.clipboard?.readText().then((text) => {
          if (text) term.xterm?.paste(text);
        }).catch(() => {});
      } catch {
        // Native paste remains available through the context menu.
      }
      return false;
    }
    return true;
  });
}

function activeTerminal() {
  return state.activeTerminalId ? state.terminals.get(state.activeTerminalId) || null : null;
}

function terminalConnection(term) {
  return state.connections.find((item) => item.id === term.connectionId) || null;
}

function terminalProfileId(term) {
  const connection = terminalConnection(term);
  return connection?.connectionId || connection?.id || term.connectionId;
}

function terminalEffectiveState(term) {
  const connection = terminalConnection(term);
  const connState = connectionState(connection);
  if (term.state === "closed") return "closed";
  if (connState === "reconnecting" || term.state === "reconnecting") return "reconnecting";
  if (connState === "connecting") return "connecting";
  if (connState === "connected" && term.state === "connected") return "connected";
  return "disconnected";
}

function terminalStateLabel(value) {
  if (value === "connected") return t("Connected");
  if (value === "connecting") return t("Connecting");
  if (value === "reconnecting") return t("Reconnecting");
  if (value === "closed") return t("Closed");
  return t("Disconnected");
}

function terminalLabel(term) {
  return t("Terminal {count}", { count: term.labelIndex });
}

function bumpTerminalEpochs(connectionId) {
  for (const term of allTerminalStates()) {
    if (terminalProfileId(term) === connectionId) term.epoch += 1;
  }
}

function renderTerminalTabs() {
  renderTabs();
}

function updateTerminalStateText() {
  const term = activeTerminal();
  const dot = $("terminalStateDot");
  const text = $("terminalStateText");
  const pathEl = $("terminalPath");
  dot.classList.toggle("hidden", !term);
  $("terminalClearButton").disabled = !term;
  $("terminalCloseButton").disabled = !term;
  if (!term) {
    if (pathEl) {
      pathEl.textContent = t("No remote terminal open");
      pathEl.title = "";
    }
    text.textContent = "";
    text.title = "";
    return;
  }
  const effective = terminalEffectiveState(term);
  const cwdLabel = term.cwd && term.cwd !== "." ? term.cwd : "";
  if (pathEl) {
    pathEl.textContent = cwdLabel ? `${terminalLabel(term)} · ${cwdLabel}` : terminalLabel(term);
    pathEl.title = pathEl.textContent;
  }
  dot.className = `term-dot ${effective}`;
  text.textContent = terminalStateLabel(effective);
  text.title = term.error || "";
}

function renderTerminalOutput() {
  const empty = $("terminalEmpty");
  const term = activeTerminal();
  if (!term) {
    for (const mount of $("terminalMount").querySelectorAll(".terminal-instance")) {
      mount.classList.remove("active");
    }
    empty.textContent = t("No remote terminal open");
    empty.classList.remove("hidden");
    return;
  }
  empty.classList.add("hidden");
  ensureTerminalInstance(term);
  for (const mount of $("terminalMount").querySelectorAll(".terminal-instance")) {
    mount.classList.toggle("active", mount.dataset.terminalId === term.id);
  }
  syncTerminalAppearance();
}

function renderTerminalUi() {
  scheduleFollow();
  queueEditorLocation();
  const main = document.querySelector(".main");
  if (state.activeTerminalId && !state.terminals.has(state.activeTerminalId)) {
    state.activeTerminalId = state.terminalOrder[0] || null;
  }
  if (state.terminalVisible && !state.activeTerminalId && state.terminalOrder.length) {
    state.activeTerminalId = state.terminalOrder[0];
  }
  const docked = Boolean(state.terminalVisible && state.terminalDocked && state.docs.size);
  main.classList.toggle("terminal-active", state.terminalVisible && !docked);
  main.classList.toggle("terminal-docked", docked);
  $("terminalSplitter").classList.toggle("hidden", !docked);
  $("terminalPanel").classList.toggle("hidden", !state.terminalVisible);
  $("terminalPanel").style.flexBasis = docked && Number.isFinite(state.terminalDockHeight)
    ? `${state.terminalDockHeight}px`
    : "";
  $("terminalPanel").setAttribute("aria-label", t("Remote terminal"));
  const dockButton = $("terminalDockButton");
  if (dockButton) {
    const dockTooltip = docked ? t("Expand terminal to full tab") : t("Dock terminal at bottom");
    dockButton.classList.toggle("active", docked);
    dockButton.disabled = !state.docs.size;
    dockButton.dataset.tooltip = dockTooltip;
    dockButton.setAttribute("aria-label", dockTooltip);
  }
  $("terminalNewButton").dataset.tooltip = t("New terminal");
  $("terminalNewButton").setAttribute("aria-label", t("New terminal"));
  $("terminalNewButton").disabled = state.busy;
  $("terminalClearButton").dataset.tooltip = t("Clear screen");
  $("terminalClearButton").setAttribute("aria-label", t("Clear screen"));
  $("terminalCloseButton").dataset.tooltip = t("Close terminal");
  $("terminalCloseButton").setAttribute("aria-label", t("Close terminal"));
  renderTerminalTabs();
  renderTerminalOutput();
  updateTerminalStateText();
}

function toggleTerminalDock() {
  if (!state.terminalVisible) return;
  if (!state.docs.size) {
    state.terminalDocked = false;
    return;
  }
  state.terminalDocked = !state.terminalDocked;
  if (state.terminalDocked && !state.activePath && state.docs.size) {
    state.activePath = state.docs.keys().next().value;
  }
  renderTabs();
  if (editorVisible()) renderEditor();
  renderTerminalUi();
  renderConnectionControls();
  requestAnimationFrame(() => syncActiveTerminalSize(true));
}

function showFileView() {
  state.terminalVisible = false;
  if (!state.activePath && state.docs.size) {
    state.activePath = state.docs.keys().next().value;
  }
  renderTabs();
  renderEditor();
  renderTerminalUi();
  renderConnectionControls();
}

function focusTerminalInput() {
  if (!state.terminalVisible) return;
  activeTerminal()?.xterm?.focus();
}

async function createTerminalFlow(cwd = ".") {
  const current = captureView();
  const connection = activeConnection();
  if (!connection?.connected || connectionState(connection) !== "connected") {
    toast(t("Connect to open a remote terminal."), true);
    return null;
  }
  if (!TERMINAL_ENGINE_AVAILABLE) {
    toast(t("Terminal components could not be loaded. Reopen the workbench."), true);
    return null;
  }
  const { cols, rows } = getTerminalSize();
  setStatus(t("Creating terminal..."));
  try {
    const created = await callTool("remote_terminal_create", {
      workspaceId: connection.workspaceId || connection.id,
      cwd,
      cols,
      rows,
      term: "xterm-256color",
    });
    if (!created || typeof created.terminalId !== "string") {
      throw new Error(t("Could not create a remote terminal."));
    }
    if (!current()) {
      await callTool("remote_terminal_close", { workspaceId: connection.workspaceId || connection.id, terminalId: created.terminalId });
      return null;
    }
    const term = {
      id: created.terminalId,
      connectionId: connection.id,
      title: created.title || "",
      labelIndex: state.nextTerminalNumber++,
      state: created.state || "connected",
      cols: created.cols || cols,
      rows: created.rows || rows,
      cwd: created.cwd || ".",
      error: created.error ?? null,
      exitCode: created.exitCode ?? null,
      exitSignal: created.exitSignal ?? null,
      mount: null,
      xterm: null,
      fitAddon: null,
      streamEpoch: Number.isInteger(created.streamEpoch) ? created.streamEpoch : 0,
      renderedEpoch: Number.isInteger(created.streamEpoch) ? created.streamEpoch : 0,
      droppedNotifiedThrough: -1,
      localTruncated: false,
      cursor: 0,
      pollIdleCycles: 0,
      decoder: new TextDecoder("utf-8"),
      epoch: 0,
      writeChain: Promise.resolve(),
    };
    try {
      ensureTerminalInstance(term);
    } catch (error) {
      disposeTerminalInstance(term);
      await callTool("remote_terminal_close", { workspaceId: connection.workspaceId || connection.id, terminalId: term.id });
      throw error;
    }
    state.terminals.set(term.id, term);
    state.terminalOrder.push(term.id);
    registerTab("terminal", term.id);
    state.activeTerminalId = term.id;
    state.terminalVisible = true;
    setStatus(t("Ready"));
    renderTerminalUi();
    renderConnectionControls();
    resumeTerminalPolling(0);
    requestAnimationFrame(() => syncActiveTerminalSize(true));
    focusTerminalInput();
    return term;
  } catch (error) {
    toast(textError(error), true);
    setStatus(t("Ready"));
    return null;
  }
}

function selectTerminal(id) {
  const term = state.terminals.get(id);
  if (!term) return;
  state.activeTerminalId = id;
  state.terminalVisible = true;
  if (editorVisible()) renderEditor();
  renderTerminalUi();
  renderConnectionControls();
  requestAnimationFrame(() => syncActiveTerminalSize(true));
  resumeTerminalPolling(0);
  focusTerminalInput();
}

async function closeTerminal(id) {
  const term = id ? state.terminals.get(id) : null;
  if (!term) return;
  const wasActiveVisible = state.terminalVisible && state.activeTerminalId === term.id;
  const index = state.terminalOrder.indexOf(term.id);
  try {
    await callTool("remote_terminal_close", { terminalId: term.id });
  } catch {
    // Closing a terminal should always remove the local tab.
  }
  disposeTerminalInstance(term);
  state.terminals.delete(term.id);
  state.terminalOrder = state.terminalOrder.filter((itemId) => itemId !== term.id);
  const removedTabIndex = unregisterTab("terminal", term.id);
  if (state.activeTerminalId === term.id) {
    state.activeTerminalId = state.terminalOrder[Math.min(index, state.terminalOrder.length - 1)] || null;
  }
  if (wasActiveVisible) {
    const next = neighborTabAt(removedTabIndex);
    if (next?.kind === "terminal") {
      state.activeTerminalId = next.id;
      state.terminalVisible = true;
      renderTerminalUi();
      renderConnectionControls();
      requestAnimationFrame(() => syncActiveTerminalSize(true));
      resumeTerminalPolling(0);
      focusTerminalInput();
      setStatus(t("Terminal closed"));
      return;
    }
    state.terminalVisible = false;
    if (next?.kind === "file") {
      state.activePath = next.id;
      state.selectedPath = next.id;
    }
  } else if (!state.activeTerminalId) {
    state.terminalVisible = false;
  }
  renderTabs();
  if (!state.terminalVisible) renderEditor();
  renderTerminalUi();
  renderConnectionControls();
  setStatus(t("Terminal closed"));
}

function closeActiveTerminal() {
  return closeTerminal(state.activeTerminalId);
}

function clearActiveTerminal() {
  const term = activeTerminal();
  if (!term?.xterm) return;
  term.localTruncated = false;
  term.xterm.clear();
  term.xterm.write("\x1b[2J\x1b[H");
  term.xterm.focus();
}

async function toggleTerminalPanel() {
  if (state.terminalVisible) {
    if (state.docs.size) {
      showFileView();
    }
    return;
  }
  const current = activeConnection();
  if (state.terminalOrder.length) {
    selectTerminal(state.activeTerminalId || state.terminalOrder[0]);
    return;
  }
  if (!current?.connected || connectionState(current) !== "connected") {
    toast(t("Connect to open a remote terminal."), true);
    return;
  }
  await createTerminalFlow();
}

const terminalMeasureCanvas = document.createElement("canvas");

function getTerminalSize() {
  const shell = $("terminalShell");
  const rect = shell.getBoundingClientRect();
  const style = getComputedStyle($("editor"));
  const fontSize = parseFloat(style.fontSize) || 13;
  const lineHeight = parseFloat(style.lineHeight) || fontSize * 1.42;
  const context = terminalMeasureCanvas.getContext("2d");
  if (context) context.font = `${fontSize}px ${style.fontFamily}`;
  const charWidth = context ? context.measureText("MMMMMMMMMM").width / 10 : fontSize * 0.6;
  const availableWidth = Math.max(0, rect.width - 24);
  const availableHeight = Math.max(0, rect.height - 20);
  return {
    cols: Math.max(20, Math.min(500, Math.floor(availableWidth / (charWidth || fontSize * 0.6)))),
    rows: Math.max(3, Math.min(300, Math.floor(availableHeight / (lineHeight || fontSize * 1.42)))),
  };
}

function syncActiveTerminalSize(force = false) {
  const term = activeTerminal();
  if (!term?.xterm || !term.fitAddon || !state.terminalVisible) return;
  try {
    term.fitAddon.fit();
  } catch {
    // A hidden or detached tab can fail to measure; the next resize retries.
  }
  if (force) {
    const connection = terminalConnection(term);
    if (connection && connectionState(connection) === "connected" && term.state === "connected") {
      callTool("remote_terminal_resize", {
        terminalId: term.id,
        cols: term.xterm.cols,
        rows: term.xterm.rows,
      }).catch(() => {});
    }
  }
}

function sendTerminalInput(text, explicitTerm = null) {
  const term = explicitTerm || activeTerminal();
  if (!term || !text) return;
  if (terminalEffectiveState(term) !== "connected") {
    if (!term.lastInputBlockedAt || Date.now() - term.lastInputBlockedAt > 1500) {
      term.lastInputBlockedAt = Date.now();
      toast(t("Terminal is not connected; input is disabled."), true);
    }
    return;
  }
  const bytes = new TextEncoder().encode(text);
  const chunks = [];
  for (let offset = 0; offset < bytes.length; offset += 16384) {
    chunks.push(bytes.slice(offset, offset + 16384));
  }
  const epoch = term.epoch;
  const run = async () => {
    for (const chunk of chunks) {
      if (term.epoch !== epoch || terminalEffectiveState(term) !== "connected") {
        const error = new Error(t("Terminal is not connected; input is disabled."));
        error.code = "TERMINAL_DISCONNECTED";
        throw error;
      }
      await callTool("remote_terminal_write", {
        workspaceId: term.connectionId,
        terminalId: term.id,
        data: bytesToBase64(chunk),
        encoding: "base64",
      });
    }
  };
  term.writeChain = term.writeChain.catch(() => {}).then(run).then(
    () => {
      if (term.epoch === epoch) scheduleTerminalPoll(25);
    },
    (error) => {
      if (error.code === "TERMINAL_DISCONNECTED" || term.epoch !== epoch) {
        const connection = terminalConnection(term);
        term.state = connection && connectionState(connection) === "reconnecting" ? "reconnecting" : "disconnected";
        term.epoch += 1;
        renderTerminalTabs();
        updateTerminalStateText();
      } else {
        toast(textError(error), true);
      }
    },
  );
}

function resumeTerminalPolling(delay = 0) {
  if (state.terminalPollTimer) clearTimeout(state.terminalPollTimer);
  state.terminalPollTimer = null;
  if (document.visibilityState === "hidden") return;
  scheduleTerminalPoll(delay);
}

function scheduleTerminalPoll(delay = 120) {
  if (document.visibilityState === "hidden") return;
  if (state.terminalPollTimer) clearTimeout(state.terminalPollTimer);
  state.terminalPollTimer = setTimeout(() => {
    state.terminalPollTimer = null;
    void pumpTerminalOnce();
  }, Math.max(0, delay));
}

async function pumpTerminalOnce() {
  if (state.terminalPollInFlight || document.visibilityState === "hidden") return;
  const term = activeTerminal();
  if (!term || !state.terminalVisible || !state.terminals.has(term.id)) return;
  if (term.state === "closed") return;
  const connection = terminalConnection(term);
  if (!connection) return;
  const connState = connectionState(connection);
  if (connState === "disconnected") return;
  state.terminalPollInFlight = true;
  let nextDelay = 120;
  let shouldContinue = true;
  try {
    const previousCursor = term.cursor;
    const result = await callTool("remote_terminal_read", {
      terminalId: term.id,
      afterSeq: term.cursor,
      maxBytes: 65536,
      waitMs: 20000,
    });
    if (state.terminals.get(term.id) !== term) {
      shouldContinue = false;
      return;
    }
    if (!result || typeof result !== "object" || (typeof result.terminalId !== "string" && typeof result.nextSeq !== "number")) {
      shouldContinue = false;
      return;
    }
    const previousState = term.state;
    let metaChanged = false;
    if (typeof result.state === "string" && result.state !== term.state) {
      term.state = result.state;
      metaChanged = true;
    }
    if (Number.isInteger(result.cols) && result.cols !== term.cols) {
      term.cols = result.cols;
      metaChanged = true;
    }
    if (Number.isInteger(result.rows) && result.rows !== term.rows) {
      term.rows = result.rows;
      metaChanged = true;
    }
    if (result.error !== undefined) term.error = result.error;
    if (result.exitCode !== undefined) term.exitCode = result.exitCode;
    if (result.exitSignal !== undefined) term.exitSignal = result.exitSignal;
    if (previousState === "connected" && term.state !== "connected") term.epoch += 1;
    const resultEpoch = Number.isInteger(result.streamEpoch) ? result.streamEpoch : term.streamEpoch;
    term.streamEpoch = Math.max(term.streamEpoch, resultEpoch);
    if (result.dropped) {
      const droppedThrough = Number.isInteger(result.droppedThrough)
        ? result.droppedThrough
        : term.droppedNotifiedThrough + 1;
      if (droppedThrough > term.droppedNotifiedThrough) {
        term.droppedNotifiedThrough = droppedThrough;
        writeTerminalNotice(term, t("Terminal buffer truncated: only recent output is retained."));
        metaChanged = true;
      }
    }
    const chunks = Array.isArray(result.chunks) ? result.chunks : [];
    if (term.xterm) {
      for (const piece of chunks) {
        if (typeof piece?.data !== "string") continue;
        const pieceEpoch = Number.isInteger(piece.epoch) ? piece.epoch : resultEpoch;
        if (pieceEpoch > term.renderedEpoch) writeTerminalEpochSeparator(term, pieceEpoch);
        const bytes = Uint8Array.from(atob(piece.data), (char) => char.charCodeAt(0));
        const decoded = term.decoder.decode(bytes, { stream: true });
        if (decoded) term.xterm.write(decoded);
      }
      if (term.streamEpoch > term.renderedEpoch) {
        writeTerminalEpochSeparator(term, term.streamEpoch);
      }
    }
    if (typeof result.nextSeq === "number") term.cursor = Math.max(term.cursor, result.nextSeq);
    if (metaChanged) renderTerminalTabs();
    updateTerminalStateText();
    if (term.state === "closed") {
      shouldContinue = false;
      return;
    }
    const hadOutput = chunks.length > 0 || term.cursor > previousCursor || metaChanged;
    if (connState === "connected" && term.state === "connected") {
      if (hadOutput) {
        term.pollIdleCycles = 0;
        nextDelay = 25;
      } else {
        term.pollIdleCycles = Math.min(6, Number(term.pollIdleCycles || 0) + 1);
        nextDelay = Math.min(2000, 120 * (2 ** term.pollIdleCycles));
      }
    } else {
      term.pollIdleCycles = 0;
      nextDelay = 500;
    }
  } catch (error) {
    if (error.code === "TERMINAL_NOT_FOUND") {
      term.state = "closed";
      shouldContinue = false;
    } else if (error.code === "TERMINAL_DISCONNECTED") {
      term.state = connState === "reconnecting" ? "reconnecting" : "disconnected";
      term.epoch += 1;
      shouldContinue = false;
    } else {
      nextDelay = 600;
    }
    renderTerminalTabs();
    updateTerminalStateText();
  } finally {
    state.terminalPollInFlight = false;
    if (
      shouldContinue &&
      state.terminalVisible &&
      state.activeTerminalId === term.id &&
      document.visibilityState !== "hidden" &&
      state.terminals.get(term.id) === term &&
      term.state !== "closed"
    ) {
      scheduleTerminalPoll(nextDelay);
    }
  }
}
