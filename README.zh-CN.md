<p align="center">
  <img src="./assets/icon.svg" width="84" height="84" alt="Remote SSH Workbench" />
</p>

<h1 align="center">Remote SSH Workbench (<code>codex-agy-remote-ssh</code>)</h1>

<p align="center">
  面向 <strong>Codex 桌面端</strong> 与 <strong>Antigravity</strong> 的多工作区 SSH/SFTP 工作台插件：集远程文件树、代码编辑器、离线 xterm.js 终端、只读 Git、后台任务与受边界约束的 Agent 工具于一体。
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  当前版本：<code>2.1.2</code> · 许可证：<strong>MIT</strong> · Node.js <code>&gt;= 22</code> · 全离线打包分发
</p>

---

## 为什么使用本插件，而不是原生 AI Agent 的 SSH？

目前主流 AI Agent 连接远程 Linux 服务器通常只有两种原生方式：一种是 **IDE/Agent 自带的 Remote-SSH**（需要在远端安装并运行重型远程服务端二进制），另一种是让 Agent 直接在本地终端里反复执行 **裸 `ssh` Shell 命令**。在企业内网、离线环境、老旧 Linux 服务器或需要严格权限隔离的工程场景中，这两种方式都会遇到明显瓶颈。

**Remote SSH Workbench** 完全在**本机运行**，仅依赖标准 SSH/SFTP 协议，将可视化侧边栏工作台与 26 个受工作区边界约束的 MCP 工具融为一体：

- **远端零安装，原生兼容老旧 Linux 与离线内网** — 不向服务器下发或驻留任何远程服务端进程。面对 CentOS 7 / 老旧 glibc、无外网访问或禁止安装未知二进制的服务器，也能开箱即用（并可通过本机「SSH 项目入口」直接绑定远程工程）。
- **安全隔离的交互认证，凭据不进对话** — 原生 Agent 执行裸 `ssh` 时遇到密码、私钥口令或动态 OTP 往往直接卡死，甚至诱使用户放宽主机校验或把敏感信息写进聊天与脚本。本插件强制执行 `known_hosts` 与 SHA-256 指纹校验，所有密码/口令/OTP 仅通过本机私有 UI 通道提交，绝不进入聊天上下文、工具参数或日志。
- **结构化、防冲突编辑，告别脆弱的 Shell 拼接** — 裸 `ssh` 依赖 `sed`/`awk`/`cat <<EOF` 改文件，极易因转义出错、编码不匹配（如 `GBK`/`GB18030`/`UTF-16`）或丢失 BOM/CRLF 导致文件损坏，也无法防止覆盖他人改动。本插件提供原子化 `remote_edit` / `remote_edit_batch`，自带修订号校验（`REVISION_CONFLICT`）、编码与换行保留以及严格路径/符号链接越界拦截。
- **明确的安全边界与有界上下文** — 支持 `read-only` / `workspace-write` / `danger-full-access` 会话策略，提权必须由用户在界面手动确认（60 秒一次性令牌）；Git 工具全程只读；文件读取、搜索与命令日志均设有字节/时间硬上限与明确截断标识，防止大输出撑爆模型上下文。
- **长连接复用 + 人机协同可视化工作台** — 多工作区共享底层连接、心跳保活与有上限自动重连，避免跳板机/2FA 场景下每条命令反复握手；同时在 **Codex 桌面端** 与 **Antigravity** 内置文件树、多标签编辑器、只读 Git 差异视图与离线 `xterm.js` 终端，让人随时审查与接管。

