import path from "node:path";
import { RemoteError } from "./errors.mjs";

const posix = path.posix;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;
const MAX_STDERR_BYTES = 8192;
const MAX_SYMBOLS = 500;
const MAX_DIAGNOSTICS = 1000;
const MAX_HOVER_CHARS = 8192;
const MAX_LSP_LOCATIONS = 500;
const DEFAULT_LSP_TIMEOUT_MS = 20000;
const MAX_LSP_TIMEOUT_MS = 120000;
const DEFAULT_LSP_IDLE_MS = 30000;
const DEFAULT_MAX_LSP_SESSIONS = 4;

export const LSP_SERVERS = Object.freeze({
  clangd: { command: "clangd", args: [] },
  pylsp: { command: "pylsp", args: [] },
  pyright: { command: "pyright-langserver", args: ["--stdio"] },
  typescript: { command: "typescript-language-server", args: ["--stdio"] },
  rust: { command: "rust-analyzer", args: [] },
  go: { command: "gopls", args: ["serve"] },
  bash: { command: "bash-language-server", args: ["start"] },
  verilog: { command: "verible-verilog-ls", args: [] },
  systemverilog: { command: "svlangserver", args: [] },
});

const SERVER_BY_EXTENSION = Object.freeze({
  c: "clangd",
  h: "clangd",
  cc: "clangd",
  cpp: "clangd",
  cxx: "clangd",
  hh: "clangd",
  hpp: "clangd",
  hxx: "clangd",
  py: "pylsp",
  ts: "typescript",
  tsx: "typescript",
  js: "typescript",
  jsx: "typescript",
  mjs: "typescript",
  cjs: "typescript",
  rs: "rust",
  go: "go",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  v: "verilog",
  veo: "verilog",
  sv: "systemverilog",
  svh: "systemverilog",
  svi: "systemverilog",
  svp: "systemverilog",
  vh: "verilog",
});

const LANGUAGE_BY_EXTENSION = Object.freeze({
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hh: "cpp",
  hpp: "cpp",
  hxx: "cpp",
  py: "python",
  ts: "typescript",
  tsx: "typescriptreact",
  js: "javascript",
  jsx: "javascriptreact",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  go: "go",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  v: "verilog",
  veo: "verilog",
  sv: "systemverilog",
  svh: "systemverilog",
  svi: "systemverilog",
  svp: "systemverilog",
  vh: "verilog",
});

function extensionOf(value) {
  const name = posix.basename(String(value || "")).toLowerCase();
  return name.includes(".") ? name.split(".").pop() : "";
}

export function selectLspServer(remotePath, requested = null) {
  const extension = extensionOf(remotePath);
  const name = requested || SERVER_BY_EXTENSION[extension] || null;
  if (!name || !LSP_SERVERS[name]) {
    throw new RemoteError(
      "LSP_SERVER_UNSPECIFIED",
      "No default language server is known for this file; pass one of the configured server names",
      { path: remotePath, supportedServers: Object.keys(LSP_SERVERS) },
    );
  }
  return {
    name,
    ...LSP_SERVERS[name],
    languageId: LANGUAGE_BY_EXTENSION[extension] || "plaintext",
  };
}

function fileUri(remotePath) {
  const normalized = posix.normalize(String(remotePath).replaceAll("\\", "/"));
  const segments = normalized.split("/").map((segment) => encodeURIComponent(segment));
  return `file://${segments.join("/")}`;
}

function normalizePosition(line, character, name) {
  if (
    !Number.isInteger(line) ||
    !Number.isInteger(character) ||
    line < 1 ||
    line > 10000000 ||
    character < 1 ||
    character > 10000000
  ) {
    throw new RemoteError(
      "INVALID_ARGUMENT",
      `${name} line and character must be positive 1-based integers`,
      { line, character },
    );
  }
  return { line: line - 1, character: character - 1 };
}

function remotePathFromUri(uri) {
  if (typeof uri !== "string" || !uri.startsWith("file://")) return null;
  try {
    const parsed = new URL(uri);
    if (parsed.protocol !== "file:" || (parsed.hostname && parsed.hostname !== "localhost")) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(parsed.pathname);
    } catch {
      return null;
    }
    if (decoded.includes("\0")) return null;
    return posix.normalize(decoded.replaceAll("\\", "/"));
  } catch {
    return null;
  }
}

function isWithinRemoteRoot(rootPath, candidate) {
  const root = posix.normalize(String(rootPath || ".").replaceAll("\\", "/")).replace(/\/+$/u, "") || "/";
  const target = posix.normalize(candidate);
  if (root === "/") return target.startsWith("/");
  return target === root || target.startsWith(`${root}/`);
}

