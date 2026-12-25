<p align="center">
  <img src="./assets/icon.svg" width="84" height="84" alt="Remote SSH Workbench" />
</p>

<h1 align="center">Remote SSH Workbench</h1>

<p align="center">
  Multi-workspace SSH/SFTP file explorer, code editor, offline xterm.js PTY terminal, read-only Git inspector, and workspace-bounded Agent tools for Codex Desktop.
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  Current version: <code>2.0.2</code> · License: <strong>MIT</strong> · Node.js <code>&gt;= 22</code> · Offline-bundled UI
</p>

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

- **Zero-config SSH discovery & multi-workspace sidebar** — Automatically reads `~/.ssh/config` (including `Include` directives, `ProxyJump`, and `ProxyCommand`). Open multiple remote directories across multiple hosts while sharing the underlying connection lifecycle, heartbeat, and bounded auto-reconnect.
- **Safe interactive authentication** — Enforces strict `known_hosts` and pinned SHA-256 host-key verification. Passwords, key passphrases, and OTPs are collected exclusively through a private local UI channel — never sent to chat, tool arguments, logs, or plaintext config.
- **Full-featured remote editor & preview** — Lazy-loaded paginated file tree, multi-tab editing, find/replace (`Ctrl+F` / `Ctrl+H`), encoding switching (`UTF-8`, `GBK`, `GB18030`, `Big5`, `UTF-16`), EOL/BOM preservation, live log tail/follow, offline Markdown rendering, and `highlight.js` syntax highlighting (including Verilog & SystemVerilog).
- **Offline xterm.js PTY terminal & bounded commands** — Bundled `xterm.js` with Fit & Unicode 11 addons, bottom-docked split view (`Ctrl+\``), clickable file:line jump links, plus synchronous and cancellable background command jobs with real exit codes.
- **Fast search & conflict-safe auto-refresh** — Uses `ripgrep` (falling back to batched GNU `find`/`grep` on legacy Linux hosts and bounded SFTP search). Automatically tracks open files and expanded folders with 3-way merge and revision-conflict protection.
- **Read-only Git & workspace services** — Inspect status, staged/unstaged diffs, paginated commit history, branches, blame, and authorized worktrees without mutating repositories. Includes chunked SHA-256 transfers, explicit local mirrors, confirmed local/reverse port forwarding, opt-in encrypted shared memory, trusted remote Skills, and redacted diagnostics.
- **SSH Project Launcher for offline / legacy Linux servers** — Bind a local launcher folder (`AGENTS.md` + `.codex/config.toml`) to a single remote SSH workspace so Codex runs entirely on your local machine without installing Codex or upgrading glibc on the server. Supports in-place upgrade and rollback.
- **Host-native & completely offline** — Automatically follows Codex theme, fonts, font sizes, and locale (English / Simplified Chinese). Ships all runtime and UI dependencies offline with no `npm install` or runtime CDN calls.

---

## Requirements

- **Codex Desktop** with plugin, MCP Apps, and sidebar entrypoint support
- **Node.js 22+**
- **OpenSSH Client (`ssh`)** available on `PATH`
- An SSH server with **SFTP** enabled (POSIX absolute path for workspace root)

