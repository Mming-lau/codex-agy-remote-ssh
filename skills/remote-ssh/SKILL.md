---
name: remote-ssh-workbench
description: Work with files, commands, interactive terminals, read-only Git, mirrors, forwards, shared memory, remote Skills, audit/diagnostics, and multiple remote workspaces on configured SSH servers through Remote SSH Workbench tools. Use when the user asks to browse, read, search, edit, upload, download, rename, delete, execute commands, open a terminal, inspect Git, synchronize a local mirror, manage a forward, inspect remote Skills, or diagnose a connection.
---

# Remote SSH Workbench

Use the bundled `remote_*` MCP tools. The interactive sidebar provides the file
tree, editor/preview, refresh/conflict UI, xterm terminals, Git view, workspace
service panels, and audit/diagnostics view through `remote_open_workbench`.

## Safety and binding

1. Call `remote_list_workspaces` first and use `remote_list_connections` when
   profile information is needed. Every target-scoped operation must include an
   explicit `workspaceId` (preferred) or `connectionId`; if both are present
   they must identify the same connection profile. Never infer a "most recently
   used" target. Check the returned `workspaceId`, `connectionId`, and `cwd`.
2. Never ask the user to put a password, private-key passphrase, OTP,
   keyboard-interactive response, token, or private key in chat or tool
   arguments. Tell the user to use the plugin's local masked prompt. Passwords
   and passphrases may be retained only in process memory when the user
   explicitly selects that option, or saved only in an available system
   credential provider when explicitly selected. OTP is never retained,
   persisted, or automatically reused. The plugin's OpenSSH backend uses the
   same private prompt through its askpass helper. A failed prompt can be
   retried; cancel or timeout stops the attempt.
3. Keep host verification strict. If `remote_connect` returns
   `HOST_KEY_UNKNOWN`, show the host and SHA-256 fingerprint and ask the user to
   verify it out of band. Only after explicit confirmation call
   `remote_trust_host_key` with `confirm: true`. Never bypass a known_hosts
   mismatch or `@revoked` entry, and never disable `StrictHostKeyChecking`.
4. Never include authentication secrets in model context, tool arguments,
   logs, audit, diagnostics, or terminal input. `remote_clear_saved_credentials`
   removes only user-saved credentials for one connection and requires
   confirmation; it does not delete files or connection settings.
5. Session-policy elevation is operator-only. Never interpret user text as a
   substitute for the sidebar policy control or assume that a model-supplied
   `confirm: true` is sufficient. Ask the user to change the policy from that
   control; it issues a fresh one-time `approvalToken` bound to the exact
   workspace and target mode, valid for 60 seconds. Call `remote_set_policy`
   only with the token produced by that confirmed control. A missing, expired,
   reused, workspace-mismatched, or mode-mismatched token must fail closed.
   Read-only workspaces allow reads, waits, diagnostics, and safe cleanup only.

## Connections and workspaces

1. The sidebar scans `~/.ssh/config` and includes automatically when opened,
   periodically while visible, on focus/visibility recovery, and before opening
   the host picker. Use `remote_list_ssh_config` and
   `remote_inspect_ssh_config` for read-only discovery; a scan returns
   `fingerprint`/`changed`, and a failed refresh keeps the last host list as
   `stale` with `refreshError`. Then `remote_add_connection` only when a
   profile must be saved.
   Use `remote_add_workspace` for another absolute directory under an existing
   profile and `remote_connect` to open it.
2. Unexpected disconnects use keepalive detection and one bounded automatic
   reconnect loop for the shared connection profile. When `reconnecting`, use
   `remote_cancel_reconnect` to stop retries or `remote_reconnect` for one
   manual attempt. A user-requested disconnect does not auto-reconnect.
   Reconnect restores SFTP and all affected workspace channels as fresh PTYs
   under one shared lifecycle. It never reruns a disconnected remote command,
   queues/replays terminal input, or restores dead remote process memory.
3. Switching workspace preserves each workspace's tree expansion/scroll, tabs,
   current file, unsaved edits, terminal scrollback, Git view, search state,
   and refresh state. Switching must not reconnect or reload an already loaded
   tree. Closing a workspace releases only that view's resources; the shared
   transport closes only after its last workspace view is released.
4. Before `remote_close_workspace`, ask the user if the view may contain
   unsaved edits or active terminals and pass `confirm: true` only after that
   confirmation. It does not delete saved configuration or remote files.
5. Treat the workspace published through `ui/update-model-context` as the
   session's current remote workspace, but still bind every call with its
   returned `workspaceId` and verify `connectionId` and `cwd`.