function locationRange(value, fallback = null) {
  const range = value && typeof value === "object" ? value : fallback;
  if (!range || typeof range !== "object") return null;
  const start = range.start;
  const end = range.end;
  const validPoint = (point) =>
    Number.isInteger(point?.line) &&
    Number.isInteger(point?.character) &&
    point.line >= 0 &&
    point.line <= 10000000 &&
    point.character >= 0 &&
    point.character <= 10000000;
  if (!validPoint(start) || !validPoint(end)) {
    return null;
  }
  return {
    start: { line: start.line, character: start.character },
    end: { line: end.line, character: end.character },
  };
}

function normalizedLocations(raw) {
  const items = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return items.filter((item) => item && typeof item === "object").map((item) => {
    if (item.targetUri) {
      return {
        uri: item.targetUri,
        range: locationRange(item.targetSelectionRange, locationRange(item.targetRange)),
        targetRange: locationRange(item.targetRange),
        originSelectionRange: locationRange(item.originSelectionRange),
      };
    }
    return {
      uri: item.uri,
      range: locationRange(item.range),
    };
  });
}

function hoverText(result) {
  if (!result) return { text: null, format: null, truncated: false };
  const contents = result.contents;
  let text = "";
  let format = "plaintext";
  const append = (item) => {
    if (typeof item === "string") {
      text += item;
      return;
    }
    if (!item || typeof item !== "object") return;
    if (typeof item.value === "string") {
      text += item.value;
      if (typeof item.kind === "string") format = item.kind;
      else if (item.language) format = "markdown";
    }
  };
  if (Array.isArray(contents)) contents.forEach(append);
  else append(contents);
  text = text.trim();
  if (text.length > MAX_HOVER_CHARS) {
    return {
      text: text.slice(0, MAX_HOVER_CHARS),
      format,
      truncated: true,
    };
  }
  return { text: text || null, format: text ? format : null, truncated: false };
}

export function encodeLspMessage(message) {
  const body = Buffer.from(JSON.stringify(message), "utf8");
  return Buffer.concat([
    Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, "ascii"),
    body,
  ]);
}

export class LspMessageParser {
  constructor({ maxMessageBytes = MAX_MESSAGE_BYTES } = {}) {
    this.maxMessageBytes = maxMessageBytes;
    this.buffer = Buffer.alloc(0);
  }

  push(chunk) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (data.length) this.buffer = Buffer.concat([this.buffer, data]);
    const messages = [];
    for (;;) {
      const headerEnd = this.buffer.indexOf("\r\n\r\n");
      if (headerEnd < 0) {
        if (this.buffer.length > 16384) {
          throw new RemoteError("LSP_PROTOCOL_ERROR", "LSP header exceeds the safe size limit");
        }
        break;
      }
      const header = this.buffer.subarray(0, headerEnd).toString("ascii");
      const match = /(?:^|\r\n)content-length:\s*(\d+)(?:\r\n|$)/iu.exec(header);
      if (!match) {
        throw new RemoteError("LSP_PROTOCOL_ERROR", "LSP message is missing Content-Length");
      }
      const length = Number(match[1]);
      if (!Number.isSafeInteger(length) || length < 0 || length > this.maxMessageBytes) {
        throw new RemoteError("LSP_PROTOCOL_ERROR", "LSP message exceeds the safe size limit", {
          length,
          maxMessageBytes: this.maxMessageBytes,
        });
      }
      const total = headerEnd + 4 + length;
      if (this.buffer.length < total) break;
      const body = this.buffer.subarray(headerEnd + 4, total).toString("utf8");
      this.buffer = this.buffer.subarray(total);
      let message;
      try {
        message = JSON.parse(body);
      } catch {
        throw new RemoteError("LSP_PROTOCOL_ERROR", "LSP message body is not valid JSON");
      }
      if (!message || typeof message !== "object") {
        throw new RemoteError("LSP_PROTOCOL_ERROR", "LSP message body must be an object");
      }
      messages.push(message);
    }
    return messages;
  }
}

function flattenSymbols(items, output, parent = null) {
  if (!Array.isArray(items)) return;
  for (const item of items) {
    if (output.length >= MAX_SYMBOLS) return;
    if (!item || typeof item !== "object") continue;
    output.push({
      name: String(item.name || "").slice(0, 300),
      detail: typeof item.detail === "string" ? item.detail.slice(0, 300) : null,
      kind: Number.isInteger(item.kind) ? item.kind : null,
      containerName: parent || (typeof item.containerName === "string" ? item.containerName.slice(0, 200) : null),
      range: item.range || null,
      selectionRange: item.selectionRange || null,
      deprecated: item.deprecated === true || item.tags?.includes(1) === true,
    });
    if (Array.isArray(item.children)) flattenSymbols(item.children, output, item.name || parent);
  }
}

