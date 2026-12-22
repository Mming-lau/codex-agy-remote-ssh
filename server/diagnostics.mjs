import os from "node:os";
import { RemoteError } from "./errors.mjs";

function capabilityView(capabilities = {}) {
  return {
    sftp: capabilities.sftp !== false,
    exec: capabilities.exec !== false,
    pty: capabilities.pty !== false,
    ptyResize: capabilities.ptyResize === true,
    ptyResizeMode: capabilities.ptyResizeMode || null,
    ptyResizeRequiresPosixTarget: capabilities.ptyResizeRequiresPosixTarget === true,
    interactiveAuth: capabilities.interactiveAuth === true,
    sharedTransport: capabilities.sharedTransport === true,
    sharedTransportError: capabilities.sharedTransportError || null,
    sharedTransportReason: capabilities.sharedTransportReason || null,
    sharedChannels: Array.isArray(capabilities.sharedChannels) ? [...capabilities.sharedChannels] : [],
    forwardLocal: capabilities.forwardLocal === true,
    forwardReverse: capabilities.forwardReverse === true,
    ptyTransport: capabilities.ptyTransport || null,
    backend: capabilities.backend || null,
  };
}

export class DiagnosticService {
  constructor({
    manager,
    credentialStore = null,
    audit = null,
    transfers = null,
    searchJobs = null,
    execJobs = null,
    mirrors = null,
    forwards = null,
    memory = null,
    skills = null,
  }) {
    this.manager = manager;
    this.credentialStore = credentialStore;
    this.audit = audit;
    this.transfers = transfers;
    this.searchJobs = searchJobs;
    this.execJobs = execJobs;
    this.mirrors = mirrors;
    this.forwards = forwards;
    this.memory = memory;
    this.skills = skills;
  }