6. Use `remote_connection_preflight` to summarize backend capabilities,
   platform, host-key, and proxy-phase failures with structured stages before
   blaming authentication or missing files. Use `remote_environment_info` for
   a bounded allow-list of OS, architecture, user, home, cwd, and common tool
   versions; it never dumps environment variables or credentials.

## Files, search, and transfers

1. Use `remote_list_directory` and `remote_read_file` before editing. All paths
   are relative to the authorized workspace root and are checked against
   lexical traversal and symlink escape. Use `remote_update_connection` only
   for connection settings, not to switch workspace roots.
2. Write with `expectedRevision`. If `remote_write_file` returns
   `REVISION_CONFLICT`, re-read and merge before retrying. Never silently
   overwrite a changed remote file, and never discard an unsaved sidebar draft
   during reconnect, refresh, or workspace switching.
   For focused changes prefer `remote_edit`: it applies atomic literal text
   replacement, accepts `old`/`new` aliases plus `count` or `replaceAll`, and
   never normalizes BOM or line endings. Use `remote_append` for an exact
   append; it adds no newline and creates a missing file by default unless
   `createIfMissing: false` is passed. Writes use a same-directory temporary
   file and reject concurrent metadata/content changes before atomic replace.
   `encoding` accepts UTF-8, GBK, Big5, UTF-16, and other bundled iconv-lite
   labels. Conversions must round-trip exactly; unrepresentable characters are
   rejected rather than replaced. Both edit paths reject binary input and honor
   `expectedRevision` plus workspace path/symlink boundaries.
   Use `remote_edit_batch` for 1-64 ordered literal replacements in one file.
   All replacements are computed in memory and written once atomically; any
   no-match, ambiguity, size limit, cancellation, or revision conflict leaves
   the file unchanged. Use `remote_copy_path` to copy inside the workspace:
   files stream to a same-directory temporary file and atomically rename;
   overwrites require `confirm: true`, `overwrite: true`, and
   `expectedTargetRevision`; directories require `recursive: true`, reject
   symlinks by default, and enforce byte, entry, and depth budgets.
3. For large files, use the chunked transfer tools:
   `remote_transfer_upload_start/chunk/finish/cancel/status` or
   `remote_transfer_download_start/read/finish/cancel/status`. Chunks are at
   most 1 MiB. Uploads use a same-directory temporary sibling and replace only
   after size/checksum and destination revision checks; cancel/failure cleans
   temporary files. There is no resumable transfer across reconnect or process
   restart: report that the transfer must restart. Do not paste large binary
   content into a text editor or model context.
   `remote_transfer_list` lists only this workspace's transfer metadata and
   never file contents; use its ids with the existing transfer tools.
4. Search names and text content with `remote_search`, or use the cancellable
   job tools `remote_search_start/status/cancel/retry` for longer work. Search
   options control case, hidden entries, default ignores, extra ignore
   patterns, depth, bytes, time budgets, and bounded content concurrency
   (default 4, range 1-8). Results may be partial; report
   `partial`, `truncated`, and `truncatedReasons` instead of claiming the whole
   workspace was searched. Symlinks are not followed.
   `pattern`, `ignoreCase`, and `maxMatches` are accepted as compatibility
   aliases for `query`, inverse `caseSensitive`, and `maxResults`.
   DSH-style `pattern` calls use regular expressions by default; explicit
   `patternSyntax: "literal" | "regex"` selects a mode. `glob` filters file
   basenames, and `contextLines` (0-10) adds bounded surrounding lines. Regex
   matching inspects at most 256 Ki characters per line and reports
   `regex-line-length-limit`; literal matching keeps its streaming tail window.

5. Long commands accept `env`, `pty`, and the `run_in_background` compatibility
   shortcut. `pty: true` allocates a real one-shot remote PTY on both SSH
   backends. Persistent interactive shells still use `remote_terminal_*`, and
   explicit long-running jobs use `remote_exec_start/status/log/cancel/list`.
   Automatic `promoteOnTimeout` remains a structured capability error because
   Codex cannot transfer an already-running channel to a background job without
   rerunning or weakening the no-replay guarantee.

## Exec, terminals, and refresh

1. Use `remote_exec` in the bound workspace. `mode: "shell"` accepts a complete
   Shell command; `mode: "argv"` accepts an executable plus separately quoted
   `args`. `cwd` is relative to the workspace root. Do not pass a Shell command
   as an SFTP path.
