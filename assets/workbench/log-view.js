const WINDOW_BYTES = 128 * 1024;
const LOG_HISTORY_BYTES = 8 * WINDOW_BYTES;
let followTimer;

// Re-read a short UTF-8 suffix so truncation followed by rapid regrowth
// cannot normally be mistaken for an append of the same length.
async function followWindow(doc) {
  if (doc.loading || !doc.follow) return;
  const current = captureView();
  const valid = () => current() && doc === activeDoc() && doc.follow && !document.hidden &&
    editorVisible() && activeConnection()?.connected;
  if (!valid()) return;
  const end = doc.range.nextOffset;
  let anchor = doc.content.slice(-128);
  if (/^[\udc00-\udfff]/u.test(anchor)) anchor = anchor.slice(1);
  const encoder = new TextEncoder();
  const offset = end - encoder.encode(anchor).length;
  const read = (start, followCursor) => callTool("remote_read_file", {
    workspaceId: state.activeId, path: doc.path, length: WINDOW_BYTES, offset: start, follow: true,
    ...(followCursor ? { followCursor } : {}),
  });
  let delay = 2500;
  doc.loading = true;
  try {
    let page = await read(offset, doc.range.followCursor);
    if (!valid()) return;
    doc.waiting = false;
    const reset = page.offset !== offset || page.size < doc.size || !page.content.startsWith(anchor);
    if (reset && offset !== 0) page = await read(0, page.followCursor);
    if (!valid()) return;
    if (!page.range || (reset && page.offset !== 0)) throw new Error(t("Range read unavailable"));
    if (!reset && page.nextOffset === end) {
      doc.range.followCursor = page.followCursor;
      return;
    }
    const { content, ...range } = page;
    let text = reset ? content : doc.content + content.slice(anchor.length);
    let start = reset ? 0 : doc.range.offset;
    if (range.nextOffset - start > LOG_HISTORY_BYTES) {
      const data = encoder.encode(text);
      let cut = data.length - LOG_HISTORY_BYTES;
      while ((data[cut] & 0xc0) === 0x80) cut++;
      text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(data.subarray(cut));
      start += cut;
    }
    if (reset) {
      doc.rotated = true;
      doc.previousLog = doc.content;
    }
    Object.assign(doc, { content: text, size: range.size, mtimeMs: range.mtimeMs, tail: true,
      range: { ...range, offset: start } });
    if (range.hasMore && range.nextOffset > (reset ? 0 : end)) delay = 40;
    renderEditor();
  } catch (error) {
    if (valid() && error.code === "NOT_FOUND") {
      if (!doc.waiting) toast(t("Waiting for the log file to reappear"));
      doc.waiting = true;
    } else if (valid() && error.code === "FILE_CHANGED") {
      delay = 250;
    } else if (valid()) {
      doc.follow = false;
      renderEditor();
      toast(textError(error), true);
    }
  } finally {
    doc.loading = false;
    if (valid()) scheduleFollow(delay);
  }
}

async function openLog(path) {
  const existing = state.docs.get(path);
  if (existing && !existing.range) {
    toast(t("Close the editor tab before opening its log view."), true);
    return;
  }
  await loadWindow(existing || { path, view: "preview", readOnlyBinary: true }, "tail");
}

async function loadWindow(doc, direction) {
  const current = captureView();
  const existing = state.docs.get(doc.path);
  if (doc.loading || (existing && existing !== doc)) return;
  const tail = direction === "tail";
  const offset = direction === "next" ? doc.range.nextOffset
    : direction === "previous" ? Math.max(0, doc.range.offset - WINDOW_BYTES) : 0;
  const length = direction === "previous" ? doc.range.offset - offset : WINDOW_BYTES;
  if (direction === "previous" && length <= 0) return;
  doc.loading = true;
  try {
    const result = await callTool("remote_read_file", {
      workspaceId: state.activeId, path: doc.path, length, follow: tail,
      ...(tail ? { tailLines: 10000 } : { offset }),
    });
    if (!current() || state.docs.get(doc.path) !== existing) return;
    if (!result.range) throw new Error(t("Range read unavailable"));
    const { content, ...range } = result;
    Object.assign(doc, { rotated: false, previousLog: null, range, content, size: range.size, mtimeMs: range.mtimeMs, tail });
    if (!existing) {
      state.docs.set(doc.path, doc);
      registerTab("file", doc.path);
    }
    if (!existing || activeDoc() !== doc || !editorVisible()) {
      state.activePath = state.selectedPath = doc.path;
      if (!state.terminalDocked) state.terminalVisible = false;
      renderTerminalUi();
      renderTabs();
    }
    if (activeDoc() === doc) renderEditor();
  } catch (error) {
    doc.follow = false;
    if (current()) {
      if (activeDoc() === doc) renderEditor();
      toast(textError(error), true);
    }
  } finally {
    doc.loading = false;
  }
}

function scheduleFollow(delay = 2500) {
  clearTimeout(followTimer);
  const doc = activeDoc();
  if (!doc?.follow || document.hidden || !editorVisible() || !activeConnection()?.connected) return;
  followTimer = setTimeout(() => void followWindow(doc), delay);
}

function renderWindow(preview, doc) {
  const bar = document.createElement("div");
  bar.className = "log-bar";
  const { offset, nextOffset, hasMore } = doc.range;
  for (const [direction, label, disabled] of [
    ["start", "Top", !offset], ["previous", "Previous", !offset],
    ["next", "Next", !hasMore], ["tail", "End", false],
    ["follow", doc.follow ? "Pause" : "Follow", false],
  ]) {
    const button = document.createElement("button");
    button.type = "button";
    button.disabled = disabled;
    button.textContent = t(label);
    button.addEventListener("click", () => {
      if (direction === "follow") {
        doc.follow = !doc.follow;
        renderEditor();
        if (doc.follow) void followWindow(doc);
      } else if (!doc.loading) {
        doc.follow = false;
        void loadWindow(doc, direction);
      }
    });
    bar.appendChild(button);
  }
  if (doc.rotated && doc.previousLog) {
    const previous = document.createElement("button");
    previous.disabled = doc.follow;
    previous.type = "button";
    previous.textContent = t("Previous log");
    previous.addEventListener("click", () => {
      const pre = preview.querySelector("pre");
      if (!pre) return;
      const showOld = previous.classList.toggle("show-previous");
      renderLinkedText(pre, showOld ? doc.previousLog : doc.content);
      previous.textContent = t(showOld ? "Current log" : "Previous log");
      preview.scrollTop = preview.scrollHeight;
    });
    bar.appendChild(previous);
  }
  const info = document.createElement("small");
  info.textContent = t("Read-only") + " · " + offset + "–" + nextOffset + " / " + doc.size + " B";
  if (doc.rotated) {
    info.textContent += " · " + t("Log restarted");
    info.title = t("Earlier output written before truncation or rotation may be unavailable.");
  }
  bar.appendChild(info);
  const pre = document.createElement("pre");
  pre.className = "plain-preview";
  renderLinkedText(pre, doc.content);
  preview.replaceChildren(bar, pre);
  preview.scrollTop = doc.tail ? preview.scrollHeight : 0;
}