export class LspSession {
  constructor({ processHandle, rootPath, timeoutMs = 15000, signal }) {
    this.process = processHandle;
    this.stream = processHandle.stream;
    this.rootUri = fileUri(rootPath);
    this.timeoutMs = Math.max(1000, Math.min(Number(timeoutMs) || 15000, MAX_LSP_TIMEOUT_MS));
    this.signal = signal || null;
    this.parser = new LspMessageParser();
    this.nextId = 1;
    this.pending = new Map();
    this.openDocuments = new Map();
    this.diagnostics = new Map();
    this.diagnosticWaiters = new Map();
    this.stderr = "";
    this.closed = false;
    this.closeReason = null;
    this.onAbort = () => this._fail("Operation was cancelled", "CANCELLED");
    this._attach();
  }

  _attach() {
    if (this.signal) {
      if (this.signal.aborted) {
        this.onAbort();
        return;
      }
      this.signal.addEventListener("abort", this.onAbort, { once: true });
    }
    this.stream.on("data", (chunk) => {
      if (this.closed) return;
      try {
        for (const message of this.parser.push(chunk)) this._handleMessage(message);
      } catch (error) {
        this._fail(error?.message || "Invalid LSP protocol data", error?.code || "LSP_PROTOCOL_ERROR");
      }
    });
    this.stream.stderr?.on?.("data", (chunk) => {
      if (this.stderr.length >= MAX_STDERR_BYTES) return;
      this.stderr += Buffer.from(chunk).toString("utf8").slice(0, MAX_STDERR_BYTES - this.stderr.length);
    });
    this.stream.on("error", (error) => this._fail(String(error?.message || error), "LSP_SESSION_ERROR"));
    this.stream.on("close", (code) => {
      this._fail(
        `Language server closed before completing the request${Number.isInteger(code) ? ` (code ${code})` : ""}${this.stderr ? `: ${this.stderr.trim().slice(0, 500)}` : ""}`,
        "LSP_SESSION_CLOSED",
      );
    });
  }

  _write(message) {
    if (this.closed) {
      throw new RemoteError("LSP_SESSION_CLOSED", this.closeReason || "Language server session is closed");
    }
    try {
      this.stream.write(encodeLspMessage(message));
    } catch (error) {
      this._fail(String(error?.message || error), "LSP_SESSION_ERROR");
      throw new RemoteError("LSP_SESSION_ERROR", String(error?.message || error));
    }
  }

