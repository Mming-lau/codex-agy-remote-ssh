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
};

export async function loadWorkbenchUi(authBroker = null) {
  const [html, ...assets] = await Promise.all([
    fs.readFile(htmlPath, "utf8"),
    ...XTERM_ASSETS.map((name) => fs.readFile(path.join(xtermDirectory, name), "utf8")),
    ...HIGHLIGHT_ASSETS.map((name) => fs.readFile(path.join(highlightDirectory, name), "utf8")),
  ]);
  const [css, xterm, fit, unicode, highlight, verilog] = assets;
  const rendered = html
    .replace("__REMOTE_SSH_VERSION__", () => VERSION)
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

export function uiResourceContents(uri, html, authBroker = null) {
  return [
    {
      uri,
      mimeType: UI_MIME_TYPE,
      text: html,
      _meta: {
        ui: {
          prefersBorder: true,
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
