import assert from "node:assert/strict";
import vm from "node:vm";
import { SearchJobService } from "../server/search-jobs.mjs";
import fs from "node:fs";
import { searchWorkspace } from "../server/workspace-search.mjs";
import { assertToolAllowed } from "../server/remote-policy.mjs";
import { GitService } from "../server/git.mjs";

assert.equal(GitService.prototype.compare, undefined, "Retired GitService.compare must stay removed");

const data = Buffer.from("hit1\nhit2\nhit3\nhit4\nhit5\n");
const api = {
  lstat: async () => ({ mode: 0o40755 }), realpath: async p => p,
  stat: async () => ({ mode: 0o40755 }),
  readdir: async () => [{ filename: "test.sv", attrs: { mode: 0o100644, size: data.length } }],
  open: async () => 1, read: async (h, b, o, n, p) => data.copy(b, o, p, p + n), close: async () => {},
};
const manager = {
  now: Date.now, maxSearchConcurrency: 4,
  _withWorkspace: async (id, cb) => cb({ api, rootReal: "/test", workspaceId: id, connectionId: "c" }),
};
for (const offset of [0, 2, 4]) {
  const page = await searchWorkspace(manager, "w", "hit", { mode: "content", maxResults: 2, offset });
  assert.deepEqual(page.matches.map(hit => hit.line), [1, 2, 3, 4, 5].slice(offset, offset + 2));
  assert.equal(page.hasMore, offset < 4);
}
for (const action of ["status", "log", "wait"]) assertToolAllowed("read-only", "remote_exec_" + action);
assert.throws(() => assertToolAllowed("read-only", "remote_exec_start"), { code: "SESSION_READ_ONLY" });
const env = vm.createContext({});
function loadUi(name) {
  vm.runInContext(fs.readFileSync(new URL("../assets/workbench/" + name + ".js", import.meta.url), "utf8"), env);
}
loadUi("navigation");
assert.equal(env.parseSourceLocation("rtl/core.sv:128-140").endLine, 140);
assert.equal(env.parseSourceLocation("rtl/core.sv:128:4").column, 4);

assert.equal(env.localSourcePath("../rtl/a.sv", "sim", "/proj"), "rtl/a.sv");
assert.equal(env.localSourcePath("../x", ".", "/proj"), null);
assert.equal(env.localSourcePath("/proj2/a", ".", "/proj"), null);
assert.equal(env.sourceLinks('"/proj/a.sv", 10 b.sv:3:4 ./c.sv(17)', ".", { root: "/proj" }).length, 3);

const { projectResult, MODEL_TOOL_DEFINITIONS } = await import("../server/tools.mjs");
assert(!MODEL_TOOL_DEFINITIONS.some(d => d.name === "remote_check_changes"));
const full = { workspaces: [{ id: "w", policyMode: "read-only", identityFile: "private-path" }] };
const short = projectResult("remote_list_workspaces", {}, full).workspaces[0];
assert.equal(short.policyMode, "read-only");
assert(!("identityFile" in short));
assert.equal(projectResult("remote_list_workspaces", { details: true }, full), full);

const { readLinePage } = await import("../server/line-reader.mjs");
const bytes = Buffer.from("x".repeat(65535) + "中文\r\nabc\n" + "x".repeat(200000));
const lineApi = { ...api, read: async (h,b,o,n,p) => bytes.copy(b,o,p,p+n) };
const linePage = await readLinePage(lineApi, "test", bytes.length, { startLine: 2, maxLines: 1 }, bytes.length);
assert.equal(linePage.content, "     2\tabc");
assert.equal(linePage.nextLine, 3);
assert(linePage.bytesRead < bytes.length);
assert.equal(linePage.revision, undefined);

