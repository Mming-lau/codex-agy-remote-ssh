import { ACTION_TOOLS } from "./tool-surface.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { VERSION } from "./version.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const htmlPath = path.resolve(here, "../assets/remote-workbench.html");
const xtermDirectory = path.resolve(here, "../vendor/xterm");
const XTERM_ASSETS = ["xterm.css", "xterm.js", "addon-fit.js", "addon-unicode11.js"];
const highlightDirectory = path.resolve(here, "../vendor/highlight.js");
const HIGHLIGHT_ASSETS = ["highlight.min.js", "languages/verilog.min.js"];

export const UI_URI = "ui://remote-workbench/v1.html";
export const UI_MIME_TYPE = "text/html;profile=mcp-app";

export const UI_TOOL_META = {
  ui: { resourceUri: UI_URI },
  "openai/outputTemplate": UI_URI,
  "openai/ui": {
    entrypoints: [{ type: "global" }, { type: "thread" }],
  },
  "com.google.antigravity/ui": {
    entrypoints: [
      { type: "aux_pane", title: "Remote SSH", hideFloatingComposer: true },
      { type: "global", title: "Remote SSH" },
    ],
  },
};

// Components share the sidebar module scope. Resolve only checked-in source
// files here, keeping the MCP resource self-contained and offline.
async function assembleSidebar() {
  let source = await fs.readFile(htmlPath, "utf8");
  for (const name of ["base", "compact"]) {
    const css = await fs.readFile(path.join(here, "../assets/workbench", name + ".css"), "utf8");
    if (/<\/style/iu.test(css)) throw new Error("Unexpected style terminator");
    source = source.replace("/* @include " + name + ".css */", () => css);
  }
  const markers = [...source.matchAll(/^[ ]*\/\/ @include ([a-z-]+\.js)$/gmu)];
  const parts = await Promise.all(markers.map(async ([, name]) => {
    const script = await fs.readFile(path.join(here, "../assets/workbench", name), "utf8");
    if (/<\/script/iu.test(script)) throw new Error("Unexpected script terminator in " + name);
    return script;
  }));
  let index = 0;
  return source.replace(/^[ ]*\/\/ @include ([a-z-]+\.js)$/gmu, () => parts[index++]);
}

export async function loadWorkbenchUi(authBroker = null, { host = "codex" } = {}) {
  const effectiveHost = host === "antigravity" ? "antigravity" : "codex";
  const [html, ...assets] = await Promise.all([
    assembleSidebar(),
    ...XTERM_ASSETS.map((name) => fs.readFile(path.join(xtermDirectory, name), "utf8")),
    ...HIGHLIGHT_ASSETS.map((name) => fs.readFile(path.join(highlightDirectory, name), "utf8")),
  ]);
  const [css, xterm, fit, unicode, highlight, verilog] = assets;
  const aliases = Object.fromEntries(Object.entries(ACTION_TOOLS).flatMap(([group, actions]) =>
    Object.entries(actions).map(([action, handler]) => [handler, [group, action]]),
  ));
  const rendered = html
    .replace("__REMOTE_TOOL_ALIASES__", () => JSON.stringify(aliases))
    .replace("__REMOTE_SSH_VERSION__", () => VERSION)
    .replace("__REMOTE_SSH_HOST__", () => effectiveHost)
    .replace(
      "<!-- REMOTE_SSH_XTERM_CSS -->",
      () => `<style id="xterm-styles">\n${css.replace(/<\/style/giu, "<\\/style")}\n</style>`,
    )
    .replace(
      "<!-- REMOTE_SSH_XTERM_JS -->",
      () =>
        [
          `<script id="xterm-core">\n${xterm.replace(/<\/script/giu, "<\\/script")}\n</script>`,
          `<script id="xterm-fit">\n${fit.replace(/<\/script/giu, "<\\/script")}\n</script>`,
          `<script id="xterm-unicode11">\n${unicode.replace(/<\/script/giu, "<\\/script")}\n</script>`,
        ].join("\n"),
    )
    .replace(
      "<!-- REMOTE_SSH_HIGHLIGHT_JS -->",
      () =>
        [
          `<script id="highlight-core">\n${highlight.replace(/<\/script/giu, "<\\/script")}\n</script>`,
          `<script id="highlight-verilog">\n${verilog.replace(/<\/script/giu, "<\\/script")}\n</script>`,
        ].join("\n"),
    );
  if (!authBroker?.origin || !authBroker?.pageToken) return rendered;
  const channel = JSON.stringify({
    endpoint: authBroker.origin,
    token: authBroker.pageToken,
  }).replaceAll("<", "\\u003c");
  return rendered.replace(
    "</body>",
    `<script id="remote-auth-channel">window.__REMOTE_AUTH_CHANNEL__=${channel};</script>\n</body>`,
  );
}

export function uiResourceContents(uri, html, authBroker = null, { host = "codex" } = {}) {
  return [
    {
      uri,
      mimeType: UI_MIME_TYPE,
      text: html,
      _meta: {
        ui: {
          prefersBorder: host !== "antigravity",
          availableDisplayModes: ["fullscreen"],
          csp: {
            connectDomains: authBroker?.origin ? [authBroker.origin] : [],
            resourceDomains: [],
          },
        },
      },
    },
  ];
}
