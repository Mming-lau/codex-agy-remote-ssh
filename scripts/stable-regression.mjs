import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import { ExecJobService } from "../server/exec-jobs.mjs";
import { readLinePage } from "../server/line-reader.mjs";
import { invalidateSearchPages, searchWorkspace } from "../server/workspace-search.mjs";
import { projectResult } from "../server/tool-results.mjs";

function fixture(text) {
  const bytes = Buffer.from(text);
  return { size: bytes.length, api: {
    open: async () => 1,
    read: async (_, dest, off, count, pos) => bytes.copy(dest, off, pos, pos + count),
    close: async () => {},
  } };
}

for (const [source, expected] of [["", 0], ["a\nb\n", 2], ["a\nb", 2], ["a\r\n\r\n", 2], ["\n", 1], ["中文\n", 1]]) {
  const { api, size } = fixture(source);
  const page = await readLinePage(api, "test", size, { maxLines: Math.max(1, expected) }, 65536);
  assert.equal(page.totalLines, expected);
  assert.equal(page.shownLines, expected);
  assert.equal(page.hasMore, false);
  const eof = await readLinePage(api, "test", size, { startLine: expected + 1 }, 65536);
  assert.equal(eof.shownLines, 0);
  assert.equal(eof.endLine, null);
  assert(!eof.hasMore);
}

const top = fixture("module top;\n".repeat(4000));
const small = await readLinePage(top.api, "top.sv", top.size, { startLine: 7, maxLines: 1 }, 65536);
assert.equal(small.bytesRead, 4096);
assert.equal(small.content, "     7\tmodule top;");
assert(small.hasMore);

let scans = 0, now = 0;
const api = {
  stat: async () => ({ mode: 0o40755 }),
  readdir: async () => {
    scans++;
    return Array.from({ length: 208 }, (_, i) => ({ filename: "top" + i, attrs: { mode: 0o100644 } }));
  },
};
const manager = {
  now: () => now, maxSearchConcurrency: 4,
  _withWorkspace: (workspaceId, run) => run({ api, connectionId: "demo", workspaceId, rootReal: "/srv/demo" }),
};
const search = (cursor, id = "a", extra = {}) =>
  searchWorkspace(manager, id, "top", { mode: "names", cursor, ...extra });
const first = await search("start");
await assert.rejects(search(first.nextCursor, "b"), { code: "SEARCH_CURSOR_EXPIRED" });
await assert.rejects(search(first.nextCursor, "a", { glob: "*.sv" }), { code: "SEARCH_CURSOR_EXPIRED" });
await assert.rejects(search("start", "a", { offset: 1 }), { code: "INVALID_ARGUMENT" });
let page = first;
const rows = [...first.matches];
while (page.nextCursor) {
  page = await search(page.nextCursor);
  rows.push(...page.matches);
}
assert.equal(rows.length, 200);
assert.equal(scans, 1);
assert.equal(page.nextOffset, 200);
const rest = await search(undefined, "a", { offset: page.nextOffset });
assert.equal(scans, 2);
assert.equal(new Set([...rows, ...rest.matches].map(item => item.path)).size, 208);
now = 60001;
await assert.rejects(search(first.nextCursor), { code: "SEARCH_CURSOR_EXPIRED" });

const fresh = await search("start");
invalidateSearchPages(api);
await assert.rejects(search(fresh.nextCursor), { code: "SEARCH_CURSOR_EXPIRED" });

const calls = [];
api.readdir = async () => Array.from({ length: 32 }, (_, i) =>
  ({ filename: "m" + i + ".sv", attrs: { mode: 0o100644, size: 4 } }));
manager._detectSessionPlatform = async () => ({ platform: "posix" });
manager.exec = async (_, tool, { args }) => {
  calls.push(tool);
  if (tool === "rg") return { exitCode: 127, stdout: "" };
  const files = args.slice(0, args.indexOf("-maxdepth"));
  return { exitCode: 0, stdout: files.map(f => f + ":4\n" + f + ":1:top").join("\n") };
};
for (let i = 0; i < 2; i++) {
  const result = await search(undefined, "a", { mode: "content" });
  assert.equal(result.backend, "grep");
  assert.equal(result.diagnostics.grepBatches, 1);
  assert.equal(result.diagnostics.rgBatches, 1 - i);
  assert.equal(projectResult("remote_search", {}, result).diagnostics, undefined);
  assert.equal(projectResult("remote_search", { details: true }, result).diagnostics.fallback,
    i ? "rg-missing-cached" : "rg-missing");
  assert.equal(result.count, 32);
}
assert.deepEqual(calls, ["rg", "find", "find"]);