| 对比维度 | 原生 AI Agent 的 SSH（远程服务端 / 裸 `ssh` 命令） | Remote SSH Workbench（`codex-agy-remote-ssh`） |
| --- | --- | --- |
| **服务器依赖与侵入性** | Remote-SSH 需在远端下载并运行 Agent 二进制，老旧 glibc / 离线内网常直接失败 | **远端零安装** — 100% 本机运行，仅需标准 SSH/SFTP |
| **认证与 2FA / OTP** | 裸 `ssh` 遇到密码/口令/OTP 易卡死，或存在凭据泄露到聊天与日志的风险 | **本机私有认证通道** — 严格校验 SHA-256 主机指纹，凭据绝不进入模型上下文 |
| **文件读写与防覆盖** | 依赖易错的 Shell 转义拼接，易破坏 `GBK`/`UTF-16`/BOM/CRLF，无并发冲突保护 | **结构化原子编辑**（`remote_edit` / `remote_edit_batch`），支持修订号防覆盖与多编码无损保留 |
| **权限与目录边界** | 裸 Shell 权限过宽，易越出项目目录或误执行写操作型 Git 命令 | **工作区强锁定**、用户手动确认的只读/读写策略、**严格只读 Git 工具** |
| **连接稳定性与上下文控制** | 逐条命令重连开销大（跳板机/2FA 体验极差），大日志易撑爆上下文或卡死 | **共享长连接**（心跳 + 退避重连）、可取消后台任务、严格字节/时间预算与截断标记 |
| **人机协同体验** | 仅剩终端文本流，或需频繁切回其他 IDE 查看目录与代码差异 | **内置可视化工作台**：文件树、编辑器/预览、Git Diff/Blame、离线 `xterm.js` PTY 终端 |
| **跨宿主一致性** | 不同工具配置割裂、能力不统一 | **单一离线插件包**，同时原生适配 **Codex 桌面端** 与 **Antigravity** |

---

## 界面预览

<p align="center">
  <img src="./docs/images/workbench-editor-terminal.png" alt="Remote SSH Workbench — 远程文件树、代码预览与底部停靠终端（深色主题）" width="100%" />
</p>

<table>
  <tr>
    <td width="50%">
      <img src="./docs/images/workbench-git-diff.png" alt="只读 Git 状态与工作区差异对比" width="100%" />
      <p align="center"><sub>只读 Git 状态、提交历史与工作区差异对比</sub></p>
    </td>
    <td width="50%">
      <img src="./docs/images/workbench-services-light.png" alt="后台服务面板与 Markdown 预览（浅色主题）" width="100%" />
      <p align="center"><sub>后台任务、Markdown 渲染预览与宿主浅/深色主题自动跟随</sub></p>
    </td>
  </tr>
</table>

---

## 核心特性

- **双宿主原生适配（Codex 桌面端 + Antigravity）** — 单一插件包同时包含 Codex 清单（`.codex-plugin/plugin.json`、`.mcp.json`）与 Antigravity 清单（`plugin.json`、`mcp_config.json`），支持 SEP-1865 `visibility: ["app"]` 工具分层、侧栏与全局入口，并自动跟随宿主主题、字体与中英文语言。
- **自动发现 SSH 配置与多工作区管理** — 自动解析 `~/.ssh/config`（含 `Include`、多级 `ProxyJump` 与 `ProxyCommand`）。支持在同一侧栏同时管理多台主机与多个远程目录，同一连接资料共享底层连接、心跳保活与有上限的指数退避重连。
- **安全隔离的交互认证** — 严格校验 `known_hosts` 与 SHA-256 主机指纹，不提供静默忽略选项。密码、私钥口令与动态验证码仅通过本机私有通道提交，绝不进入聊天上下文、工具参数、日志或明文配置。
- **远程编辑、编码与预览** — 分页懒加载文件树、多标签编辑、文件内查找与替换（`Ctrl+F` / `Ctrl+H`）、多字符编码切换（`UTF-8`、`GBK`、`GB18030`、`Big5`、`UTF-16`）、自动保留 BOM 与换行格式、实时日志尾随、Markdown 排版预览与离线 `highlight.js` 高亮（含 Verilog / SystemVerilog）。
- **离线 xterm.js 终端与有界命令执行** — 内置 `xterm.js`（含 Fit 与 Unicode 11 插件），支持底部停靠分屏（`Ctrl+\``）、点击输出中的 `file:line` 跳转源码，以及同步或可取消的后台命令任务与真实退出码。
- **高效搜索与防冲突自动刷新** — 内容搜索优先使用 `ripgrep`，在老旧 Linux 服务器上自动降级为受检的 GNU `find`/`grep` 批量读取或有界 SFTP 搜索；打开文件与展开目录支持自动变化检测、逐行三方合并与保存修订号冲突保护。
- **只读 Git 与扩展工作区服务** — 支持只读查看状态、暂存/工作区差异、分页历史、分支、Blame 与授权 worktree；同时提供 SHA-256 校验大文件分块传输、显式本地镜像、需确认的本地/反向端口转发、加密共享记忆、受信任远端 Skills 与脱敏诊断。
- **面向离线/老旧 Linux 的 SSH 项目入口** — 在本机生成轻量启动目录绑定到单个远程工作区（Codex 生成 `.codex/config.toml`，Antigravity 生成 `.agents/plugins/codex-agy-remote-ssh/`），无需在服务器安装客户端或升级 glibc，支持原位更新与一键回退。

