import net from "node:net";
import { randomUUID } from "node:crypto";
import { RemoteError } from "./errors.mjs";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const MAX_FORWARDS = 64;

function validHost(value, label, { bind = false } = {}) {
  if (typeof value !== "string" || !value.trim() || value.length > 253) {
    throw new RemoteError("INVALID_ARGUMENT", `${label} must be a non-empty host name or address`);
  }
  const host = value.trim();
  if (!/^[A-Za-z0-9._:%[\]-]+$/u.test(host) || host.startsWith("-")) {
    throw new RemoteError("INVALID_ARGUMENT", `${label} contains unsupported characters`);
  }
  if (!bind && /^(?:0\.0\.0\.0|::)$/u.test(host)) {
    throw new RemoteError("INVALID_ARGUMENT", `${label} must identify a concrete destination host`);
  }
  return host;
}

function validPort(value, label) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new RemoteError("INVALID_ARGUMENT", `${label} must be an integer from 1 to 65535`);
  }
  return port;
}

function mapListenError(error, bindHost, bindPort, remote = false) {
  if (error instanceof RemoteError) return error;
  const code = String(error?.code || "");
  if (code === "EADDRINUSE" || /address already in use|already bound|port.*in use/iu.test(String(error?.message || error))) {
    return new RemoteError(
      remote ? "REMOTE_FORWARD_PORT_IN_USE" : "LOCAL_FORWARD_PORT_IN_USE",
      `${remote ? "Remote" : "Local"} forward port is already in use`,
      { bindHost, bindPort, cause: String(error?.message || error).slice(0, 300) },
    );
  }
  if (code === "EACCES" || /permission denied|administratively prohibited|forwarding.*denied/iu.test(String(error?.message || error))) {
    return new RemoteError(
      remote ? "REMOTE_FORWARD_DENIED" : "LOCAL_FORWARD_PERMISSION_DENIED",
      `${remote ? "Remote" : "Local"} permission denied while creating the forward`,
      { bindHost, bindPort, cause: String(error?.message || error).slice(0, 300) },
    );
  }
  return new RemoteError(
    remote ? "REMOTE_FORWARD_FAILED" : "LOCAL_FORWARD_FAILED",
    `${remote ? "Remote" : "Local"} port forward could not be created`,
    { bindHost, bindPort, cause: String(error?.message || error).slice(0, 300) },
  );
}

function trackSocket(record, socket) {
  if (!socket) return socket;
  record.sockets.add(socket);
  socket.once?.("close", () => record.sockets.delete(socket));
  return socket;
}

function destroySocket(record, socket) {
  record.sockets.delete(socket);
  try {
    socket?.destroy?.();
  } catch {
    // The socket may already have been destroyed by the remote endpoint.
  }
}

function bridge(record, left, right) {
  trackSocket(record, left);
  trackSocket(record, right);
  const destroyBoth = () => {
    destroySocket(record, left);
    destroySocket(record, right);
  };
  left.on("error", destroyBoth);
  right.on("error", destroyBoth);
  left.pipe(right);
  right.pipe(left);
  left.once("close", () => destroySocket(record, right));
  right.once("close", () => destroySocket(record, left));
}

function destroyTrackedSockets(record) {
  for (const socket of [...record.sockets]) destroySocket(record, socket);
}

async function closeListener(server) {
  if (!server) return;
  try {
    server.closeAllConnections?.();
  } catch {
    // Best effort for runtimes that do not expose this helper.
  }
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    try {
      server.close(done);
    } catch {
      done();
      return;
    }
    const timer = setTimeout(() => {
      try {
        server.closeAllConnections?.();
      } catch {
        // The listener is already closed.
      }
      done();
    }, 750);
    timer.unref?.();
  });
}

function view(record, workspaceId) {
  return {
    forwardId: record.id,
    workspaceId,
    connectionId: record.connectionId,
    direction: record.direction,
    bindHost: record.bindHost,
    bindPort: record.actualPort || record.bindPort,
    requestedBindPort: record.bindPort,
    targetHost: record.targetHost,
    targetPort: record.targetPort,
    local: record.direction === "local",
    reverse: record.direction === "reverse",
    publicListener: !LOOPBACK_HOSTS.has(record.bindHost),
    confirmed: record.confirmed,
    autoRestart: record.autoRestart,
    state: record.state,
    backend: record.backend,
    createdAt: record.createdAt,
    lastError: record.lastError,
  };
}