  _fail(message, code = "LSP_SESSION_ERROR") {
    if (this.closed) return;
    this.closed = true;
    this.closeReason = `${code}: ${message}`;
    this.signal?.removeEventListener?.("abort", this.onAbort);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.cleanup?.();
      entry.reject(new RemoteError(code, message, { server: this.process?.command || null }));
    }
    this.pending.clear();
    for (const waiter of this.diagnosticWaiters.values()) {
      clearTimeout(waiter.timer);
      waiter.cleanup?.();
      waiter.resolve({ diagnostics: [], received: false, timedOut: true });
    }
    this.diagnosticWaiters.clear();
    this.process?.close?.();
  }

  _replyToServerRequest(message) {
    let result = null;
    if (message.method === "workspace/configuration") {
      result = Array.isArray(message.params?.items) ? message.params.items.map(() => null) : [];
    } else if (message.method === "workspace/workspaceFolders") {
      result = [{ uri: this.rootUri, name: posix.basename(this.rootUri) || "workspace" }];
    } else if (message.method === "workspace/applyEdit") {
      result = { applied: false, failureReason: "Remote workbench LSP queries are read-only" };
    }
    this._write({ jsonrpc: "2.0", id: message.id, result });
  }

  _handleMessage(message) {
    if (message.id !== undefined && message.method === undefined) {
      const entry = this.pending.get(message.id);
      if (!entry) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      entry.cleanup?.();
      if (message.error) {
        entry.reject(new RemoteError(
          "LSP_SERVER_ERROR",
          String(message.error.message || "Language server returned an error").slice(0, 500),
          { code: message.error.code ?? null },
        ));
      } else {
        entry.resolve(message.result ?? null);
      }
      return;
    }
    if (message.id !== undefined && message.method) {
      this._replyToServerRequest(message);
      return;
    }
    if (message.method === "textDocument/publishDiagnostics") {
      const incoming = Array.isArray(message.params?.diagnostics) ? message.params.diagnostics : [];
      const stored = incoming.slice(0, MAX_DIAGNOSTICS).map((item) => ({
        range: item.range || null,
        severity: Number.isInteger(item.severity) ? item.severity : null,
        code: typeof item.code === "string" || typeof item.code === "number" ? item.code : null,
        source: typeof item.source === "string" ? item.source.slice(0, 100) : null,
        message: String(item.message || "").slice(0, 1000),
        tags: Array.isArray(item.tags) ? item.tags.slice(0, 10) : [],
      }));
      const uri = String(message.params?.uri || "");
      this.diagnostics.set(uri, stored);
      const waiter = this.diagnosticWaiters.get(uri);
      if (waiter) {
        this.diagnosticWaiters.delete(uri);
        clearTimeout(waiter.timer);
        waiter.cleanup?.();
        waiter.resolve({ diagnostics: stored, received: true, timedOut: false });
      }
    }
  }

  request(method, params = null, { signal = null, timeoutMs = this.timeoutMs } = {}) {
    if (this.closed) {
      throw new RemoteError("LSP_SESSION_CLOSED", this.closeReason || "Language server session is closed");
    }
    const id = this.nextId++;
    const requestTimeout = Math.max(100, Math.min(Number(timeoutMs) || this.timeoutMs, MAX_LSP_TIMEOUT_MS));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup?.();
        try {
          this.notify("$/cancelRequest", { id });
        } catch {
          // The server may already be unavailable.
        }
        reject(new RemoteError("LSP_TIMEOUT", `Language server request timed out: ${method}`, { method }));
      }, requestTimeout);
      const entry = { resolve, reject, timer, cleanup: null };
      const abortSignal = signal || this.signal;
      if (abortSignal) {
        if (abortSignal.aborted) {
          clearTimeout(timer);
          reject(new RemoteError("CANCELLED", "Language server query was cancelled"));
          return;
        }
        const onAbort = () => {
          const current = this.pending.get(id);
          if (!current) return;
          this.pending.delete(id);
          clearTimeout(timer);
          try {
            this.notify("$/cancelRequest", { id });
          } catch {
            // The server may already be unavailable.
          }
          reject(new RemoteError("CANCELLED", "Language server query was cancelled"));
        };
        abortSignal.addEventListener("abort", onAbort, { once: true });
        entry.cleanup = () => abortSignal.removeEventListener("abort", onAbort);
      }
      this.pending.set(id, entry);
      try {
        this._write({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        this.pending.delete(id);
        clearTimeout(timer);
        entry.cleanup?.();
        reject(error);
      }
    });
  }

  notify(method, params = null) {
    this._write({ jsonrpc: "2.0", method, params });
  }

  async initialize(options = {}) {
    const result = await this.request("initialize", {
      processId: null,
      rootUri: this.rootUri,
      capabilities: {
        workspace: { configuration: true, workspaceFolders: true },
        textDocument: {
          documentSymbol: { hierarchicalDocumentSymbolSupport: true },
          publishDiagnostics: { relatedInformation: false, versionSupport: true },
          definition: { linkSupport: true },
          references: {},
          hover: { contentFormat: ["markdown", "plaintext"] },
        },
      },
      workspaceFolders: [{ uri: this.rootUri, name: posix.basename(this.rootUri) || "workspace" }],
    }, options);
    this.notify("initialized", {});
    return result;
  }

  didOpen(uri, languageId, text, version = 1) {
    this.notify("textDocument/didOpen", {
      textDocument: { uri, languageId, version, text },
    });
    this.openDocuments.set(uri, { version, revision: null });
    this.diagnostics.delete(uri);
  }

  didChange(uri, version, text) {
    this.notify("textDocument/didChange", {
      textDocument: { uri, version },
      contentChanges: [{ text }],
    });
    const document = this.openDocuments.get(uri);
    if (document) document.version = version;
    else this.openDocuments.set(uri, { version, revision: null });
    this.diagnostics.delete(uri);
  }

  didClose(uri) {
    this.notify("textDocument/didClose", { textDocument: { uri } });
    this.openDocuments.delete(uri);
  }

  async documentSymbols(uri, options = {}) {
    return this.request("textDocument/documentSymbol", { textDocument: { uri } }, options);
  }

  async definition(uri, position, options = {}) {
    return this.request("textDocument/definition", {
      textDocument: { uri },
      position,
    }, options);
  }

  async references(uri, position, { includeDeclaration = true, ...options } = {}) {
    return this.request("textDocument/references", {
      textDocument: { uri },
      position,
      context: { includeDeclaration },
    }, options);
  }

  async hover(uri, position, options = {}) {
    return this.request("textDocument/hover", {
      textDocument: { uri },
      position,
    }, options);
  }

  waitForDiagnostics(uri, waitMs = 1500, { signal = this.signal } = {}) {
    if (this.diagnostics.has(uri)) {
      return Promise.resolve({ diagnostics: this.diagnostics.get(uri), received: true, timedOut: false });
    }
    if (this.closed) {
      return Promise.resolve({ diagnostics: [], received: false, timedOut: true });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.diagnosticWaiters.delete(uri);
        cleanup();
        resolve({ diagnostics: [], received: false, timedOut: true });
      }, Math.max(100, Math.min(waitMs, this.timeoutMs)));
      let onAbort = null;
      const cleanup = () => {
        if (onAbort) signal?.removeEventListener?.("abort", onAbort);
      };
      if (signal) {
        if (signal.aborted) {
          this.diagnosticWaiters.delete(uri);
          clearTimeout(timer);
          cleanup();
          resolve({ diagnostics: [], received: false, timedOut: true, cancelled: true });
          return;
        }
        onAbort = () => {
          this.diagnosticWaiters.delete(uri);
          clearTimeout(timer);
          cleanup();
          resolve({ diagnostics: [], received: false, timedOut: true, cancelled: true });
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.diagnosticWaiters.set(uri, { resolve, timer, cleanup });
    });
  }

  async close() {
    if (this.closed) return;
    try {
      await Promise.race([
        this.request("shutdown", null),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ]);
      if (!this.closed) this.notify("exit", null);
    } catch {
      // Best-effort polite shutdown; the channel is always closed below.
    } finally {
      this._fail("Language server session closed by the client", "LSP_CLOSED");
    }
  }
}

