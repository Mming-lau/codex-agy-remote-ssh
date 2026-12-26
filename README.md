<p align="center">
  <img src="./assets/icon.svg" width="84" height="84" alt="Remote SSH Workbench" />
</p>

<h1 align="center">Remote SSH Workbench (<code>codex-agy-remote-ssh</code>)</h1>

<p align="center">
  Multi-workspace SSH/SFTP file explorer, code editor, offline xterm.js PTY terminal, read-only Git inspector, and workspace-bounded Agent tools for <strong>Codex Desktop</strong> &amp; <strong>Antigravity</strong>.
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  Current version: <code>2.1.2</code> · License: <strong>MIT</strong> · Node.js <code>&gt;= 22</code> · Offline-bundled UI
</p>

---

## Why Use This Plugin Instead of Native AI Agent SSH?

Most AI coding tools connect to remote Linux machines in one of two native ways: installing a **remote IDE/agent server binary** on the target host, or letting the agent run **ad-hoc `ssh` shell commands** from your local terminal. Both approaches break down quickly in enterprise, air-gapped, legacy-Linux, or multi-workspace environments.

**Remote SSH Workbench** runs **100% locally** over standard SSH/SFTP and combines a visual sidebar workbench with 26 workspace-bounded MCP tools:

- **Zero remote installation (works on CentOS 7, old glibc & air-gapped hosts)** — Nothing is downloaded or executed as a daemon on the remote server. Even locked-down intranet machines with outdated glibc or no outbound internet work out of the box (including via the local SSH Project Launcher).
- **Safe interactive authentication without leaking secrets** — Ad-hoc `ssh` calls hang on password, key passphrase, or 2FA/OTP prompts and tempt users to paste secrets into chat or disable host checks. This plugin enforces strict `known_hosts` + SHA-256 verification and collects credentials solely through a private local UI channel — never in chat history, tool arguments, or logs.
- **Structured, conflict-safe edits instead of fragile shell quoting** — Raw `ssh` commands rely on brittle `sed`/`cat`/`awk` one-liners that can corrupt non-UTF-8 files (`GBK`/`GB18030`/`UTF-16`), strip BOM/CRLF, or silently overwrite concurrent changes. Here, file edits use atomic `remote_edit` / `remote_edit_batch` with `expectedRevision` conflict checks, encoding/EOL preservation, and strict workspace/symlink boundaries.
- **Explicit safety boundaries & bounded context** — Session policies (`read-only` / `workspace-write` / `danger-full-access`) require manual user approval in the UI with a 60-second single-use token; Git tools are strictly read-only; reads, searches, and command logs enforce hard byte/time budgets with explicit truncation flags instead of flooding the model context.
- **Persistent shared connection + visual human-in-the-loop workbench** — Rather than re-handshaking on every command (painful behind jump hosts or OTP), multiple workspaces share one connection with heartbeat and bounded reconnect, paired with a native file tree, multi-tab editor, Git diff viewer, and offline `xterm.js` PTY terminal inside both **Codex Desktop** and **Antigravity**.

| Capability | Native AI Agent SSH (Remote Binary / Raw `ssh` Shell) | Remote SSH Workbench (`codex-agy-remote-ssh`) |
| --- | --- | --- |
| **Remote host footprint** | Remote-SSH requires deploying a remote server binary (often fails on old glibc / air-gapped hosts) | **Zero remote install** — runs entirely locally over standard SSH/SFTP |
| **Auth & 2FA / OTP** | Shell `ssh` hangs on interactive prompts or risks exposing secrets in chat/env | **Private local auth channel** — strict SHA-256 host-key verification; passwords/OTPs never enter chat or logs |
| **File reading & editing** | Fragile shell quoting (`sed`/`cat`), easy encoding/CRLF corruption, no conflict guard | **Structured atomic edits** (`remote_edit` / `remote_edit_batch`) with `REVISION_CONFLICT` checks & `GBK`/`UTF-16`/BOM/EOL preservation |
| **Scope & permission control** | Unrestricted remote shell; agent can run outside target repo or mutate Git accidentally | **Workspace-bounded tools**, user-approved `read-only` / `workspace-write` policy modes, and **strictly read-only Git tools** |
| **Connection & output limits** | Per-command SSH overhead; noisy logs can overflow context or stall the agent | **Shared multiplexed connection** (heartbeat + bounded reconnect), cancellable background jobs, strict byte/time budgets |
| **Visual collaboration** | Raw terminal text only, or requires switching to a separate IDE window | **Built-in sidebar workbench**: file tree, editor/preview, Git diff/blame, and offline `xterm.js` PTY terminal |
| **Dual-host consistency** | Different setup and behavior across tools | **One offline-bundled plugin** for both **Codex Desktop** and **Antigravity** |