2. Inspect `exitCode`, `stdout`, `stderr`, `durationMs`, `timedOut`,
   `cancelled`, `connectionLost`, truncation flags, and `failureReason`. Output
   keeps a bounded tail and is marked truncated. A command interrupted by
   disconnect is not retried.
   For a long-running command use `remote_exec_start`, then
   `remote_exec_status` and `remote_exec_log`. Continue logs with the absolute
   byte `afterOffset` returned as `nextOffset`; report `hasMore`,
   `missedBytes`, and `truncated` rather than treating a bounded ring log as
   complete history. `remote_exec_cancel` is best-effort. Background jobs are
   in-process only, are removed when their workspace closes or the plugin
   exits, and are never promoted automatically or replayed after reconnect.
   Do not promise a persistent PowerShell runspace.
   Use `remote_exec_wait` to wait for an existing `remote_exec_start` job to
   reach a terminal state without cancelling it, and `remote_job_wait` for a
   bounded, cancellable poll of a detached supervisor job. A wait timeout or
   cancellation ends only the wait; it never cancels, restarts, or reruns the
   remote task.
3. Use `remote_terminal_*` for a real persistent SSH PTY when the selected
   backend reports `pty: true`. Create with `remote_terminal_create`, read
   incrementally with `afterSeq`, send base64 input with
   `remote_terminal_write`, resize when supported with
   `remote_terminal_resize`, and release with `remote_terminal_close`. Input is
   rejected while disconnected and is never queued for replay. Reconnect
   creates a fresh PTY in the original cwd/workspace and does not restore dead
   process memory. Report the returned `ptyResize` capability and any
   `ptyResizeMode` honestly; live resize is available on ssh2 PTYs and on the
   controlled OpenSSH `remote-stty` path for eligible POSIX targets.
   `remote_terminal_list` returns terminal metadata and connection state for
   the bound workspace only; it never returns output or scrollback buffers.
4. The sidebar polls only loaded/expanded directories and open files while
   visible, connected, and free of unresolved conflicts. Use
   `remote_check_changes` only for explicit directories (direct children) and
   files; never recursively scan a workspace on a polling loop. Open files and
   recent entries use metadata first and bounded SHA-256 revalidation to catch
   same-mtime/size changes within the revalidation window. Idle polling backs
   off up to 30 seconds and wakes on visibility/focus/user activity. If a scope
   is incomplete or budget-truncated, report that; preserved baselines are not
   permission to claim a change was verified, and this is not a remote
   filesystem push service.

## Read-only Git

1. Use `remote_git_status`, `remote_git_diff`, `remote_git_log`,
   `remote_git_branches`, `remote_git_checkouts`, `remote_git_show`,
   `remote_git_blame`, and `remote_git_compare`. `remote_git_show` reads one
   text blob from a resolved revision with optional 1-based line range;
   `remote_git_blame` returns bounded line-level metadata; and
   `remote_git_compare` compares two resolved commits with an optional
   workspace path. `remote_git_log` accepts `skip` (0-10000) for bounded
   history pagination and reports `skip`, `hasMore`, and `nextSkip`; a
   truncated page is not a complete history. All three remain strictly read-only, disable external diff
   and textconv, mark binary/non-UTF-8 output and truncation, and report
   structured errors rather than writing any file. `checkoutPath` selects a
   read-only Git view in the current workspace; checkout selection never
   changes the active file workspace, open tabs, or unsaved edits. Only
   worktrees inside the active workspace or separately saved authorized
   workspaces can be queried.
2. Git commands disable optional locks, pager, external diff, textconv,
   fsmonitor, and lazy fetch. Inspect truncation and structured errors rather
   than treating partial output as complete.
3. Never attempt stage, commit, checkout, reset, fetch, pull, push, or any Git
   write operation through plugin tools or remote commands described as Git
   inspection. No Git write operation is exposed.

## Environment, inspection, and LSP

1. `remote_directory_usage` is a bounded SFTP accounting snapshot: it never
   follows symlinks, defaults to non-recursive depth and limited entries, and
   reports partial permission failures and truncation explicitly. Do not
   present budget-truncated totals as exact disk usage.
2. `remote_process_list` omits command lines by default. Only request
   `includeCommandLine: true` when needed; when omitted, the Windows CIM query
   does not even select the `CommandLine` column. When returned, command lines
   are truncated and common secret-like patterns are redacted, but that
   sanitizing is not a complete data-loss-prevention guarantee. Prefer exact
   process metadata over command lines when diagnosing.