const stale = { ...api, readdir: async () => [
  { filename: "a.sv", attrs: { mode: 0o100644, size: 1 } },
  { filename: "b.svh", attrs: { mode: 0o100644, size: 1 } },
  { filename: "d.tmp", attrs: { mode: 0o100644, size: 1 } },
] };
const staleManager = { ...manager, _withWorkspace: (id, cb) => cb({ api: stale, rootReal: "/test", workspaceId: id }) };
const bounded = await searchWorkspace(staleManager, "w", "hit", { mode: "content", maxContentBytes: 12, glob: "*.sv, *.svh" });
assert.equal(bounded.scanned.contentBytes, 12);
assert.equal(bounded.scanned.files, 2);
assert(bounded.truncatedReasons.includes("content-budget"));

// Simulate a legacy POSIX host with GNU tools but no rg.
const batchApi = { ...api, readdir: async () => ["c.sv", "b.sv", "a.sv"].map(filename =>
  ({ filename, attrs: { mode: 0o100644, size: data.length } })).concat([
    { filename: "link.sv", attrs: { mode: 0o120777 } },
    { filename: "big.sv", attrs: { mode: 0o100644, size: 999999 } },
    { filename: ".hidden.sv", attrs: { mode: 0o100644, size: 2 } },
  ]) };
let grepRows = "";
const grepManager = { ...manager,
  _withWorkspace: (id, cb) => cb({ api: batchApi, rootReal: "/test", workspaceId: id }),
  _detectSessionPlatform: async () => ({ platform: "posix" }),
  exec: async (id, command, { args, mode }) => {
    assert.equal(mode, "argv");
    if (command === "rg") return { exitCode: 127, stdout: "" };
    assert.equal(command, "find");
    assert.deepEqual(args.slice(0, 3), ["./a.sv", "./b.sv", "./c.sv"]);
    return { exitCode: grepRows ? 0 : 1, stdout: grepRows +
      ["c", "b", "a"].map(n => "./" + n + ".sv:" + data.length + "\n").join("") };
  },
};
const grepSearch = () => searchWorkspace(grepManager, "w", "hit", { mode: "content", maxResults: 2 });
const none = await grepSearch();
assert.equal(none.backend, "grep");
assert.equal(none.count, 0);
assert(none.truncatedReasons.includes("file-size-limit"));
grepRows = "./c.sv:1:hit1\n./a.sv:1:hit1\n./b.sv:2:hit2\n";
const hits = await grepSearch();
assert.deepEqual(hits.matches.map(row => row.path), ["a.sv", "b.sv"]);
assert.equal(hits.hasMore, true);
assert.equal(hits.scanned.contentBytes, data.length * 3);
grepRows = "./alien.sv:1:hit1\n";
assert.equal((await grepSearch()).backend, "sftp");
const { buildGrepArgs } = await import("../server/shell-search.mjs");
for (const query of ["{}", ";", "+", "x{}"]) assert.equal(buildGrepArgs([], query, false, 100, 1), null);
let clock = 0;
const late = await searchWorkspace({ ...manager, now: () => clock,
  _withWorkspace: (id, cb) => cb({ rootReal: "/test", api: { ...api,
    readdir: async () => { clock = 31000; return api.readdir(); },
  }}),
}, "w", "hit");
assert(late.partial && late.truncated && !late.hasMore);
assert.match(late.notice, /maxDurationMs/u);

const { ExecJobService } = await import("../server/exec-jobs.mjs");
const jobs = new ExecJobService({ manager: {
  async startExec(workspaceId, command, options) {
    options.onOutput("stdout", Buffer.from("hello"));
    return { workspaceId, connectionId: "shared", promise: Promise.resolve({ ok: true, exitCode: 0 }) };
  },
} });
const job = await jobs.start("nested", "make", { label: "Build" });
const waited = await jobs.wait("nested", job.execId);
assert.equal(waited.job.label, "Build");
assert.equal(jobs.log("nested", job.execId).entries[0].data, "hello");
assert.throws(() => jobs.status("shared", job.execId), { code: "EXEC_JOB_WORKSPACE_MISMATCH" });
assert.equal(jobs.forget("nested", job.execId).removed, true);
assert.equal(jobs.snapshot().retainedLogBytes, 0);
jobs.close();