---

## Preview

<p align="center">
  <img src="./docs/images/workbench-editor-terminal.png" alt="Remote SSH Workbench — File Tree, Code Preview, and Docked SSH Terminal (Dark Theme)" width="100%" />
</p>

<table>
  <tr>
    <td width="50%">
      <img src="./docs/images/workbench-git-diff.png" alt="Read-only Git Status and Working Tree Diff" width="100%" />
      <p align="center"><sub>Read-only Git status, history, and diff inspection</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/images/workbench-services-light.png" alt="Workspace Services and Markdown Preview (Light Theme)" width="100%" />
      <p align="center"><sub>Background tasks, Markdown preview &amp; host light/dark theme sync</sub></p>
    </td>
  </tr>
</table>

---

## Highlights

- **Dual-host native plugin (Codex Desktop & Antigravity)** — Ships one unified plugin bundle with Codex manifests (`.codex-plugin/plugin.json`, `.mcp.json`) and Antigravity manifests (`plugin.json`, `mcp_config.json`), SEP-1865 `visibility: ["app"]` tool partitioning, side-pane & global entrypoints, and automatic host theme/font/locale sync.
- **Zero-config SSH discovery & multi-workspace sidebar** — Automatically reads `~/.ssh/config` (including `Include` directives, `ProxyJump`, and `ProxyCommand`). Open multiple remote directories across multiple hosts while sharing the underlying connection lifecycle, heartbeat, and bounded auto-reconnect.
- **Safe interactive authentication** — Enforces strict `known_hosts` and pinned SHA-256 host-key verification. Passwords, key passphrases, and OTPs are collected exclusively through a private local UI channel — never sent to chat, tool arguments, logs, or plaintext config.
- **Full-featured remote editor & preview** — Lazy-loaded paginated file tree, multi-tab editing, find/replace (`Ctrl+F` / `Ctrl+H`), encoding switching (`UTF-8`, `GBK`, `GB18030`, `Big5`, `UTF-16`), EOL/BOM preservation, live log tail/follow, offline Markdown rendering, and `highlight.js` syntax highlighting (including Verilog & SystemVerilog).
- **Offline xterm.js PTY terminal & bounded commands** — Bundled `xterm.js` with Fit & Unicode 11 addons, bottom-docked split view (`Ctrl+\``), clickable `file:line` jump links, plus synchronous and cancellable background command jobs with real exit codes.
- **Fast search & conflict-safe auto-refresh** — Uses `ripgrep` (falling back to batched GNU `find`/`grep` on legacy Linux hosts and bounded SFTP search). Automatically tracks open files and expanded folders with 3-way merge and revision-conflict protection.
- **Read-only Git & workspace services** — Inspect status, staged/unstaged diffs, paginated commit history, branches, blame, and authorized worktrees without mutating repositories. Includes chunked SHA-256 transfers, explicit local mirrors, confirmed local/reverse port forwarding, opt-in encrypted shared memory, trusted remote Skills, and redacted diagnostics.
- **SSH Project Launcher for offline / legacy Linux servers** — Bind a local launcher folder to a single remote SSH workspace (`.codex/config.toml` on Codex or `.agents/plugins/codex-agy-remote-ssh/` on Antigravity) so the client runs entirely on your local machine without installing a remote agent or upgrading glibc. Supports in-place upgrade and rollback.

