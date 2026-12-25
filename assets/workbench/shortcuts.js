document.addEventListener("keydown", (event) => {
  if (event.target.closest?.(".xterm") || event.isComposing) return;
  const inField = Boolean(event.target.closest?.("input, textarea, select"));
  if (!modalResolver && $("diffBackdrop").hidden && !state.picker.open && !event.defaultPrevented) {
    const key = event.key.toLowerCase();
    if (event.altKey && ["ArrowLeft", "ArrowRight"].includes(event.key)) {
      event.preventDefault();
      void navigateLocation(event.key === "ArrowRight");
      return;
    }
    if (event.key === "F4" && !event.altKey && state.searchActive) {
      event.preventDefault();
      void nextSearchResult(event.shiftKey ? -1 : 1);
      return;
    }
    if ((event.ctrlKey || event.metaKey) && !event.altKey) {
      let run;
      if (key === "p" && !event.shiftKey) run = () => focusSearch("names");
      if (key === "f" && event.shiftKey) run = () => focusSearch("content");
      if (key === "s" && event.shiftKey) run = saveAll;
      if (key === "s" && !event.shiftKey && activeDoc() && !activeDoc().readOnlyBinary) run = saveActive;
      if (!inField && activeDoc() && !activeDoc().readOnlyBinary && (!state.terminalVisible || state.terminalDocked)) {
        if (key === "f" && !event.shiftKey) run = () => openEditorFind(false);
        if (key === "h" && !event.shiftKey) run = () => openEditorFind(true);
        if (key === "g" && !event.shiftKey) run = openEditorGoto;
      }
      if (event.code === "Backquote") run = toggleTerminalPanel;
      if (key === "t" && event.shiftKey) run = reopenLast;
      if (key === "tab") run = () => switchTab(event.shiftKey ? -1 : 1);
      if (run) { event.preventDefault(); void run(); return; }
    }
    if (event.key === "Escape" && !state.git.visible && !state.service.visible && (state.searchActive || (state.searchOptions.path || ".") !== ".")) {
      clearSearch();
      return;
    }
  }
  if (event.key === "Escape") {
    closeActionMenus();
    if (modalResolver) finishModal(null);
    else if (!$("diffBackdrop").hidden) closeDiffModal();
    else if (state.picker.open) closePickerFlow();
    else if (!$("editorFindBox").classList.contains("hidden") || !$("editorGotoBox").classList.contains("hidden")) {
      closeEditorToolBoxes();
    }
    else if (state.service.visible) setServicePanelVisible(false);
    else if (state.git.visible) setGitPanelVisible(false);
  }
});
