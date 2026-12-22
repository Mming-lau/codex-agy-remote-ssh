import { RemoteError, errorResult } from "./errors.mjs";
import { createHash } from "node:crypto";
import { UI_TOOL_META } from "./ui-resource.mjs";
import { listSshConfigAliases, scanSshConfigAliases } from "./ssh-config.mjs";
import { GitService } from "./git.mjs";
import { TransferService } from "./transfers.mjs";
import { SearchJobService } from "./search-jobs.mjs";
import { ExecJobService } from "./exec-jobs.mjs";
import { MirrorService } from "./mirrors.mjs";
import { ForwardService } from "./forwards.mjs";
import { AuditLog } from "./audit.mjs";
import { MemoryService } from "./memory.mjs";
import { SkillService } from "./skills.mjs";
import { CompletionService } from "./completion.mjs";
import { DiagnosticService } from "./diagnostics.mjs";
import { RemoteSupervisorService } from "./remote-supervisor.mjs";
import { SnapshotService } from "./snapshots.mjs";
import { RemoteResourceService } from "./remote-resources.mjs";
import { LspService } from "./lsp.mjs";
import { RemoteEnvironmentService } from "./environment-info.mjs";
import { RemoteInspectionService } from "./remote-inspection.mjs";
import { assertToolAllowed, describePolicy, normalizePolicyMode } from "./remote-policy.mjs";
import { validateToolInput } from "./input-validation.mjs";

const idProp = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description: "Connection id returned by remote_list_connections.",
};

const pathProp = {
  type: "string",
  minLength: 1,
  maxLength: 4096,
  description: "Path relative to the remote workspace root.",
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
const pathSchema = objectSchema(pathProps, ["connectionId", "path"]);

export const TOOL_DEFINITIONS = [];

TOOL_DEFINITIONS.push({
  name: "remote_open_workbench",
  title: "Open Remote SSH Workbench",
  description: "Open the Remote SSH file tree and editor in the Codex sidebar.",
  inputSchema: objectSchema({ connectionId: idProp, path: pathProp }, []),
  annotations: { title: "Open Remote SSH Workbench", readOnlyHint: true, openWorldHint: false },
  _meta: UI_TOOL_META,
});

TOOL_DEFINITIONS.push({
  name: "remote_stat",
  title: "Stat remote path",
  description: "Get type, size, modification time, and permissions for a remote path.",
  inputSchema: pathSchema,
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
    "Create or replace a remote file with an atomic same-directory replacement. Text uses the requested encoding (UTF-8 by default, GBK and other bundled iconv-lite encodings supported), while base64 writes verified bytes. Missing parent directories are created by default. Pass expectedRevision to prevent concurrent changes, or null to require a new file. Writes are restricted to the workspace root.",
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
      mkdir: { type: "boolean", description: "DSH-compatible alias for createParents; defaults to true." },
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
    "Apply an atomic literal text replacement to an existing remote file under the workspace write lock, using UTF-8 or a requested bundled encoding. Accepts oldText/old/old_string and newText/new/new_string; file_path is accepted as an alias for path. By default the old text must match exactly once; count replaces the first N occurrences and replaceAll replaces all occurrences. Pass expectedRevision to protect concurrent changes. The operation never adds or normalizes line endings.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: pathProp,
      filePath: pathProp,
      file_path: pathProp,
      oldText: { type: "string", minLength: 1 },
      old: { type: "string", minLength: 1 },
      old_string: { type: "string", minLength: 1 },
      newText: { type: "string" },
      new: { type: "string" },
      new_string: { type: "string" },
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
    ["connectionId"],
  ),
  annotations: {
    title: "Edit remote text file",
    readOnlyHint: false,
    destructiveHint: true,
    openWorldHint: false,
  },
});

TOOL_DEFINITIONS.push({
  name: "remote_append",
  title: "Append to remote text file",
  description:
    "Append an atomic literal string in the requested bundled text encoding without adding a newline or changing BOM/line endings. Creates a missing file and its parent directories by default; set createIfMissing=false to require an existing file. Pass expectedRevision to protect concurrent changes.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: pathProp,
      content: { type: "string", minLength: 1 },
      encoding: {
        type: "string",
        minLength: 1,
        maxLength: 64,
        default: "utf8",
        description: "Text encoding used to append the file, for example utf8 or gbk.",
      },
      expectedRevision: { type: ["string", "null"] },
      createIfMissing: { type: "boolean", default: true },
      createParents: { type: "boolean", default: true },
    },
    ["connectionId", "path", "content"],
  ),
  annotations: {
    title: "Append to remote text file",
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
  description: "Rename or move a file or directory within the remote workspace root. Accepts dest as an alias for target and creates missing destination parents by default without overwriting existing paths.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      source: pathProp,
      target: pathProp,
      path: pathProp,
      dest: pathProp,
      createParents: { type: "boolean", default: true },
      overwrite: { type: "boolean", default: false },
    },
    ["connectionId"],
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