const { EDITOR_TOOL_HANDLERS } = await import("../server/tool-handlers/editor.mjs");
await assert.rejects(EDITOR_TOOL_HANDLERS.remote_terminal_write({
  runtime: { manager: { terminals: new Map([["t", { workspaceId: "nested" }]]) },
    store: { getWorkspacePolicy: async () => "read-only" } },
  input: { terminalId: "t" },
}), { code: "SESSION_READ_ONLY" });

const { ConfigStore } = await import("../server/config-store.mjs");
const { WorkbenchTools } = await import("../server/tools.mjs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const dataDir = fs.mkdtempSync(join(tmpdir(), "remote-ssh-preferences-"));
try {
  const store = new ConfigStore({ dataDir });
  const connection = await store.addConnection({ name: "test", host: "example.test", root: "/one" });
  const other = await store.addWorkspace({ connectionId: connection.id, root: "/two" });
  const backend = Object.create(WorkbenchTools.prototype);
  backend.store = store;
  const { antigravityTools, codexTools, isModelVisibleTool } = await import("../server/project.mjs");
  const { MCP_TOOL_DEFINITIONS } = await import("../server/tools.mjs");
  const discovery = codexTools(MODEL_TOOL_DEFINITIONS);
  assert.equal(discovery.length, 26);
  assert(discovery.every(d => !d.inputSchema.anyOf));
  assert(discovery.find(d => d.name === "remote_exec").inputSchema.required.includes("command"));
  const agyDiscovery = antigravityTools(MCP_TOOL_DEFINITIONS);
  assert.equal(agyDiscovery.length, 49);
  const agyModel = agyDiscovery.filter(isModelVisibleTool);
  assert.equal(agyModel.length, 26);
  assert(agyModel.every(d => !d.inputSchema.anyOf));
  assert(agyModel.find(d => d.name === "remote_exec").inputSchema.required.includes("command"));
  const target = { workspaceId: other.id };
  const missing = await backend.call("remote_git_status", {});
  assert.equal(missing.structuredContent.error.code, "TARGET_REQUIRED");
  const wrong = await backend.call("remote_git_status", { ...target, connectionId: "unrelated" });
  assert.equal(wrong.structuredContent.error.code, "WORKSPACE_CONNECTION_MISMATCH");
  const opened = await backend.call("remote_open_workbench", target);
  assert.equal(opened.structuredContent.connectionId, connection.id);
  assert.equal(opened.structuredContent.workspaceId, other.id);
  const changes = Array.from({ length: 245 }, (_, index) => ({ path: "rtl/" + index + ".sv",
    originalPath: null, status: "untracked", staged: false, submodule: false, unmerged: false, modeChanged: false }));
  const status = { ...target, isRepository: true, branch: { branch: "main" }, truncated: false, clean: false,
    staged: [], unstaged: [], untracked: changes, conflicted: [], changes };
  backend.git = { status: async () => status };
  const page = args => backend.call("remote_git_status", { ...target, ...args });
  const first = await page({});
  assert.equal(first.structuredContent.nextOffset, 100);
  assert.equal(first.structuredContent.counts.untracked, 245);
  assert.equal(first.structuredContent.untracked, undefined);
  assert.match(first.content[0].text, /245 changes/u);
  assert(JSON.stringify(first).length < JSON.stringify(status).length / 4);
  const last = await page({ offset: 200 });
  assert.equal(last.structuredContent.hasMore, false);
  assert.equal(last.structuredContent.changes.length, 45);
  assert.equal((await page({ details: true })).structuredContent, status);
  assert((await page({ details: true, limit: 10 })).isError);
  assert((await page({ limit: 0 })).isError);
  const summary = await page({ summaryOnly: true });
  assert.equal(summary.structuredContent.changes, undefined);
  assert.equal(summary.structuredContent.total, 245);
  assert.equal(summary.structuredContent.nextOffset, undefined);
  assert.match(summary.content[0].text, /245 untracked/);
  for (const otherMode of [{ limit: 1 }, { offset: 0 }, { details: true }]) {
    assert((await page({ summaryOnly: true, ...otherMode })).isError);
  }
  const diff = { isRepository: true, files: [{ path: "x", hunks: [{ oldStart: 1, newStart: 1,
    lines: [{ type: "del", text: "old" }, { type: "add", text: "new" }] }] }] };
  assert.equal(projectResult("remote_git_diff", {}, diff).files[0].hunks[0].text, "-old\n+new");
  assert.equal(projectResult("remote_git_diff", { details: true }, diff), diff);
  const raw = { ...target, ok: false, command: "test", exitCode: null, stdout: "partial", stderr: "",
    timedOut: true, failureReason: "timeout", outputTruncated: true, stdoutBytes: 32768 };
  backend.manager = { exec: async () => raw };
  const failure = await backend.call("remote_exec", { ...target, command: "test" });
  assert.equal(failure.structuredContent.stdoutBytes, 32768);
  assert.equal(failure.structuredContent.command, undefined);
  assert.equal(failure.structuredContent.timedOut, true);
  assert.match(failure.content[0].text, /timeout/u);
  assert.equal(projectResult("remote_exec", { details: true }, raw), raw);
  const done = { ...job, state: "completed", stdoutTail: "tail" };
  assert.equal(projectResult("remote_exec_status", {}, done).stdoutTail, undefined);
  assert.equal(projectResult("remote_exec_wait", {}, { job: done }).job.stdoutTail, "tail");
  assert.equal(projectResult("remote_exec_status", { details: true }, done), done);
  const prefs = (workspaceId, args) => backend.call("remote_workspace_admin", { workspaceId, action: "preferences", ...args });
  const view = { restore: "files", session: { files: ["a.sv"] }, favorites: [{ path: "src", directory: true }],
    commands: [{ command: "make lint", cwd: ".", label: "Lint" }] };
  assert.equal((await prefs(other.id, { view })).isError, false);
  backend.store = new ConfigStore({ dataDir });
  assert.deepEqual((await prefs(other.id, { readView: true })).structuredContent.view, view);
  assert.deepEqual((await prefs(connection.id, { readView: true })).structuredContent.view, {});
  assert.equal((await prefs(other.id, { view: { session: { content: "buffer" } } })).isError, true);
  assert.equal((await prefs(other.id, { view: { restore: "off" } })).isError, false);
  assert.equal((await prefs(other.id, { readView: true })).structuredContent.view.session, undefined);
  assert(!JSON.stringify(await backend.store.listWorkspaces()).includes("make lint"));

  // Verify Antigravity model-visible tools serialize structured results into text content
  // while keeping app-only tools compact and Codex unchanged.
  const { MAX_ANTIGRAVITY_TEXT_BYTES, antigravityToolResultText } = await import("../server/tool-results.mjs");
  const { RemoteError } = await import("../server/errors.mjs");
  const codexBackend = Object.create(WorkbenchTools.prototype);
  codexBackend.store = store;
  codexBackend.host = "codex";
  codexBackend.manager = {
    listDirectory: async () => ({ ...target, path: ".", order: "sorted", entries: [{ name: "README.md", path: "README.md", type: "file", size: 42, isDirectory: false }], hasMore: false }),
    readFile: async () => ({ ...target, path: "README.md", content: "hello rv32\n", revision: "rev-abc", size: 11, encoding: "utf8" }),
    exec: async () => ({ ...target, remoteCwd: "/two", ok: true, exitCode: 0, durationMs: 5, stdout: "line1\n", stderr: "" }),
    statPath: async () => { throw new RemoteError("NOT_FOUND", "missing", { remotePath: "nope.txt" }); },
  };
  const agyBackend = Object.create(WorkbenchTools.prototype);
  agyBackend.store = store;
  agyBackend.host = "antigravity";
  agyBackend.manager = codexBackend.manager;
  agyBackend.git = backend.git;

  const codexDir = await codexBackend.call("remote_list_directory", target);
  assert.equal(codexDir.content[0].text, "list_directory · . · 1 items");
  const agyDir = await agyBackend.call("remote_list_directory", target);
  assert.deepEqual(JSON.parse(agyDir.content[0].text), agyDir.structuredContent);
  assert.equal(JSON.parse(agyDir.content[0].text).entries[0].name, "README.md");

  const agyRead = await agyBackend.call("remote_read_file", { ...target, path: "README.md" });
  assert.deepEqual(JSON.parse(agyRead.content[0].text), agyRead.structuredContent);
  assert.equal(JSON.parse(agyRead.content[0].text).content, "hello rv32\n");

  const agyExec = await agyBackend.call("remote_exec", { ...target, command: "ls" });
  assert.deepEqual(JSON.parse(agyExec.content[0].text), agyExec.structuredContent);
  assert.equal(JSON.parse(agyExec.content[0].text).stdout, "line1\n");

  const agyGit = await agyBackend.call("remote_git_status", { ...target, summaryOnly: true });
  assert.deepEqual(JSON.parse(agyGit.content[0].text), agyGit.structuredContent);

  const agyInternal = await agyBackend.call("remote_workspace_admin", { workspaceId: other.id, action: "preferences", readView: true });
  assert.equal(agyInternal.isError, false);
  assert.doesNotMatch(agyInternal.content[0].text, /^\{/u);
  assert.deepEqual(agyInternal.structuredContent.view.favorites, [{ path: "src", directory: true }]);

  const codexErr = await codexBackend.call("remote_stat", { ...target, path: "nope.txt" });
  assert.equal(codexErr.isError, true);
  assert.equal(codexErr.content[0].text, "NOT_FOUND: missing");
  const agyErr = await agyBackend.call("remote_stat", { ...target, path: "nope.txt" });
  assert.equal(agyErr.isError, true);
  assert.match(agyErr.content[0].text, /NOT_FOUND: missing/u);
  assert.match(agyErr.content[0].text, /"remotePath":"nope\.txt"/u);

  const hugeBase64 = "A".repeat(MAX_ANTIGRAVITY_TEXT_BYTES + 16384);
  agyBackend.manager = {
    ...codexBackend.manager,
    readFile: async () => ({ ...target, path: "large.png", content: hugeBase64, revision: "rev-img", size: 2000000, encoding: "base64" }),
  };
  const agyHuge = await agyBackend.call("remote_read_file", { ...target, path: "large.png", encoding: "base64" });
  assert.equal(agyHuge.structuredContent.content.length, hugeBase64.length);
  assert.ok(Buffer.byteLength(agyHuge.content[0].text, "utf8") <= MAX_ANTIGRAVITY_TEXT_BYTES);
  const agyHugeParsed = JSON.parse(agyHuge.content[0].text);
  assert.equal(agyHugeParsed.textContentTruncated, true);
  assert.equal(agyHugeParsed.path, "large.png");
  assert.equal(agyHugeParsed.revision, "rev-img");
  assert.equal(agyHugeParsed.content.omitted, true);
  assert.equal(agyHugeParsed.content.chars, hugeBase64.length);
  const tinyCap = JSON.parse(antigravityToolResultText("remote_list_directory", target, { path: ".", entries: Array.from({ length: 30 }, (_, i) => ({ name: "f" + i })) }, 200));
  assert.equal(tinyCap.textContentTruncated, true);
} finally {
  fs.rmSync(dataDir, { recursive: true, force: true });
}

// Stopping a watcher mid-push must not orphan a late audit write during shutdown.
{
  const { MirrorService } = await import("../server/mirrors.mjs");
  const localPath = fs.mkdtempSync(join(tmpdir(), "ssh-watch-drain-"));
  const mirror = new MirrorService({ store: { dataDirectory: localPath } });
  const started = Promise.withResolvers();
  const finished = Promise.withResolvers();
  let onChange;
  mirror._mirror = async () => ({ localPath });
  mirror.watchFactory = (_root, _opts, callback) => {
    onChange = callback;
    return { close() {} };
  };
  mirror.push = () => { started.resolve(); return finished.promise; };
  const timeout = setTimeout(() => started.reject(new Error("Mirror watcher did not start")), 4000);
  try {
    await mirror.watchStart("w", { debounceMs: 200 });
    onChange("change", "top.sv");
    await started.promise;
    mirror.watchStop("w");
    let closed = false;
    const closing = mirror.close().then(() => { closed = true; });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(closed, false);
    finished.resolve({ conflicts: 0 });
    await closing;
    assert.equal(mirror.pendingPushes.size, 0);
  } finally {
    clearTimeout(timeout);
    finished.resolve({ conflicts: 0 });
    await mirror.close();
    fs.rmSync(localPath, { recursive: true, force: true });
  }
}

// Superseding queued requests must free capacity before the first pump runs.
{
  const calls = [];
  const searches = new SearchJobService({
    maxJobs: 2, maxRunning: 1,
    manager: { async search(id, query) { calls.push(query); return { matches: [], matchedCount: 0 }; } },
  });
  const first = searches.start("alpha", "old");
  searches.start("alpha", "second");
  assert.equal(searches.status(first.searchId).state, "cancelled");
  for (let index = 0; index < 10; index++) searches.start("alpha", String(index));
  assert.equal(searches.snapshot().queued, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["9"]);
  searches.start("beta", "discard");
  searches.abortWorkspace("beta");
  searches.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, ["9"]);
  assert.equal(searches.snapshot().total, 0);
}

// Double-clicking a file in the tree must deduplicate reads and still activate the editor.
{
  let readCalls = 0;
  let editorRenders = 0;
  let releaseRead;
  const docState = {
    docs: new Map(),
    activePath: null,
    selectedPath: null,
    terminalVisible: false,
    terminalDocked: false,
  };
  const docEnv = vm.createContext({
    state: docState,
    captureView: () => () => true,
    activeConnection: () => ({ id: "ws-1", workspaceId: "ws-1", connected: true }),
    connectionState: () => "connected",
    imagePreviewMime: () => null,
    t: s => s,
    setStatus: () => {},
    toast: () => {},
    ensureEditorState: () => {},
    rememberLocation: () => {},
    registerTab: () => {},
    noteRecent: () => {},
    renderTabs: () => {},
    renderEditor: () => { editorRenders += 1; },
    renderTerminalUi: () => {},
    renderConnectionControls: () => {},
    activeDoc: () => docState.docs.get(docState.activePath) || null,
    callTool: async () => {
      readCalls += 1;
      return new Promise(resolve => {
        releaseRead = () => resolve({
          content: "hello\n",
          revision: "rev-1",
          size: 6,
          encoding: "utf8",
          textFormat: { bom: false, eol: "lf", trailingNewline: true },
        });
      });
    },
  });
  vm.runInContext(fs.readFileSync(new URL("../assets/workbench/documents.js", import.meta.url), "utf8"), docEnv);
  const first = docEnv.openFile("env.sh");
  const second = docEnv.openFile("env.sh");
  await new Promise(resolve => setImmediate(resolve));
  releaseRead();
  await Promise.all([first, second]);
  assert.equal(readCalls, 1, "Concurrent openFile calls for the same file should share one read");
  assert.equal(docState.activePath, "env.sh", "Double-clicked file must become activePath");
  assert.equal(editorRenders, 1, "Editor must render once for the activated file");
}
