// References live only in the current sidebar view. No automatic buffer uploads.
const contextByView = new WeakMap();
function references() {
  if (!contextByView.has(state.docs)) contextByView.set(state.docs, []);
  return contextByView.get(state.docs);
}

function renderReferences() {
  const items = references();
  const tray = $("contextTray");
  tray.hidden = !items.length;
  tray.replaceChildren();
  if (!items.length) return;
  tray.append(hostBrand() + " · " + items.length + " ");
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = (item.text ? "¶ " : "") + basename(item.path) +
      (item.startLine ? ":" + item.startLine : "") + " ×";
    button.title = t("Remove reference") + " · " + item.path;
    button.onclick = () => {
      items.splice(items.indexOf(item), 1);
      void refreshReferences();
    };
    tray.append(button);
  }
}

async function refreshReferences() {
  const current = captureView();
  renderReferences();
  if (!await publishWorkspaceContext() && current()) toast(t("Could not update {host} context", { host: hostBrand() }), true);
}

function addReference(path, text, range) {
  const items = references();
  const doc = state.docs.get(path);
  const item = { path, revision: doc?.revision || undefined, dirty: doc ? docIsDirty(doc) : undefined,
    ...range, ...(text ? { text } : {}) };
  if (items.some(other => JSON.stringify(item) === JSON.stringify(other))) return;
  if (items.length >= 12 || (text && text.length > 4096) ||
      JSON.stringify([...items, item]).length > 12288) return toast(t("Context limit reached"), true);
  items.push(item);
  void refreshReferences();
}

function fileReference(path) {
  return {
    label: t("Add file reference to {host}", { host: hostBrand() }),
    icon: "file",
    disabled: !supportsModelContext(),
    run: () => addReference(path),
  };
}