---

## 环境要求

- 支持插件与 MCP Apps 的 **Codex 桌面端** 或 **Antigravity**
- **Node.js 22 及以上版本**（Antigravity 可直接使用内置 `agy-node`）
- `PATH` 中可用的 **OpenSSH Client（`ssh`）**
- 启用 **SFTP** 的 SSH 服务器（工作区根目录为远程绝对 POSIX 路径）

> GSSAPI/Kerberos、PKCS#11 或智能卡等高级认证依赖本机 OpenSSH 及对应系统提供程序，插件本身不捆绑这些系统组件。

---

## 安装

### Codex 桌面端

**从 GitHub 安装：**

```powershell
codex plugin marketplace add https://github.com/Mming-lau/codex-agy-remote-ssh
codex plugin add codex-agy-remote-ssh@codex-agy-remote-ssh
```

**从本地克隆安装：**

```powershell
git clone https://github.com/Mming-lau/codex-agy-remote-ssh.git
codex plugin marketplace add .\codex-agy-remote-ssh
codex plugin add codex-agy-remote-ssh@codex-agy-remote-ssh
```

重启 Codex，在 Plugins Directory 中启用 **Remote SSH Workbench**。

### Antigravity

直接克隆到 Antigravity 插件目录即可使用（无需 `npm install`）：

```powershell
# Windows (PowerShell)
git clone https://github.com/Mming-lau/codex-agy-remote-ssh.git "$env:USERPROFILE\.gemini\config\plugins\codex-agy-remote-ssh"
```

```bash
# macOS / Linux
git clone https://github.com/Mming-lau/codex-agy-remote-ssh.git ~/.gemini/config/plugins/codex-agy-remote-ssh
```

随后在 Antigravity 的 **Customizations → Plugins** 页面确认启用 **Remote SSH Workbench**，即可从左侧边栏（`Remote SSH`）、右侧辅助面板 `+` 菜单或对话中直接打开。

---

## 快速开始

1. 在 Codex 侧边栏或 Antigravity 侧边栏 / 辅助面板打开 **Remote SSH Workbench**，或在对话中调用 `remote_open_workbench`。
2. 点击顶部主机与工作区入口：插件会自动列出 `~/.ssh/config` 中的主机别名，也可手工新增服务器连接。
3. 逐级浏览或直接粘贴远程绝对路径，点击 **连接并使用此目录**。
4. 首次连接未知主机时，请先核对弹窗中的 **SHA-256 指纹** 再确认信任。

### 使用 SSH 项目入口（适配无法联网或老旧 Linux 服务器）

1. 在普通工作台选中已保存的远程工作区，通过顶部连接菜单打开 **SSH 项目入口**。
2. 确认名称并在本机创建入口目录（例如 `~/RemoteProjects/[SSH] demo-app` 或 `C:\Users\<用户名>\RemoteProjects\[SSH] demo-app`）。本地仅写入 `AGENTS.md` 与对应宿主启动配置（Codex 为 `.codex/config.toml`，Antigravity 为 `.agents/plugins/codex-agy-remote-ssh/`），不复制远端源码或任何凭据。
3. 在 Codex 或 Antigravity 中将该本地目录作为项目/工作区打开。绑定模式下服务端会将 25 个工作区工具严格锁定到该唯一工作区，拒绝跨目标访问。
4. 插件升级后，可在普通工作台的同一菜单中执行 **原位更新入口**（自动生成 `.bak` 备份）或 **恢复上一版入口**。

---

## Agent 工具与安全边界

普通模式下，源码中维护 94 个 `remote_*` 实现定义，MCP 目录共 49 个，其中模型可见 26 个，内部保留 23 个（供侧边栏 UI 与宿主生命周期调用，在 Antigravity 中标记为 `visibility: ["app"]`）。