let emit;
const end = Promise.withResolvers();
const jobs = new ExecJobService({ manager: {
  async startExec(workspaceId, command, options) {
    emit = options.onOutput;
    return { workspaceId, connectionId: "c", promise: end.promise };
  },
} });
const { execId } = await jobs.start("w", "probe");
const read = (afterOffset, maxBytes, encoding = "utf8") => jobs.log("w", execId, { afterOffset, maxBytes, encoding });
const raw = Buffer.from("检查结束\n");
emit("stdout", raw.subarray(0, 4));
assert.equal(read(0, 5).nextOffset, 3);
assert.equal(read(3, 5).pendingUtf8, true);
emit("stderr", Buffer.from("!"));
emit("stdout", raw.subarray(4));
assert.equal(read(0, 5).entries[0].data, "检");
assert.equal(read(0, 5).nextOffset, 3);
assert.throws(() => read(0, 1), { code: "UTF8_WINDOW_TOO_SMALL" });
assert.equal(read(0, 1, "base64").nextOffset, 1);
for (const b of Buffer.from("中🌱ABC")) emit("stdout", Buffer.from([b]));
end.resolve({ exitCode: 0, ok: true });
await jobs.wait("w", execId);
for (const size of [4, 5, 6, 7, 8, 13, 64]) {
  let cursor = 0;
  const streams = { stdout: "", stderr: "" };
  for (;;) {
    const p = read(cursor, size);
    assert(p.nextOffset > cursor && p.nextOffset <= cursor + size);
    assert.equal(p.entries.reduce((sum, e) => sum + e.bytes, 0), p.nextOffset - cursor);
    for (const item of p.entries) streams[item.stream] += item.data;
    cursor = p.nextOffset;
    if (!p.hasMore) break;
  }
  assert.deepEqual(streams, { stdout: "检查结束\n中🌱ABC", stderr: "!" });
}
await jobs.close();

const headers = [];
const ui = vm.createContext({
  $: () => ({ replaceChildren() {}, appendChild(el) { headers.push(el.textContent); } }),
  document: { createElement: () => ({}) }, gitInspectionTarget: () => ({}),
  gitScopeLabel: () => "", gitSourcePathForActiveWorkspace: () => null, t: key => key,
});
vm.runInContext(fs.readFileSync(new URL("../assets/workbench/git-actions.js", import.meta.url), "utf8"), ui);
ui.showGitComparison({ files: ["modified", "renamed", "copied"].map(status =>
  ({ path: "top.sv", oldPath: status === "modified" ? "top.sv" : "old.sv", status, hunks: [] })) });
assert.equal(headers[0], "top.sv");
assert.match(headers[1], /Renamed from/);
assert.match(headers[2], /Copied from/);

for (const action of ["upgrade", "restore"]) {
  for (const confirm of [false, true]) {
    const requests = [], dialogs = [];
    const menu = vm.createContext({
      state: {}, captureView: () => () => true, t: text => text,
      activeConnection: () => ({ id: "a", host: "demo-host", root: "/srv/demo" }),
      authChannelRequest: async (_, body) => {
        requests.push(body);
        return { path: "[SSH] demo-app", revision: "r", canUpgrade: action === "upgrade",
          canRestore: action === "restore", entryVersion: "1.9.0", currentVersion: "1.10.0" };
      },
      openModal: async options => {
        dialogs.push(options);
        return dialogs.length === 1 ? { values: { action } } : confirm;
      },
      toast: () => {},
    });
    vm.runInContext(fs.readFileSync(new URL("../assets/workbench/menus.js", import.meta.url), "utf8"), menu);
    await menu.manageProjectEntry();
    assert(dialogs[0].fields[0].options.some(item => item.value === action));
    assert.match(dialogs[0].message, /1\.9\.0.+1\.10\.0/u);
    assert.equal(requests.length, confirm ? 2 : 1);
    if (confirm) assert.deepEqual({ ...requests[1] }, { workspaceId: "a", action, confirm: true, revision: "r" });
  }
}
