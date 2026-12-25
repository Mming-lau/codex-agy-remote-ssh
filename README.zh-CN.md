<p align="center">
  <img src="./assets/icon.svg" width="84" height="84" alt="Remote SSH Workbench" />
</p>

<h1 align="center">Remote SSH Workbench</h1>

<p align="center">
  面向 Codex 桌面端的多工作区 SSH/SFTP 工作台插件：集远程文件树、代码编辑器、离线 xterm.js 终端、只读 Git、后台任务与受边界约束的 Agent 工具于一体。
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  当前版本：<code>2.0.2</code> · 许可证：<strong>MIT</strong> · Node.js <code>&gt;= 22</code> · 全离线打包分发
</p>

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

- **自动发现 SSH 配置与多工作区管理** — 自动解析 `~/.ssh/config`（含 `Include`、多级 `ProxyJump` 与 `ProxyCommand`）。支持在同一侧栏同时管理多台主机与多个远程目录，同一连接资料共享底层连接、心跳保活与有上限的指数退避重连。
- **安全隔离的交互认证** — 严格校验 `known_hosts` 与 SHA-256 主机指纹，不提供静默忽略选项。密码、私钥口令与动态验证码仅通过本机私有通道提交，绝不进入聊天上下文、工具参数、日志或明文配置。
- **远程编辑、编码与预览** — 分页懒加载文件树、多标签编辑、文件内查找与替换（`Ctrl+F` / `Ctrl+H`）、多字符编码切换（`UTF-8`、`GBK`、`GB18030`、`Big5`、`UTF-16`）、自动保留 BOM 与换行格式、实时日志尾随、Markdown 排版预览与离线 `highlight.js` 高亮（含 Verilog / SystemVerilog）。
- **离线 xterm.js 终端与有界命令执行** — 内置 `xterm.js`（含 Fit 与 Unicode 11 插件），支持底部停靠分屏（`Ctrl+\``）、点击输出中的 `file:line` 跳转源码，以及同步或可取消的后台命令任务与真实退出码。
- **高效搜索与防冲突自动刷新** — 内容搜索优先使用 `ripgrep`，在老旧 Linux 服务器上自动降级为受检的 GNU `find`/`grep` 批量读取或有界 SFTP 搜索；打开文件与展开目录支持自动变化检测、逐行三方合并与保存修订号冲突保护。
- **只读 Git 与扩展工作区服务** — 支持只读查看状态、暂存/工作区差异、分页历史、分支、Blame 与授权 worktree；同时提供 SHA-256 校验大文件分块传输、显式本地镜像、需确认的本地/反向端口转发、加密共享记忆、受信任远端 Skills 与脱敏诊断。
- **面向离线/老旧 Linux 的 SSH 项目入口** — 在本机生成轻量启动目录（仅含 `AGENTS.md` 与 `.codex/config.toml`）绑定到单个远程工作区，无需在服务器安装 Codex 或升级 glibc，支持原位更新与一键回退。
- **原生融入宿主、零外网依赖** — 主题、字体、字号与中英文界面自动跟随 Codex 宿主设置；所有前后端依赖随插件离线分发，无需 `npm install`，无运行时 CDN 请求。

---

## 环境要求

- 支持插件、MCP Apps 与 sidebar entrypoint 的 **Codex 桌面端**
- **Node.js 22 及以上版本**
- `PATH` 中可用的 **OpenSSH Client（`ssh`）**
- 启用 **SFTP** 的 SSH 服务器（工作区根目录为远程绝对 POSIX 路径）

> GSSAPI/Kerberos、PKCS#11 或智能卡等高级认证依赖本机 OpenSSH 及对应系统提供程序，插件本身不捆绑这些系统组件。

---

## 安装

### 从 GitHub 安装

```powershell
codex plugin marketplace add https://github.com/Mming-lau/codex-remote-ssh
codex plugin add codex-remote-ssh@codex-remote-ssh
```

重启 Codex，在 Plugins Directory 中启用 **Remote SSH Workbench**。

### 从本地克隆安装

```powershell
git clone https://github.com/Mming-lau/codex-remote-ssh.git
codex plugin marketplace add .\codex-remote-ssh
codex plugin add codex-remote-ssh@codex-remote-ssh
```

---

## 快速开始

1. 在 Codex 侧边栏打开 **Remote SSH Workbench**，或在对话中调用 `remote_open_workbench`。
2. 点击顶部主机与工作区入口：插件会自动列出 `~/.ssh/config` 中的主机别名，也可手工新增服务器连接。
3. 逐级浏览或直接粘贴远程绝对路径，点击 **连接并使用此目录**。
4. 首次连接未知主机时，请先核对弹窗中的 **SHA-256 指纹** 再确认信任。

### 使用 SSH 项目入口（适配无法联网或老旧 Linux 服务器）

1. 在普通工作台选中已保存的远程工作区，通过顶部连接菜单打开 **SSH 项目入口**。
2. 确认名称并在本机创建入口目录（例如 `~/RemoteProjects/[SSH] demo-app` 或 `C:\Users\<用户名>\RemoteProjects\[SSH] demo-app`）。本地仅写入 `AGENTS.md` 和 `.codex/config.toml`，不复制远端源码或任何凭据。
3. 在 Codex 的 **选择项目** 中打开该本地目录。绑定模式下服务端会将 25 个工作区工具严格锁定到该唯一工作区，拒绝跨目标访问。
4. 插件升级后，可在普通工作台的同一菜单中执行 **原位更新入口**（自动生成 `.bak` 备份）或 **恢复上一版入口**。

---

## Agent 工具与安全边界

普通模式下，源码中维护 94 个 `remote_*` 实现定义，MCP 目录共 49 个，其中模型可见 26 个，内部保留 23 个（供侧边栏 UI 与宿主生命周期调用）。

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

## 2.0.2 更新亮点

- **v2.0.2**：收紧代码预览提示条间距并与代码框左对齐；调整编辑器顶栏顺序为「新建终端 → 保存 → 源码/预览」；完善字体与字号变量链路以自动跟随 Codex 宿主排版设置。
- **v2.0.1**：重绘文件树与标签页微双色图标体系，升级空态欢迎页与快捷键胶囊，新增侧栏拖拽调宽分隔条，并统一 Git 与服务面板视觉细节。
- **v2.0.0**：基于 `1.10.0` 完成纯界面层重构（紧凑单行工作区选择器、文件 / Git / 服务三段式切换、内嵌搜索开关、无缝扁平标签与底部终端分屏），服务端逻辑与工具契约零破坏性变更。

---

## 本地校验

仓库自带全部运行依赖，无需执行 `npm install`。运行以下命令可验证模块可达性、侧栏组装、工具契约、版本一致性与全部回归检查：

```powershell
node scripts/check.mjs
```

---

## 许可证与第三方组件

本项目采用 [MIT License](./LICENSE)。随包分发的离线依赖（`ssh2`、`iconv-lite`、`xterm.js`、`highlight.js` 等）保留各自上游许可证，详情见 [`vendor/NOTICE.md`](./vendor/NOTICE.md)。