---

## Requirements

- **Codex Desktop** (with plugin, MCP Apps, and sidebar entrypoint support) or **Antigravity** (with plugin & MCP Apps support)
- **Node.js 22+** (or Antigravity's bundled `agy-node`)
- **OpenSSH Client (`ssh`)** available on `PATH`
- An SSH server with **SFTP** enabled (POSIX absolute path for workspace root)

> Advanced auth methods (GSSAPI/Kerberos, PKCS#11, smart cards) rely on your local OpenSSH installation and system providers.

---

## Installation

### Codex Desktop

**From GitHub:**

```powershell
codex plugin marketplace add https://github.com/Mming-lau/codex-agy-remote-ssh
codex plugin add codex-agy-remote-ssh@codex-agy-remote-ssh
```

**From a local clone:**

```powershell
git clone https://github.com/Mming-lau/codex-agy-remote-ssh.git
codex plugin marketplace add .\codex-agy-remote-ssh
codex plugin add codex-agy-remote-ssh@codex-agy-remote-ssh
```

Restart Codex and enable **Remote SSH Workbench** in the Plugins Directory.

### Antigravity

Clone directly into Antigravity's plugins directory (no `npm install` needed):

```powershell
# Windows (PowerShell)
git clone https://github.com/Mming-lau/codex-agy-remote-ssh.git "$env:USERPROFILE\.gemini\config\plugins\codex-agy-remote-ssh"
```

```bash
# macOS / Linux
git clone https://github.com/Mming-lau/codex-agy-remote-ssh.git ~/.gemini/config/plugins/codex-agy-remote-ssh
```

Then open **Customizations → Plugins** in Antigravity to verify **Remote SSH Workbench** is enabled. You can launch it from the left sidebar (`Remote SSH`), the side pane `+` menu, or by asking the agent to open Remote SSH Workbench.

---

## Quick Start

1. Open **Remote SSH Workbench** from the Codex sidebar or Antigravity side pane / left sidebar (or invoke `remote_open_workbench` in chat).
2. Click the host/workspace picker at the top of the panel — hosts from `~/.ssh/config` appear automatically, or add a custom host manually.
3. Browse or paste an absolute remote directory path and choose **Connect and use this folder**.
4. On first connection to an unknown host, verify the displayed **SHA-256 fingerprint** before trusting.

### Binding a Dedicated SSH Project Launcher

For air-gapped or older Linux servers (e.g. CentOS 7) that cannot run remote agent binaries directly:

1. Select a saved remote workspace in the standard workbench, then open **SSH Project Entry** from the top connection menu.
2. Create a local launcher folder (for example, `~/RemoteProjects/[SSH] demo-app` or `C:\Users\<you>\RemoteProjects\[SSH] demo-app`). Only `AGENTS.md` and the local host launcher config (`.codex/config.toml` for Codex, or `.agents/plugins/codex-agy-remote-ssh/` for Antigravity) are written — no source code or credentials are copied.
3. Open that folder as a project/workspace in Codex or Antigravity. In bound mode, the server locks all 25 workspace tools to that single workspace and rejects mismatched targets.
4. After upgrading the plugin, reopen the same menu in the standard workbench to **upgrade in place** (with automatic `.bak` backup) or **restore the previous launcher**.

---

## Agent Tools & Safety Model

The server maintains 94 source implementations exposed as 49 MCP catalog tools: 26 model-visible tools for everyday engineering workflows and 23 internal tools reserved for the workbench UI and host lifecycle (annotated with `visibility: ["app"]` for Antigravity MCP Apps).

| Category | Model-Visible Tools (26) |
| --- | --- |
| **Workspace & Read** | `remote_open_workbench`, `remote_list_workspaces`, `remote_list_directory`, `remote_read_file`, `remote_stat`, `remote_search`, `remote_environment_info`, `remote_directory_usage` |
| **Controlled Edits** | `remote_write_file`, `remote_edit`, `remote_edit_batch`, `remote_create_directory`, `remote_copy_path`, `remote_delete_path` |
| **Commands & Jobs** | `remote_exec`, `remote_exec_start`, `remote_exec_status`, `remote_exec_log`, `remote_exec_cancel`, `remote_exec_wait` |
| **Read-Only Git** | `remote_git_status`, `remote_git_diff`, `remote_git_log`, `remote_git_branches`, `remote_git_show`, `remote_git_blame` |

### Key Security & Operational Boundaries

- **Session policy modes (`read-only` / `workspace-write` / `danger-full-access`)** — Policy elevation requires an explicit user confirmation in the panel policy control, which issues a single-use 60-second approval token; the model cannot self-elevate.
- **No credential persistence by default** — Passwords and passphrases are never stored in plaintext config; users may opt into in-memory retention or the OS credential store (Windows Credential Manager / Linux libsecret). OTPs are strictly single-use and never stored.
- **Bounded operations & no silent overwrites** — File writes verify revisions (`REVISION_CONFLICT`), search/read/exec/Git outputs enforce strict byte and time budgets with explicit truncation flags, and Git tools are strictly read-only.

See [`skills/remote-ssh/SKILL.md`](./skills/remote-ssh/SKILL.md) for complete tool usage rules and [`docs/limits.md`](./docs/limits.md) for full resource limits and operational boundaries.

---

## What's New in 2.1.2

- **v2.1.2**: Fixed Antigravity model tool outputs showing only one-line summaries — in `--host antigravity` mode, the 26 model-visible tools now serialize projected results into the MCP `content` text block (with a 2 MiB text cap that compacts oversized payloads with `textContentTruncated: true` while leaving `structuredContent` intact for sidebar UI previews, and appends bounded error details on failures); the 23 app-only internal tools and all Codex behavior remain completely unchanged.
- **v2.1.1**: Shortened the Antigravity MCP server key from `remoteWorkbench` to `ssh` in `mcp.json`, `mcp_config.json`, and Antigravity project launchers (with explicit `--host antigravity` in `mcp.json`) so all 49 tools fit within Antigravity's 64-character `^[a-zA-Z0-9_-]{1,64}$` limit (fixing dropped `remote_connection_control` / `remote_browse_directories`); added 64-character tool-name validation in `scripts/check.mjs`; documented why to use this plugin over native AI agent SSH in both READMEs; and added the cross-platform GitHub Actions CI workflow (`.github/workflows/ci.yml`).
- **v2.1.0**: Renamed project to `codex-agy-remote-ssh` and added incremental **Antigravity** support while preserving 100% Codex compatibility: dual-host `plugin.json` + `mcp_config.json` (`agy-node`, `--host antigravity`, `--data-dir ${PLUGIN_DATA}`), SEP-1865 `visibility: ["app"]` tool catalog, `com.google.antigravity/ui` side-pane/global entrypoints and context pills, JSON-RPC `ping` & `toggle-aux-pane` / `open-link` handling, `ELECTRON_RUN_AS_NODE` propagation for OpenSSH askpass, dual-host SSH project launchers, and Antigravity font/capability adaptation.
- **v2.0.2**: Tightened code preview banner spacing aligned with the code frame, reordered editor toolbar actions (`New Terminal → Save → Source/Preview`), and wired UI/code font variables to follow host typography automatically.
- **v2.0.0 – v2.0.1**: Full UI visual overhaul on top of `1.10.0` (compact single-line workspace bar, segmented `Files / Git / Services` navigation, micro-duotone icons, resizable sidebar splitter, seamless flat tabs, docked terminal split).

---

## Local Validation

No `npm install` is required. Verify module reachability, dual-host UI assembly, tool contracts, version consistency, and regression checks with:

```powershell
node scripts/check.mjs
```

---

## License & Third-Party Notices

Licensed under the [MIT License](./LICENSE). Bundled offline dependencies (`ssh2`, `iconv-lite`, `xterm.js`, `highlight.js`, and supporting libraries) retain their respective upstream licenses; see [`vendor/NOTICE.md`](./vendor/NOTICE.md).