| 分类 | 模型可见工具（26 个） |
| --- | --- |
| **工作区与读取** | `remote_open_workbench`、`remote_list_workspaces`、`remote_list_directory`、`remote_read_file`、`remote_stat`、`remote_search`、`remote_environment_info`、`remote_directory_usage` |
| **受控文件编辑** | `remote_write_file`、`remote_edit`、`remote_edit_batch`、`remote_create_directory`、`remote_copy_path`、`remote_delete_path` |
| **远程命令与任务** | `remote_exec`、`remote_exec_start`、`remote_exec_status`、`remote_exec_log`、`remote_exec_cancel`、`remote_exec_wait` |
| **只读 Git 查询** | `remote_git_status`、`remote_git_diff`、`remote_git_log`、`remote_git_branches`、`remote_git_show`、`remote_git_blame` |

### 安全与运行边界

- **会话策略隔离（`read-only` / `workspace-write` / `danger-full-access`）** — 提升会话权限必须由用户在侧栏策略控件确认，并签发 60 秒有效的一次性批准令牌；模型无法自行提权。
- **凭据最小留存** — 默认不保存密码或私钥口令；仅在用户明确选择时保存在进程内存或系统凭据库（Windows Credential Manager / Linux libsecret）。OTP 严格单次有效且永不持久化。
- **有界执行与防静默覆盖** — 文件写入严格校验修订号（`REVISION_CONFLICT`），搜索、读取、命令与 Git 输出均有明确字节/时间预算及截断标识；Git 工具全程严格只读。

完整工具调用语义见 [`skills/remote-ssh/SKILL.md`](./skills/remote-ssh/SKILL.md)，详细资源上限与行为边界见 [`docs/limits.md`](./docs/limits.md)。

---

## 2.1.2 更新亮点

- **v2.1.2**：修复 Antigravity 下模型调用 `remote_*` 工具只能看到单行摘要的问题——在 `--host antigravity` 模式下，将 26 个模型可见工具的投影结果同步序列化进 MCP `content` 文本块（设置 2 MiB 文本预算上限，超限时保留元数据与 `textContentTruncated: true` 及分页提示，同时保持 `structuredContent` 完整供侧栏大文件/图片预览使用；报错时同步附带有界错误详情）；23 个内部工具与 Codex 端原有逻辑均保持完全不变。
- **v2.1.1**：修复 Antigravity 连接失败问题——将 `mcp.json`、`mcp_config.json` 与 Antigravity 项目入口中的 MCP 服务名从 `remoteWorkbench` 缩短为 `ssh`（并在 `mcp.json` 补齐 `--host antigravity`），使全部 49 个工具均满足 Antigravity 64 字符命名上限（解决 `remote_connection_control`、`remote_browse_directories` 被丢弃的问题）；在 `scripts/check.mjs` 中新增 64 字符工具名回归校验；在中英文 README 开头补齐与原生 AI Agent SSH 的对比说明；新增三平台 GitHub Actions CI 工作流（`.github/workflows/ci.yml`）。
- **v2.1.0**：项目更名为 `codex-agy-remote-ssh`，在 100% 保持 Codex 兼容的基础上增量加入 **Antigravity** 原生适配：双宿主 `plugin.json` 与 `mcp_config.json`（`agy-node`、`--host antigravity`、`--data-dir ${PLUGIN_DATA}`）、SEP-1865 `visibility: ["app"]` 工具可见性分层、`com.google.antigravity/ui` 辅助面板/全局入口与上下文胶囊、JSON-RPC `ping` 与 `toggle-aux-pane`/`open-link` 兼容、OpenSSH askpass 的 `ELECTRON_RUN_AS_NODE` 透传、双宿主 SSH 项目入口以及 Antigravity 宿主字体与能力自适应。
- **v2.0.2**：收紧代码预览提示条间距并与代码框左对齐；调整编辑器顶栏顺序为「新建终端 → 保存 → 源码/预览」；完善字体与字号变量链路以自动跟随宿主排版设置。
- **v2.0.0 – v2.0.1**：基于 `1.10.0` 完成纯界面层重构（紧凑单行工作区选择器、文件 / Git / 服务三段式切换、微双色图标、侧栏拖拽调宽、无缝扁平标签与底部终端分屏）。

---

## 本地校验

仓库自带全部运行依赖，无需执行 `npm install`。运行以下命令可验证模块可达性、双宿主侧栏组装、工具契约、版本一致性与全部回归检查：

```powershell
node scripts/check.mjs
```

---

## 许可证与第三方组件

本项目采用 [MIT License](./LICENSE)。随包分发的离线依赖（`ssh2`、`iconv-lite`、`xterm.js`、`highlight.js` 等）保留各自上游许可证，详情见 [`vendor/NOTICE.md`](./vendor/NOTICE.md)。