export class LspService {
  constructor({
    manager,
    idleTimeoutMs = DEFAULT_LSP_IDLE_MS,
    maxSessions = DEFAULT_MAX_LSP_SESSIONS,
  }) {
    this.manager = manager;
    this.idleTimeoutMs = Number.isInteger(idleTimeoutMs) && idleTimeoutMs >= 1000
      ? Math.min(idleTimeoutMs, 300000)
      : DEFAULT_LSP_IDLE_MS;
    this.maxSessions = Number.isInteger(maxSessions) && maxSessions >= 1
      ? Math.min(maxSessions, 8)
      : DEFAULT_MAX_LSP_SESSIONS;
    this.entries = new Map();
    this.opening = new Map();
    this.openingControllers = new Map();
    this.workspaceEpochs = new Map();
  }

  async _open(targetId, remotePath, { server = null, timeoutMs = 20000, signal } = {}) {
    if (typeof remotePath !== "string" || !remotePath || remotePath.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "An LSP query requires a remote file path");
    }
    const selected = selectLspServer(remotePath, server);
    const read = await this.manager.readFile(targetId, remotePath, {
      encoding: "utf8",
      maxBytes: 2 * 1024 * 1024,
      signal,
    });
    if (read.content.includes("\0")) {
      throw new RemoteError("LSP_BINARY_FILE", "Language-server queries are not available for binary files", {
        path: remotePath,
      });
    }
    const processHandle = await this.manager.openAuxiliaryProcess(targetId, {
      command: selected.command,
      args: selected.args,
      cwd: ".",
    });
    processHandle.command = selected.command;
    const session = new LspSession({
      processHandle,
      rootPath: read.cwd || ".",
      timeoutMs,
      signal,
    });
    try {
      await session.initialize();
    } catch (error) {
      const stderr = session.stderr.trim().slice(0, 500);
      session._fail(String(error?.message || error), error?.code || "LSP_START_FAILED");
      throw new RemoteError(
        error?.code === "CANCELLED" ? "CANCELLED" : "LSP_SERVER_UNAVAILABLE",
        error?.code === "CANCELLED"
          ? "Language server query was cancelled"
          : `Could not start or initialize ${selected.name} (${selected.command}) on the remote host${stderr ? `: ${stderr}` : ""}`,
        { server: selected.name, command: selected.command, cause: String(error?.message || error).slice(0, 300) },
      );
    }
    const absoluteRemote = read.cwd && read.path
      ? posix.join(read.cwd, read.path)
      : remotePath;
    const uri = fileUri(absoluteRemote);
    session.didOpen(uri, selected.languageId, read.content);
    return { session, selected, read, uri };
  }

  async _prepareQuery(targetId, remotePath, { server = null, timeoutMs = DEFAULT_LSP_TIMEOUT_MS, signal } = {}) {
    if (typeof remotePath !== "string" || !remotePath || remotePath.includes("\0")) {
      throw new RemoteError("INVALID_ARGUMENT", "An LSP query requires a remote file path");
    }
    const timeout = Number(timeoutMs);
    if (!Number.isInteger(timeout) || timeout < 1000 || timeout > MAX_LSP_TIMEOUT_MS) {
      throw new RemoteError("INVALID_ARGUMENT", `timeoutMs must be between 1000 and ${MAX_LSP_TIMEOUT_MS}`);
    }
    const selected = selectLspServer(remotePath, server);
    const read = await this.manager.readFile(targetId, remotePath, {
      encoding: "utf8",
      maxBytes: 2 * 1024 * 1024,
      signal,
    });
    if (read.content.includes("\0")) {
      throw new RemoteError("LSP_BINARY_FILE", "Language-server queries are not available for binary files", {
        path: remotePath,
      });
    }
    const rootPath = posix.normalize(String(read.cwd || ".").replaceAll("\\", "/"));
    const relativePath = String(read.path || remotePath).replaceAll("\\", "/");
    const absolutePath = posix.normalize(posix.isAbsolute(relativePath)
      ? relativePath
      : posix.join(rootPath, relativePath));
    if (!isWithinRemoteRoot(rootPath, absolutePath)) {
      throw new RemoteError("OUTSIDE_ROOT", "LSP document path is outside the active remote workspace");
    }
    return {
      selected,
      read,
      timeout,
      signal,
      rootPath,
      workspaceId: read.workspaceId || targetId,
      connectionId: read.connectionId || targetId,
      key: `${read.workspaceId || targetId}\u0000${rootPath}\u0000${selected.name}`,
      uri: fileUri(absolutePath),
    };
  }

  async _createEntry(targetId, prepared, signal) {
    const processHandle = await this.manager.openAuxiliaryProcess(targetId, {
      command: prepared.selected.command,
      args: prepared.selected.args,
      cwd: ".",
    });
    processHandle.command = prepared.selected.command;
    const session = new LspSession({
      processHandle,
      rootPath: prepared.rootPath,
      timeoutMs: prepared.timeout,
    });
    try {
      await session.initialize({ signal, timeoutMs: prepared.timeout });
    } catch (error) {
      const stderr = session.stderr.trim().slice(0, 500);
      session._fail(String(error?.message || error), error?.code || "LSP_START_FAILED");
      if (error?.code === "CANCELLED") {
        throw new RemoteError("CANCELLED", "Language server startup was cancelled");
      }
      throw new RemoteError(
        "LSP_SERVER_UNAVAILABLE",
        `Could not start or initialize ${prepared.selected.name} (${prepared.selected.command}) on the remote host${stderr ? `: ${stderr}` : ""}`,
        { server: prepared.selected.name, command: prepared.selected.command, cause: String(error?.message || error).slice(0, 300) },
      );
    }
    const entry = {
      key: prepared.key,
      session,
      selected: prepared.selected,
      rootPath: prepared.rootPath,
      workspaceId: prepared.workspaceId,
      connectionId: prepared.connectionId,
      uriRoot: fileUri(prepared.rootPath),
      documents: new Map(),
      queue: Promise.resolve(),
      pending: 0,
      active: 0,
      disposed: false,
      disposePromise: null,
      idleTimer: null,
      lastUsedAt: Date.now(),
    };
    this.entries.set(entry.key, entry);
    return entry;
  }

  async _dispose(entry) {
    if (!entry) return;
    if (entry.disposePromise) return entry.disposePromise;
    entry.disposed = true;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = null;
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    entry.disposePromise = entry.session.close().catch(() => {});
    return entry.disposePromise;
  }

  async _evictIdle() {
    const candidates = [...this.entries.values()]
      .filter((entry) => !entry.disposed && entry.pending === 0)
      .sort((left, right) => left.lastUsedAt - right.lastUsedAt);
    if (!candidates.length) return false;
    await this._dispose(candidates[0]);
    return true;
  }

  async _ensureEntry(targetId, prepared) {
    const { key, timeout, signal } = prepared;
    const epoch = this.workspaceEpochs.get(prepared.workspaceId) || 0;
    const workspaceClosed = () =>
      (this.workspaceEpochs.get(prepared.workspaceId) || 0) !== epoch;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (this.closing) throw new RemoteError("LSP_CLOSED", "Language server service is closing");
      if (workspaceClosed()) {
        throw new RemoteError("LSP_CLOSED", "The remote workspace was closed while starting the language server");
      }
      const existing = this.entries.get(key);
      if (existing && !existing.disposed && !existing.session.closed) return existing;
      if (existing) await this._dispose(existing);
      const pending = this.opening.get(key);
      if (pending) {
        try {
          const entry = await pending;
          if (signal?.aborted) throw new RemoteError("CANCELLED", "Language server query was cancelled");
          if (workspaceClosed()) {
            await this._dispose(entry);
            throw new RemoteError("LSP_CLOSED", "The remote workspace was closed while starting the language server");
          }
          return entry;
        } catch (error) {
          if (error?.code === "CANCELLED" && !signal?.aborted && !workspaceClosed() && !this.closing) continue;
          throw error;
        }
      }
      if (this.entries.size + this.opening.size >= this.maxSessions) {
        await this._evictIdle();
        if (this.entries.size + this.opening.size >= this.maxSessions) {
          throw new RemoteError(
            "LSP_SESSION_LIMIT",
            "The remote language-server session limit is full; retry after an idle session is released",
            { maxSessions: this.maxSessions },
          );
        }
      }
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (signal) {
        if (signal.aborted) throw new RemoteError("CANCELLED", "Language server query was cancelled");
        signal.addEventListener("abort", onAbort, { once: true });
      }
      this.openingControllers.set(key, controller);
      const opening = this._createEntry(targetId, { ...prepared, timeout }, controller.signal);
      this.opening.set(key, opening);
      try {
        const entry = await opening;
        if (signal?.aborted) throw new RemoteError("CANCELLED", "Language server query was cancelled");
        if (workspaceClosed()) {
          await this._dispose(entry);
          throw new RemoteError("LSP_CLOSED", "The remote workspace was closed while starting the language server");
        }
        return entry;
      } catch (error) {
        if (error?.code === "CANCELLED" && !signal?.aborted && !workspaceClosed() && !this.closing) continue;
        throw error;
      } finally {
        signal?.removeEventListener?.("abort", onAbort);
        if (this.opening.get(key) === opening) this.opening.delete(key);
        if (this.openingControllers.get(key) === controller) this.openingControllers.delete(key);
      }
    }
    throw new RemoteError("LSP_SERVER_UNAVAILABLE", "Language server session could not be opened");
  }

  _syncDocument(entry, prepared) {
    const existing = entry.documents.get(prepared.uri);
    if (!existing) {
      entry.session.didOpen(
        prepared.uri,
        entry.selected.languageId,
        prepared.read.content,
        1,
      );
      entry.documents.set(prepared.uri, { version: 1, revision: prepared.read.revision });
      return;
    }
    if (existing.revision === prepared.read.revision) return;
    const version = existing.version + 1;
    entry.session.didChange(prepared.uri, version, prepared.read.content);
    existing.version = version;
    existing.revision = prepared.read.revision;
  }

  _scheduleIdle(entry) {
    if (entry.disposed) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(() => {
      if (!entry.disposed && entry.pending === 0) void this._dispose(entry);
    }, this.idleTimeoutMs);
    entry.idleTimer.unref?.();
  }

  _enqueue(entry, operation) {
    entry.pending += 1;
    const run = entry.queue.then(async () => {
      if (entry.disposed) {
        throw new RemoteError("LSP_SESSION_CLOSED", "Language server session was closed");
      }
      entry.active += 1;
      entry.lastUsedAt = Date.now();
      try {
        return await operation();
      } finally {
        entry.active -= 1;
      }
    });
    entry.queue = run.catch(() => {});
    return run.finally(() => {
      entry.pending -= 1;
      entry.lastUsedAt = Date.now();
      this._scheduleIdle(entry);
    });
  }

  async _query(targetId, remotePath, options, operation) {
    const prepared = await this._prepareQuery(targetId, remotePath, options);
    const entry = await this._ensureEntry(targetId, prepared);
    try {
      return await this._enqueue(entry, async () => {
        if (prepared.signal?.aborted) {
          throw new RemoteError("CANCELLED", "Language server query was cancelled");
        }
        try {
          this._syncDocument(entry, prepared);
          return await operation(entry.session, prepared, entry);
        } catch (error) {
          if (
            entry.session.closed ||
            ["LSP_SESSION_CLOSED", "LSP_PROTOCOL_ERROR", "LSP_TIMEOUT"].includes(error?.code)
          ) {
            await this._dispose(entry);
          }
          throw error;
        }
      });
    } catch (error) {
      if (error?.code === "LSP_SESSION_CLOSED") {
        await this._dispose(entry);
      }
      throw error;
    }
  }

  _baseResult(entry, prepared) {
    return {
      connectionId: entry.connectionId,
      workspaceId: entry.workspaceId,
      path: prepared.read.path,
      server: entry.selected.name,
      revision: prepared.read.revision,
    };
  }

  _locations(entry, raw) {
    const locations = [];
    let omittedOutsideWorkspace = 0;
    let omittedByLimit = 0;
    for (const item of normalizedLocations(raw)) {
      const absolute = remotePathFromUri(item.uri);
      if (!absolute || !isWithinRemoteRoot(entry.rootPath, absolute)) {
        omittedOutsideWorkspace += 1;
        continue;
      }
      if (locations.length >= MAX_LSP_LOCATIONS) {
        omittedByLimit += 1;
        continue;
      }
      const relative = posix.relative(entry.rootPath, absolute) || ".";
      locations.push({
        path: relative,
        range: item.range,
        ...(item.targetRange ? { targetRange: item.targetRange } : {}),
        ...(item.originSelectionRange ? { originSelectionRange: item.originSelectionRange } : {}),
      });
    }
    return {
      locations,
      count: locations.length,
      omittedOutsideWorkspace,
      omittedByLimit,
      truncated: omittedByLimit > 0,
    };
  }

  async symbols(targetId, remotePath, options = {}) {
    return this._query(targetId, remotePath, options, async (session, prepared, entry) => {
      const raw = await session.documentSymbols(prepared.uri, {
        signal: prepared.signal,
        timeoutMs: prepared.timeout,
      });
      const symbols = [];
      if (Array.isArray(raw)) flattenSymbols(raw, symbols);
      return {
        ...this._baseResult(entry, prepared),
        symbols,
        count: symbols.length,
        truncated: symbols.length >= MAX_SYMBOLS,
      };
    });
  }

  async diagnostics(targetId, remotePath, { waitMs = 1500, ...options } = {}) {
    return this._query(targetId, remotePath, options, async (session, prepared, entry) => {
      const result = await session.waitForDiagnostics(prepared.uri, waitMs, {
        signal: prepared.signal,
      });
      return {
        ...this._baseResult(entry, prepared),
        diagnostics: result.diagnostics,
        count: result.diagnostics.length,
        truncated: result.diagnostics.length >= MAX_DIAGNOSTICS,
        received: result.received,
        timedOut: result.timedOut === true,
        cancelled: result.cancelled === true,
      };
    });
  }

  async definition(targetId, remotePath, { line, character, ...options } = {}) {
    const requested = { line, character };
    const position = normalizePosition(line, character, "definition");
    return this._query(targetId, remotePath, options, async (session, prepared, entry) => {
      const raw = await session.definition(prepared.uri, position, {
        signal: prepared.signal,
        timeoutMs: prepared.timeout,
      });
      return {
        ...this._baseResult(entry, prepared),
        position: requested,
        ...this._locations(entry, raw),
      };
    });
  }

  async references(targetId, remotePath, {
    line,
    character,
    includeDeclaration = true,
    ...options
  } = {}) {
    const requested = { line, character };
    const position = normalizePosition(line, character, "references");
    return this._query(targetId, remotePath, options, async (session, prepared, entry) => {
      const raw = await session.references(prepared.uri, position, {
        includeDeclaration: includeDeclaration === true,
        signal: prepared.signal,
        timeoutMs: prepared.timeout,
      });
      return {
        ...this._baseResult(entry, prepared),
        position: requested,
        includeDeclaration: includeDeclaration === true,
        ...this._locations(entry, raw),
      };
    });
  }

  async hover(targetId, remotePath, { line, character, ...options } = {}) {
    const requested = { line, character };
    const position = normalizePosition(line, character, "hover");
    return this._query(targetId, remotePath, options, async (session, prepared, entry) => {
      const raw = await session.hover(prepared.uri, position, {
        signal: prepared.signal,
        timeoutMs: prepared.timeout,
      });
      const text = hoverText(raw);
      return {
        ...this._baseResult(entry, prepared),
        position: requested,
        hover: text.text,
        format: text.format,
        range: locationRange(raw?.range),
        truncated: text.truncated,
      };
    });
  }

  async closeWorkspace(workspaceId) {
    this.workspaceEpochs.set(workspaceId, (this.workspaceEpochs.get(workspaceId) || 0) + 1);
    const pendingOpenings = [];
    for (const [key, controller] of [...this.openingControllers.entries()]) {
      if (key.split("\u0000")[0] !== workspaceId) continue;
      controller.abort();
      const opening = this.opening.get(key);
      if (opening) pendingOpenings.push(opening.catch(() => {}));
    }
    await Promise.allSettled(pendingOpenings);
    const entries = [...this.entries.values()].filter((entry) => entry.workspaceId === workspaceId);
    await Promise.allSettled(entries.map((entry) => this._dispose(entry)));
  }

  async close() {
    this.closing = true;
    for (const controller of this.openingControllers.values()) controller.abort();
    await Promise.allSettled([...this.opening.values()]);
    await Promise.allSettled([...this.entries.values()].map((entry) => this._dispose(entry)));
    this.opening.clear();
    this.openingControllers.clear();
    this.closing = false;
  }
}