> Advanced auth methods (GSSAPI/Kerberos, PKCS#11, smart cards) rely on your local OpenSSH installation and system providers.

---

## Installation

### From GitHub

```powershell
codex plugin marketplace add https://github.com/Mming-lau/codex-remote-ssh
codex plugin add codex-remote-ssh@codex-remote-ssh
```

Restart Codex and enable **Remote SSH Workbench** in the Plugins Directory.

### From a Local Clone

```powershell
git clone https://github.com/Mming-lau/codex-remote-ssh.git
codex plugin marketplace add .\codex-remote-ssh
codex plugin add codex-remote-ssh@codex-remote-ssh
```

---

## Quick Start

1. Open **Remote SSH Workbench** from the Codex sidebar (or invoke `remote_open_workbench` in chat).
2. Click the host/workspace picker at the top of the sidebar — hosts from `~/.ssh/config` appear automatically, or add a custom host manually.
3. Browse or paste an absolute remote directory path and choose **Connect and use this folder**.
4. On first connection to an unknown host, verify the displayed **SHA-256 fingerprint** before trusting.

### Binding a Dedicated SSH Project Launcher

For air-gapped or older Linux servers (e.g. CentOS 7) that cannot run Codex directly:

1. Select a saved remote workspace in the standard workbench, then open **SSH Project Entry** from the top connection menu.
2. Create a local launcher folder (for example, `~/RemoteProjects/[SSH] demo-app` or `C:\Users\<you>\RemoteProjects\[SSH] demo-app`). Only `AGENTS.md` and `.codex/config.toml` are written locally — no source code or credentials are copied.
3. Open that folder in Codex via **Select Project**. In bound mode, the server locks all 25 workspace tools to that single workspace and rejects mismatched targets.
4. After upgrading the plugin, reopen the same menu in the standard workbench to **upgrade in place** (with automatic `.bak` backup) or **restore the previous launcher**.

---

## Agent Tools & Safety Model

The server maintains 94 source implementations exposed as 49 MCP catalog tools: 26 model-visible tools for everyday engineering workflows and 23 internal tools reserved for the sidebar UI and host lifecycle.

| Category | Model-Visible Tools (26) |
| --- | --- |
| **Workspace & Read** | `remote_open_workbench`, `remote_list_workspaces`, `remote_list_directory`, `remote_read_file`, `remote_stat`, `remote_search`, `remote_environment_info`, `remote_directory_usage` |
| **Controlled Edits** | `remote_write_file`, `remote_edit`, `remote_edit_batch`, `remote_create_directory`, `remote_copy_path`, `remote_delete_path` |
| **Commands & Jobs** | `remote_exec`, `remote_exec_start`, `remote_exec_status`, `remote_exec_log`, `remote_exec_cancel`, `remote_exec_wait` |
| **Read-Only Git** | `remote_git_status`, `remote_git_diff`, `remote_git_log`, `remote_git_branches`, `remote_git_show`, `remote_git_blame` |

### Key Security & Operational Boundaries

- **Session policy modes (`read-only` / `workspace-write` / `danger-full-access`)** — Policy elevation requires an explicit user confirmation in the sidebar policy control, which issues a single-use 60-second approval token; the model cannot self-elevate.
- **No credential persistence by default** — Passwords and passphrases are never stored in plaintext config; users may opt into in-memory retention or the OS credential store (Windows Credential Manager / Linux libsecret). OTPs are strictly single-use and never stored.
- **Bounded operations & no silent overwrites** — File writes verify revisions (`REVISION_CONFLICT`), search/read/exec/Git outputs enforce strict byte and time budgets with explicit truncation flags, and Git tools are strictly read-only.

See [`skills/remote-ssh/SKILL.md`](./skills/remote-ssh/SKILL.md) for complete tool usage rules and [`docs/limits.md`](./docs/limits.md) for full resource limits and operational boundaries.

---

## What's New in 2.0.2

- **v2.0.2**: Tightened code preview banner spacing aligned with the code frame, reordered editor toolbar actions (`New Terminal → Save → Source/Preview`), and wired UI/code font variables to follow Codex host typography automatically.
- **v2.0.1**: Refined micro-duotone file tree & tab icons, upgraded empty-state welcome view with keyboard shortcut pills, added resizable sidebar splitter, and unified Git/Services panel styling.
- **v2.0.0**: Pure UI visual overhaul on top of `1.10.0` (compact single-line workspace bar, segmented `Files / Git / Services` navigation, inline search toggles, seamless flat tabs, docked terminal splitter) with zero breaking server/tool contract changes.

---

## Local Validation

No `npm install` is required. Verify module reachability, UI assembly, tool contracts, version consistency, and regression checks with:

```powershell
node scripts/check.mjs
```

---

## License & Third-Party Notices

Licensed under the [MIT License](./LICENSE). Bundled offline dependencies (`ssh2`, `iconv-lite`, `xterm.js`, `highlight.js`, and supporting libraries) retain their respective upstream licenses; see [`vendor/NOTICE.md`](./vendor/NOTICE.md).