export class ForwardService {
  constructor({ manager, audit = null }) {
    this.manager = manager;
    this.audit = audit;
    this.records = new Map();
    this.unsubscribe = manager.onLifecycle?.((event) => this._lifecycle(event)) || (() => {});
    this.restartChains = new Map();
  }

  async start(targetId, {
    direction = "local",
    bindHost,
    bindPort,
    targetHost,
    targetPort,
    confirm = false,
    autoRestart = true,
  } = {}) {
    if (!["local", "reverse"].includes(direction)) {
      throw new RemoteError("INVALID_ARGUMENT", "Forward direction must be local or reverse");
    }
    if (this.records.size >= MAX_FORWARDS) {
      throw new RemoteError("TOO_MANY_FORWARDS", "Maximum number of active forwards reached");
    }
    const binding = await this.manager._binding(targetId);
    const bind = validHost(bindHost || "127.0.0.1", "bindHost", { bind: true });
    const port = validPort(bindPort, "bindPort");
    const destination = validHost(targetHost, "targetHost");
    const destinationPort = validPort(targetPort, "targetPort");
    const publicListener = !LOOPBACK_HOSTS.has(bind);
    if ((direction === "reverse" || publicListener) && confirm !== true) {
      throw new RemoteError(
        "FORWARD_CONFIRMATION_REQUIRED",
        direction === "reverse"
          ? "Creating a reverse listener requires explicit confirm=true"
          : "Binding a forward to a non-loopback address requires explicit confirm=true",
        { direction, bindHost: bind, publicListener },
      );
    }
    const session = await this.manager.ensureSession(targetId);
    if (!session.capabilities?.forwardLocal && !session.capabilities?.forwardReverse) {
      throw new RemoteError(
        "FORWARD_CAPABILITY_UNSUPPORTED",
        "The selected SSH backend does not report port-forward capability",
        { backend: session.backend, capabilities: session.capabilities },
      );
    }
    const capability = direction === "local" ? "forwardLocal" : "forwardReverse";
    if (session.capabilities?.[capability] === false) {
      throw new RemoteError(
        "FORWARD_CAPABILITY_UNSUPPORTED",
        `The ${session.backend} SSH backend does not support ${direction} forwarding`,
        { backend: session.backend, capability },
      );
    }
    const id = `forward-${randomUUID()}`;
    const record = {
      id,
      connectionId: binding.connectionId,
      workspaceId: binding.workspaceId,
      direction,
      bindHost: bind,
      bindPort: port,
      actualPort: null,
      targetHost: destination,
      targetPort: destinationPort,
      confirm: confirm === true,
      confirmed: confirm === true,
      publicListener,
      autoRestart: autoRestart !== false,
      state: "starting",
      backend: session.backend || "ssh2",
      createdAt: new Date().toISOString(),
      lastError: null,
      server: null,
      tunnel: null,
      tcpListener: null,
      stopped: false,
      restarting: null,
      lifecycleEpoch: 0,
      sockets: new Set(),
    };
    this.records.set(id, record);
    try {
      const opened = await this._open(record, session);
      if (!opened) {
        throw new RemoteError(
          "FORWARD_STOPPED",
          "The forward was stopped while its listener was starting",
        );
      }
      await this.audit?.record("forward.start", {
        forwardId: id,
        connectionId: binding.connectionId,
        workspaceId: binding.workspaceId,
        direction,
        bindHost: bind,
        bindPort: record.actualPort || port,
        publicListener,
        confirmed: confirm === true,
        backend: record.backend,
      });
      return view(record, binding.workspaceId);
    } catch (error) {
      record.state = "failed";
      record.lastError = { code: error.code || "FORWARD_FAILED", message: error.message };
      await this._closeResources(record, { state: "failed" }).catch(() => {});
      this.records.delete(id);
      throw error;
    }
  }

