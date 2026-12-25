import http from "node:http";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { RemoteError } from "./errors.mjs";
import { normalizePolicyMode } from "./remote-policy.mjs";

const MAX_BODY_BYTES = 24 * 1024;
const REQUEST_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_TIMEOUT_MS = 15 * 60 * 1000;
const MAX_PENDING_REQUESTS = 32;
const MAX_ASKPASS_HELPERS = 1024;
const MAX_RETAINED_ASKPASS = 2048;
const MAX_POLICY_APPROVALS = 32;
const POLICY_APPROVAL_TTL_MS = 60 * 1000;

function boundedInteger(value, fallback, minimum, maximum) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, Math.floor(number)));
}

function digest(value) {
  return createHash("sha256").update(String(value)).digest();
}

function tokenMatches(actual, expected) {
  if (typeof actual !== "string" || !actual) return false;
  const left = digest(actual);
  const right = digest(expected);
  return timingSafeEqual(left, right);
}

function cleanLabel(value) {
  return String(value || "")
    .replace(/[\0\r\n\u0000-\u001f\u007f]+/gu, " ")
    .trim()
    .slice(0, 240);
}

function cleanPrompts(prompts) {
  if (!Array.isArray(prompts) || !prompts.length || prompts.length > 8) {
    return [{ id: "response-0", label: "Password", echo: false }];
  }
  return prompts.map((prompt, index) => ({
    id: `response-${index}`,
    label: cleanLabel(prompt?.label || prompt?.prompt || "Authentication response") || "Authentication response",
    echo: prompt?.echo === true,
  }));
}

function cleanPromptKind(prompt) {
  const text = String(prompt || "").toLowerCase();
  if (/(?:passphrase|私钥|口令)/u.test(text) && !/(?:one[- ]time|verification|动态|验证码)/u.test(text)) {
    return "passphrase";
  }
  if (/otp|one[- ]time|verification|dynamic code|security code|验证码|动态码|一次性|令牌/u.test(text)) {
    return "keyboard-interactive";
  }
  return "password";
}

export class AuthBroker {
  constructor({
    timeoutMs = REQUEST_TIMEOUT_MS,
    maxPending = MAX_PENDING_REQUESTS,
    maxAskpassHelpers = MAX_ASKPASS_HELPERS,
    maxRetainedAskpass = MAX_RETAINED_ASKPASS,
    manageProject = null,
    credentialStore = null,
    audit = null,
  } = {}) {
    this.timeoutMs = boundedInteger(timeoutMs, REQUEST_TIMEOUT_MS, 1000, MAX_TIMEOUT_MS);
    this.maxPending = boundedInteger(maxPending, MAX_PENDING_REQUESTS, 1, MAX_PENDING_REQUESTS);
    this.maxAskpassHelpers = boundedInteger(
      maxAskpassHelpers,
      MAX_ASKPASS_HELPERS,
      1,
      MAX_ASKPASS_HELPERS,
    );
    this.maxRetainedAskpass = boundedInteger(
      maxRetainedAskpass,
      MAX_RETAINED_ASKPASS,
      1,
      MAX_RETAINED_ASKPASS,
    );
    this.manageProject = manageProject;
    this.credentialStore = credentialStore;
    this.audit = audit;
    this.pageToken = randomBytes(32).toString("base64url");
    this.pending = new Map();
    this.askpassHelpers = new Map();
    this.retainedAskpass = new Map();
    this.policyApprovals = new Map();
    this.eventClients = new Set();
    this.eventSequence = 0;
    this.eventBroadcast = Promise.resolve();
    this.server = null;
    this.origin = "";
    this.nextId = 1;
  }

  async start() {
    if (this.server) return this;
    this.server = http.createServer((request, response) => {
      void this._handle(request, response);
    });
    await new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = this.server.address();
    this.origin = `http://127.0.0.1:${address.port}`;
    return this;
  }

