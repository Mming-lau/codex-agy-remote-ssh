import { UI_TOOL_META } from "./ui-resource.mjs";
import { ACTION_TOOLS, DIRECT_INTERNAL_TOOL_NAMES, MODEL_VISIBLE_TOOL_NAMES, toolRegistration } from "./tool-registry.mjs";

const idProp = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description: "Connection id.",
};

const pathProp = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  description: "Workspace-relative path.",
};

function objectSchema(properties, required) {
  return {
    type: "object",
    properties,
    required: Array.isArray(required) ? required : [],
    additionalProperties: false,
  };
}

const idProps = { connectionId: idProp };
const pathProps = { connectionId: idProp, path: pathProp };
const connectionSchema = objectSchema(idProps, ["connectionId"]);

export const TOOL_DEFINITIONS = [];

TOOL_DEFINITIONS.push({
  name: "remote_open_workbench",
  title: "Open Remote SSH Workbench",
  description: "Open the Remote SSH file tree and editor in the Codex sidebar or Antigravity side pane.",
  inputSchema: objectSchema({ connectionId: idProp, path: pathProp }, []),
  annotations: { title: "Open Remote SSH Workbench", readOnlyHint: true, openWorldHint: false },
  _meta: UI_TOOL_META,
});

TOOL_DEFINITIONS.push({
  name: "remote_stat",
  title: "Stat remote path",
  description: "Get type, size, modification time, and permissions for a remote path.",
  inputSchema: objectSchema({ ...pathProps, includeRevision: { type: "boolean", description: "Hash a regular file up to 10 MiB" } }, ["connectionId", "path"]),
  annotations: {
    title: "Stat remote path",
    readOnlyHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_write_file",
  title: "Write remote file",
  description:
    "Atomically create or replace a workspace file from bundled-encoding text or verified base64 bytes. Creates parents by default. expectedRevision guards concurrency; null requires a new file.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: pathProp,
      content: { type: "string" },
      encoding: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        default: "utf8",
        description: "Text encoding such as utf8 or gbk; base64 writes verified binary bytes.",
      },
      expectedRevision: { type: ["string", "null"] },
      createParents: { type: "boolean", default: true },
    },
    ["connectionId", "path", "content"],
  ),
  annotations: {
    title: "Write remote file",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_edit",
  title: "Edit remote text file",
  description:
    "Atomically replace literal text in an existing workspace file using UTF-8 or a bundled encoding. Defaults to one exact match; supports count, replaceAll, and expectedRevision. Never normalizes line endings.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: pathProp,
      oldText: { type: "string", minLength: 1 },
      newText: { type: "string" },
      count: { type: "integer", minimum: 1, maximum: 10000 },
      encoding: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        default: "utf8",
        description: "Text encoding used to decode and write the file, for example utf8 or gbk.",
      },
      replaceAll: { type: "boolean", default: false },
      expectedRevision: { type: ["string", "null"] },
    },
    ["connectionId", "path", "oldText", "newText"],
  ),
  annotations: {
    title: "Edit remote text file",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_create_directory",
  title: "Create remote directory",
  description: "Create a directory inside the configured remote workspace root, including missing parent directories by default.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: pathProp,
      createParents: { type: "boolean", default: true },
    },
    ["connectionId", "path"],
  ),
  annotations: {
    title: "Create remote directory",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_move_path",
  title: "Move or rename remote path",
  description: "Rename or move a file or directory within the remote workspace root. Creates missing destination parents by default without overwriting existing paths.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      source: pathProp,
      target: pathProp,
      createParents: { type: "boolean", default: true },
      overwrite: { type: "boolean", default: false },
    },
    ["connectionId", "source", "target"],
  ),
  annotations: {
    title: "Move or rename remote path",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_delete_path",
  title: "Delete remote path",
  description: "Delete a file, symlink, or directory inside the remote workspace root. Requires confirm=true.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: pathProp,
      recursive: { type: "boolean", default: false },
      confirm: { type: "boolean", const: true },
    },
    ["connectionId", "path", "confirm"],
  ),
  annotations: {
    title: "Delete remote path",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

const searchProperties = {
  connectionId: idProp,
  query: { type: "string", minLength: 1, maxLength: 200 },
  patternSyntax: {
    type: "string",
    enum: ["literal", "regex"],
    description: "Defaults to literal.",
  },
  glob: { type: "string", minLength: 1, maxLength: 240, description: "Optional comma-separated basename globs such as *.sv,*.svh." },
  contextLines: { type: "integer", minimum: 0, maximum: 10, default: 0 },
  path: pathProp,
  mode: { type: "string", enum: ["names", "content", "both"], default: "both" },
  caseSensitive: { type: "boolean", default: false },
  includeHidden: { type: "boolean", default: false },
  maxDepth: { type: "integer", minimum: 1, maximum: 20, default: 8 },
  maxFileBytes: { type: "integer", minimum: 1, maximum: 67108864 },
  maxEntries: { type: "integer", minimum: 1, maximum: 100000, default: 5000 },
  maxContentBytes: { type: "integer", minimum: 1, maximum: 268435456, default: 33554432 },
  contentConcurrency: { type: "integer", minimum: 1, maximum: 8, default: 4 },
  ignorePatterns: {
    type: "array",
    maxItems: 100,
    items: { type: "string", minLength: 1, maxLength: 240 },
    default: [],
  },
  useDefaultIgnores: { type: "boolean", default: true },
  useShellTools: {
    type: "boolean",
    default: true,
    description: "Allow bounded ripgrep or GNU find/grep batches on POSIX. Otherwise use SFTP.",
  },
  maxDurationMs: { type: "integer", minimum: 1000, maximum: 120000, default: 30000 },
};

TOOL_DEFINITIONS.push({
  name: "remote_search",
  title: "Search remote workspace",
  description: "Search remote file names and text contents below a directory with literal or regular-expression patterns, basename globs, optional context lines, and bounded cancellable traversal without downloading a mirror.",
  inputSchema: objectSchema({
    ...searchProperties,
    cursor: { type: "string", minLength: 1, maxLength: 48,
      description: "Use 'start' for a 60s snapshot of up to 200 hits, then nextCursor with the same filters. Beyond it use nextOffset without cursor." },
    details: { type: "boolean", default: false },
    maxResults: { type: "integer", minimum: 1, maximum: 200, default: 50 },
    offset: { type: "integer", minimum: 0, maximum: 10000, default: 0 },
  }, ["connectionId", "query"]),
  annotations: {
    title: "Search remote workspace",
    readOnlyHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_search_start",
  title: "Start background remote search",
  description:
    "Start cancellable bounded background name/content search with literal or regex matching, glob, and context. Reports progress, partial results, pagination, cancellation, and retry state.",
  inputSchema: objectSchema({
    ...searchProperties,
    maxResults: { type: "integer", minimum: 1, maximum: 200, default: 200 },
  }, ["connectionId", "query"]),
  annotations: { title: "Start background remote search", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_search_status",
  title: "Read background search status",
  description: "Read progress and a bounded page of results for a background remote search bound to this workspace.",
  inputSchema: objectSchema({
    connectionId: idProp,
    searchId: { type: "string", minLength: 1, maxLength: 80 },
    offset: { type: "integer", minimum: 0, maximum: 200, default: 0 },
    limit: { type: "integer", minimum: 1, maximum: 200, default: 50 },
  }, ["connectionId", "searchId"]),
  annotations: { title: "Read background search status", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_search_cancel",
  title: "Cancel background remote search",
  description: "Cancel a queued or running background remote search and stop further SFTP reads.",
  inputSchema: objectSchema({
    connectionId: idProp,
    searchId: { type: "string", minLength: 1, maxLength: 80 },
  }, ["connectionId", "searchId"]),
  annotations: { title: "Cancel background remote search", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_search_retry",
  title: "Retry background remote search",
  description: "Start a new background search with the same explicit workspace, query and bounded options as a prior search job.",
  inputSchema: objectSchema({
    connectionId: idProp,
    searchId: { type: "string", minLength: 1, maxLength: 80 },
  }, ["connectionId", "searchId"]),
  annotations: { title: "Retry background remote search", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_list_connections",
  title: "List SSH connections",
  description: "List saved SSH connections and their connection status without contacting servers.",
  inputSchema: objectSchema({}, []),
  annotations: { title: "List SSH connections", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_add_connection",
  title: "Add SSH connection",
  description:
    "Save an SSH connection profile. Authentication uses OpenSSH config, ssh-agent, or an identity file. Never pass passwords or passphrases.",
  inputSchema: objectSchema(
    {
      name: { type: "string", maxLength: 100 },
      host: { type: "string", minLength: 1, maxLength: 255 },
      port: { type: "integer", minimum: 1, maximum: 65535 },
      username: { type: "string", maxLength: 128 },
      root: {
        type: "string",
        maxLength: 4096,
        description: "Optional workspace root; omit or use ~ for the automatic remote home directory.",
      },
      identityFile: { type: "string", maxLength: 4096 },
      useSshConfig: { type: "boolean" },
      persistentPowerShell: {
        type: "boolean",
        default: false,
        description: "On Windows remote hosts whose default SSH shell is PowerShell, keep one bounded PowerShell worker per shared transport for command execution.",
      },
      policyMode: {
        type: "string",
        enum: ["read-only", "workspace-write", "danger-full-access"],
        default: "workspace-write",
        description: "Read-only blocks arbitrary remote commands and remote mutations; workspace-write preserves existing workspace tools; danger-full-access acknowledges unrestricted SSH-account access without changing transport behavior.",
      },
    },
    ["host"],
  ),
  annotations: {
    title: "Add SSH connection",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_update_connection",
  title: "Update SSH connection",
  description: "Update a saved SSH connection profile. Its active session is closed before the next use.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      name: { type: "string", maxLength: 100 },
      host: { type: "string", maxLength: 255 },
      port: { type: "integer", minimum: 1, maximum: 65535 },
      username: { type: "string", maxLength: 128 },
      root: {
        type: "string",
        maxLength: 4096,
        description: "Optional workspace root; an empty value restores automatic remote home detection.",
      },
      identityFile: { type: "string", maxLength: 4096 },
      useSshConfig: { type: "boolean" },
      persistentPowerShell: { type: "boolean" },
      policyMode: {
        type: "string",
        enum: ["read-only", "workspace-write", "danger-full-access"],
      },
    },
    ["connectionId"],
  ),
  annotations: {
    title: "Update SSH connection",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_remove_connection",
  title: "Remove SSH connection",
  description: "Delete a saved connection profile and disconnect it. Remote files are not changed.",
  inputSchema: objectSchema(
    { connectionId: idProp, confirm: { type: "boolean", const: true } },
    ["connectionId", "confirm"],
  ),
  annotations: {
    title: "Remove SSH connection",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_clear_saved_credentials",
  title: "Clear saved SSH credentials",
  description:
    "Remove credentials explicitly saved for one connection from the configured system credential store and clear current process-memory authentication state. Requires confirm=true. Remote files and connection settings are unchanged.",
  inputSchema: objectSchema({
    connectionId: idProp,
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "confirm"]),
  annotations: {
    title: "Clear saved SSH credentials",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_list_ssh_config",
  title: "List SSH config aliases",
  description: "List host aliases from ~/.ssh/config and its includes without making network connections.",
  inputSchema: objectSchema({}, []),
  annotations: { title: "List SSH config aliases", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_connect",
  title: "Connect SSH server",
  description: "Open SSH/SFTP, verify the host key, and validate the remote workspace root.",
  inputSchema: connectionSchema,
  annotations: {
    title: "Connect SSH server",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: true,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_disconnect",
  title: "Disconnect SSH server",
  description: "Close the active SSH/SFTP session for a connection while keeping its saved settings.",
  inputSchema: connectionSchema,
  annotations: {
    title: "Disconnect SSH server",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_trust_host_key",
  title: "Trust SSH host fingerprint",
  description: "Pin an unknown SSH host fingerprint after user confirmation. Never overrides known_hosts mismatches.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      fingerprint: { type: "string", minLength: 43, maxLength: 80 },
      publicKey: { type: "string", maxLength: 16384 },
      keyType: { type: "string", maxLength: 128 },
      hopIndex: { type: "integer", minimum: 0, maximum: 8 },
      confirm: { type: "boolean", const: true },
    },
    ["connectionId", "fingerprint", "confirm"],
  ),
  annotations: {
    title: "Trust SSH host fingerprint",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_list_directory",
  title: "List remote directory",
  description: "List direct children. Set limit for streaming SFTP pages. While hasMore, pass returned cursor with the same path and hidden filter. Paginated order is server-defined.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      details: { type: "boolean", default: false },
      path: pathProp,
      cursor: { type: "string", minLength: 1, maxLength: 64 },
      offset: { type: "integer", minimum: 0, maximum: 100000000 },
      limit: { type: "integer", minimum: 1, maximum: 2000 },
      includeHidden: { type: "boolean", default: false },
    },
    ["connectionId"],
  ),
  annotations: {
    title: "List remote directory",
    readOnlyHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_browse_directories",
  title: "Browse remote directories",
  description:
    "Browse folders on a connected SSH server to choose a workspace root. Lists directory names only and can browse outside the current workspace.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: {
        type: "string",
        maxLength: 4096,
        description: "Absolute remote path, a path below ~, or ~ for the remote home directory.",
      },
      includeHidden: { type: "boolean", default: false },
    },
    ["connectionId"],
  ),
  annotations: {
    title: "Browse remote directories",
    readOnlyHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_read_file",
  title: "Read remote file",
  description: "Full reads return SHA-256 revision. UTF-8 line pages are 1-based and omit revision. Byte windows (UTF-8 or base64) and UTF-8 tailLines are read-only without revision. Use nextOffset to continue.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: pathProp,
      encoding: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        default: "utf8",
        description: "Text encoding to return, such as utf8 or gbk; base64 returns verified binary bytes.",
      },
      maxBytes: { type: "integer", minimum: 1, maximum: 10485760 },
      offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      length: { type: "integer", minimum: 1, maximum: 1048576 },
      followCursor: { type: "string", minLength: 1, maxLength: 64 },
      follow: { type: "boolean", description: "Defer incomplete UTF-8 at EOF for growing files." },
      tailLines: { type: "integer", minimum: 1, maximum: 10000 },
      startLine: { type: "integer", minimum: 1, maximum: 100000000 },
      endLine: { type: "integer", minimum: 1, maximum: 100000000 },
      maxLines: { type: "integer", minimum: 1, maximum: 10000, default: 2000 },
    },
    ["connectionId", "path"],
  ),
  annotations: {
    title: "Read remote file",
    readOnlyHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_connection_status",
  title: "Get SSH connection status",
  description: "Read the current connection state, reconnect backoff, and last SSH error without contacting the server.",
  inputSchema: connectionSchema,
  annotations: { title: "Get SSH connection status", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_reconnect",
  title: "Reconnect SSH server",
  description: "Cancel any pending retry and manually reconnect, restoring SFTP and PTY channels without replaying terminal input.",
  inputSchema: connectionSchema,
  annotations: { title: "Reconnect SSH server", readOnlyHint: false, openWorldHint: true },
});

TOOL_DEFINITIONS.push({
  name: "remote_cancel_reconnect",
  title: "Cancel SSH reconnect",
  description: "Cancel the current automatic reconnect loop and leave the connection disconnected.",
  inputSchema: connectionSchema,
  annotations: { title: "Cancel SSH reconnect", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_exec",
  title: "Execute remote command",
  description:
    "Run a bounded SSH command in the bound workspace in shell or argv mode. Returns real exit code, output tails, duration, and timeout/cancel state. pty=true allocates a one-shot PTY.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      command: { type: "string", minLength: 1, maxLength: 16384 },
      args: { type: "array", maxItems: 256, items: { type: "string", maxLength: 16384 } },
      mode: { type: "string", enum: ["shell", "argv"], default: "shell" },
      cwd: { ...pathProp, description: "Working directory inside the remote workspace; defaults to the workspace root." },
      env: {
        type: "object",
        maxProperties: 64,
        propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
        additionalProperties: { type: "string", maxLength: 4096 },
        description: "Additional environment variables for the remote command.",
      },
      pty: {
        type: "boolean",
        description: "Allocate a real remote pseudo-terminal for this one-shot command. Use the dedicated terminal tools for an interactive shell.",
      },
      timeoutMs: { type: "integer", minimum: 1, maximum: 600000, default: 30000 },
      maxOutputBytes: { type: "integer", minimum: 1, maximum: 8388608, default: 1048576 },
    },
    ["connectionId", "command"],
  ),
  annotations: {
    title: "Execute remote command",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
});

const execIdProp = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description: "Background command id returned by remote_exec_start.",
};

TOOL_DEFINITIONS.push({
  name: "remote_exec_start",
  title: "Start background remote command",
  description:
    "Start a long-running remote command in the bound workspace and return immediately with a background job id. Output is collected into a bounded ring log; jobs are not replayed after disconnect. Cancel explicitly with remote_exec_cancel or configure timeoutMs up to 24 hours.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      label: { type: "string", maxLength: 80, description: "Optional non-sensitive task title." },
      command: { type: "string", minLength: 1, maxLength: 16384 },
      args: { type: "array", maxItems: 256, items: { type: "string", maxLength: 16384 } },
      mode: { type: "string", enum: ["shell", "argv"], default: "shell" },
      cwd: { ...pathProp, description: "Working directory inside the remote workspace; defaults to the workspace root." },
      env: {
        type: "object",
        maxProperties: 64,
        propertyNames: { pattern: "^[A-Za-z_][A-Za-z0-9_]*$" },
        additionalProperties: { type: "string", maxLength: 4096 },
        description: "Additional environment variables for the remote command.",
      },
      pty: {
        type: "boolean",
        description: "Allocate a real remote pseudo-terminal for this background command.",
      },
      timeoutMs: { type: "integer", minimum: 1, maximum: 86400000, default: 86400000 },
      maxOutputBytes: { type: "integer", minimum: 1, maximum: 8388608, default: 1048576 },
    },
    ["connectionId", "command"],
  ),
  annotations: {
    title: "Start background remote command",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: true,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_exec_status",
  title: "Get background remote command status",
  description:
    "Read job state, exit and log offsets. Use wait for final output tails, log for incremental output or details=true for metadata.",
  inputSchema: objectSchema({ connectionId: idProp, execId: execIdProp }, ["connectionId", "execId"]),
  annotations: {
    title: "Get background remote command status",
    readOnlyHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_exec_log",
  title: "Read background remote command log",
  description:
    "Read ordered stdout/stderr output from a background command at a byte offset. The result reports nextOffset, hasMore, missedBytes, and whether the bounded ring log truncated older output. Use base64 encoding for arbitrary binary output.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      execId: execIdProp,
      afterOffset: {
        type: "integer",
        minimum: 0,
        maximum: Number.MAX_SAFE_INTEGER,
        default: 0,
      },
      maxBytes: { type: "integer", minimum: 1, maximum: 262144, default: 65536 },
      encoding: { type: "string", enum: ["utf8", "base64"], default: "utf8" },
    },
    ["connectionId", "execId"],
  ),
  annotations: {
    title: "Read background remote command log",
    readOnlyHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_exec_cancel",
  title: "Cancel background remote command",
  description:
    "Best-effort send TERM and close the SSH exec channel for a background command. Cancellation does not kill a remote process that ignores TERM and never retries or queues the command.",
  inputSchema: objectSchema({ connectionId: idProp, execId: execIdProp }, ["connectionId", "execId"]),
  annotations: {
    title: "Cancel background remote command",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_exec_forget",
  title: "Forget finished job",
  description: "Remove one finished job and its in-memory output.",
  inputSchema: objectSchema({ connectionId: idProp, execId: execIdProp, confirm: { type: "boolean", const: true } }, ["connectionId", "execId", "confirm"]),
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_exec_list",
  title: "List background remote command jobs",
  description: "List background command jobs bound to this workspace or connection and their current states.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: {
    title: "List background remote command jobs",
    readOnlyHint: true,
    openWorldHint: false,
  },
});

const terminalIdProp = {
  type: "string",
  minLength: 1,
  maxLength: 128,
  description: "Remote terminal id returned by remote_terminal_create.",
};

TOOL_DEFINITIONS.push({
  name: "remote_terminal_create",
  title: "Open remote PTY terminal",
  description: "Open a real SSH PTY shell channel in the current remote workspace.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      cwd: { ...pathProp, description: "Working directory inside the remote workspace; defaults to the workspace root." },
      cols: { type: "integer", minimum: 2, maximum: 500, default: 80 },
      rows: { type: "integer", minimum: 1, maximum: 300, default: 24 },
      term: { type: "string", minLength: 1, maxLength: 64, default: "xterm-256color" },
    },
    ["connectionId"],
  ),
  annotations: { title: "Open remote PTY terminal", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_terminal_read",
  title: "Read remote terminal output",
  description: "Read incremental PTY output after a sequence cursor; optionally wait up to waitMs for output or a state change.",
  inputSchema: objectSchema(
    {
      terminalId: terminalIdProp,
      afterSeq: { type: "integer", minimum: 0, default: 0 },
      maxBytes: { type: "integer", minimum: 1024, maximum: 1048576, default: 131072 },
      waitMs: { type: "integer", minimum: 0, maximum: 30000, default: 0 },
    },
    ["terminalId"],
  ),
  annotations: { title: "Read remote terminal output", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_terminal_write",
  title: "Write remote terminal input",
  description: "Send base64-encoded input bytes to a connected PTY terminal. Input is rejected while disconnected and never queued for replay.",
  inputSchema: objectSchema(
    {
      terminalId: terminalIdProp,
      data: { type: "string", maxLength: 87384 },
      encoding: { type: "string", const: "base64", default: "base64" },
    },
    ["terminalId", "data"],
  ),
  annotations: { title: "Write remote terminal input", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_terminal_resize",
  title: "Resize remote terminal",
  description: "Resize the remote PTY window in columns and rows.",
  inputSchema: objectSchema(
    {
      terminalId: terminalIdProp,
      cols: { type: "integer", minimum: 2, maximum: 500 },
      rows: { type: "integer", minimum: 1, maximum: 300 },
    },
    ["terminalId", "cols", "rows"],
  ),
  annotations: { title: "Resize remote terminal", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_terminal_close",
  title: "Close remote terminal",
  description: "Close a PTY terminal channel and forget its server-side session.",
  inputSchema: objectSchema({ terminalId: terminalIdProp }, ["terminalId"]),
  annotations: { title: "Close remote terminal", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_check_changes",
  title: "Check remote workspace changes",
  description:
    "Check direct children of selected directories plus explicit open files without recursively scanning the workspace. Open files and recently modified files include SHA-256 revisions to catch same-second changes.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      directoryLimit: { type: "integer", minimum: 1, maximum: 2000 },
      metadataOnly: {
        type: "array", maxItems: 64,
        description: "Only stat these directories in the requested set.",
        items: { type: "string", minLength: 1, maxLength: 4096 },
      },
      directories: {
        type: "array",
        maxItems: 64,
        items: { type: "string", minLength: 1, maxLength: 4096 },
      },
      files: {
        type: "array",
        maxItems: 128,
        items: { type: "string", minLength: 1, maxLength: 4096 },
      },
    },
    ["connectionId"],
  ),
  annotations: { title: "Check remote workspace changes", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_git_status",
  title: "Read remote Git status",
  description:
    "Use summaryOnly=true for branch and counts. Otherwise page changes with offset=nextOffset. Use details=true for full groups.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      offset: { type: "integer", minimum: 0, default: 0 },
      limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
      summaryOnly: { type: "boolean", default: false },
      timeoutMs: { type: "integer", minimum: 1, maximum: 60000, default: 15000 },
      maxOutputBytes: { type: "integer", minimum: 1024, maximum: 8388608, default: 1048576 },
      checkoutPath: { type: "string", maxLength: 4096, description: "Optional workspace-relative worktree/checkout directory selected without changing the active file workspace." },
    },
    ["connectionId"],
  ),
  annotations: { title: "Read remote Git status", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_git_diff",
  title: "Read remote Git diff",
  description:
    "Read worktree or staged hunks with +/- prefixed text. Use details=true for structured line numbers.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: { type: "string", minLength: 1, maxLength: 4096 },
      scope: { type: "string", enum: ["worktree", "staged"], default: "worktree" },
      timeoutMs: { type: "integer", minimum: 1, maximum: 60000, default: 15000 },
      maxOutputBytes: { type: "integer", minimum: 1024, maximum: 8388608, default: 1048576 },
      checkoutPath: { type: "string", maxLength: 4096, description: "Optional workspace-relative worktree/checkout directory selected without changing the active file workspace." },
    },
    ["connectionId"],
  ),
  annotations: { title: "Read remote Git diff", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_git_log",
  title: "Read remote Git history",
  description:
    "Read bounded commit history with graph, refs, author, date, and subject. Use skip to paginate; reports hasMore and nextSkip. Never fetches or changes refs.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      limit: { type: "integer", minimum: 1, maximum: 100, default: 30 },
      skip: { type: "integer", minimum: 0, maximum: 10000, default: 0 },
      timeoutMs: { type: "integer", minimum: 1, maximum: 60000, default: 15000 },
      maxOutputBytes: { type: "integer", minimum: 1024, maximum: 8388608, default: 1048576 },
      checkoutPath: { type: "string", maxLength: 4096, description: "Optional workspace-relative worktree/checkout directory selected without changing the active file workspace." },
    },
    ["connectionId"],
  ),
  annotations: { title: "Read remote Git history", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_git_branches",
  title: "Read remote Git branches",
  description:
    "List local and remote-tracking branches in the active remote workspace with their commit, upstream, and current marker. This tool is read-only and does not fetch.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      timeoutMs: { type: "integer", minimum: 1, maximum: 60000, default: 15000 },
      maxOutputBytes: { type: "integer", minimum: 1024, maximum: 8388608, default: 1048576 },
      checkoutPath: { type: "string", maxLength: 4096, description: "Optional workspace-relative worktree/checkout directory selected without changing the active file workspace." },
    },
    ["connectionId"],
  ),
  annotations: { title: "Read remote Git branches", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_git_checkouts",
  title: "Inspect remote Git checkouts",
  description:
    "List authorized Git worktrees and checkouts on the same connection. Selecting one changes only Git queries, never the active file workspace or tabs.",
  inputSchema: objectSchema({
    connectionId: idProp,
    checkoutPath: { type: "string", maxLength: 4096 },
    timeoutMs: { type: "integer", minimum: 1, maximum: 60000, default: 15000 },
    maxOutputBytes: { type: "integer", minimum: 1024, maximum: 8388608, default: 1048576 },
  }, ["connectionId"]),
  annotations: { title: "Inspect remote Git checkouts", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_mirror_create",
  title: "Create local workspace mirror",
  description:
    "Explicitly register an empty dedicated local directory as a mirror of one remote workspace. The operation records its own identity and baseline; it never mixes remote files into an unrelated project or starts synchronization automatically.",
  inputSchema: objectSchema({
    connectionId: idProp,
    localPath: { type: "string", minLength: 1, maxLength: 4096 },
    ignorePatterns: {
      type: "array",
      maxItems: 100,
      items: { type: "string", minLength: 1, maxLength: 240 },
    },
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "localPath", "confirm"]),
  annotations: { title: "Create local workspace mirror", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_mirror_status",
  title: "Inspect local mirror status",
  description: "Compare the explicit local mirror with its remote workspace using content hashes and report pending pull, push and conflict items without overwriting either side.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "Inspect local mirror status", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_mirror_pull",
  title: "Pull remote changes into mirror",
  description: "Bring conflict-free remote changes into the explicit local mirror. Local changes and simultaneous remote/local edits are never overwritten and are returned as pending pushes or conflicts. Supports dryRun and maxFiles limits.",
  inputSchema: objectSchema({
    connectionId: idProp,
    dryRun: { type: "boolean", default: false },
    maxFiles: { type: "integer", minimum: 1, maximum: 50000 },
  }, ["connectionId"]),
  annotations: { title: "Pull remote changes into mirror", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_mirror_push",
  title: "Push mirror changes to remote",
  description: "Push conflict-free local additions, modifications and deletions to the remote workspace with checksum and revision verification. Simultaneous edits are never overwritten. Supports dryRun and maxFiles limits.",
  inputSchema: objectSchema({
    connectionId: idProp,
    dryRun: { type: "boolean", default: false },
    maxFiles: { type: "integer", minimum: 1, maximum: 50000 },
  }, ["connectionId"]),
  annotations: { title: "Push mirror changes to remote", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_mirror_preview",
  title: "Preview mirror conflict",
  description: "Return a bounded read-only comparison of the local and remote versions of one conflicting mirror path.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
  }, ["connectionId", "path"]),
  annotations: { title: "Preview mirror conflict", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_mirror_resolve",
  title: "Resolve mirror conflict",
  description:
    "Explicitly resolve one mirror conflict. use_remote loads the current remote version into the mirror; push_local replaces the remote with the verified local version. Both require confirm=true and fail if either side changed after the conflict snapshot.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    action: { type: "string", enum: ["use_remote", "push_local"] },
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "path", "action", "confirm"]),
  annotations: { title: "Resolve mirror conflict", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_mirror_remove",
  title: "Remove local mirror registration",
  description:
    "Remove a workspace's mirror registration. Local files are preserved unless deleteLocal=true is explicitly confirmed. watchStop is always performed and remote files are never deleted.",
  inputSchema: objectSchema({
    connectionId: idProp,
    deleteLocal: { type: "boolean", default: false },
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "confirm"]),
  annotations: { title: "Remove local mirror registration", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_mirror_watch",
  title: "Control optional mirror watcher",
  description:
    "Start, pause, resume or stop the explicitly enabled local mirror watcher. autoPush defaults to true only when start is explicitly called; events are debounced, synchronized writes are ignored, and conflicts pause automatic pushing.",
  inputSchema: objectSchema({
    connectionId: idProp,
    action: { type: "string", enum: ["start", "pause", "resume", "stop", "status"] },
    debounceMs: { type: "integer", minimum: 200, maximum: 10000, default: 900 },
    autoPush: { type: "boolean", default: true },
  }, ["connectionId", "action"]),
  annotations: { title: "Control optional mirror watcher", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

const forwardIdProp = {
  type: "string",
  minLength: 1,
  maxLength: 80,
  description: "Forward id returned by remote_forward_start.",
};

TOOL_DEFINITIONS.push({
  name: "remote_forward_start",
  title: "Start SSH port forward",
  description:
    "Start a loopback-by-default SSH local or reverse TCP forward. Reverse or non-loopback listeners require explicit confirm=true.",
  inputSchema: objectSchema({
    connectionId: idProp,
    direction: { type: "string", enum: ["local", "reverse"], default: "local" },
    bindHost: { type: "string", default: "127.0.0.1", maxLength: 253 },
    bindPort: { type: "integer", minimum: 1, maximum: 65535 },
    targetHost: { type: "string", maxLength: 253 },
    targetPort: { type: "integer", minimum: 1, maximum: 65535 },
    confirm: { type: "boolean", default: false },
    autoRestart: { type: "boolean", default: true },
  }, ["connectionId", "bindPort", "targetHost", "targetPort"]),
  annotations: { title: "Start SSH port forward", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
});

TOOL_DEFINITIONS.push({
  name: "remote_forward_stop",
  title: "Stop SSH port forward",
  description: "Stop one forward, release its local listener or remote reverse request, and remove its configuration without affecting the workspace or other forwards.",
  inputSchema: objectSchema({
    connectionId: idProp,
    forwardId: forwardIdProp,
  }, ["connectionId", "forwardId"]),
  annotations: { title: "Stop SSH port forward", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_forward_restart",
  title: "Restart SSH port forward",
  description: "Release all resources from one forward's old configuration and create exactly one replacement using the same validated endpoints and confirmation scope.",
  inputSchema: objectSchema({
    connectionId: idProp,
    forwardId: forwardIdProp,
  }, ["connectionId", "forwardId"]),
  annotations: { title: "Restart SSH port forward", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_forward_list",
  title: "List SSH port forwards",
  description: "List active, waiting, reconnecting, or failed forwards for the bound workspace with local/remote endpoints, direction, bind scope and reconnect policy.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "List SSH port forwards", readOnlyHint: true, openWorldHint: false },
});

const transferIdSchema = {
  type: "string",
  minLength: 1,
  maxLength: 80,
  description: "Opaque transfer id returned by remote_transfer_upload_start or remote_transfer_download_start.",
};

TOOL_DEFINITIONS.push({
  name: "remote_transfer_upload_start",
  title: "Start streamed remote upload",
  description:
    "Start a chunked SFTP upload in the bound remote workspace. Data is written to a same-directory temporary file and atomically replaces the destination only after all chunks and revision checks succeed. Supply expectedRevision or explicit overwrite=true when replacing an existing file.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    expectedRevision: { type: ["string", "null"] },
    overwrite: { type: "boolean", default: false },
    size: { type: ["integer", "null"], minimum: 0 },
    maxBytes: { type: "integer", minimum: 1, maximum: 34359738368 },
  }, ["connectionId", "path"]),
  annotations: { title: "Start streamed remote upload", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_transfer_upload_chunk",
  title: "Upload transfer chunk",
  description: "Append one base64-encoded chunk (at most 1 MiB decoded) to an active streamed upload in the bound workspace.",
  inputSchema: objectSchema({
    connectionId: idProp,
    transferId: transferIdSchema,
    data: { type: "string", maxLength: 1500000 },
  }, ["connectionId", "transferId", "data"]),
  annotations: { title: "Upload transfer chunk", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_transfer_upload_finish",
  title: "Finish streamed remote upload",
  description: "Close and checksum a streamed upload, recheck the destination revision, and replace the destination from its temporary sibling.",
  inputSchema: objectSchema({
    connectionId: idProp,
    transferId: transferIdSchema,
    sha256: { type: "string", pattern: "^[a-fA-F0-9]{64}$" },
  }, ["connectionId", "transferId"]),
  annotations: { title: "Finish streamed remote upload", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_transfer_download_start",
  title: "Start streamed remote download",
  description: "Open a bounded, sequential SFTP download stream for a regular file in the bound workspace. Binary data is returned only in chunks, never as one in-memory file.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    maxBytes: { type: "integer", minimum: 1, maximum: 34359738368 },
  }, ["connectionId", "path"]),
  annotations: { title: "Start streamed remote download", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_transfer_download_read",
  title: "Read download transfer chunk",
  description: "Read the next base64-encoded chunk from an active streamed download in order. Chunks are at most 1 MiB decoded.",
  inputSchema: objectSchema({
    connectionId: idProp,
    transferId: transferIdSchema,
    length: { type: "integer", minimum: 1, maximum: 1048576, default: 1048576 },
  }, ["connectionId", "transferId"]),
  annotations: { title: "Read download transfer chunk", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_transfer_download_finish",
  title: "Finish streamed remote download",
  description: "Verify that every byte was delivered and return the SHA-256 checksum for a streamed download.",
  inputSchema: objectSchema({
    connectionId: idProp,
    transferId: transferIdSchema,
  }, ["connectionId", "transferId"]),
  annotations: { title: "Finish streamed remote download", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_transfer_cancel",
  title: "Cancel remote transfer",
  description: "Cancel an active streamed upload or download, close its SFTP handle, and remove any temporary upload sibling.",
  inputSchema: objectSchema({
    connectionId: idProp,
    transferId: transferIdSchema,
  }, ["connectionId", "transferId"]),
  annotations: { title: "Cancel remote transfer", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

const memoryScope = {
  type: "string",
  enum: ["project", "machine", "session"],
  default: "project",
};

TOOL_DEFINITIONS.push({
  name: "remote_memory_status",
  title: "Inspect shared memory",
  description: "Inspect the explicitly enabled local shared-memory store without reading record contents.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "Inspect shared memory", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_memory_enable",
  title: "Enable or disable shared memory",
  description: "Explicitly enable or disable user-controlled shared memory. Automatic conversation capture is never enabled.",
  inputSchema: objectSchema({
    connectionId: idProp,
    enabled: { type: "boolean" },
  }, ["connectionId", "enabled"]),
  annotations: { title: "Enable or disable shared memory", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_memory_create",
  title: "Create shared memory record",
  description: "Create a user-visible record with project, machine, or session scope. Credential-like content is rejected.",
  inputSchema: objectSchema({
    connectionId: idProp,
    scope: memoryScope,
    scopeId: { type: "string", maxLength: 200 },
    title: { type: "string", minLength: 1, maxLength: 240 },
    content: { type: "string", minLength: 1, maxLength: 65536 },
    tags: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 64 } },
  }, ["connectionId", "title", "content"]),
  annotations: { title: "Create shared memory record", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_memory_search",
  title: "Search shared memory",
  description: "Search explicit shared-memory records visible to the bound workspace.",
  inputSchema: objectSchema({
    connectionId: idProp,
    query: { type: "string", maxLength: 240, default: "" },
    scope: memoryScope,
    scopeId: { type: "string", maxLength: 200 },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
    offset: { type: "integer", minimum: 0, maximum: 10000, default: 0 },
  }, ["connectionId"]),
  annotations: { title: "Search shared memory", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_memory_update",
  title: "Update shared memory",
  description: "Update a shared-memory record with an optional revision check and credential-content rejection.",
  inputSchema: objectSchema({
    connectionId: idProp,
    memoryId: { type: "string", minLength: 1, maxLength: 100 },
    title: { type: "string", minLength: 1, maxLength: 240 },
    content: { type: "string", minLength: 1, maxLength: 65536 },
    tags: { type: "array", maxItems: 32, items: { type: "string", minLength: 1, maxLength: 64 } },
    expectedRevision: { type: "integer", minimum: 1 },
  }, ["connectionId", "memoryId"]),
  annotations: { title: "Update shared memory", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_memory_delete",
  title: "Delete shared memory",
  description: "Delete a shared-memory record into a propagated tombstone. Requires confirm=true.",
  inputSchema: objectSchema({
    connectionId: idProp,
    memoryId: { type: "string", minLength: 1, maxLength: 100 },
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "memoryId", "confirm"]),
  annotations: { title: "Delete shared memory", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_memory_peer_export",
  title: "Export shared memory",
  description: "Export shared memory either as an authenticated encrypted peer bundle using REMOTE_SSH_MEMORY_SYNC_KEY, or as a readable Markdown file inside the bound workspace (default .dsh/MEMORY.md).",
  inputSchema: objectSchema({
    connectionId: idProp,
    format: { type: "string", enum: ["bundle", "markdown"], default: "bundle" },
    path: {
      ...pathProp,
      description: "Workspace-relative Markdown export path; defaults to .dsh/MEMORY.md.",
    },
  }, ["connectionId"]),
  annotations: { title: "Export shared memory", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_memory_peer_import",
  title: "Import encrypted peer memory",
  description: "Authenticate and import a peer memory bundle. Conflicting records are never silently overwritten unless resolve is explicit.",
  inputSchema: objectSchema({
    connectionId: idProp,
    bundle: { type: "object" },
    resolve: { type: "string", enum: ["abort", "local", "remote"], default: "abort" },
  }, ["connectionId", "bundle"]),
  annotations: { title: "Import encrypted peer memory", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_skill_list",
  title: "Discover remote Skills",
  description: "Discover SKILL.md files in approved workspace skill directories and report source, hash, trust, enablement, and edits.",
  inputSchema: objectSchema({
    connectionId: idProp,
  }, ["connectionId"]),
  annotations: { title: "Discover remote Skills", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_skill_read",
  title: "Read remote Skill",
  description: "Read one explicitly selected SKILL.md without treating it as a native dynamically registered host Skill.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: { type: "string", minLength: 1, maxLength: 4096 },
  }, ["connectionId", "path"]),
  annotations: { title: "Read remote Skill", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_skill_trust",
  title: "Set remote Skill trust",
  description: "Trust or disable one exact remote Skill content hash. Editing the file invalidates trust until confirmed again.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: { type: "string", minLength: 1, maxLength: 4096 },
    trusted: { type: "boolean" },
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "path", "trusted", "confirm"]),
  annotations: { title: "Set remote Skill trust", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_path_complete",
  title: "Complete remote workspace paths",
  description: "List one remote directory level for a relative or workspace-absolute path without mirroring or modifying host native @ completion.",
  inputSchema: objectSchema({
    connectionId: idProp,
    prefix: { type: "string", maxLength: 4096, default: "" },
    includeHidden: { type: "boolean", default: false },
    caseSensitive: { type: "boolean", default: true },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 40 },
  }, ["connectionId"]),
  annotations: { title: "Complete remote workspace paths", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_diagnostics_health",
  title: "Inspect remote workbench health",
  description: "Report backend capabilities, authentication provider availability, shared-transport facts, reconnect state, and active service counts without secrets.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "Inspect remote workbench health", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_forward_preview",
  title: "Build loopback service preview address",
  description: "Return a loopback-only HTTP address for an active local forward. It does not launch a browser or grant permissions.",
  inputSchema: objectSchema({
    connectionId: idProp,
    forwardId: { type: "string", minLength: 1, maxLength: 100 },
    path: { type: "string", maxLength: 4096, default: "/" },
  }, ["connectionId", "forwardId"]),
  annotations: { title: "Build loopback service preview address", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_audit_tail",
  title: "Read latest local audit records",
  description: "Read the newest local audit records by scanning rotated log files backward in bounded chunks instead of loading the complete log into memory.",
  inputSchema: objectSchema({
    limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    event: { type: "string", maxLength: 100 },
  }, []),
  annotations: { title: "Read latest local audit records", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_audit_clear",
  title: "Clear local audit records",
  description: "Clear only local plugin audit logs after explicit confirmation.",
  inputSchema: objectSchema({ confirm: { type: "boolean", const: true } }, ["confirm"]),
  annotations: { title: "Clear local audit records", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_get_policy",
  title: "Read remote session policy",
  description: "Return the effective read-only, workspace-write, or danger-full-access policy for one explicit remote workspace and describe its security boundary.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "Read remote session policy", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_set_policy",
  title: "Set remote session policy",
  description: "Set a workspace policy after sidebar confirmation using its fresh one-time approvalToken for that exact workspace and mode. confirm alone is insufficient. Read-only blocks mutation; danger-full-access grants SSH-account access.",
  inputSchema: objectSchema({
    connectionId: idProp,
    policyMode: {
      type: "string",
      enum: ["read-only", "workspace-write", "danger-full-access"],
    },
    confirm: { type: "boolean", const: true },
    approvalToken: {
      type: "string",
      minLength: 20,
      maxLength: 256,
      description: "Fresh one-time token issued only by the sidebar's user-confirmed policy control.",
    },
  }, ["connectionId", "policyMode", "confirm", "approvalToken"]),
  annotations: { title: "Set remote session policy", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_environment_info",
  title: "Inspect remote environment",
  description:
    "Query a fixed allow-list of common developer tools, versions, operating system, architecture, user, home, and active remote workspace cwd without dumping environment variables or credentials. Read-only and bounded.",
  inputSchema: objectSchema({
    connectionId: idProp,
    timeoutMs: { type: "integer", minimum: 250, maximum: 60000, default: 15000 },
  }, ["connectionId"]),
  annotations: { title: "Inspect remote environment", readOnlyHint: true, openWorldHint: false },
});

const waitTimeoutProp = {
  type: "integer",
  minimum: 1,
  maximum: 600000,
  default: 30000,
  description: "Maximum time to wait in milliseconds. Reaching this limit does not cancel the remote task.",
};

TOOL_DEFINITIONS.push({
  name: "remote_exec_wait",
  title: "Wait for background remote command",
  description:
    "Wait for an existing remote_exec_start command to reach a terminal state. Waiting never cancels the command, never retries remote work, and reports real exit code, failure, and truncation metadata when available.",
  inputSchema: objectSchema({
    connectionId: idProp,
    execId: execIdProp,
    timeoutMs: waitTimeoutProp,
  }, ["connectionId", "execId"]),
  annotations: { title: "Wait for background remote command", readOnlyHint: true, openWorldHint: false },
});

const copyPathProp = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  description: "Path relative to the bound remote workspace root.",
};

TOOL_DEFINITIONS.push({
  name: "remote_copy_path",
  title: "Copy remote file or directory",
  description:
    "Copy a workspace file or directory. Files use atomic temp-and-rename; overwrites require confirm and expectedTargetRevision. Directories require recursive and reject symlinks unless skipSymlinks.",
  inputSchema: objectSchema({
    connectionId: idProp,
    source: copyPathProp,
    target: copyPathProp,
    recursive: { type: "boolean", default: false },
    createParents: { type: "boolean", default: true },
    overwrite: { type: "boolean", default: false },
    confirm: { type: "boolean" },
    expectedTargetRevision: { type: "string", minLength: 1, maxLength: 128 },
    skipSymlinks: { type: "boolean", default: false },
    verifySource: { type: "boolean", default: true },
    maxBytes: { type: "integer", minimum: 1, maximum: 34359738368, default: 268435456 },
    maxEntries: { type: "integer", minimum: 1, maximum: 100000, default: 50000 },
    maxDepth: { type: "integer", minimum: 0, maximum: 50, default: 20 },
  }, ["connectionId", "source", "target"]),
  annotations: {
    title: "Copy remote file or directory",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_edit_batch",
  title: "Apply atomic batch edits to remote file",
  description:
    "Atomically apply 1-64 ordered literal replacements to one text file. Each edit defaults to one exact match; any failure leaves the file unchanged. Supports expectedRevision.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    expectedRevision: { type: ["string", "null"] },
    encoding: { type: "string", minLength: 1, maxLength: 64, default: "utf8" },
    replacements: {
      type: "array",
      minItems: 1,
      maxItems: 64,
      items: objectSchema({
        oldText: { type: "string", minLength: 1, maxLength: 2097152 },
        newText: { type: "string", maxLength: 2097152 },
        replaceAll: { type: "boolean", default: false },
        count: { type: "integer", minimum: 1, maximum: 10000 },
      }, ["oldText", "newText"]),
    },
  }, ["connectionId", "path", "replacements"]),
  annotations: {
    title: "Apply atomic batch edits to remote file",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

const gitReadOptions = {
  timeoutMs: { type: "integer", minimum: 1000, maximum: 60000, default: 15000 },
  maxOutputBytes: { type: "integer", minimum: 1024, maximum: 8388608, default: 1048576 },
  checkoutPath: { type: "string", minLength: 1, maxLength: 4096 },
};

TOOL_DEFINITIONS.push({
  name: "remote_git_show",
  title: "Read file from Git revision",
  description:
    "Read a UTF-8 file blob from one resolved Git commit into a read-only result. Supports a 1-based line range, marks binaries and non-UTF-8 data, and reports size truncation. Never writes the working tree or indexes.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    revision: { type: "string", minLength: 1, maxLength: 200, default: "HEAD" },
    startLine: { type: "integer", minimum: 1, maximum: 10000000 },
    endLine: { type: "integer", minimum: 1, maximum: 10000000 },
    ...gitReadOptions,
  }, ["connectionId", "path"]),
  annotations: { title: "Read file from Git revision", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_git_blame",
  title: "Read Git blame",
  description:
    "Read bounded line-level blame metadata for one workspace file at an optional revision. Returns commit, author, timestamp, summary, and line text without external diff or textconv processing.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    revision: { type: "string", minLength: 1, maxLength: 200 },
    startLine: { type: "integer", minimum: 1, maximum: 10000000, default: 1 },
    maxLines: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    ...gitReadOptions,
  }, ["connectionId", "path"]),
  annotations: { title: "Read Git blame", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_directory_usage",
  title: "Measure remote directory usage",
  description:
    "Compute bounded, directory usage (default depth 4, use maxDepth 0 for direct children) inside the active remote workspace with configurable depth and entry limits. Symlinks are never followed. Partial permission errors and truncation are reported explicitly.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    maxDepth: { type: "integer", minimum: 0, maximum: 8, default: 4 },
    maxEntries: { type: "integer", minimum: 1, maximum: 100000, default: 5000 },
    maxTop: { type: "integer", minimum: 1, maximum: 100, default: 20 },
  }, ["connectionId"]),
  annotations: { title: "Measure remote directory usage", readOnlyHint: true, openWorldHint: false },
});

const workspaceIdProp = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description: "Workspace id; may replace connectionId.",
};

for (const definition of TOOL_DEFINITIONS) {
  if (definition.inputSchema?.properties && !definition.inputSchema.properties.workspaceId) {
    definition.inputSchema.properties.workspaceId = workspaceIdProp;
  }
}

for (const definition of TOOL_DEFINITIONS) {
  if (!(toolRegistration(definition.name)?.scope === "workspace")) continue;
  const required = Array.isArray(definition.inputSchema.required)
    ? definition.inputSchema.required
    : [];
  const baseRequired = required.filter((key) => key !== "connectionId");
  definition.inputSchema.required = baseRequired;
  definition.inputSchema.anyOf = [
    { required: [...baseRequired, "connectionId"] },
    { required: [...baseRequired, "workspaceId"] },
  ];
  if (["remote_git_status", "remote_git_diff", "remote_exec", "remote_exec_start",
    "remote_exec_status", "remote_exec_cancel", "remote_exec_log", "remote_exec_wait"].includes(definition.name)) {
    definition.inputSchema.properties.details = { type: "boolean", default: false };
  }
}

TOOL_DEFINITIONS.push({
  name: "remote_list_workspaces",
  title: "List remote workspaces",
  description: "List saved remote workspaces with connection ids and shared connection status.",
  inputSchema: objectSchema({ details: { type: "boolean", default: false } }, []),
  annotations: { title: "List remote workspaces", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_add_workspace",
  title: "Add remote workspace",
  description: "Save an absolute remote directory as a workspace under an existing SSH connection profile.",
  inputSchema: objectSchema({
    connectionId: idProp,
    root: pathProp,
    name: { type: "string", maxLength: 100 },
  }, ["connectionId", "root"]),
  annotations: { title: "Add remote workspace", readOnlyHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_remove_workspace",
  title: "Remove remote workspace",
  description: "Remove a saved non-default workspace without deleting remote files or closing shared connections.",
  inputSchema: objectSchema({
    workspaceId: idProp,
    confirm: { type: "boolean", const: true },
  }, ["workspaceId", "confirm"]),
  annotations: {
    title: "Remove remote workspace",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_workspace_preferences",
  title: "Workspace preferences",
  description: "Pin a saved workspace locally or record a user visit. Never connects to SSH.",
  inputSchema: objectSchema({
    workspaceId: idProp, pinned: { type: "boolean" }, visited: { type: "boolean", const: true },
    readView: { type: "boolean", const: true },
    view: objectSchema({
      restore: { enum: ["off", "tree", "files"] },
      width: { enum: ["auto", "narrow", "wide"] },
      favorites: { type: "array", maxItems: 32, items: objectSchema({
        path: pathProp, directory: { type: "boolean" },
      }, ["path", "directory"]) },
      commands: { type: "array", maxItems: 16, items: objectSchema({
        label: { type: "string", minLength: 1, maxLength: 80 }, cwd: pathProp,
        command: { type: "string", minLength: 1, maxLength: 2048, pattern: "^[^\\r\\n\\x00]+$" },
      }, ["label", "command", "cwd"]) },
      session: objectSchema({
        dirs: { type: "array", maxItems: 24, items: pathProp },
        files: { type: "array", maxItems: 8, items: pathProp },
        recent: { type: "array", maxItems: 30, items: pathProp },
        queries: { type: "array", maxItems: 8, items: { type: "string", maxLength: 200 } },
        active: { type: "string", maxLength: 4096 }, source: { type: "boolean" },
        cursor: { type: "integer", minimum: 0 }, scroll: { type: "integer", minimum: 0 },
        treeScroll: { type: "integer", minimum: 0 },
      }),
    }),

  }, ["workspaceId"]),
  annotations: { title: "Workspace preferences", readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_close_workspace",
  title: "Close remote workspace view",
  description:
    "Close a workspace runtime view, release only its terminals and resources, and disconnect the shared SSH transport only when no other workspace retains that connection. Saved configuration and remote files are unchanged.",
  inputSchema: objectSchema({
    workspaceId: idProp,
    confirm: { type: "boolean", const: true },
  }, ["workspaceId", "confirm"]),
  annotations: {
    title: "Close remote workspace view",
    readOnlyHint: false,
    destructiveHint: false,
    openWorldHint: false,
  },
});

function freezeSchema(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freezeSchema(child);
  return Object.freeze(value);
}

const APP_ONLY_META = Object.freeze({
  ui: Object.freeze({ visibility: Object.freeze(["app"]) }),
});
const directInternalNames = new Set(DIRECT_INTERNAL_TOOL_NAMES);

const toolNames = new Set();
for (const definition of TOOL_DEFINITIONS) {
  if (toolNames.has(definition.name)) {
    throw new Error(`Duplicate tool definition: ${definition.name}`);
  }
  if (definition.annotations) delete definition.annotations.title;
  if (directInternalNames.has(definition.name)) {
    definition._meta = APP_ONLY_META;
  }
  toolNames.add(definition.name);
  freezeSchema(definition);
}
Object.freeze(TOOL_DEFINITIONS);

const modelToolNames = new Set(MODEL_VISIBLE_TOOL_NAMES);
if (modelToolNames.size !== MODEL_VISIBLE_TOOL_NAMES.length) {
  throw new Error("Duplicate model-visible tool name");
}
for (const name of modelToolNames) {
  if (!toolNames.has(name)) throw new Error(`Unknown model-visible tool: ${name}`);
}

if (directInternalNames.size !== DIRECT_INTERNAL_TOOL_NAMES.length) {
  throw new Error("Duplicate internal tool name");
}
for (const name of directInternalNames) {
  if (!toolNames.has(name)) throw new Error(`Unknown internal tool: ${name}`);
  if (modelToolNames.has(name)) throw new Error(`Tool cannot be both model-visible and internal-only: ${name}`);
}

const genericToolDefinitions = Object.entries(ACTION_TOOLS).map(([name, actions]) => {
  const actionNames = Object.keys(actions);
  if (actionNames.length === 0) throw new Error(`Tool action group is empty: ${name}`);
  if (toolNames.has(name)) throw new Error(`Grouped tool name conflicts with an existing tool: ${name}`);
  for (const handlerName of Object.values(actions)) {
    if (!toolNames.has(handlerName)) {
      throw new Error(`Grouped tool ${name} references an unknown handler: ${handlerName}`);
    }
  }
  const definition = {
    name,
    title: name.replaceAll("_", " "),
    description: `Internal grouped tool. Actions: ${actionNames.join(", ")}.`,
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: actionNames },
        connectionId: idProp,
        workspaceId: workspaceIdProp,
      },
      required: ["action"],
      additionalProperties: true,
    },
    annotations: { readOnlyHint: false, openWorldHint: false },
    _meta: APP_ONLY_META,
  };
  freezeSchema(definition);
  return Object.freeze(definition);
});

export const MCP_TOOL_DEFINITIONS = Object.freeze([
  ...TOOL_DEFINITIONS.filter(
    (definition) => modelToolNames.has(definition.name) || directInternalNames.has(definition.name),
  ),
  ...genericToolDefinitions,
]);

export const MODEL_TOOL_DEFINITIONS = Object.freeze(
  MCP_TOOL_DEFINITIONS.filter((definition) => modelToolNames.has(definition.name)),
);

export const INTERNAL_TOOL_DEFINITIONS = Object.freeze(
  MCP_TOOL_DEFINITIONS.filter((definition) => !modelToolNames.has(definition.name)),
);