  async _open(record, session) {
    if (record.closePromise) await record.closePromise.catch(() => {});
    if (record.stopped || !this.records.has(record.id)) return false;
    const epoch = record.lifecycleEpoch;
    const isCurrent = () => (
      !record.stopped &&
      this.records.has(record.id) &&
      record.lifecycleEpoch === epoch
    );
    const client = session.client;
    if (typeof client.openForward === "function") {
      const tunnel = await client.openForward({
        direction: record.direction,
        bindHost: record.bindHost,
        bindPort: record.bindPort,
        targetHost: record.targetHost,
        targetPort: record.targetPort,
      });
      if (!isCurrent()) {
        try {
          tunnel.close?.();
        } catch {
          // The helper may already be gone.
        }
        return false;
      }
      record.tunnel = tunnel;
      record.actualPort = record.bindPort;
      record.state = "active";
      record.lastError = null;
      tunnel.child?.once?.("close", (code) => {
        if (record.tunnel !== tunnel || record.state !== "active") return;
        record.tunnel = null;
        record.state = record.autoRestart ? "reconnecting" : "stopped";
        record.lastError = {
          code: "FORWARD_TUNNEL_CLOSED",
          message: `Forward tunnel process closed (${code ?? "unknown"})`,
        };
        if (record.autoRestart) void this._restartLater(record);
      });
      return true;
    }
    if (record.direction === "local") {
      if (typeof client.forwardOut !== "function") {
        throw new RemoteError("FORWARD_CAPABILITY_UNSUPPORTED", "This SSH client cannot open local forwarding channels");
      }
      const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        if (!isCurrent() || record.server !== server) {
          socket.destroy();
          return;
        }
        trackSocket(record, socket);
        socket.pause();
        client.forwardOut(
          record.bindHost,
          record.bindPort,
          record.targetHost,
          record.targetPort,
          (error, stream) => {
            if (!isCurrent() || record.server !== server) {
              destroySocket(record, socket);
              try {
                stream?.destroy?.();
              } catch {
                // The channel may already be closed.
              }
              return;
            }
            if (error || !stream) {
              record.lastError = {
                code: "FORWARD_CHANNEL_FAILED",
                message: String(error?.message || error || "Forward channel was rejected"),
              };
              destroySocket(record, socket);
              return;
            }
            bridge(record, socket, stream);
            socket.resume();
          },
        );
      });
      record.server = server;
      try {
        await new Promise((resolve, reject) => {
          server.once("error", reject);
          server.listen({ host: record.bindHost, port: record.bindPort, exclusive: true }, resolve);
        });
      } catch (error) {
        if (record.server === server) record.server = null;
        await closeListener(server);
        if (!isCurrent()) return false;
        throw mapListenError(error, record.bindHost, record.bindPort, false);
      }
      if (!isCurrent() || record.server !== server) {
        await closeListener(server);
        if (record.server === server) record.server = null;
        return false;
      }
      record.actualPort = server.address().port;
      record.state = "active";
      return true;
    }
    if (typeof client.forwardIn !== "function") {
      throw new RemoteError(
        "FORWARD_CAPABILITY_UNSUPPORTED",
        "This SSH client cannot request reverse forwarding listeners",
      );
    }
    const actualPort = await new Promise((resolve, reject) => {
      client.forwardIn(record.bindHost, record.bindPort, (error, port) => {
        if (error) reject(mapListenError(error, record.bindHost, record.bindPort, true));
        else resolve(Number(port));
      });
    });
    if (!isCurrent()) {
      await new Promise((resolve) => {
        client.unforwardIn?.(record.bindHost, actualPort, () => resolve());
        setTimeout(resolve, 500).unref?.();
      });
      return false;
    }
    const listener = (info, accept, reject) => {
      if (record.tcpListener !== listener) return;
      if (Number(info.destPort) !== actualPort) return;
      const stream = accept();
      if (!isCurrent()) {
        stream.destroy?.();
        return;
      }
      const socket = trackSocket(record, net.connect({ host: record.targetHost, port: record.targetPort }));
      socket.once("error", (error) => {
        record.lastError = {
          code: "FORWARD_LOCAL_TARGET_FAILED",
          message: String(error?.message || error).slice(0, 300),
        };
        stream.destroy?.();
      });
      bridge(record, stream, socket);
    };
    client.on("tcp connection", listener);
    record.tcpListener = listener;
    record.actualPort = actualPort;
    record.state = "active";
    record.lastError = null;
    return true;
  }

  async _closeResources(record, { state = null } = {}) {
    if (state) record.state = state;
    record.lifecycleEpoch += 1;
    const previous = record.closePromise || Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      destroyTrackedSockets(record);
      if (record.server) {
        const server = record.server;
        record.server = null;
        await closeListener(server);
      }
      if (record.tunnel) {
        const tunnel = record.tunnel;
        record.tunnel = null;
        tunnel.close?.();
      }
      if (record.tcpListener) {
        const session = this.manager.sessions.get(record.connectionId);
        session?.client?.removeListener?.("tcp connection", record.tcpListener);
        const client = session?.client;
        const listener = record.tcpListener;
        record.tcpListener = null;
        if (typeof client?.unforwardIn === "function" && record.actualPort) {
          await new Promise((resolve) => {
            client.unforwardIn(record.bindHost, record.actualPort, () => resolve());
            setTimeout(resolve, 500).unref?.();
          });
        } else if (listener) {
          client?.removeListener?.("tcp connection", listener);
        }
      }
    });
    record.closePromise = run;
    try {
      await run;
    } finally {
      if (record.closePromise === run) record.closePromise = null;
    }
  }

  async stop(forwardId, targetId = null) {
    const record = this.records.get(forwardId);
    if (!record) {
      return { forwardId, removed: false, alreadyStopped: true };
    }
    if (targetId && record.workspaceId !== targetId && record.connectionId !== targetId) {
      throw new RemoteError("FORWARD_WORKSPACE_MISMATCH", "The forward belongs to another workspace", {
        forwardId,
        workspaceId: targetId,
        actualWorkspaceId: record.workspaceId,
      });
    }
    record.stopped = true;
    record.autoRestart = false;
    await this._closeResources(record, { state: "stopped" });
    this.records.delete(forwardId);
    await this.audit?.record("forward.stop", {
      forwardId,
      connectionId: record.connectionId,
      workspaceId: record.workspaceId,
      direction: record.direction,
      bindHost: record.bindHost,
      bindPort: record.actualPort || record.bindPort,
      backend: record.backend,
    });
    return { ...view(record, record.workspaceId), removed: true };
  }

  async restart(forwardId, targetId = null) {
    const record = this._record(forwardId, targetId);
    if (record.restarting) return record.restarting;
    record.restarting = (async () => {
      await this._closeResources(record, { state: "restarting" });
      if (record.stopped || !this.records.has(record.id)) {
        throw new RemoteError("FORWARD_STOPPED", "The forward was stopped before restart completed");
      }
      const session = await this.manager.ensureSession(record.workspaceId);
      if (record.stopped || !this.records.has(record.id)) {
        throw new RemoteError("FORWARD_STOPPED", "The forward was stopped before restart completed");
      }
      record.backend = session.backend || "ssh2";
      const opened = await this._open(record, session);
      if (!opened || record.stopped || !this.records.has(record.id)) {
        throw new RemoteError("FORWARD_STOPPED", "The forward was stopped before restart completed");
      }
      record.restarting = null;
      await this.audit?.record("forward.restart", {
        forwardId,
        connectionId: record.connectionId,
        workspaceId: record.workspaceId,
        direction: record.direction,
        bindHost: record.bindHost,
        bindPort: record.actualPort || record.bindPort,
        backend: record.backend,
        result: "success",
      });
      return view(record, record.workspaceId);
    })();
    try {
      return await record.restarting;
    } catch (error) {
      record.state = "failed";
      record.lastError = { code: error.code || "FORWARD_FAILED", message: error.message };
      record.restarting = null;
      await this.audit?.record("forward.restart", {
        forwardId,
        connectionId: record.connectionId,
        workspaceId: record.workspaceId,
        backend: record.backend,
        result: "failed",
        errorCode: error.code || "FORWARD_FAILED",
      });
      throw error;
    }
  }

  list(targetId = null) {
    return [...this.records.values()]
      .filter((record) => !targetId || record.workspaceId === targetId || record.connectionId === targetId)
      .map((record) => view(record, record.workspaceId));
  }

  preview(forwardId, targetId = null, urlPath = "/") {
    const record = this._record(forwardId, targetId);
    if (record.direction !== "local" || record.publicListener || !LOOPBACK_HOSTS.has(record.bindHost)) {
      throw new RemoteError(
        "FORWARD_PREVIEW_REQUIRES_LOOPBACK",
        "Service preview is limited to an active local forward bound to a loopback address",
      );
    }
    if (record.state !== "active") {
      throw new RemoteError("FORWARD_NOT_ACTIVE", "The local forward must be active before creating a preview address", {
        state: record.state,
      });
    }
    if (typeof urlPath !== "string" || urlPath.length > 4096 || urlPath.includes("\0") ||
        urlPath.includes("\\") || !urlPath.startsWith("/") || urlPath.startsWith("//")) {
      throw new RemoteError("INVALID_ARGUMENT", "Preview path must be a workspace-relative absolute URL path");
    }
    const host = record.bindHost.includes(":") ? `[${record.bindHost}]` : record.bindHost;
    const url = new URL(`http://${host}:${record.actualPort}`);
    url.pathname = urlPath;
    record.lastPreviewUrl = url.href;
    if (this.audit) {
      void this.audit.record("forward.preview", {
        forwardId: record.id,
        connectionId: record.connectionId,
        workspaceId: record.workspaceId,
        loopbackOnly: true,
        remoteContentTrusted: false,
      }).catch(() => {});
    }
    return {
      forwardId: record.id,
      workspaceId: record.workspaceId,
      connectionId: record.connectionId,
      url: url.href,
      loopbackOnly: true,
      remoteContentTrusted: false,
      browserOpened: false,
      permissionsGranted: false,
      note: "Treat the remote service as untrusted web content; the plugin did not open a browser or grant browser permissions.",
    };
  }

  _record(forwardId, targetId) {
    const record = this.records.get(forwardId);
    if (!record) throw new RemoteError("FORWARD_NOT_FOUND", "Port forward was not found");
    if (targetId && record.workspaceId !== targetId && record.connectionId !== targetId) {
      throw new RemoteError("FORWARD_WORKSPACE_MISMATCH", "The forward belongs to another workspace", {
        forwardId,
        workspaceId: targetId,
        actualWorkspaceId: record.workspaceId,
      });
    }
    return record;
  }

  async _restartLater(record) {
    const key = `${record.connectionId}:${record.id}`;
    if (this.restartChains.has(key)) return;
    const chain = (async () => {
      let delay = 400;
      for (let attempt = 0; attempt < 5 && !record.stopped; attempt += 1) {
        const state = this.manager._state(record.connectionId);
        if (state.state === "connected" && this.manager.sessions.has(record.connectionId)) break;
        await new Promise((resolve) => setTimeout(resolve, delay));
        delay = Math.min(5000, delay * 2);
      }
      if (record.stopped) return;
      try {
        const session = this.manager.sessions.get(record.connectionId);
        if (!session) return;
        await this._closeResources(record);
        if (record.stopped || !this.records.has(record.id)) return;
        await this._open(record, session);
      } catch (error) {
        record.state = "failed";
        record.lastError = { code: error.code || "FORWARD_FAILED", message: error.message };
      }
    })();
    this.restartChains.set(key, chain);
    try {
      await chain;
    } finally {
      this.restartChains.delete(key);
    }
  }

  _lifecycle(event) {
    if (event.type === "shutdown") {
      for (const record of this.records.values()) {
        record.stopped = true;
        void this._closeResources(record, { state: "stopped" });
      }
      this.records.clear();
      return;
    }
    if (event.type === "disconnected") {
      for (const record of this.records.values()) {
        if (record.connectionId !== event.connectionId) continue;
        const state = event.manual ? "waiting" : "reconnecting";
        void this._closeResources(record, { state });
      }
      return;
    }
    if (event.type === "connected") {
      const records = [...this.records.values()].filter(
        (record) => record.connectionId === event.connectionId && !record.stopped && record.autoRestart,
      );
      for (const record of records) {
        if (record.restarting || record.state === "active") continue;
        record.restarting = (async () => {
          await this._closeResources(record, { state: "reconnecting" });
          try {
            if (record.stopped || !this.records.has(record.id)) return;
            await this._open(record, event.session);
          } catch (error) {
            record.state = "failed";
            record.lastError = { code: error.code || "FORWARD_FAILED", message: error.message };
          } finally {
            record.restarting = null;
          }
        })();
      }
    }
  }

  async closeWorkspace(workspaceId) {
    const records = [...this.records.values()].filter((record) => record.workspaceId === workspaceId);
    for (const record of records) {
      record.stopped = true;
      await this._closeResources(record, { state: "stopped" });
      this.records.delete(record.id);
    }
    return { closed: records.length };
  }

  close() {
    this.unsubscribe?.();
    for (const record of this.records.values()) {
      record.stopped = true;
      void this._closeResources(record, { state: "stopped" });
    }
    this.records.clear();
  }
}

export const FORWARD_FOR_TEST = {
  LOOPBACK_HOSTS,
  mapListenError,
  validHost,
};