  async close() {
    for (const client of [...this.eventClients]) this._closeEventClient(client);
    for (const request of this.pending.values()) {
      request.cancel(new RemoteError("CANCELLED", "Authentication was cancelled"));
    }
    this.pending.clear();
    this.policyApprovals.clear();
    this.clearAllRetained();
    this.askpassHelpers.clear();
    if (!this.server) return;
    const server = this.server;
    this.server = null;
    await new Promise((resolve) => server.close(() => resolve()));
  }

  request({
    connectionId,
    workspaceId,
    hopIndex = 0,
    host,
    port,
    username,
    kind = "password",
    retry = false,
    title,
    prompts,
    signal,
  } = {}) {
    if (signal?.aborted) {
      return Promise.reject(new RemoteError("CANCELLED", "Authentication was cancelled"));
    }
    const id = `auth-${this.nextId++}`;
    const normalizedPrompts = cleanPrompts(prompts);
    const publicRequest = {
      id,
      connectionId: connectionId || null,
      workspaceId: workspaceId || null,
      hopIndex: Number.isInteger(hopIndex) ? hopIndex : 0,
      host: cleanLabel(host),
      port: Number.isInteger(port) ? port : null,
      username: cleanLabel(username),
      kind: ["password", "passphrase", "keyboard-interactive"].includes(kind) ? kind : "password",
      retry: retry === true,
      title: cleanLabel(title) || "SSH authentication",
      prompts: normalizedPrompts,
      createdAt: new Date().toISOString(),
    };
    if (!publicRequest.host || !publicRequest.username) {
      return Promise.reject(new RemoteError("INVALID_AUTH_REQUEST", "SSH authentication request is incomplete"));
    }
    if (this.pending.size >= this.maxPending) {
      return Promise.reject(new RemoteError(
        "RESOURCE_LIMIT",
        "Too many SSH authentication prompts are pending; cancel one before starting another connection",
        { quota: "auth-prompts", maximum: this.maxPending },
      ));
    }
    return new Promise((resolve, reject) => {
      const onAbort = () => cancel(new RemoteError("CANCELLED", "Authentication was cancelled"));
      const timer = setTimeout(
        () => cancel(new RemoteError("AUTH_TIMEOUT", "SSH authentication input timed out")),
        this.timeoutMs,
      );
      timer.unref?.();
      const entry = {
        publicRequest,
        resolve,
        reject,
        timer,
        settled: false,
      };
      const cancel = (error) => {
        if (entry.settled) return;
        entry.settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
        this.pending.delete(id);
        this._queuePendingBroadcast();
        reject(error);
      };
      entry.cancel = cancel;
      signal?.addEventListener?.("abort", onAbort, { once: true });
      this.pending.set(id, entry);
      this._queuePendingBroadcast();
      void this.audit?.record("ssh.auth_prompt", {
        connectionId: publicRequest.connectionId,
        hopIndex: publicRequest.hopIndex,
        kind: publicRequest.kind,
        retry: publicRequest.retry,
      });
    });
  }

  listPending() {
    return [...this.pending.values()]
      .filter((entry) => !entry.settled)
      .map((entry) => entry.publicRequest);
  }

  _closeEventClient(client) {
    if (!this.eventClients.delete(client)) return;
    if (client.keepAlive) clearInterval(client.keepAlive);
    client.keepAlive = null;
    try {
      client.response.end();
    } catch {
      // The browser may already have closed the event stream.
    }
  }