  async health(targetId = null) {
    const workspaceResult = await this.manager.listWorkspaces();
    const workspaces = workspaceResult.workspaces
      .filter((workspace) =>
        !targetId || workspace.workspaceId === targetId || workspace.connectionId === targetId,
      )
      .map((workspace) => ({
        workspaceId: workspace.workspaceId,
        connectionId: workspace.connectionId,
        name: workspace.name,
        root: workspace.rootReal || workspace.root || null,
        state: workspace.connectionState,
        backend: workspace.backend || null,
        reconnectAttempt: workspace.reconnectAttempt || 0,
        reconnectDelayMs: workspace.reconnectDelayMs || 0,
        nextRetryAt: workspace.nextRetryAt || null,
        capabilities: capabilityView(workspace.capabilities),
        heartbeat: workspace.heartbeat,
        lastError: workspace.lastError
          ? {
              code: workspace.lastError.code,
              message: String(workspace.lastError.message).slice(0, 300),
              phase: workspace.lastError.details?.phase || null,
              stage: workspace.lastError.details?.stage || workspace.lastError.details?.phase || null,
            }
          : null,
      }));
    if (targetId && !workspaces.length) {
      throw new RemoteError("WORKSPACE_NOT_FOUND", "The remote workspace was not found");
    }
    const credentials = this.credentialStore
      ? await this.credentialStore.describe().catch((error) => ({
          available: false,
          provider: "unavailable",
          reason: String(error.message || error).slice(0, 200),
        }))
      : { available: false, provider: "none" };
    const memory = this.memory ? await this.memory.status() : null;
    const audit = this.audit ? await this.audit.stats() : null;
    const states = [...(this.manager.states?.values?.() || [])];
    const terminals = [...this.manager.terminals.values()];
    const sftpSnapshots = [...this.manager.sessions.values()]
      .map((session) => session.api?.snapshot?.())
      .filter(Boolean);
    const sftpRequests = sftpSnapshots.reduce((total, snapshot) => ({
      channels: total.channels + 1,
      closedChannels: total.closedChannels + (snapshot.closed ? 1 : 0),
      activeRequests: total.activeRequests + Number(snapshot.activeRequests || 0),
      pendingRequests: total.pendingRequests + Number(snapshot.pendingRequests || 0),
      maxActiveRequests: total.maxActiveRequests + Number(snapshot.maxActiveRequests || 0),
      maxPendingRequests: total.maxPendingRequests + Number(snapshot.maxPendingRequests || 0),
      timedOutChannels: total.timedOutChannels + (snapshot.timedOut ? 1 : 0),
      timeoutEvents: total.timeoutEvents + Number(snapshot.timeoutEvents || 0),
    }), {
      channels: 0,
      closedChannels: 0,
      activeRequests: 0,
      pendingRequests: 0,
      maxActiveRequests: 0,
      maxPendingRequests: 0,
      timedOutChannels: 0,
      timeoutEvents: 0,
    });
    const terminalStates = {};
    for (const terminal of terminals) {
      const key = terminal.state || "unknown";
      terminalStates[key] = (terminalStates[key] || 0) + 1;
    }
    const searchSnapshot = this.searchJobs?.snapshot?.()
      || { total: this.searchJobs?.jobs?.size || 0 };
    const execJobSnapshot = this.execJobs?.snapshot?.()
      || { total: this.execJobs?.jobs?.size || 0 };
    const transferSnapshot = this.transfers?.snapshot?.()
      || { total: this.transfers?.jobs?.size || 0 };
    return {
      generatedAt: new Date().toISOString(),
      platform: `${os.platform()} ${os.arch()}`,
      node: process.version,
      workspaces,
      connections: {
        activeTransports: this.manager.sessions.size,
        workspaceCount: workspaces.length,
        reconnectChains: this.manager.reconnectTimers?.size
          || states.filter((state) => state.retryTimer || state.reconnectPromise).length,
        retryTimers: states.filter((state) => state.retryTimer).length,
        openAttempts: states.filter((state) => state.openAbort).length,
        reconnectPromises: states.filter((state) => state.reconnectPromise).length,
        connectPromises: states.filter((state) => state.connectPromise).length,
        operationLocks: this.manager.locks?.size || 0,
        workspaceLeases: this.manager.workspaceLeases?.size || 0,
        sftpRequests,
        aggregateSharedTransport: workspaces.some((workspace) => workspace.capabilities.sharedTransport),
        note: "sharedTransport describes the backend session; separate workspace lifetimes may reference one SSH transport.",
      },
      authentication: {
        credentialProvider: {
          available: credentials.available === true,
          provider: credentials.provider || "unknown",
        },
        interactivePrompts: this.manager.authProvider?.listPending?.().length || 0,
        otpPersistence: false,
        secretsIncluded: false,
      },
      services: {
        terminals: {
          total: terminals.length,
          maximum: this.manager.maxTerminals || null,
          openPtyChannels: terminals.filter((terminal) => Boolean(terminal.stream)).length,
          workspaceScoped: terminals.length > 0,
          states: terminalStates,
          bufferedBytes: terminals.reduce((total, terminal) => total + Number(terminal.bufferedBytes || 0), 0),
          maxBytesPerTerminal: this.manager.terminalBufferBytes || null,
        },
        commands: {
          active: Number(this.manager.activeExec || 0),
          maximum: this.manager.maxActiveExec || null,
          backgroundJobs: execJobSnapshot,
        },
        execJobs: execJobSnapshot,
        searchJobs: searchSnapshot.total ?? 0,
        search: searchSnapshot,
        transfers: transferSnapshot.total ?? 0,
        transfer: transferSnapshot,
        refresh: this.manager.refreshScheduler?.snapshot?.() || null,
        forwards: this.forwards?.records.size || 0,
        mirrorWatchers: this.mirrors?.watchers.size || 0,
        memoryRecords: memory?.records ?? 0,
      },
      audit,
      contentFiltering: "Audit and diagnostics omit credentials, tool arguments containing secrets, and file contents.",
    };
  }
}

export const DIAGNOSTICS_FOR_TEST = { capabilityView };
