import {
  UI_MIME_TYPE,
  UI_URI,
  loadWorkbenchUi,
  uiResourceContents,
} from "./ui-resource.mjs";
import { asRemoteError } from "./errors.mjs";

const SUPPORTED_VERSIONS = [
  "2026-01-26",
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
];

function rpcError(id, code, message, data) {
  const error = { code, message };
  if (data !== undefined) error.data = data;
  return { jsonrpc: "2.0", id: id ?? null, error };
}

export class McpServer {
  constructor({ backend, uiLoader, version = "1.0.0", authBroker = null }) {
    this.backend = backend;
    this.authBroker = authBroker;
    this.uiLoader = uiLoader || (() => loadWorkbenchUi(authBroker));
    this.version = version;
    this.instructions =
    this.instructions =
      "Remote SSH Workbench exposes 121 tools for shared SSH/SFTP connections, multiple remote workspaces, bounded commands and waits, detached POSIX jobs, real SSH PTYs, search jobs, verified chunk transfers and in-workspace atomic copies, automatic change checks, read-only Git including commit show/blame/compare, explicit local mirrors, local/reverse forwarding, opt-in shared memory, remote Skills, plugin remote path completion, manual verified snapshots, session policies, environment/preflight/process/directory-usage inspection, terminal/transfer metadata listing, and pooled on-demand LSP definition/references/hover queries. Always bind target-scoped calls with workspaceId (preferred) or connectionId; never route a missing target to the most recently used workspace. Check each result's actual workspaceId, connectionId, and cwd, and treat the workspace published through ui/update-model-context as the current session workspace. Use remote_close_workspace only after user confirmation when edits or terminals may exist; it releases only that view and its LSP resources. Use remote_edit for literal UTF-8 replacements with expectedRevision, remote_edit_batch for 1-64 ordered literal replacements applied atomically once, and remote_append to append exact text without normalizing BOM or line endings. remote_copy_path copies inside the bound workspace via temporary file and atomic rename; overwrites require confirm=true, overwrite=true, and expectedTargetRevision; directories require recursive=true and reject symlinks unless skipSymlinks=true. Use remote_exec mode 'shell' for shell syntax or 'argv' with args for an executable; commands run in cwd inside the bound workspace and never belong in SFTP paths. Results include real exitCode, stdout/stderr tails, durationMs, timeout/cancel/connection-loss and truncation flags, and failureReason; disconnected commands are not replayed. Use remote_exec_start/status/log/cancel/list for long-running background commands and remote_exec_wait to wait without cancelling the task. Background jobs keep a bounded in-memory ordered stdout/stderr ring log and report missed offsets; they are removed when their workspace closes or the plugin exits and are never retried after disconnect. Use remote_job_* only on POSIX hosts with python3 for explicitly detached supervised jobs that survive SSH and plugin exit; remote_job_wait polls a bounded, cancellable wait without restarting or cancelling the job. Terminals reject input while disconnected; reconnect creates a fresh PTY without replaying input. remote_terminal_list returns metadata only, never output buffers. For large files use remote_transfer_* chunks; remote_transfer_list lists job metadata without contents, and transfers are not resumed across reconnect. Use remote_search_* for cancellable background search and report partial/truncated results; POSIX search may use a bounded ripgrep fast path only when it preserves path, ignore, and match semantics. Snapshots are manual content-addressed remote checkpoints; restore requires confirmation and the current tree revision, otherwise returns SNAPSHOT_CONFLICT. Use session policy tools and honor read-only mode, which is a plugin operation guard rather than an OS sandbox. Host resource sampling is POSIX-only. remote_environment_info queries a fixed allow-list without dumping environment variables; remote_connection_preflight reports structured backend/platform/proxy/host-key phases; remote_process_list omits command lines by default and only returns truncated, redacted common-secret patterns when explicitly requested; remote_directory_usage is a bounded, non-symlink-following accounting snapshot. LSP queries run on demand against a fixed server preset installed on the remote host, reuse a bounded pooled session with a serial per-workspace queue, return workspace-internal locations only, support per-request cancellation, and do not modify files. Git tools are strictly read-only; remote_git_show reads a revision blob, remote_git_blame reads bounded blame metadata, and remote_git_compare compares two resolved commits. Checkout selection changes only the Git view, not the file workspace. No Git write operation is exposed. Interactive password, passphrase, and keyboard-interactive/OTP input is collected only through the plugin's local prompt. Never ask the user to put secrets in chat or tool arguments. Password or passphrase may be retained in process memory only when the user explicitly chooses it, or explicitly saved in an available system credential provider; OTP is never retained, persisted, or automatically reused. HOST_KEY_UNKNOWN requires explicit confirmation. Both ssh2 and the controlled OpenSSH backend keep strict host verification. OpenSSH supports SFTP, exec, PTY, and askpass; report its sharedTransport, ptyResize, proxy-chain, GSSAPI/Kerberos, and PKCS#11 limits honestly. Mirrors are explicit dedicated local directories and conflicts are never silently overwritten. Forwarding defaults to loopback; reverse or non-loopback listeners require explicit user intent and confirm=true. Shared memory is disabled until explicitly enabled and never captures conversations or accepts credential-like content. Remote Skills use explicit content-hash trust and are not native dynamically registered Codex Skills; remote path completion does not modify native @ completion. Audit and diagnostics contain no secrets or file contents.";
  }