  _writeEvent(client, payload) {
    if (!this.eventClients.has(client) || client.response.writableEnded) {
      this._closeEventClient(client);
      return;
    }
    try {
      client.response.write(`event: pending\nid: ${payload.sequence}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      this._closeEventClient(client);
    }
  }

  _queuePendingBroadcast() {
    if (!this.eventClients.size) return this.eventBroadcast;
    const broadcast = this.eventBroadcast.then(async () => {
      if (!this.eventClients.size) return;
      const credentialStore = this.credentialStore
        ? await this.credentialStore.describe()
        : { available: false, provider: "unavailable", persistent: false };
      const payload = {
        sequence: ++this.eventSequence,
        requests: this.listPending(),
        credentialStore,
      };
      for (const client of [...this.eventClients]) this._writeEvent(client, payload);
    });
    this.eventBroadcast = broadcast.catch(() => {});
    return this.eventBroadcast;
  }

  _prunePolicyApprovals(now = Date.now()) {
    for (const [key, approval] of this.policyApprovals) {
      if (approval.expiresAtMs <= now) this.policyApprovals.delete(key);
    }
  }

  issuePolicyApproval({ workspaceId, policyMode } = {}) {
    const target = typeof workspaceId === "string" ? workspaceId.trim() : "";
    if (!target || target.length > 64) {
      throw new RemoteError(
        "INVALID_POLICY_APPROVAL",
        "Policy approval requires an explicit workspace id",
      );
    }
    const normalizedMode = normalizePolicyMode(policyMode);
    this._prunePolicyApprovals();
    while (this.policyApprovals.size >= MAX_POLICY_APPROVALS) {
      const oldest = this.policyApprovals.keys().next().value;
      if (oldest === undefined) break;
      this.policyApprovals.delete(oldest);
    }
    const token = randomBytes(32).toString("base64url");
    const expiresAtMs = Date.now() + POLICY_APPROVAL_TTL_MS;
    this.policyApprovals.set(digest(token).toString("hex"), {
      workspaceId: target,
      policyMode: normalizedMode,
      expiresAtMs,
    });
    void this.audit?.record("workspace.policy_approved", {
      workspaceId: target,
      policyMode: normalizedMode,
    });
    return {
      approvalToken: token,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  consumePolicyApproval(token, { workspaceId, policyMode } = {}) {
    if (typeof token !== "string" || token.length < 20 || token.length > 256) {
      throw new RemoteError(
        "POLICY_APPROVAL_REQUIRED",
        "Changing session policy requires a fresh one-time approval from the sidebar policy control",
      );
    }
    const key = digest(token).toString("hex");
    const approval = this.policyApprovals.get(key);
    this.policyApprovals.delete(key);
    if (!approval || approval.expiresAtMs <= Date.now()) {
      throw new RemoteError(
        "POLICY_APPROVAL_REQUIRED",
        "The session policy approval is missing, expired, or already used; confirm the change again in the sidebar",
      );
    }
    const requestedMode = normalizePolicyMode(policyMode);
    if (approval.workspaceId !== workspaceId || approval.policyMode !== requestedMode) {
      throw new RemoteError(
        "POLICY_APPROVAL_MISMATCH",
        "The session policy approval does not match this workspace and requested mode",
      );
    }
    return {
      workspaceId: approval.workspaceId,
      policyMode: approval.policyMode,
    };
  }

  createAskpassHelper(context = {}) {
    if (this.askpassHelpers.size >= this.maxAskpassHelpers) {
      throw new RemoteError(
        "RESOURCE_LIMIT",
        "Too many OpenSSH askpass helpers are active; close another connection first",
        { quota: "askpass-helpers", maximum: this.maxAskpassHelpers },
      );
    }
    const token = randomBytes(32).toString("base64url");
    const key = digest(token).toString("hex");
    const entry = {
      token,
      context: {
        connectionId: context.connectionId || null,
        workspaceId: context.workspaceId || null,
        hopIndex: Number.isInteger(context.hopIndex) ? context.hopIndex : 0,
        host: cleanLabel(context.host),
        port: Number.isInteger(context.port) ? context.port : null,
        username: cleanLabel(context.username),
        attemptId: cleanLabel(context.attemptId),
      },
      status: null,
    };
    this.askpassHelpers.set(key, entry);
    return {
      token,
      endpoint: `${this.origin}/askpass/request`,
      status: () => entry.status,
      release: () => {
        this.askpassHelpers.delete(key);
      },
    };
  }

  _retainedKey(context, kind, prompt) {
    return [
      context.connectionId || "",
      Number.isInteger(context.hopIndex) ? context.hopIndex : 0,
      kind,
      String(prompt || "").trim().toLowerCase().slice(0, 240),
    ].join("\u0000");
  }

  _storeRetainedAskpass(context, kind, prompt, value, attemptId) {
    if (!context.connectionId || kind === "keyboard-interactive") return;
    const key = this._retainedKey(context, kind, prompt);
    if (!this.retainedAskpass.has(key) && this.retainedAskpass.size >= this.maxRetainedAskpass) {
      const oldest = this.retainedAskpass.keys().next().value;
      if (oldest !== undefined) this.clearRetainedEntry(oldest);
    }
    this.clearRetainedEntry(key);
    this.retainedAskpass.set(key, {
      value: Buffer.from(value, "utf8"),
      attemptId,
    });
  }

  clearRetainedEntry(key) {
    const entry = this.retainedAskpass.get(key);
    if (!entry) return;
    entry.value.fill(0);
    this.retainedAskpass.delete(key);
  }

  clearAllRetained() {
    for (const key of [...this.retainedAskpass.keys()]) this.clearRetainedEntry(key);
  }

  clear(connectionId, { cancel = true } = {}) {
    let removed = 0;
    for (const [key, entry] of [...this.retainedAskpass]) {
      if (!connectionId || key.startsWith(`${connectionId}\u0000`)) {
        this.clearRetainedEntry(key);
        removed += 1;
      }
    }
    if (connectionId && (removed || cancel)) {
      void this.audit?.record("credential.memory_clear", {
        connectionId,
        retainedEntries: removed,
        pendingPromptsCancelled: cancel === true,
      });
    }
    if (!cancel) return;
    for (const request of [...this.pending.values()]) {
      if (connectionId && request.publicRequest.connectionId !== connectionId) continue;
      request.cancel(new RemoteError("CANCELLED", "Authentication was cancelled"));
    }
  }

  clearStored(connectionId) {
    return this.credentialStore
      ? this.credentialStore.clearConnection(connectionId)
      : Promise.resolve({ removed: 0 });
  }

  async _json(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        throw new RemoteError("AUTH_INPUT_TOO_LARGE", "Authentication input is too large");
      }
      chunks.push(chunk);
    }
    if (!size) return {};
    try {
      const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      return value && typeof value === "object" && !Array.isArray(value) ? value : {};
    } catch {
      throw new RemoteError("INVALID_AUTH_INPUT", "Authentication input is invalid");
    }
  }

  _authorized(request) {
    const value = request.headers.authorization;
    const token = typeof value === "string" && value.startsWith("Bearer ")
      ? value.slice(7)
      : "";
    return tokenMatches(token, this.pageToken);
  }

  _askpassHelper(request) {
    const value = request.headers.authorization;
    const token = typeof value === "string" && value.startsWith("Bearer ")
      ? value.slice(7)
      : "";
    if (!token) return null;
    const entry = this.askpassHelpers.get(digest(token).toString("hex"));
    if (!entry) return null;
    const supplied = digest(token);
    const expected = digest(entry.token);
    return timingSafeEqual(supplied, expected) ? entry : null;
  }

  async _handleAskpass(request, response, entry) {
    const body = await this._json(request);
    const prompt = cleanLabel(body.prompt || "SSH authentication") || "SSH authentication";
    const kind = cleanPromptKind(prompt);
    const context = entry.context;
    if (!context.connectionId || !context.username || !context.host) {
      this._send(response, 400, { error: "INVALID_AUTH_CONTEXT", message: "Authentication context is incomplete" });
      return;
    }
    const key = this._retainedKey(context, kind, prompt);
    const retained = this.retainedAskpass.get(key);
    if (
      retained &&
      kind !== "keyboard-interactive" &&
      retained.attemptId !== context.attemptId
    ) {
      this._send(response, 200, { value: retained.value.toString("utf8") });
      return;
    }
    if (
      this.credentialStore &&
      (kind === "password" || kind === "passphrase")
    ) {
      try {
        const saved = await this.credentialStore.load({
          connectionId: context.connectionId,
          hopIndex: context.hopIndex,
          username: context.username,
          host: context.host,
          port: context.port,
          kind,
        });
        const value = saved?.values?.["response-0"];
        if (typeof value === "string") {
          this._send(response, 200, { value });
          return;
        }
      } catch {
        // A damaged vault entry must not lock the user out of interactive retry.
      }
    }
    try {
      const result = await this.request({
        connectionId: context.connectionId,
        workspaceId: context.workspaceId,
        hopIndex: context.hopIndex,
        host: context.host,
        port: context.port,
        username: context.username,
        kind,
        retry: false,
        title: kind === "passphrase"
          ? "SSH private key passphrase"
          : kind === "keyboard-interactive"
            ? "SSH verification"
            : "SSH password",
        prompts: [{ id: "response-0", label: prompt, echo: false }],
      });
      const value = String(result.values?.["response-0"] ?? "");
      if (result.retain === true && this.askpassHelpers.size) {
        this._storeRetainedAskpass(context, kind, prompt, value, context.attemptId);
      }
      this._send(response, 200, { value });
    } catch (error) {
      entry.status = error?.code === "AUTH_TIMEOUT"
        ? "timeout"
        : error?.code === "CANCELLED"
          ? "cancelled"
          : "failed";
      this._send(response, error?.code === "AUTH_TIMEOUT" ? 408 : 409, {
        error: String(error?.code || "AUTH_FAILED"),
        message: error?.code === "CANCELLED"
          ? "Authentication was cancelled"
          : error?.code === "AUTH_TIMEOUT"
            ? "Authentication input timed out"
            : "Authentication request failed",
      });
    }
  }

  _cors(request, response) {
    const origin = typeof request.headers.origin === "string" && request.headers.origin !== "null"
      ? request.headers.origin
      : "*";
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
    response.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    response.setHeader("Vary", "Origin");
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
  }

  _send(response, status, payload) {
    if (response.writableEnded) return;
    response.statusCode = status;
    response.setHeader("Content-Type", "application/json; charset=utf-8");
    response.end(JSON.stringify(payload));
  }

  async _handle(request, response) {
    this._cors(request, response);
    if (request.method === "OPTIONS") {
      response.statusCode = 204;
      response.end();
      return;
    }
    if (request.method === "POST" && request.url === "/askpass/request") {
      const helper = this._askpassHelper(request);
      if (!helper) {
        this._send(response, 403, { error: "AUTH_CHANNEL_FORBIDDEN" });
        return;
      }
      await this._handleAskpass(request, response, helper);
      return;
    }
    if (!this._authorized(request)) {
      this._send(response, 403, { error: "AUTH_CHANNEL_FORBIDDEN" });
      return;
    }
    try {
      if (request.method === "GET" && request.url === "/pending") {
        const credentialStore = this.credentialStore
          ? await this.credentialStore.describe()
          : { available: false, provider: "unavailable", persistent: false };
        this._send(response, 200, { requests: this.listPending(), credentialStore });
        return;
      }
      if (request.method === "GET" && request.url === "/events") {
        response.statusCode = 200;
        response.setHeader("Content-Type", "text/event-stream; charset=utf-8");
        response.setHeader("Connection", "keep-alive");
        response.setHeader("X-Accel-Buffering", "no");
        response.flushHeaders?.();
        const client = { response, keepAlive: null };
        this.eventClients.add(client);
        response.once("close", () => this._closeEventClient(client));
        client.keepAlive = setInterval(() => {
          if (response.writableEnded) {
            this._closeEventClient(client);
            return;
          }
          response.write(": keep-alive\n\n");
        }, 15_000);
        client.keepAlive.unref?.();
        await this._queuePendingBroadcast();
        return;
      }
      if (request.method === "POST" && request.url === "/respond") {
        const body = await this._json(request);
        const entry = this.pending.get(body.requestId);
        if (!entry || entry.settled) {
          this._send(response, 404, { error: "AUTH_REQUEST_EXPIRED" });
          return;
        }
        const inputs = body.values && typeof body.values === "object" ? body.values : {};
        const values = {};
        for (const prompt of entry.publicRequest.prompts) {
          const raw = inputs[prompt.id];
          if (typeof raw !== "string" || raw.length > 8192) {
            throw new RemoteError("INVALID_AUTH_INPUT", "Authentication input is invalid");
          }
          values[prompt.id] = raw;
        }
        const retain = body.retain === true && entry.publicRequest.kind !== "keyboard-interactive";
        entry.settled = true;
        clearTimeout(entry.timer);
        this.pending.delete(entry.publicRequest.id);
        this._queuePendingBroadcast();
        let persisted = false;
        let persistError = null;
        if (
          body.persist === true &&
          (entry.publicRequest.kind === "password" || entry.publicRequest.kind === "passphrase")
        ) {
          if (!this.credentialStore) {
            persistError = "CREDENTIAL_PROVIDER_UNAVAILABLE";
          } else {
            try {
              await this.credentialStore.save({
                connectionId: entry.publicRequest.connectionId,
                hopIndex: entry.publicRequest.hopIndex,
                username: entry.publicRequest.username,
                host: entry.publicRequest.host,
                port: entry.publicRequest.port,
                kind: entry.publicRequest.kind,
              }, { values });
              persisted = true;
            } catch (error) {
              persistError = String(error?.code || "CREDENTIAL_STORE_WRITE_FAILED");
            }
          }
        }
        entry.resolve({ values, retain });
        void this.audit?.record("ssh.auth_input", {
          connectionId: entry.publicRequest.connectionId,
          hopIndex: entry.publicRequest.hopIndex,
          kind: entry.publicRequest.kind,
          result: "submitted",
          retainedInMemory: retain,
          persisted,
          persistError: persistError ? true : false,
        });
        this._send(response, 200, { accepted: true, persisted, persistError });
        return;
      }
      if (request.method === "POST" && request.url === "/project" && this.manageProject) {
        const result = await this.manageProject(await this._json(request));
        this._send(response, 200, result);
        return;
      }
      if (request.method === "POST" && request.url === "/policy/approve") {
        const body = await this._json(request);
        const approval = this.issuePolicyApproval({
          workspaceId: body.workspaceId,
          policyMode: body.policyMode,
        });
        this._send(response, 200, approval);
        return;
      }
      if (request.method === "POST" && request.url === "/cancel") {
        const body = await this._json(request);
        const entry = this.pending.get(body.requestId);
        if (entry) {
          entry.cancel(new RemoteError("CANCELLED", "Authentication was cancelled by the user"));
          void this.audit?.record("ssh.auth_input", {
            connectionId: entry.publicRequest.connectionId,
            hopIndex: entry.publicRequest.hopIndex,
            kind: entry.publicRequest.kind,
            result: "cancelled",
          });
        }
        this._send(response, 200, { cancelled: Boolean(entry) });
        return;
      }
      this._send(response, 404, { error: "NOT_FOUND" });
    } catch (error) {
      const status = error?.code === "AUTH_INPUT_TOO_LARGE" ? 413 : 400;
      this._send(response, status, {
        error: String(error?.code || "INVALID_AUTH_INPUT"),
        message: String(error?.message || "Invalid authentication input").slice(0, 160),
      });
    }
  }
}

export async function createAuthBroker(options = {}) {
  const broker = new AuthBroker(options);
  await broker.start();
  return broker;
}
