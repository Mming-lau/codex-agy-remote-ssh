function parseSourceLocation(value) {
  const match = value.trim().match(/^(.+?):(\d+)(?::(\d+)|-(\d+))?$/u);
  if (!match || !Number(match[2])) return null;
  return { path: match[1], line: Number(match[2]), column: Number(match[3]) || 0,
    endLine: Math.max(Number(match[2]), Number(match[4]) || 0) };
}

async function openAtLocation(path, line, column, endLine = line) {
  const doc = await openFile(path);
  if (!doc || activeDoc() !== doc || !line || doc.readOnlyBinary) return;
  doc.view = "source";
  renderEditor();
  gotoEditorLine(line);
  const editor = $("editor");
  const start = editor.selectionStart;
  let next = editor.value.indexOf("\n", start);
  for (let i = line; next >= 0 && i < endLine; i++) next = editor.value.indexOf("\n", next + 1);
  const end = next < 0 ? editor.value.length : next;
  const offset = column ? Math.min(end, start + column - 1) : start;
  editor.setSelectionRange(offset, column ? offset : end);
}

function localSourcePath(path, cwd, root) {
  if (!path || /[\\\0]/u.test(path)) return null;
  root = (root || "").replace(/\/$/u, "");
  if (path.startsWith("/")) {
    if (!root || !path.startsWith(root + "/")) return null;
    path = path.slice(root.length + 1);
    cwd = ".";
  }
  const parts = [];
  for (const part of ((cwd || ".") + "/" + path).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join("/") || null;
}

function sourceLinks(text, cwd = ".", connection = activeConnection()) {
  const pattern = /(?:^|[\s"'(=])((?:\.{0,2}\/)?[\p{L}\p{N}_./+@-]+\.[\w]+)(?::(\d+)(?::(\d+)|-(\d+))?|\((\d+)\)|",\s*(\d+))/gmu;
  const links = [];
  for (const m of text.matchAll(pattern)) {
    const path = localSourcePath(m[1], cwd, connection?.rootReal || connection?.root);
    if (!path) continue;
    const line = Number(m[2] || m[5] || m[6]);
    const start = m.index + m[0].indexOf(m[1]);
    const end = m.index + m[0].length;
    const id = connection?.id;
    links.push({ start, end, open() {
      if (id !== state.activeId) return;
      if (!$("diffBackdrop").hidden) closeDiffModal();
      void openAtLocation(path, line, Number(m[3]) || 0, Number(m[4]) || line);
    } });
    if (links.length >= 500) break;
  }
  return links;
}

function renderLinkedText(pre, text, cwd) {
  const frag = document.createDocumentFragment();
  let index = 0;
  for (const link of sourceLinks(text, cwd)) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "source-link";
    button.textContent = text.slice(link.start, link.end);
    button.onclick = link.open;
    frag.append(text.slice(index, link.start), button);
    index = link.end;
  }
  frag.append(text.slice(index));
  pre.replaceChildren(frag);
}

function registerTerminalLinks(term) {
  term.xterm.registerLinkProvider({
    provideLinks(row, callback) {
      const line = term.xterm.buffer.active.getLine(row - 1);
      if (!line || line.isWrapped) return callback([]);
      const text = line.translateToString(true);
      const cells = [1];
      let offset = 0;
      for (let i = 0; i < line.length; i++) {
        const cell = line.getCell(i);
        if (!cell?.getWidth()) continue;
        offset += (cell.getChars() || " ").length;
        cells[offset] = i + cell.getWidth() + 1;
      }
      callback(sourceLinks(text, term.cwd, terminalConnection(term)).flatMap(link => {
        const startX = cells[link.start];
        const endX = cells[link.end];
        if (!Number.isInteger(startX) || !Number.isInteger(endX) || endX <= startX) return [];
        return [{
          range: { start: { x: startX, y: row }, end: { x: endX - 1, y: row } },
          text: text.slice(link.start, link.end), activate: link.open,
        }];
      }));
    },
  });
}