  async handleMessage(message, context = {}) {
    if (!message || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
      return rpcError(message?.id, -32600, "Invalid Request");
    }
    const { method, params = {}, id } = message;
    const notification = id === undefined;

    if (method === "notifications/initialized" || method.startsWith("notifications/")) {
      return null;
    }
    if (method === "ping") {
      return notification ? null : { jsonrpc: "2.0", id, result: {} };
    }
    if (method === "initialize") {
      const requested = params?.protocolVersion;
      const protocolVersion = SUPPORTED_VERSIONS.includes(requested)
        ? requested
        : SUPPORTED_VERSIONS[2];
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            logging: {},
          },
          serverInfo: { name: "remote-ssh-workbench", version: this.version },
          instructions: this.instructions,
        },
      };
    }
    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: this.backend.list() },
      };
    }
    if (method === "tools/call") {
      if (!params?.name || typeof params.name !== "string") {
        return rpcError(id, -32602, "Missing tool name");
      }
      try {
        const result = await this.backend.call(
          params.name,
          params.arguments || {},
          { signal: context.signal },
        );
        return { jsonrpc: "2.0", id, result };
      } catch (error) {
        const remoteError = asRemoteError(error);
        return rpcError(id, -32603, remoteError.message, {
          code: remoteError.code,
          details: remoteError.details,
        });
      }
    }
    if (method === "resources/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          resources: [
            {
              uri: UI_URI,
              name: "remote-workbench",
              title: "Remote SSH Workbench",
              description: "Sidebar app for browsing and editing remote files over SSH/SFTP.",
              mimeType: UI_MIME_TYPE,
            },
          ],
        },
      };
    }
    if (method === "resources/templates/list") {
      return { jsonrpc: "2.0", id, result: { resourceTemplates: [] } };
    }
    if (method === "resources/read") {
      if (params?.uri !== UI_URI) {
        return rpcError(id, -32002, "Resource not found", { uri: params?.uri });
      }
      const html = await this.uiLoader();
      return {
        jsonrpc: "2.0",
        id,
        result: { contents: uiResourceContents(UI_URI, html, this.authBroker) },
      };
    }
    if (method === "completion/complete") {
      return {
        jsonrpc: "2.0",
        id,
        result: { completion: { values: [], hasMore: false } },
      };
    }
    if (method === "logging/setLevel") {
      return notification ? null : { jsonrpc: "2.0", id, result: {} };
    }
    if (notification) return null;
    return rpcError(id, -32601, "Method not found");
  }
}