TOOL_DEFINITIONS.push({
  name: "remote_search",
  title: "Search remote workspace",
  description: "Search remote file names and text contents below a directory with literal or regular-expression patterns, basename globs, optional context lines, and bounded cancellable traversal without downloading a mirror.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      query: { type: "string", minLength: 1, maxLength: 200 },
      pattern: { type: "string", minLength: 1, maxLength: 200, description: "DSH-compatible alias for query." },
      patternSyntax: {
        type: "string",
        enum: ["literal", "regex"],
        description: "How the query is interpreted. DSH pattern calls default to regex; query calls default to literal.",
      },
      glob: { type: "string", minLength: 1, maxLength: 240, description: "Optional basename glob filter such as *.ts." },
      contextLines: { type: "integer", minimum: 0, maximum: 10, default: 0 },
      path: pathProp,
      mode: { type: "string", enum: ["names", "content", "both"], default: "both" },
      caseSensitive: { type: "boolean", default: false },
      ignoreCase: { type: "boolean", description: "DSH-compatible inverse of caseSensitive; true by default." },
      includeHidden: { type: "boolean", default: false },
      maxResults: { type: "integer", minimum: 1, maximum: 200, default: 50 },
      maxMatches: { type: "integer", minimum: 1, maximum: 200, description: "DSH-compatible alias for maxResults." },
      maxDepth: { type: "integer", minimum: 1, maximum: 20, default: 8 },
      maxFileBytes: { type: "integer", minimum: 1, maximum: 67108864 },
      maxEntries: { type: "integer", minimum: 1, maximum: 100000, default: 5000 },
      maxContentBytes: { type: "integer", minimum: 1, maximum: 268435456, default: 33554432 },
      contentConcurrency: { type: "integer", minimum: 1, maximum: 8, default: 4 },
      offset: { type: "integer", minimum: 0, maximum: 10000, default: 0 },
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
        description: "Use ripgrep on POSIX hosts when it can preserve the requested search semantics; fall back to bounded SFTP search automatically.",
      },
      maxDurationMs: { type: "integer", minimum: 1000, maximum: 120000, default: 15000 },
    },
    ["connectionId"],
  ),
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
    "Start a cancellable, bounded remote name/content search as a background job with literal or regular-expression matching, basename globs, and context lines. The job is bound to the explicit workspace and reports progress, partial results, ignored-entry counts, pagination, cancellation, and retry state.",
  inputSchema: objectSchema({
    connectionId: idProp,
    query: { type: "string", minLength: 1, maxLength: 200 },
    pattern: { type: "string", minLength: 1, maxLength: 200, description: "DSH-compatible alias for query." },
      patternSyntax: {
        type: "string",
        enum: ["literal", "regex"],
        description: "How the query is interpreted. DSH pattern calls default to regex; query calls default to literal.",
      },
      glob: { type: "string", minLength: 1, maxLength: 240, description: "Optional basename glob filter such as *.ts." },
      contextLines: { type: "integer", minimum: 0, maximum: 10, default: 0 },
    path: pathProp,
    mode: { type: "string", enum: ["names", "content", "both"], default: "both" },
    caseSensitive: { type: "boolean", default: false },
    ignoreCase: { type: "boolean", description: "DSH-compatible inverse of caseSensitive; true by default." },
    includeHidden: { type: "boolean", default: false },
    maxResults: { type: "integer", minimum: 1, maximum: 200, default: 200 },
    maxMatches: { type: "integer", minimum: 1, maximum: 200, description: "DSH-compatible alias for maxResults." },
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
      description: "Use ripgrep on POSIX hosts when available; the background job falls back to bounded SFTP search automatically.",
    },
    maxDurationMs: { type: "integer", minimum: 1000, maximum: 120000, default: 15000 },
  }, ["connectionId"]),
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
  name: "remote_inspect_ssh_config",
  title: "Inspect SSH config alias",
  description:
    "Resolve host, port, user, identity files, and agent use for an alias using OpenSSH config without connecting.",
  inputSchema: objectSchema(
    {
      alias: { type: "string", minLength: 1, maxLength: 255 },
    },
    ["alias"],
  ),
  annotations: { title: "Inspect SSH config alias", readOnlyHint: true, openWorldHint: false },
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
  description: "List direct children of a remote directory inside the configured workspace root.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
      path: pathProp,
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
  description: "Read a remote text or binary file with a size limit and SHA-256 revision. Text can use UTF-8, GBK, Big5, UTF-16, and other bundled iconv-lite labels; base64 returns raw bytes. Optional 1-based startLine/endLine/maxLines paging works for text encodings.",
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
    "Execute a command on the SSH server in the bound workspace by default. Returns the real exit code, bounded stdout/stderr tails, duration, timeout/cancel state, and failure reason. Use shell mode for a shell command or argv mode for an executable plus arguments. Set pty=true to allocate a real one-shot remote PTY.",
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
      run_in_background: {
        type: "boolean",
        description: "Start the command through the bounded background job service.",
      },
      promoteOnTimeout: {
        type: "boolean",
        description: "DSH-compatible option; Codex uses explicit remote_exec_start jobs rather than automatic promotion.",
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
    "Read exit code, signal, duration, timeout/cancel/disconnect state, output byte counts, bounded status tails, and ring-log truncation metadata for a background command.",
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

const detachedJobIdProp = {
  type: "string",
  pattern: "^job_[A-Za-z0-9_-]{1,80}$",
  maxLength: 84,
  description: "Detached supervisor job id returned by remote_job_start.",
};

const snapshotIdProp = {
  type: "string",
  pattern: "^snap_[A-Za-z0-9_-]{1,80}$",
  maxLength: 86,
  description: "Remote snapshot id returned by remote_snapshot_create or remote_snapshot_list.",
};

TOOL_DEFINITIONS.push({
  name: "remote_job_start",
  title: "Start detached remote job",
  description: "Start a shell command in a detached POSIX supervisor on the remote host. The job survives SSH and plugin exits, writes a bounded merged log, supports explicit cancellation and timeout, and runs in the bound workspace root unless cwd is provided. Requires python3 on the remote host.",
  inputSchema: objectSchema({
    connectionId: idProp,
    command: { type: "string", minLength: 1, maxLength: 8192 },
    label: { type: "string", maxLength: 200 },
    timeoutSeconds: { type: "integer", minimum: 1, maximum: 604800, default: 86400 },
    cwd: pathProp,
  }, ["connectionId", "command"]),
  annotations: { title: "Start detached remote job", readOnlyHint: false, openWorldHint: true },
});

TOOL_DEFINITIONS.push({
  name: "remote_job_status",
  title: "Read detached remote job status",
  description: "Read status, exit code, byte count, truncation state, and heartbeat for one detached remote job.",
  inputSchema: objectSchema({ connectionId: idProp, jobId: detachedJobIdProp }, ["connectionId", "jobId"]),
  annotations: { title: "Read detached remote job status", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_job_log",
  title: "Read detached remote job log",
  description: "Read one bounded base64 chunk from the merged detached-job log using a byte offset. Logs are capped at 8 MiB on the remote host and truncation is reported.",
  inputSchema: objectSchema({
    connectionId: idProp,
    jobId: detachedJobIdProp,
    offset: { type: "integer", minimum: 0, maximum: 8388608, default: 0 },
  }, ["connectionId", "jobId"]),
  annotations: { title: "Read detached remote job log", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_job_cancel",
  title: "Cancel detached remote job",
  description: "Request cancellation of one detached remote job. The supervisor sends TERM to the process group and escalates to KILL after three seconds.",
  inputSchema: objectSchema({ connectionId: idProp, jobId: detachedJobIdProp }, ["connectionId", "jobId"]),
  annotations: { title: "Cancel detached remote job", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_job_list",
  title: "List detached remote jobs",
  description: "List detached remote jobs owned by the SSH account and return compact status summaries.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "List detached remote jobs", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_job_forget",
  title: "Forget detached remote job",
  description: "Remove the local record and log of a completed detached remote job from the remote supervisor state directory. Requires confirm=true.",
  inputSchema: objectSchema({
    connectionId: idProp,
    jobId: detachedJobIdProp,
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "jobId", "confirm"]),
  annotations: { title: "Forget detached remote job", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_snapshot_create",
  title: "Create remote workspace snapshot",
  description: "Create a manual content-addressed snapshot of regular files in the current remote workspace. Git repositories use tracked plus non-ignored untracked files; otherwise safe recursive walking is used. Symlinks, large files, and configured limits are reported rather than silently ignored.",
  inputSchema: objectSchema({ connectionId: idProp, label: { type: "string", maxLength: 200 } }, ["connectionId"]),
  annotations: { title: "Create remote workspace snapshot", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_snapshot_list",
  title: "List remote workspace snapshots",
  description: "List manual snapshots belonging to the current remote workspace, newest first.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "List remote workspace snapshots", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_snapshot_inspect",
  title: "Inspect remote snapshot",
  description: "Compare a manual snapshot with current remote file hashes and return the tree revision that must be supplied to a guarded restore.",
  inputSchema: objectSchema({ connectionId: idProp, snapshotId: snapshotIdProp }, ["connectionId", "snapshotId"]),
  annotations: { title: "Inspect remote snapshot", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_snapshot_restore",
  title: "Restore remote snapshot",
  description: "Restore selected snapshot files, all snapshot files, or selected diff hunks after verifying expectedCurrentTreeRevision from a fresh inspection. Conflicts fail without writing. Requires confirm=true.",
  inputSchema: objectSchema({
    connectionId: idProp,
    snapshotId: snapshotIdProp,
    mode: { type: "string", enum: ["all", "files", "hunks"], default: "all" },
    paths: { type: "array", maxItems: 500, items: { type: "string", minLength: 1, maxLength: 4096 }, default: [] },
    hunks: { type: "array", maxItems: 100, items: { type: "integer", minimum: 0, maximum: 100000 }, default: [] },
    expectedCurrentTreeRevision: { type: "string", minLength: 16, maxLength: 128 },
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "snapshotId", "expectedCurrentTreeRevision", "confirm"]),
  annotations: { title: "Restore remote snapshot", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_snapshot_forget",
  title: "Delete remote snapshot",
  description: "Delete one completed manual snapshot record and any unreferenced content objects. Requires confirm=true.",
  inputSchema: objectSchema({
    connectionId: idProp,
    snapshotId: snapshotIdProp,
    confirm: { type: "boolean", const: true },
  }, ["connectionId", "snapshotId", "confirm"]),
  annotations: { title: "Delete remote snapshot", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_host_resources",
  title: "Sample remote host resources",
  description: "Take one bounded, non-persistent POSIX resource sample from /proc and df, with optional bounded nvidia-smi output. Reports load, memory, root filesystem, network counters, GPU data, and truncation state.",
  inputSchema: objectSchema({
    connectionId: idProp,
    timeoutMs: { type: "integer", minimum: 1000, maximum: 30000, default: 10000 },
  }, ["connectionId"]),
  annotations: { title: "Sample remote host resources", readOnlyHint: true, openWorldHint: false },
});

const lspServerProp = {
  type: "string",
  enum: ["clangd", "pylsp", "pyright", "typescript", "rust", "go", "bash", "verilog", "systemverilog"],
  description: "Optional configured language-server preset. A default is chosen from the file extension when omitted.",
};

TOOL_DEFINITIONS.push({
  name: "remote_lsp_symbols",
  title: "Query remote LSP document symbols",
  description: "On demand, start a configured language server on the POSIX remote host, open one workspace file read-only, request document symbols, and shut the server down. Requires the selected server executable to be installed remotely.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    server: lspServerProp,
    timeoutMs: { type: "integer", minimum: 1000, maximum: 120000, default: 20000 },
  }, ["connectionId", "path"]),
  annotations: { title: "Query remote LSP document symbols", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_lsp_diagnostics",
  title: "Query remote LSP diagnostics",
  description: "On demand, open one workspace file read-only in a configured remote language server and wait briefly for publishDiagnostics. An empty result with timedOut=true means no diagnostic notification arrived before the wait ended.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    server: lspServerProp,
    timeoutMs: { type: "integer", minimum: 1000, maximum: 120000, default: 20000 },
    waitMs: { type: "integer", minimum: 100, maximum: 5000, default: 1500 },
  }, ["connectionId", "path"]),
  annotations: { title: "Query remote LSP diagnostics", readOnlyHint: true, openWorldHint: false },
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
  description: "Read incremental PTY output after a sequence cursor without blocking or replaying input.",
  inputSchema: objectSchema(
    {
      terminalId: terminalIdProp,
      afterSeq: { type: "integer", minimum: 0, default: 0 },
      maxBytes: { type: "integer", minimum: 1024, maximum: 1048576, default: 131072 },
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
    "Read the active remote workspace Git repository branch, HEAD, staged, unstaged, untracked, conflicted, submodule, and mode-change entries. This tool is read-only and disables optional index locks, external diff, textconv, pager, fsmonitor, and lazy fetches.",
  inputSchema: objectSchema(
    {
      connectionId: idProp,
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
    "Read the worktree-versus-index or staged diff for the active remote workspace. Pass an optional relative file path for a single file. Results include parsed hunks with source line numbers, renames, binary and mode-change markers, large-output truncation flags, and real execution status.",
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
    "Read bounded commit history from the active remote workspace with parent hashes, refs, author, date, subject, and Git's compact graph prefix. Use skip (0-10000) to paginate; results report hasMore and nextSkip. This tool never fetches or changes refs.",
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
    "List Git worktrees for the selected repository and other explicitly saved remote workspaces on the same SSH connection. Only checkouts inside an authorized saved workspace can be queried; selecting one for Git reads does not change the active file workspace or tabs.",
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
    "Start one SSH local (-L) or reverse (-R) TCP forward for the bound workspace. Both directions default to loopback. Reverse listeners and non-loopback bind addresses require explicit confirm=true. Model-originated public listeners are rejected without that intent.",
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

TOOL_DEFINITIONS.push({
  name: "remote_transfer_status",
  title: "Inspect remote transfers",
  description: "Inspect one streamed transfer or list transfers bound to this workspace without exposing file contents.",
  inputSchema: objectSchema({
    connectionId: idProp,
    transferId: transferIdSchema,
  }, ["connectionId"]),
  annotations: { title: "Inspect remote transfers", readOnlyHint: true, openWorldHint: false },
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
  name: "remote_memory_read",
  title: "Read shared memory",
  description: "Read one explicit shared-memory record after workspace scope validation.",
  inputSchema: objectSchema({
    connectionId: idProp,
    memoryId: { type: "string", minLength: 1, maxLength: 100 },
  }, ["connectionId", "memoryId"]),
  annotations: { title: "Read shared memory", readOnlyHint: true, openWorldHint: false },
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
    includeResources: { type: "boolean", default: false },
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
  name: "remote_skill_resource",
  title: "Read remote Skill resource",
  description: "Read a bounded UTF-8 resource relative to a trusted-eligible Skill directory.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: { type: "string", minLength: 1, maxLength: 4096 },
    resource: { type: "string", minLength: 1, maxLength: 4096 },
  }, ["connectionId", "path", "resource"]),
  annotations: { title: "Read remote Skill resource", readOnlyHint: true, openWorldHint: false },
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
  description: "List one remote directory level for a relative or workspace-absolute path without mirroring or modifying Codex native @ completion.",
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
  name: "remote_audit_list",
  title: "List local audit records",
  description: "List local structured audit records. Credential values and file contents are never recorded or returned.",
  inputSchema: objectSchema({
    limit: { type: "integer", minimum: 1, maximum: 500, default: 100 },
    offset: { type: "integer", minimum: 0, maximum: 100000, default: 0 },
    event: { type: "string", maxLength: 100 },
  }, []),
  annotations: { title: "List local audit records", readOnlyHint: true, openWorldHint: false },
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
  description: "Change the effective policy for one remote workspace after the user explicitly confirms it in the sidebar. A model-supplied confirmation is insufficient: approvalToken must be the fresh one-time token issued by that sidebar control for this exact workspace and mode. Read-only rejects arbitrary commands and remote mutations; workspace-write is not an OS sandbox; danger-full-access acknowledges unrestricted SSH-account access.",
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

TOOL_DEFINITIONS.push({
  name: "remote_connection_preflight",
  title: "Preflight remote connection",
  description:
    "Connect or reuse the selected SSH profile, report backend capabilities, platform, host key and proxy phase failures, and optionally probe the remote toolchain. Returns structured failures and leaves the connection available for follow-up work.",
  inputSchema: objectSchema({
    connectionId: idProp,
    includeEnvironment: { type: "boolean", default: true },
  }, ["connectionId"]),
  annotations: { title: "Preflight remote connection", readOnlyHint: true, openWorldHint: false },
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

TOOL_DEFINITIONS.push({
  name: "remote_job_wait",
  title: "Wait for detached remote job",
  description:
    "Poll an existing detached supervisor job until it reaches a terminal state. Waiting is bounded and cancellable, and does not cancel or restart the remote job.",
  inputSchema: objectSchema({
    connectionId: idProp,
    jobId: detachedJobIdProp,
    timeoutMs: waitTimeoutProp,
    pollMs: { type: "integer", minimum: 100, maximum: 5000, default: 750 },
  }, ["connectionId", "jobId"]),
  annotations: { title: "Wait for detached remote job", readOnlyHint: true, openWorldHint: false },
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
    "Copy a remote file or directory inside the active workspace. Files are streamed to a same-directory temporary file and atomically renamed. Overwriting requires confirm=true and expectedTargetRevision; directories require recursive=true, do not overwrite, reject symlinks unless skipSymlinks=true, and enforce entry, depth, and byte limits.",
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
    "Apply up to 64 ordered literal replacements to one existing remote text file, writing only once at the end. Each oldText must match exactly once unless count or replaceAll is set. Any no-match, ambiguity, size-limit, cancellation, or revision-conflict failure leaves the remote file unchanged. Pass expectedRevision to protect concurrent edits.",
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
  name: "remote_git_compare",
  title: "Compare two Git commits",
  description:
    "Return a bounded read-only unified diff between two resolved commits, optionally limited to one workspace path. Uses --no-ext-diff and --no-textconv, marks binary/renamed/mode/submodule changes, and reports truncation.",
  inputSchema: objectSchema({
    connectionId: idProp,
    from: { type: "string", minLength: 1, maxLength: 200 },
    to: { type: "string", minLength: 1, maxLength: 200 },
    path: pathProp,
    ...gitReadOptions,
  }, ["connectionId", "from", "to"]),
  annotations: { title: "Compare two Git commits", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_terminal_list",
  title: "List remote terminal sessions",
  description:
    "List terminal metadata for the bound workspace, including terminal id, connection state, cwd, dimensions, and exit state. Never returns terminal output buffers.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "List remote terminal sessions", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_transfer_list",
  title: "List remote transfers",
  description:
    "List streamed upload and download job metadata bound to this workspace without file contents. Use these transfer ids with the existing transfer chunk, finish, cancel, or status tools.",
  inputSchema: objectSchema({ connectionId: idProp }, ["connectionId"]),
  annotations: { title: "List remote transfers", readOnlyHint: true, openWorldHint: false },
});

const lspPositionProps = {
  line: { type: "integer", minimum: 1, maximum: 10000000 },
  character: { type: "integer", minimum: 1, maximum: 10000000 },
};
const lspQueryProps = {
  connectionId: idProp,
  path: pathProp,
  server: lspServerProp,
  timeoutMs: { type: "integer", minimum: 1000, maximum: 120000, default: 20000 },
};

TOOL_DEFINITIONS.push({
  name: "remote_lsp_definition",
  title: "Find remote LSP definition",
  description:
    "Query a configured remote language server for definitions at a 1-based line and character. Results are limited to files inside the active workspace; outside locations are counted but their absolute paths are omitted. Reuses a bounded idle LSP session pool.",
  inputSchema: objectSchema({
    ...lspQueryProps,
    ...lspPositionProps,
  }, ["connectionId", "path", "line", "character"]),
  annotations: { title: "Find remote LSP definition", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_lsp_references",
  title: "Find remote LSP references",
  description:
    "Query a configured remote language server for references at a 1-based line and character. Only workspace-internal locations are returned; cancellation applies to the individual request without closing the shared session.",
  inputSchema: objectSchema({
    ...lspQueryProps,
    ...lspPositionProps,
    includeDeclaration: { type: "boolean", default: true },
  }, ["connectionId", "path", "line", "character"]),
  annotations: { title: "Find remote LSP references", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_lsp_hover",
  title: "Read remote LSP hover",
  description:
    "Query hover documentation from a configured remote language server at a 1-based line and character. Hover text is returned as inert data, bounded to 8 KiB, and marked when truncated.",
  inputSchema: objectSchema({
    ...lspQueryProps,
    ...lspPositionProps,
  }, ["connectionId", "path", "line", "character"]),
  annotations: { title: "Read remote LSP hover", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_directory_usage",
  title: "Measure remote directory usage",
  description:
    "Compute bounded, non-recursive-by-default directory usage inside the active remote workspace with configurable depth and entry limits. Symlinks are never followed. Partial permission errors and truncation are reported explicitly.",
  inputSchema: objectSchema({
    connectionId: idProp,
    path: pathProp,
    maxDepth: { type: "integer", minimum: 0, maximum: 8, default: 4 },
    maxEntries: { type: "integer", minimum: 1, maximum: 100000, default: 5000 },
    maxTop: { type: "integer", minimum: 1, maximum: 100, default: 20 },
  }, ["connectionId"]),
  annotations: { title: "Measure remote directory usage", readOnlyHint: true, openWorldHint: false },
});

TOOL_DEFINITIONS.push({
  name: "remote_process_list",
  title: "List remote processes",
  description:
    "List a bounded snapshot of remote processes with pid, parent, user where available, CPU/memory metrics, and executable name. Command lines are omitted by default; when explicitly requested they are truncated and common secret patterns are redacted.",
  inputSchema: objectSchema({
    connectionId: idProp,
    includeCommandLine: { type: "boolean", default: false },
    sort: { type: "string", enum: ["cpu", "memory", "pid"], default: "cpu" },
    maxEntries: { type: "integer", minimum: 1, maximum: 2000, default: 200 },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 60000, default: 15000 },
  }, ["connectionId"]),
  annotations: { title: "List remote processes", readOnlyHint: true, openWorldHint: false },
});

const workspaceIdProp = {
  type: "string",
  minLength: 1,
  maxLength: 64,
  description:
    "Explicit workspace id from remote_list_workspaces. It may be used instead of connectionId; if both are supplied they must identify the same workspace profile.",
};

for (const definition of TOOL_DEFINITIONS) {
  if (definition.inputSchema?.properties && !definition.inputSchema.properties.workspaceId) {
    definition.inputSchema.properties.workspaceId = workspaceIdProp;
  }
}

const CONNECTION_TARGET_TOOLS = new Set([
  "remote_stat",
  "remote_write_file",
  "remote_edit",
  "remote_append",
  "remote_create_directory",
  "remote_move_path",
  "remote_delete_path",
  "remote_search",
  "remote_search_start",
  "remote_search_status",
  "remote_search_cancel",
  "remote_search_retry",
  "remote_connect",
  "remote_disconnect",
  "remote_trust_host_key",
  "remote_list_directory",
  "remote_browse_directories",
  "remote_read_file",
  "remote_connection_status",
  "remote_reconnect",
  "remote_cancel_reconnect",
  "remote_exec",
  "remote_exec_start",
  "remote_exec_status",
  "remote_exec_log",
  "remote_exec_cancel",
  "remote_exec_list",
  "remote_job_start",
  "remote_job_status",
  "remote_job_log",
  "remote_job_cancel",
  "remote_job_list",
  "remote_job_forget",
  "remote_snapshot_create",
  "remote_snapshot_list",
  "remote_snapshot_inspect",
  "remote_snapshot_restore",
  "remote_snapshot_forget",
  "remote_host_resources",
  "remote_lsp_symbols",
  "remote_lsp_diagnostics",
  "remote_get_policy",
  "remote_set_policy",
  "remote_terminal_create",
  "remote_check_changes",
  "remote_git_status",
  "remote_git_diff",
  "remote_git_log",
  "remote_git_branches",
  "remote_git_checkouts",
  "remote_mirror_create",
  "remote_mirror_status",
  "remote_mirror_pull",
  "remote_mirror_push",
  "remote_mirror_preview",
  "remote_mirror_resolve",
  "remote_mirror_remove",
  "remote_mirror_watch",
  "remote_forward_start",
  "remote_forward_stop",
  "remote_forward_restart",
  "remote_forward_list",
  "remote_forward_preview",
  "remote_memory_status",
  "remote_memory_enable",
  "remote_memory_create",
  "remote_memory_search",
  "remote_memory_read",
  "remote_memory_update",
  "remote_memory_delete",
  "remote_memory_peer_export",
  "remote_memory_peer_import",
  "remote_skill_list",
  "remote_skill_read",
  "remote_skill_resource",
  "remote_skill_trust",
  "remote_path_complete",
  "remote_diagnostics_health",
  "remote_transfer_upload_start",
  "remote_transfer_upload_chunk",
  "remote_transfer_upload_finish",
  "remote_transfer_download_start",
  "remote_transfer_download_read",
  "remote_transfer_download_finish",
  "remote_transfer_cancel",
  "remote_transfer_status",
  "remote_environment_info",
  "remote_connection_preflight",
  "remote_exec_wait",
  "remote_job_wait",
  "remote_copy_path",
  "remote_edit_batch",
  "remote_git_show",
  "remote_git_blame",
  "remote_git_compare",
  "remote_terminal_list",
  "remote_transfer_list",
  "remote_lsp_definition",
  "remote_lsp_references",
  "remote_lsp_hover",
  "remote_directory_usage",
  "remote_process_list",
]);

for (const definition of TOOL_DEFINITIONS) {
  if (!CONNECTION_TARGET_TOOLS.has(definition.name)) continue;
  const required = Array.isArray(definition.inputSchema.required)
    ? definition.inputSchema.required
    : [];
  const baseRequired = required.filter((key) => key !== "connectionId");
  definition.inputSchema.required = baseRequired;
  definition.inputSchema.anyOf = [
    { required: [...baseRequired, "connectionId"] },
    { required: [...baseRequired, "workspaceId"] },
  ];
}

TOOL_DEFINITIONS.push({
  name: "remote_list_workspaces",
  title: "List remote workspaces",
  description: "List saved remote workspaces with connection ids and shared connection status.",
  inputSchema: objectSchema({}, []),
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

const toolNames = new Set();
for (const definition of TOOL_DEFINITIONS) {
  if (toolNames.has(definition.name)) {
    throw new Error(`Duplicate tool definition: ${definition.name}`);
  }
  toolNames.add(definition.name);
  freezeSchema(definition);
}
Object.freeze(TOOL_DEFINITIONS);

export class WorkbenchTools {
  constructor({
    manager,
    configStore,
    sshAliases = scanSshConfigAliases,
    audit = null,
    credentialStore = null,
    operatorApprovals = null,
    env = process.env,
  }) {
    this.manager = manager;
    this.store = configStore || manager.store;
    this.sshAliases = sshAliases;
    this.sshConfigCache = null;
    this.audit = audit || new AuditLog({ dataDir: this.store.dataDirectory });
    this.operatorApprovals = operatorApprovals;
    this.git = new GitService({ manager });
    this.transfers = new TransferService({ manager });
    this.searchJobs = new SearchJobService({ manager });
    this.execJobs = new ExecJobService({ manager });
    this.remoteSupervisor = new RemoteSupervisorService({ manager });
    this.snapshots = new SnapshotService({ manager });
    this.resources = new RemoteResourceService({ manager });
    this.lsp = new LspService({ manager });
    this.environment = new RemoteEnvironmentService({ manager });
    this.inspection = new RemoteInspectionService({ manager });
    this.memory = new MemoryService({
      dataDir: this.store.dataDirectory,
      env,
      audit: this.audit,
    });
    this.skills = new SkillService({
      manager,
      dataDir: this.store.dataDirectory,
      audit: this.audit,
    });
    this.completions = new CompletionService({ manager });
    this.mirrors = new MirrorService({
      manager,
      store: this.store,
      transfers: this.transfers,
      audit: this.audit,
    });
    this.forwards = new ForwardService({ manager, audit: this.audit });
    this.diagnostics = new DiagnosticService({
      manager,
      credentialStore: credentialStore || manager.credentialStore || null,
      audit: this.audit,
      transfers: this.transfers,
      searchJobs: this.searchJobs,
      execJobs: this.execJobs,
      mirrors: this.mirrors,
      forwards: this.forwards,
      memory: this.memory,
      skills: this.skills,
    });
    this.auditLifecycleUnsubscribe = manager.onLifecycle?.((event) => {
      if (event.type === "connected") {
        void this.audit.record("ssh.connection", {
          result: "connected",
          connectionId: event.connectionId || event.session?.connectionId || null,
          backend: event.session?.backend || event.backend || null,
          capabilities: {
            sftp: event.session?.capabilities?.sftp !== false,
            exec: event.session?.capabilities?.exec !== false,
            pty: event.session?.capabilities?.pty !== false,
            ptyResize: event.session?.capabilities?.ptyResize === true,
            interactiveAuth: event.session?.capabilities?.interactiveAuth === true,
            sharedTransport: event.session?.capabilities?.sharedTransport === true,
            sharedChannels: Array.isArray(event.session?.capabilities?.sharedChannels)
              ? [...event.session.capabilities.sharedChannels]
              : [],
          },
          interactiveAuth: event.session?.capabilities?.interactiveAuth === true,
          reconnected: event.reconnected === true,
        });
      } else if (event.type === "connectionFailed") {
        void this.audit.record("ssh.connection", {
          result: "failed",
          connectionId: event.connectionId || null,
          errorCode: event.errorCode || "SSH_CONNECTION_FAILED",
          phase: event.phase || null,
          stage: event.stage || null,
          backend: event.backend || null,
          authenticationFailure: event.errorCode === "SSH_AUTH_FAILED" ||
            event.errorCode === "SSH_KEY_PASSPHRASE_INVALID" ||
            event.errorCode === "AUTH_TIMEOUT",
          hostKeyFailure: event.errorCode === "HOST_KEY_MISMATCH" ||
            event.errorCode === "HOST_KEY_UNKNOWN" ||
            event.errorCode === "HOST_KEY_VERIFICATION_FAILED",
          retryScheduled: event.retryScheduled === true,
        });
      } else if (event.type === "disconnected") {
        void this.audit.record("ssh.connection", {
          result: "disconnected",
          connectionId: event.connectionId || null,
          manual: event.manual === true,
        });
      }
    }) || (() => {});
  }

  close() {
    this.auditLifecycleUnsubscribe?.();
    this.searchJobs.close();
    this.execJobs.close();
    this.forwards.close();
    const lspClosed = this.lsp.close?.();
    const mirrorsClosed = this.mirrors.close();
    return Promise.allSettled([Promise.resolve(lspClosed), Promise.resolve(mirrorsClosed)]);
  }

  list() {
    return TOOL_DEFINITIONS;
  }

  async call(name, args = {}, context = {}) {
    try {
      if (args !== undefined && args !== null && (typeof args !== "object" || Array.isArray(args))) {
        throw new RemoteError("INVALID_ARGUMENT", "Tool arguments must be an object");
      }
      const input = args || {};
      const definition = TOOL_DEFINITIONS.find((item) => item.name === name);
      if (definition) {
        try {
          validateToolInput(definition.inputSchema, input);
        } catch (error) {
          const missingTarget = error?.code === "INVALID_ARGUMENT" &&
            error?.details?.keyword === "anyOf" &&
            Array.isArray(definition.inputSchema?.anyOf) &&
            !input.workspaceId &&
            !input.connectionId;
          if (!missingTarget) throw error;
          // _resolveTarget reports the stable TARGET_REQUIRED error before any handler runs.
        }
      }
      const result = await this._dispatch(name, input, context);
      return {
        isError: false,
        content: [{ type: "text", text: "OK" }],
        structuredContent: result,
      };
    } catch (error) {
      return errorResult(error);
    }
  }

  async _dispatch(name, input, context) {
    const targetId = await this._resolveTarget(name, input);
    let policyMode = null;
    if (targetId) {
      policyMode = typeof this.store.getWorkspacePolicy === "function"
        ? await this.store.getWorkspacePolicy(targetId)
        : "workspace-write";
      assertToolAllowed(policyMode, name);
    }
    if (name === "remote_open_workbench") {
      return {
        opened: true,
        connectionId: input.connectionId || null,
        path: input.path || null,
      };
    }
    if (name === "remote_list_connections") {
      return this.manager.listConnections();
    }
    if (name === "remote_list_workspaces") {
      return this.manager.listWorkspaces();
    }
    if (name === "remote_add_workspace") {
      const workspace = await this.store.addWorkspace(input);
      return { workspace, created: !workspace.existing };
    }
    if (name === "remote_remove_workspace") {
      requireConfirm(input);
      return this.store.removeWorkspace(input.workspaceId);
    }
    if (name === "remote_close_workspace") {
      requireConfirm(input);
      this.execJobs.abortWorkspace(input.workspaceId);
      await this.lsp.closeWorkspace(input.workspaceId);
      await this.forwards.closeWorkspace(input.workspaceId);
      this.mirrors.watchStop(input.workspaceId);
      for (const job of [...this.searchJobs.jobs.values()]) {
        if (job.workspaceId === input.workspaceId) this.searchJobs.cancel(job.id);
      }
      for (const transfer of [...this.transfers.jobs.values()]) {
        if (transfer.workspaceId === input.workspaceId && transfer.state === "active") {
          await this.transfers.cancel(transfer.id).catch(() => {});
        }
      }
      return this.manager.closeWorkspace(input.workspaceId);
    }
    if (name === "remote_add_connection") {
      return { connection: await this.store.addConnection(input), created: true };
    }
    if (name === "remote_update_connection") {
      await this.store.getConnection(input.connectionId);
      await this.manager.disconnect(input.connectionId);
      const connection = await this.store.updateConnection(input.connectionId, input);
      return { connection, updated: true };
    }
    if (name === "remote_remove_connection") {
      requireConfirm(input);
      await this.store.getConnection(input.connectionId);
      await this.manager.disconnect(input.connectionId);
      return this.store.removeConnection(input.connectionId);
    }
    if (name === "remote_clear_saved_credentials") {
      requireConfirm(input);
      await this.store.getConnection(input.connectionId);
      const result = await this.manager.clearSavedCredentials(input.connectionId);
      await this.audit.record("credential.clear", {
        connectionId: input.connectionId,
        removed: Number(result?.removed || 0),
      });
      return {
        connectionId: input.connectionId,
        cleared: true,
        removed: Number(result?.removed || 0),
      };
    }
    if (name === "remote_list_ssh_config") {
      try {
        const scanned = await this.sshAliases();
        const result = Array.isArray(scanned)
          ? {
              aliases: [...scanned],
              truncated: false,
              reasons: [],
              fingerprint: createHash("sha256").update(JSON.stringify(scanned)).digest("hex"),
            }
          : {
              ...scanned,
              aliases: Array.isArray(scanned?.aliases) ? [...scanned.aliases] : [],
            };
        if (!result.fingerprint) {
          result.fingerprint = createHash("sha256").update(JSON.stringify(result.aliases)).digest("hex");
        }
        const previous = this.sshConfigCache;
        result.changed = Boolean(previous && previous.fingerprint !== result.fingerprint);
        result.unchanged = Boolean(previous && !result.changed);
        this.sshConfigCache = {
          ...result,
          refreshedAt: new Date().toISOString(),
        };
        return result;
      } catch (error) {
        if (!this.sshConfigCache) throw error;
        return {
          ...this.sshConfigCache,
          stale: true,
          changed: false,
          unchanged: true,
          refreshError: {
            code: error?.code || "SSH_CONFIG_FAILED",
            message: error?.message || "Failed to rescan SSH config; keeping the last known hosts",
          },
        };
      }
    }
    if (name === "remote_inspect_ssh_config") {
      return this.manager.inspectSshAlias(input.alias);
    }
    if (name === "remote_connect") {
      return this.manager.connect(targetId);
    }
    if (name === "remote_disconnect") {
      return this.manager.disconnect(targetId);
    }
    if (name === "remote_connection_status") {
      return this.manager.connectionStatus(targetId);
    }
    if (name === "remote_reconnect") {
      return this.manager.reconnect(targetId);
    }
    if (name === "remote_cancel_reconnect") {
      return this.manager.cancelReconnect(targetId);
    }
    if (name === "remote_trust_host_key") {
      requireConfirm(input);
      const trusted = await this.manager.trustHostKey(targetId, input.fingerprint, {
        hopIndex: input.hopIndex,
        publicKey: input.publicKey,
        keyType: input.keyType,
      });
      await this.audit.record("ssh.host_key_trust", {
        workspaceId: trusted.workspaceId,
        connectionId: trusted.connectionId,
        hopIndex: trusted.hopIndex,
        host: trusted.host,
        port: trusted.port,
        fingerprint: trusted.fingerprint,
      });
      return trusted;
    }
    if (name === "remote_list_directory") {
      return this.manager.listDirectory(targetId, input.path || ".", {
        includeHidden: input.includeHidden === true,
        signal: context.signal,
      });
    }
    if (name === "remote_browse_directories") {
      return this.manager.browseDirectories(targetId, input.path || "~", {
        includeHidden: input.includeHidden === true,
      });
    }
    if (name === "remote_read_file") {
      const paged = input.startLine !== undefined
        || input.endLine !== undefined
        || input.maxLines !== undefined;
      const read = await this.manager.readFile(targetId, input.path, {
        encoding: input.encoding || "utf8",
        maxBytes: input.maxBytes ?? (paged ? 10 * 1024 * 1024 : undefined),
        signal: context.signal,
      });
      if (!paged) return read;
      if (read.encoding === "base64") {
        throw new RemoteError(
          "INVALID_ARGUMENT",
          "Line paging is unavailable for base64 reads",
        );
      }
      const lines = read.content.split("\n").map((line) => line.replace(/\r$/u, ""));
      const startLine = input.startLine ?? 1;
      const maxLines = input.maxLines ?? 2000;
      let endLine = input.endLine ?? startLine + maxLines - 1;
      if (!Number.isInteger(startLine) || startLine < 1) {
        throw new RemoteError("INVALID_ARGUMENT", "startLine must be a positive integer");
      }
      if (!Number.isInteger(endLine) || endLine < startLine) {
        throw new RemoteError("INVALID_ARGUMENT", "endLine must be at least startLine");
      }
      if (endLine - startLine + 1 > maxLines) endLine = startLine + maxLines - 1;
      const selected = lines.slice(startLine - 1, endLine);
      const content = selected
        .map((line, index) => `${String(startLine + index).padStart(6)}\t${line}`)
        .join("\n");
      return {
        ...read,
        content,
        paged: true,
        startLine,
        endLine: Math.min(endLine, lines.length),
        totalLines: lines.length,
        shownLines: selected.length,
      };
    }
    if (name === "remote_stat") {
      return this.manager.statPath(targetId, input.path);
    }
    if (name === "remote_write_file") {
      const createParents = input.createParents !== undefined
        ? input.createParents === true
        : input.mkdir !== false;
      return this.manager.writeFile(targetId, input.path, input.content, {
        encoding: input.encoding || "utf8",
        expectedRevision: input.expectedRevision,
        createParents,
        signal: context.signal,
      });
    }
    if (name === "remote_edit") {
      const remotePath = input.path ?? input.filePath ?? input.file_path;
      const oldText = input.oldText ?? input.old ?? input.old_string;
      const newText = input.newText ?? input.new ?? input.new_string;
      if (typeof remotePath !== "string" || !remotePath) {
        throw new RemoteError("INVALID_ARGUMENT", "remote_edit requires path (or file_path)");
      }
      if (typeof oldText !== "string") {
        throw new RemoteError("INVALID_ARGUMENT", "remote_edit requires oldText (or old / old_string)");
      }
      if (typeof newText !== "string") {
        throw new RemoteError("INVALID_ARGUMENT", "remote_edit requires newText (or new / new_string)");
      }
      if (input.replaceAll === true && input.count !== undefined) {
        throw new RemoteError("INVALID_ARGUMENT", "Use either replaceAll or count, not both");
      }
      return this.manager.editFile(targetId, remotePath, {
        oldText,
        newText,
        expectedRevision: input.expectedRevision,
        replaceAll: input.replaceAll === true,
        count: input.count,
        encoding: input.encoding || "utf8",
        signal: context.signal,
      });
    }
    if (name === "remote_append") {
      return this.manager.appendFile(targetId, input.path, input.content, {
        expectedRevision: input.expectedRevision,
        createIfMissing: input.createIfMissing !== false,
        createParents: input.createParents !== false,
        encoding: input.encoding || "utf8",
        signal: context.signal,
      });
    }
    if (name === "remote_create_directory") {
      return this.manager.createDirectory(targetId, input.path, {
        createParents: input.createParents !== false,
        signal: context.signal,
      });
    }
    if (name === "remote_move_path") {
      const source = input.source ?? input.path;
      const target = input.target ?? input.dest;
      if (typeof source !== "string" || typeof target !== "string") {
        throw new RemoteError(
          "INVALID_ARGUMENT",
          "remote_move_path requires source/path and target/dest",
        );
      }
      const moved = await this.manager.movePath(targetId, source, target, {
        overwrite: input.overwrite === true,
        createParents: input.createParents !== false,
        signal: context.signal,
      });
      await this.audit.record("file.move", {
        workspaceId: targetId,
        source,
        target,
        overwrite: input.overwrite === true,
        result: "completed",
      });
      return moved;
    }
    if (name === "remote_delete_path") {
      const deleted = await this.manager.deletePath(targetId, input.path, {
        recursive: input.recursive === true,
        confirm: input.confirm === true,
        signal: context.signal,
      });
      await this.audit.record("file.delete", {
        workspaceId: targetId,
        path: input.path,
        recursive: input.recursive === true,
        removed: deleted.removedCount ?? deleted.removed ?? null,
      });
      return deleted;
    }
    if (name === "remote_search") {
      const query = input.query ?? input.pattern;
      const patternSyntax = input.patternSyntax
        ?? (input.query === undefined ? "regex" : "literal");
      return this.manager.search(targetId, query, {
        path: input.path || ".",
        mode: input.mode || "both",
        caseSensitive: input.caseSensitive !== undefined
          ? input.caseSensitive === true
          : input.ignoreCase === false,
        patternSyntax,
        glob: input.glob ?? null,
        contextLines: input.contextLines ?? 0,
        includeHidden: input.includeHidden === true,
        maxResults: input.maxResults ?? input.maxMatches ?? 50,
        maxDepth: input.maxDepth ?? 8,
        maxFileBytes: input.maxFileBytes ?? 512 * 1024,
        maxEntries: input.maxEntries ?? 5000,
        maxContentBytes: input.maxContentBytes ?? 32 * 1024 * 1024,
        contentConcurrency: input.contentConcurrency ?? 4,
        offset: input.offset ?? 0,
        ignorePatterns: input.ignorePatterns || [],
        useDefaultIgnores: input.useDefaultIgnores !== false,
        useShellTools: input.useShellTools !== false,
        maxDurationMs: input.maxDurationMs ?? 15000,
        signal: context.signal,
      });
    }
    if (name === "remote_search_start") {
      const query = input.query ?? input.pattern;
      const patternSyntax = input.patternSyntax
        ?? (input.query === undefined ? "regex" : "literal");
      const job = this.searchJobs.start(targetId, query, {
        path: input.path || ".",
        mode: input.mode || "both",
        caseSensitive: input.caseSensitive !== undefined
          ? input.caseSensitive === true
          : input.ignoreCase === false,
        patternSyntax,
        glob: input.glob ?? null,
        contextLines: input.contextLines ?? 0,
        includeHidden: input.includeHidden === true,
        maxResults: input.maxResults ?? input.maxMatches ?? 200,
        maxDepth: input.maxDepth ?? 8,
        maxFileBytes: input.maxFileBytes ?? 512 * 1024,
        maxEntries: input.maxEntries ?? 5000,
        maxContentBytes: input.maxContentBytes ?? 32 * 1024 * 1024,
        contentConcurrency: input.contentConcurrency ?? 4,
        ignorePatterns: input.ignorePatterns || [],
        useDefaultIgnores: input.useDefaultIgnores !== false,
        useShellTools: input.useShellTools !== false,
        maxDurationMs: input.maxDurationMs ?? 15000,
      });
      return this._searchJobView(targetId, job.searchId);
    }
    if (name === "remote_search_status") {
      this._validateSearchWorkspace(targetId, input.searchId);
      return this.searchJobs.status(input.searchId, {
        offset: input.offset ?? 0,
        limit: input.limit ?? 50,
      });
    }
    if (name === "remote_search_cancel") {
      this._validateSearchWorkspace(targetId, input.searchId);
      return this.searchJobs.cancel(input.searchId);
    }
    if (name === "remote_search_retry") {
      this._validateSearchWorkspace(targetId, input.searchId);
      const job = this.searchJobs.retry(input.searchId);
      return this._searchJobView(targetId, job.searchId);
    }
    if (name === "remote_exec") {
      if (input.promoteOnTimeout === true) {
        throw new RemoteError(
          "CAPABILITY_UNSUPPORTED",
          "This Codex build exposes explicit background jobs instead of auto-promoting a timed-out foreground command",
          {
            requestedCapability: "promoteOnTimeout",
            alternatives: ["remote_exec_start", "remote_exec_status", "remote_exec_log", "remote_exec_cancel"],
          },
        );
      }
      if (input.run_in_background === true) {
        return this.execJobs.start(targetId, input.command, {
          mode: input.mode || "shell",
          args: input.args || [],
          cwd: input.cwd || ".",
          timeoutMs: input.timeoutMs,
          maxOutputBytes: input.maxOutputBytes ?? 1024 * 1024,
          env: input.env || {},
          pty: input.pty === true,
        });
      }
      return this.manager.exec(targetId, input.command, {
        mode: input.mode || "shell",
        args: input.args || [],
        cwd: input.cwd || ".",
        env: input.env || {},
        timeoutMs: input.timeoutMs ?? 30000,
        maxOutputBytes: input.maxOutputBytes ?? 1024 * 1024,
        pty: input.pty === true,
        signal: context.signal,
      });
    }
    if (name === "remote_exec_start") {
      return this.execJobs.start(targetId, input.command, {
        mode: input.mode || "shell",
        args: input.args || [],
        cwd: input.cwd || ".",
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        env: input.env || {},
        pty: input.pty === true,
      });
    }
    if (name === "remote_exec_status") {
      return this.execJobs.status(targetId, input.execId);
    }
    if (name === "remote_exec_wait") {
      return this.execJobs.wait(targetId, input.execId, {
        timeoutMs: input.timeoutMs,
        signal: context.signal,
      });
    }
    if (name === "remote_exec_log") {
      return this.execJobs.log(targetId, input.execId, {
        afterOffset: input.afterOffset ?? 0,
        maxBytes: input.maxBytes ?? 65536,
        encoding: input.encoding || "utf8",
      });
    }
    if (name === "remote_exec_cancel") {
      return this.execJobs.cancel(targetId, input.execId);
    }
    if (name === "remote_exec_list") {
      return this.execJobs.list(targetId);
    }
    if (name === "remote_job_start") {
      const job = await this.remoteSupervisor.start(targetId, input.command, {
        label: input.label || null,
        timeoutSeconds: input.timeoutSeconds ?? 86400,
        cwd: input.cwd || null,
        signal: context.signal,
      });
      await this.audit.record("remote.job", {
        operation: "start",
        workspaceId: targetId,
        jobId: job.jobId,
      });
      return job;
    }
    if (name === "remote_job_status") {
      return this.remoteSupervisor.status(targetId, input.jobId, { signal: context.signal });
    }
    if (name === "remote_job_wait") {
      return this.remoteSupervisor.wait(targetId, input.jobId, {
        timeoutMs: input.timeoutMs,
        pollMs: input.pollMs,
        signal: context.signal,
      });
    }
    if (name === "remote_job_log") {
      return this.remoteSupervisor.log(targetId, input.jobId, {
        offset: input.offset ?? 0,
        signal: context.signal,
      });
    }
    if (name === "remote_job_cancel") {
      const result = await this.remoteSupervisor.cancel(targetId, input.jobId, { signal: context.signal });
      await this.audit.record("remote.job", {
        operation: "cancel",
        workspaceId: targetId,
        jobId: input.jobId,
      });
      return result;
    }
    if (name === "remote_job_list") {
      return this.remoteSupervisor.list(targetId, { signal: context.signal });
    }
    if (name === "remote_job_forget") {
      requireConfirm(input);
      const result = await this.remoteSupervisor.forget(targetId, input.jobId, { signal: context.signal });
      await this.audit.record("remote.job", {
        operation: "forget",
        workspaceId: targetId,
        jobId: input.jobId,
      });
      return result;
    }
    if (name === "remote_snapshot_create") {
      const result = await this.snapshots.create(targetId, { label: input.label || null }, {
        signal: context.signal,
      });
      await this.audit.record("workspace.snapshot", {
        operation: "create",
        workspaceId: targetId,
        snapshotId: result.snapshot?.id || null,
        fileCount: result.snapshot?.files ? Object.keys(result.snapshot.files).length : null,
        totalBytes: result.snapshot?.totalBytes ?? null,
      });
      return result;
    }
    if (name === "remote_snapshot_list") {
      return this.snapshots.list(targetId, { signal: context.signal });
    }
    if (name === "remote_snapshot_inspect") {
      return this.snapshots.inspect(targetId, input.snapshotId, { signal: context.signal });
    }
    if (name === "remote_snapshot_restore") {
      requireConfirm(input);
      const result = await this.snapshots.restore(targetId, input.snapshotId, {
        mode: input.mode || "all",
        paths: input.paths || [],
        hunks: input.hunks || [],
        expectedCurrentTreeRevision: input.expectedCurrentTreeRevision,
        confirm: input.confirm === true,
      }, { signal: context.signal });
      await this.audit.record("workspace.snapshot", {
        operation: "restore",
        workspaceId: targetId,
        snapshotId: input.snapshotId,
        mode: input.mode || "all",
        restoredCount: result.count ?? result.restoredPaths?.length ?? 0,
      });
      return result;
    }
    if (name === "remote_snapshot_forget") {
      requireConfirm(input);
      const result = await this.snapshots.forget(targetId, input.snapshotId, {
        confirm: input.confirm === true,
      }, { signal: context.signal });
      await this.audit.record("workspace.snapshot", {
        operation: "forget",
        workspaceId: targetId,
        snapshotId: input.snapshotId,
      });
      return result;
    }
    if (name === "remote_host_resources") {
      return this.resources.sample(targetId, {
        timeoutMs: input.timeoutMs ?? 10000,
        signal: context.signal,
      });
    }
    if (name === "remote_lsp_symbols") {
      return this.lsp.symbols(targetId, input.path, {
        server: input.server || null,
        timeoutMs: input.timeoutMs ?? 20000,
        signal: context.signal,
      });
    }
    if (name === "remote_lsp_diagnostics") {
      return this.lsp.diagnostics(targetId, input.path, {
        server: input.server || null,
        timeoutMs: input.timeoutMs ?? 20000,
        waitMs: input.waitMs ?? 1500,
        signal: context.signal,
      });
    }
    if (name === "remote_lsp_definition") {
      return this.lsp.definition(targetId, input.path, {
        line: input.line,
        character: input.character,
        server: input.server || null,
        timeoutMs: input.timeoutMs ?? 20000,
        signal: context.signal,
      });
    }
    if (name === "remote_lsp_references") {
      return this.lsp.references(targetId, input.path, {
        line: input.line,
        character: input.character,
        includeDeclaration: input.includeDeclaration !== false,
        server: input.server || null,
        timeoutMs: input.timeoutMs ?? 20000,
        signal: context.signal,
      });
    }
    if (name === "remote_lsp_hover") {
      return this.lsp.hover(targetId, input.path, {
        line: input.line,
        character: input.character,
        server: input.server || null,
        timeoutMs: input.timeoutMs ?? 20000,
        signal: context.signal,
      });
    }
    if (name === "remote_terminal_create") {
      return this.manager.createTerminal(targetId, {
        cwd: input.cwd || ".",
        cols: input.cols ?? 80,
        rows: input.rows ?? 24,
        term: input.term || "xterm-256color",
      });
    }
    if (name === "remote_terminal_read") {
      this._validateTerminalWorkspace(input);
      return this.manager.readTerminal(input.terminalId, {
        afterSeq: input.afterSeq ?? 0,
        maxBytes: input.maxBytes ?? 131072,
      });
    }
    if (name === "remote_terminal_write") {
      this._validateTerminalWorkspace(input);
      return this.manager.writeTerminal(input.terminalId, input.data, {
        encoding: input.encoding || "base64",
      });
    }
    if (name === "remote_terminal_resize") {
      this._validateTerminalWorkspace(input);
      return this.manager.resizeTerminal(input.terminalId, {
        cols: input.cols,
        rows: input.rows,
      });
    }
    if (name === "remote_terminal_close") {
      this._validateTerminalWorkspace(input);
      return this.manager.closeTerminal(input.terminalId);
    }
    if (name === "remote_terminal_list") {
      return this.manager.listTerminals(targetId);
    }
    if (name === "remote_check_changes") {
      return this.manager.checkChanges(
        targetId,
        {
          directories: input.directories || ["."],
          files: input.files || [],
        },
        { signal: context.signal },
      );
    }
    if (name === "remote_git_status") {
      return this.git.status(targetId, {
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        checkoutPath: input.checkoutPath,
        signal: context.signal,
      });
    }
    if (name === "remote_git_diff") {
      return this.git.diff(targetId, {
        path: input.path,
        scope: input.scope || "worktree",
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        checkoutPath: input.checkoutPath,
        signal: context.signal,
      });
    }
    if (name === "remote_git_log") {
      return this.git.log(targetId, {
        limit: input.limit ?? 30,
        skip: input.skip ?? 0,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        checkoutPath: input.checkoutPath,
        signal: context.signal,
      });
    }
    if (name === "remote_git_branches") {
      return this.git.branches(targetId, {
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        checkoutPath: input.checkoutPath,
        signal: context.signal,
      });
    }
    if (name === "remote_git_checkouts") {
      return this.git.checkouts(targetId, {
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        checkoutPath: input.checkoutPath,
        signal: context.signal,
      });
    }
    if (name === "remote_git_show") {
      return this.git.show(targetId, {
        revision: input.revision ?? "HEAD",
        path: input.path,
        startLine: input.startLine,
        endLine: input.endLine,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        checkoutPath: input.checkoutPath,
        signal: context.signal,
      });
    }
    if (name === "remote_git_blame") {
      return this.git.blame(targetId, {
        path: input.path,
        revision: input.revision,
        startLine: input.startLine ?? 1,
        maxLines: input.maxLines ?? 100,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        checkoutPath: input.checkoutPath,
        signal: context.signal,
      });
    }
    if (name === "remote_git_compare") {
      return this.git.compare(targetId, {
        from: input.from,
        to: input.to,
        path: input.path,
        timeoutMs: input.timeoutMs,
        maxOutputBytes: input.maxOutputBytes,
        checkoutPath: input.checkoutPath,
        signal: context.signal,
      });
    }
    if (name === "remote_mirror_create") {
      return this.mirrors.create(targetId, {
        localPath: input.localPath,
        ignorePatterns: input.ignorePatterns,
        confirm: input.confirm === true,
      });
    }
    if (name === "remote_mirror_status") {
      return this.mirrors.status(targetId);
    }
    if (name === "remote_mirror_pull") {
      return this.mirrors.pull(targetId, {
        dryRun: input.dryRun === true,
        maxFiles: input.maxFiles,
      });
    }
    if (name === "remote_mirror_push") {
      return this.mirrors.push(targetId, {
        dryRun: input.dryRun === true,
        maxFiles: input.maxFiles,
      });
    }
    if (name === "remote_mirror_preview") {
      return this.mirrors.previewConflict(targetId, input.path);
    }
    if (name === "remote_mirror_resolve") {
      return this.mirrors.resolve(targetId, input.path, {
        action: input.action,
        confirm: input.confirm === true,
      });
    }
    if (name === "remote_mirror_remove") {
      return this.mirrors.remove(targetId, {
        confirm: input.confirm === true,
        deleteLocal: input.deleteLocal === true,
      });
    }
    if (name === "remote_mirror_watch") {
      if (input.action === "status") return this.mirrors.watchStatus(targetId);
      if (input.action === "start") {
        return this.mirrors.watchStart(targetId, {
          debounceMs: input.debounceMs,
          autoPush: input.autoPush !== false,
        });
      }
      return this.mirrors.watchControl(targetId, { action: input.action });
    }
    if (name === "remote_forward_start") {
      return this.forwards.start(targetId, {
        direction: input.direction || "local",
        bindHost: input.bindHost || "127.0.0.1",
        bindPort: input.bindPort,
        targetHost: input.targetHost,
        targetPort: input.targetPort,
        confirm: input.confirm === true,
        autoRestart: input.autoRestart !== false,
      });
    }
    if (name === "remote_forward_stop") {
      return this.forwards.stop(input.forwardId, targetId);
    }
    if (name === "remote_forward_restart") {
      return this.forwards.restart(input.forwardId, targetId);
    }
    if (name === "remote_forward_list") {
      const forwards = this.forwards.list(targetId);
      return { workspaceId: targetId, forwards, count: forwards.length };
    }
    if (name === "remote_forward_preview") {
      return this.forwards.preview(input.forwardId, targetId, input.path || "/");
    }
    if (name === "remote_memory_status") {
      return this.memory.status();
    }
    if (name === "remote_memory_enable") {
      return this.memory.enable(input.enabled === true);
    }
    if (name === "remote_memory_create") {
      return this.memory.create(targetId, {
        scope: input.scope || "project",
        scopeId: input.scopeId,
        title: input.title,
        content: input.content,
        tags: input.tags || [],
      });
    }
    if (name === "remote_memory_search") {
      return this.memory.search(targetId, {
        query: input.query || "",
        scope: input.scope || null,
        scopeId: input.scopeId || null,
        limit: input.limit ?? 50,
        offset: input.offset ?? 0,
      });
    }
    if (name === "remote_memory_read") {
      return this.memory.read(targetId, input.memoryId);
    }
    if (name === "remote_memory_update") {
      return this.memory.update(targetId, input.memoryId, {
        title: input.title,
        content: input.content,
        tags: input.tags,
        expectedRevision: input.expectedRevision,
      });
    }
    if (name === "remote_memory_delete") {
      return this.memory.remove(targetId, input.memoryId, { confirm: input.confirm === true });
    }
    if (name === "remote_memory_peer_export") {
      if (input.format === "markdown") {
        const exported = await this.memory.exportMarkdown(targetId);
        const path = input.path || ".dsh/MEMORY.md";
        let expectedRevision = null;
        try {
          const existing = await this.manager.readFile(targetId, path, {
            encoding: "utf8",
            maxBytes: 10 * 1024 * 1024,
            signal: context.signal,
          });
          expectedRevision = existing.revision;
        } catch (error) {
          if (error?.code !== "NOT_FOUND") throw error;
        }
        const written = await this.manager.writeFile(targetId, path, exported.markdown, {
          encoding: "utf8",
          expectedRevision,
          createParents: true,
          signal: context.signal,
        });
        await this.audit.record("memory.sync", {
          workspaceId: targetId,
          operation: "markdown_export",
          path,
          records: exported.records,
        });
        return {
          format: "markdown",
          workspaceId: targetId,
          path,
          records: exported.records,
          ...written,
        };
      }
      return this.memory.exportBundle();
    }
    if (name === "remote_memory_peer_import") {
      return this.memory.importBundle(input.bundle, { resolve: input.resolve || "abort" });
    }
    if (name === "remote_skill_list") {
      return this.skills.list(targetId, { includeResources: input.includeResources === true });
    }
    if (name === "remote_skill_read") {
      return this.skills.read(targetId, input.path);
    }
    if (name === "remote_skill_resource") {
      return this.skills.readResource(targetId, input.path, input.resource);
    }
    if (name === "remote_skill_trust") {
      return this.skills.trust(targetId, input.path, {
        trusted: input.trusted === true,
        confirm: input.confirm === true,
      });
    }
    if (name === "remote_path_complete") {
      return this.completions.complete(targetId, input.prefix || "", {
        includeHidden: input.includeHidden === true,
        caseSensitive: input.caseSensitive !== false,
        limit: input.limit ?? 40,
        signal: context.signal,
      });
    }
    if (name === "remote_diagnostics_health") {
      return this.diagnostics.health(targetId);
    }
    if (name === "remote_audit_list") {
      return this.audit.list({
        limit: input.limit ?? 100,
        offset: input.offset ?? 0,
        event: input.event || null,
      });
    }
    if (name === "remote_audit_tail") {
      return this.audit.tail({
        limit: input.limit ?? 100,
        event: input.event || null,
      });
    }
    if (name === "remote_audit_clear") {
      const result = await this.audit.clear({ confirm: input.confirm === true });
      return result;
    }
    if (name === "remote_get_policy") {
      const binding = await this.store.getConnectionForWorkspace(targetId);
      return {
        workspaceId: binding.workspaceId,
        connectionId: binding.connectionId,
        ...describePolicy(policyMode),
      };
    }
    if (name === "remote_set_policy") {
      requireConfirm(input);
      const nextPolicy = normalizePolicyMode(input.policyMode);
      if (typeof this.operatorApprovals?.consumePolicyApproval !== "function") {
        throw new RemoteError(
          "POLICY_APPROVAL_UNAVAILABLE",
          "Operator approval is unavailable; change the session policy from the sidebar",
        );
      }
      const binding = await this.store.getConnectionForWorkspace(targetId);
      this.operatorApprovals.consumePolicyApproval(input.approvalToken, {
        workspaceId: binding.workspaceId,
        policyMode: nextPolicy,
      });
      const result = await this.store.setWorkspacePolicy(targetId, nextPolicy);
      await this.audit.record("workspace.policy", {
        workspaceId: result.workspaceId,
        connectionId: result.connectionId,
        policyMode: nextPolicy,
      });
      return {
        ...result,
        ...describePolicy(nextPolicy),
      };
    }
    if (name === "remote_transfer_upload_start") {
      return this.transfers.uploadStart(targetId, input.path, {
        expectedRevision: input.expectedRevision,
        overwrite: input.overwrite === true,
        size: input.size,
        maxBytes: input.maxBytes,
        signal: context.signal,
      });
    }
    if (name === "remote_transfer_upload_chunk") {
      this._validateTransferWorkspace(targetId, input.transferId);
      return this.transfers.uploadChunk(input.transferId, input.data);
    }
    if (name === "remote_transfer_upload_finish") {
      this._validateTransferWorkspace(targetId, input.transferId);
      return this.transfers.uploadFinish(input.transferId, { sha256: input.sha256 });
    }
    if (name === "remote_transfer_download_start") {
      return this.transfers.downloadStart(targetId, input.path, {
        maxBytes: input.maxBytes,
        signal: context.signal,
      });
    }
    if (name === "remote_transfer_download_read") {
      this._validateTransferWorkspace(targetId, input.transferId);
      return this.transfers.downloadRead(input.transferId, {
        length: input.length ?? 1024 * 1024,
      });
    }
    if (name === "remote_transfer_download_finish") {
      this._validateTransferWorkspace(targetId, input.transferId);
      return this.transfers.downloadFinish(input.transferId);
    }
    if (name === "remote_transfer_cancel") {
      this._validateTransferWorkspace(targetId, input.transferId);
      return this.transfers.cancel(input.transferId);
    }
    if (name === "remote_transfer_status") {
      if (input.transferId) {
        this._validateTransferWorkspace(targetId, input.transferId);
        return this.transfers.status(input.transferId);
      }
      await this.transfers.cleanupPending(targetId);
      const transfers = this.transfers.list({ workspaceId: targetId });
      return { workspaceId: targetId, transfers, count: transfers.length };
    }
    if (name === "remote_transfer_list") {
      const binding = await this.store.getConnectionForWorkspace(targetId);
      const transfers = this.transfers.list({ workspaceId: binding.workspaceId });
      return {
        connectionId: binding.connectionId,
        workspaceId: binding.workspaceId,
        transfers,
        count: transfers.length,
      };
    }
    if (name === "remote_environment_info") {
      return this.environment.info(targetId, {
        timeoutMs: input.timeoutMs ?? 15000,
        signal: context.signal,
      });
    }
    if (name === "remote_connection_preflight") {
      return this.environment.preflight(targetId, {
        includeEnvironment: input.includeEnvironment !== false,
      });
    }
    if (name === "remote_copy_path") {
      return this.manager.copyPath(targetId, input.source, input.target, {
        recursive: input.recursive === true,
        createParents: input.createParents !== false,
        overwrite: input.overwrite === true,
        confirm: input.confirm === true,
        expectedTargetRevision: input.expectedTargetRevision,
        skipSymlinks: input.skipSymlinks === true,
        verifySource: input.verifySource !== false,
        maxBytes: input.maxBytes,
        maxEntries: input.maxEntries,
        maxDepth: input.maxDepth,
        signal: context.signal,
      });
    }
    if (name === "remote_edit_batch") {
      return this.manager.editFileBatch(targetId, input.path, {
        replacements: input.replacements,
        expectedRevision: input.expectedRevision,
        encoding: input.encoding || "utf8",
        signal: context.signal,
      });
    }
    if (name === "remote_directory_usage") {
      return this.inspection.directoryUsage(targetId, input.path || ".", {
        maxDepth: input.maxDepth ?? 4,
        maxEntries: input.maxEntries ?? 5000,
        maxTop: input.maxTop ?? 20,
        signal: context.signal,
      });
    }
    if (name === "remote_process_list") {
      return this.inspection.processList(targetId, {
        includeCommandLine: input.includeCommandLine === true,
        sort: input.sort || "cpu",
        maxEntries: input.maxEntries ?? 200,
        timeoutMs: input.timeoutMs ?? 15000,
        signal: context.signal,
      });
    }
    throw new RemoteError("UNKNOWN_TOOL", `Unknown tool: ${name}`);
  }

  async _resolveTarget(name, input) {
    if (!CONNECTION_TARGET_TOOLS.has(name)) return null;
    if (input.workspaceId) {
      const binding = await this.store.getConnectionForWorkspace(input.workspaceId);
      if (input.connectionId && input.connectionId !== binding.connectionId) {
        throw new RemoteError(
          "WORKSPACE_CONNECTION_MISMATCH",
          "workspaceId and connectionId refer to different SSH connection profiles",
          {
            workspaceId: input.workspaceId,
            connectionId: input.connectionId,
            actualConnectionId: binding.connectionId,
          },
        );
      }
      return input.workspaceId;
    }
    if (input.connectionId) {
      const connections = await this.store.listConnections();
      if (connections.some((connection) => connection.id === input.connectionId)) {
        return input.connectionId;
      }
      if (this.store.getConnectionForWorkspace) {
        const workspace = await this.store
          .getConnectionForWorkspace(input.connectionId)
          .catch(() => null);
        if (workspace) {
          throw new RemoteError(
            "WORKSPACE_ID_REQUIRED",
            "This identifier is a remote workspace, not an SSH connection profile; pass it as workspaceId",
            {
              workspaceId: workspace.workspaceId,
              connectionId: workspace.connectionId,
            },
          );
        }
      }
      return input.connectionId;
    }
    throw new RemoteError(
      "TARGET_REQUIRED",
      "Specify workspaceId or connectionId; operations are never routed to the most recently used workspace",
    );
  }

  _validateTerminalWorkspace(input) {
    if (!input.workspaceId) return;
    const terminal = this.manager.terminals.get(input.terminalId);
    if (!terminal) return;
    if (terminal.workspaceId !== input.workspaceId) {
      throw new RemoteError(
        "TERMINAL_WORKSPACE_MISMATCH",
        "The terminal belongs to a different remote workspace",
        {
          terminalId: input.terminalId,
          workspaceId: input.workspaceId,
          actualWorkspaceId: terminal.workspaceId,
        },
      );
    }
  }

  _validateTransferWorkspace(targetId, transferId) {
    const job = this.transfers.jobs.get(transferId);
    if (!job) return;
    if (job.workspaceId !== targetId) {
      throw new RemoteError(
        "TRANSFER_WORKSPACE_MISMATCH",
        "The transfer belongs to a different remote workspace",
        {
          transferId,
          workspaceId: targetId,
          actualWorkspaceId: job.workspaceId,
          connectionId: job.connectionId,
        },
      );
    }
  }

  _validateSearchWorkspace(targetId, searchId) {
    const job = this.searchJobs.jobs.get(searchId);
    if (!job) return;
    if (job.workspaceId !== targetId) {
      throw new RemoteError(
        "SEARCH_JOB_WORKSPACE_MISMATCH",
        "The search job belongs to a different remote workspace",
        {
          searchId,
          workspaceId: targetId,
          actualWorkspaceId: job.workspaceId,
        },
      );
    }
  }

  _searchJobView(targetId, searchId) {
    this._validateSearchWorkspace(targetId, searchId);
    return this.searchJobs.status(searchId, { offset: 0, limit: 50 });
  }
}

function requireConfirm(input) {
  if (input.confirm !== true) {
    throw new RemoteError("CONFIRMATION_REQUIRED", "This operation requires confirm=true");
  }
}