3. `remote_lsp_definition`, `remote_lsp_references`, and `remote_lsp_hover`
   query a fixed remote server preset selected by file extension, using
   1-based line and character positions. Sessions are reused in a bounded pool
   with a serial per-workspace queue and idle expiry. Definition and reference
   results include only workspace-internal relative locations and count
   omitted outside locations; hover text is inert, bounded, and marked when
   truncated. Request cancellation does not close the shared session.
   These queries require the language server to be installed on the remote
   host; report that capability honestly when it is missing.

## Mirrors, forwards, memory, and remote Skills

1. A local mirror is an explicit, dedicated local directory registered for one
   remote workspace with `remote_mirror_create`. It is not the same as direct
   remote editing and must not overlap another registered mirror. Use
   `remote_mirror_status`, `pull`, and `push` on conflict-free changes. If both
   sides changed, stop and show the conflict; use `remote_mirror_preview` and
   only resolve with `remote_mirror_resolve(confirm: true)` after explicit
   user intent. Neither side is silently overwritten.
2. `remote_mirror_watch` starts auto-push only when explicitly requested after
   user consent. It is debounced, pauses on conflicts, ignores synchronized
   writes/temporary files, and may report `watchMode: "polling"` when native
   recursive watching is unavailable. A completed sync is not a guarantee of
   continuous equality. `remote_mirror_remove` preserves local files unless
   explicitly confirmed; it never deletes remote files. Mirror paths accept
   only validated POSIX relative segments; reject backslashes, drives,
   absolute paths, traversal, NUL, and local symlink/junction escapes.
3. `remote_forward_start` creates local or reverse TCP forwarding. Loopback is
   the default. Reverse listeners and non-loopback binds require explicit user
   intent and `confirm: true`; never create a public listener without it.
   Stop/restart only the selected forward and release old resources. Report
   structured bind/permission/capability errors. Stopping is idempotent,
   destroys tracked active/half-open bridges before closing listeners, and
   must not let an in-flight reconnect reopen a stopped forward.
   `remote_forward_preview`
   returns only an active loopback local-forward URL; it neither launches a
   browser nor grants local permissions.
4. Shared memory is disabled until explicitly enabled. Never automatically
   record conversations, source code secrets, tokens, credentials, private
   keys, or OTP. Use `remote_memory_create/search/read/update/delete` with
   project/machine/session scope and revisions; credential-like content is
   rejected. Peer sync uses explicit authenticated encrypted bundles
   (`remote_memory_peer_export/import`), not direct SFTP peer sync or silent
   merge. Treat a conflict as unresolved until the user picks a policy.
5. Remote Skills are discovered only in approved directories. Listing or
   reading a remote `SKILL.md` does not make it a native Codex dynamically
   registered Skill. Trust is bound to the exact content hash; an edit makes
   previous trust stale and requires confirmation. Use `remote_skill_list`,
   `read`, `resource`, and `trust` with `confirm: true` as appropriate.
6. `remote_path_complete` and the sidebar completion list one authorized
   directory level only. They do not mirror the workspace, execute commands,
   upload/download, or modify Codex native `@` completion. Never claim native
   `@` integration.

## Audit, diagnostics, and deletion

1. `remote_diagnostics_health` reports backend capabilities, authentication
   provider availability, shared-transport facts, reconnect state, and service
   counts without secrets. Use it to diagnose unavailable channels; do not
   invent support when `capabilities` or a structured error says unsupported.
2. `remote_audit_list` shows local security metadata and `remote_audit_clear`
   clears only local plugin audit records after explicit confirmation. Audit
   and diagnostics never contain passwords, OTP, private keys, tokens, or file
   contents. Never send them to an unspecified external service.
3. Report backend honesty: `ssh2` and controlled OpenSSH both support config,
   keys, agent, ProxyJump/ProxyCommand, and interactive prompts as configured.
   OpenSSH may share channels through ControlMaster on POSIX, but reports
   `sharedTransport: false` on Windows/fallback and reports `ptyResize` and its
   mode according to the negotiated channel. A proxy chain's unknown proxied host must be
   verified in trusted OpenSSH/known_hosts first; the plugin has no one-click
   confirmation for that hop. GSSAPI/Kerberos and PKCS#11 require a configured
   local OpenSSH/provider environment and have not been validated end-to-end
   with a real KDC or hardware token.
4. Call `remote_delete_path` only for explicit user-requested deletion with
   `confirm: true`. Removing a saved workspace also requires confirmation and
   does not delete remote files.

Keep reads bounded with `maxBytes`. Use base64 only for binary or chunk
transfer data. Do not escape the workspace root, follow unauthorized symlinks,
or present partial, mocked, or platform-limited capabilities as complete
end-to-end support.
