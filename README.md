<div align="center">

# `pi-ssh-rpc`

**为 [Pi Coding Agent](https://pi.dev) 打造的零延迟本地 CLI/TUI 与官方 SSH 远程插件**  
*100% 服务端全托管 · 本地零延迟输入滚动 · `/ssh` ↔ `/local` 秒切 · 断线重连保活 · 零外部依赖*

[![CI](https://github.com/xi-rong/pi-ssh-rpc/actions/workflows/ci.yml/badge.svg)](https://github.com/xi-rong/pi-ssh-rpc/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.18](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Pi Package](https://img.shields.io/badge/Pi-Package-ff6b35)](https://pi.dev)

**简体中文** | [English](./README.en.md)

</div>

---

## 为什么做 `pi-ssh-rpc`？

如果你希望像 **Codex Desktop / CLI** 那样在本地终端操作远端服务器上的 Pi，通常会遇到几个痛点：

- 直接 `ssh` 上服务器再运行 `pi`：跨网打字、粘贴、滚屏都有按键延迟，断网即断线。
- 仅转发工具的插件（如 `pi-ssh` / `@99percentpeople/pi-ssh-remote`）：只把 `read/write/edit/bash` 转发到远端，**Pi 主进程、LLM 请求、鉴权与会话仍跑在本地**，不适合“本地只当瘦客户端、一切托管在服务器”的场景。
- Web/PWA 方案（如 `pi-remote`）：需要浏览器，不是纯粹的终端 CLI/TUI 体验。

**`pi-ssh-rpc`** 基于 Pi 原生无头协议 **`pi --mode rpc`（严格 LF 分隔 JSONL）** 构建，既是**可直接 `pi install` 的官方 Pi 插件包**，也可作为**独立终端 CLI (`pi-ssh-rpc`)** 运行：

| 方案对比 | Pi 主进程 / LLM 鉴权 / 会话 | 交互形态 | 官方 `pi` 内 `/ssh` 切换 | 断网/休眠保活重连 |
|---|---|---|---|---|
| `ssh` + 远端 `pi` | 远端 | 远端 TTY（有输入延迟） | 不支持 | 需额外 `tmux`/`mosh` |
| `pi-ssh` 等工具转发插件 | **本地**（仅转发工具） | 原生 TUI | 不支持全托管 | 不支持 |
| `pi-remote` | 远端 (`--mode rpc`) | Web / PWA | 不支持 | 部分支持 |
| **`pi-ssh-rpc`（本项目）** | **100% 远端 (`--mode rpc`)** | **本地零延迟 CLI/TUI** | **支持 (`/ssh` ↔ `/local`)** | **内置 (`--persist` UDS Broker)** |

---

## 架构一览

```text
┌──────────────────────────────────────────────────────────────────────┐
│  本地机器 (macOS / Linux)                                             │
│                                                                      │
│   官方 pi (输入 /ssh) ──▶ tui.stop() 移交终端 ──▶ pi-ssh-rpc 本地 TUI  │
│                                  ▲                ├─ 0ms 本地编辑/粘贴 │
│                                  │ (/local 返回)   ├─ 本地滚动/模糊搜索  │
│                                  └────────────────┤─ 严格 LF JSONL    │
└───────────────────────────────────────────────────┼─────────┬────────┘
                                                    │ SSH -T -e none
                                                    │ ControlMaster 复用
                                                    ▼
┌──────────────────────────────────────────────────────────────────────┐
│  远端服务器（只需装官方 pi，无需安装本插件，无需 tmux / socat / 开放端口） │
│                                                                      │
│   直连模式:  SSH stdin/stdout ──────────────────▶ pi --mode rpc      │
│   保活模式:  SSH ──▶ broker.mjs (~/.pi-ssh-rpc/*.sock, 0600) ──▶ pi rpc  │
│                                                    ├─ LLM API & 鉴权  │
│                                                    ├─ Session 会话    │
│                                                    ├─ Skills & 扩展   │
│                                                    └─ read/write/bash │
└──────────────────────────────────────────────────────────────────────┘
```

---

## 核心特性

- **官方 Pi Package 形态**：支持 `pi install git:github.com/xi-rong/pi-ssh-rpc`，在原生 `pi` 内输入 `/ssh` 无缝进入远端模式，输入 `/local` 或 `/quit` 瞬间切回本地会话。
- **100% 服务端全托管**：连接远端后，模型列表（`Ctrl+P` / `/model`）、Skill 与扩展命令（`/skill`）、会话历史、API Key / 账号鉴权及全部工具执行均 **100% 来自远端服务器**，与本机配置完全隔离；远端服务器**无需安装本插件**。
- **本地零延迟终端体验**：基于原生 ANSI 同步输出（DEC `?2026`），内置中文/CJK 宽字符对齐、Bracketed Paste 多行粘贴、鼠标滚轮/`PgUp`/`PgDn` 本地滚动、实时 `/` 命令下拉菜单、可搜索模型与 Skill 弹窗。
- **零依赖远端持久化保活（`--persist`）**：自动在远端用户目录部署轻量零依赖 Node.js UDS Broker（`~/.pi-ssh-rpc/sessions/<name>.sock`，权限 `0600`），电脑休眠、Wi-Fi 切换或关闭终端都不会终止远端正在运行的 Pi 任务，随时秒级 `reattach`。
- **生产级 SSH 工程细节**：
  - 自动探测非交互式 SSH 下的 `PATH`（`nvm` / `fnm` / `volta` / `asdf` / `mise` / `pnpm` / `npm-global` / `conda` / `~/.local/bin` / 登录 Shell），并通过 `exec 3>&1 1>&2 ... exec 1>&3 3>&-` 隔离 `.bashrc`/MOTD 输出，确保 JSONL `stdout` 零污染；
  - 支持 `~/.ssh/config` 别名自动发现、自定义端口、`ProxyJump`、`ControlMaster` 复用（`~/.pi-ssh-rpc/mux/%C`）、`-T -e none` 8-bit 纯净透传，以及仿 Codex 风格的 `~/.pi-ssh-rpc/hosts.json` 主机管理；
  - 严格按 `0x0A`（LF）字节流切分 JSONL，绝不被 `U+2028`/`U+2029` 或跨包截断的多字节 UTF-8 破坏。
- **零外部运行时依赖**：仅依赖 Node.js `>= 22.18.0` 标准库，冷启动 < 50ms。

---

## 快速安装

### 环境要求

- **本地机器**：Node.js `>= 22.18.0`、OpenSSH（`ssh`）。
- **远端服务器**：已安装官方 `pi`（`curl -fsSL https://pi.dev/install.sh | sh`）并配置好远端模型鉴权。

### 方式一：作为官方 Pi 插件安装（推荐）

```bash
pi install git:github.com/xi-rong/pi-ssh-rpc
```

安装完成后直接启动官方 `pi`，在对话中输入 `/ssh` 即可使用。

### 方式二：安装为独立 CLI（`pi-ssh-rpc`，本机不装 `pi` 也能用）

```bash
git clone https://github.com/xi-rong/pi-ssh-rpc.git
cd pi-ssh-rpc
npm run install:local   # 软链到 ~/.local/bin/pi-ssh-rpc，无需 sudo
```

确认 `~/.local/bin` 在你的 `$PATH` 中，运行 `pi-ssh-rpc --help` 验证。

---

## 使用指南

### 1. 在官方 `pi` 内使用（推荐工作流）

直接启动原生 `pi`：

```bash
pi
```

在原生 `pi` 中执行：

```text
/ssh                                            # 连接默认主机，或打开最近工作区 / SSH 主机选择器（支持远端目录浏览）
/ssh list                                       # 总是打开主机与最近工作区选择器
/ssh last                                       # 一键直连最近一次打开的远端工作区
/ssh default devbox:~/projects/myapp            # 设为默认远端工作区（之后直接敲 /ssh 零弹窗秒连）
/ssh default clear                              # 清除默认主机
/ssh devbox:~/projects/myapp                    # 一步直连远端并新建空白会话
/ssh devbox:~/projects/myapp --persist work     # 开启远端保活会话（断网/休眠不中断任务）
/ssh add devbox user@host:~/projects --persist  # 保存命名主机配置
/ssh remove devbox                              # 删除已保存主机
/ssh sessions devbox                            # 查看远端存活的持久化 Pi 会话
/ssh kill devbox work                           # 优雅关闭远端指定持久化会话
```

也可在启动 `pi` 时直接带参数跳进远端：

```bash
pi --ssh devbox:~/projects/myapp
pi --ssh devbox:~/projects/myapp --ssh-persist work
```

### 2. 在远端 TUI 界面内的高频操作

进入远端视图后，本地输入 `/` 会实时弹出命令下拉菜单：

| 快捷键 / 命令 | 说明 |
|---|---|
| `/resume` 或 `/sessions` | 自由浏览并搜索切换远端服务器历史会话（或一键新建空白会话） |
| `Ctrl+P` 或 `/model` | 打开**可搜索**的远端模型选择器（100% 展示远端服务器可用模型） |
| `Shift+Tab` 或 `/thinking` | 切换/循环远端思考深度（`off` / `low` / `medium` / `high`） |
| `/skill` 或 `/skills` | 打开**可搜索**的远端 Skill、Prompt 模板与 Extension 命令选择器 |
| `/ssh` | 切换到其他远端服务器或新增主机 |
| `/local` 或 `/quit` | 退出远端视图（`--persist` 模式下保持远端存活）并瞬间返回本地原生 `pi` |
| `/fork` | 从远端历史消息任意节点分叉会话 |
| `/settings` | 配置远端自动压缩、Steering/Follow-up 队列模式及思考块显示 |
| `/compact` / `/stats` / `/new` / `/name` / `/export` | 完整的远端会话管理命令 |
| `!<命令>` | 直接在远端服务器执行 Bash 命令并实时流式回显 |
| `Alt+Enter` / `Shift+Enter` / `Ctrl+J` | 本地编辑器换行 |
| 鼠标滚轮 / `PgUp` / `PgDn` / `Shift+↑↓` | 本地零延迟滚动历史记录 |
| `Esc` / `Ctrl+C`（运行中） | 清空队列并恢复到输入框，同时向远端发送 `abort` |
| `/detach` / `/kill-remote` | 断开并保留远端 `--persist` 会话 / 彻底关闭远端 Broker 与 Pi |

### 3. 独立 CLI 模式（`pi-ssh-rpc`）

```bash
# 本地 Pi 模式
pi-ssh-rpc

# 远端 SSH 直连模式（支持 ~/.ssh/config 别名、user@host:/path、ssh://host:port/path）
pi-ssh-rpc --ssh devbox:~/projects/myapp

# 远端持久化保活模式
pi-ssh-rpc --ssh devbox:~/projects/myapp --persist work
pi-ssh-rpc --ssh devbox --list-sessions
pi-ssh-rpc --ssh devbox --kill-session work

# 保存常用 SSH 主机配置（~/.pi-ssh-rpc/hosts.json）
pi-ssh-rpc hosts add devbox user@host:~/projects --persist
pi-ssh-rpc hosts list
pi-ssh-rpc --ssh devbox

# 非交互式单次执行（适合脚本与自动化）
pi-ssh-rpc --ssh devbox:~/projects/myapp --print "总结最近的 git 提交"
```

---

## 安全与隐私说明

- 远端持久化 Broker 仅监听当前用户私有的 Unix Domain Socket（目录 `0700`、Socket `0600`），**绝不监听任何 TCP 端口**。
- 所有通信完全复用系统 OpenSSH 认证体系（密钥、`ssh-agent`、`ProxyJump`、跳板机），不保存任何明文密码或远端 API Key 到本地。
- 本地仅在 `~/.pi-ssh-rpc/hosts.json`（权限 `0600`）中保存你主动添加的主机别名与远端路径。

---

## 本地开发与测试

```bash
git clone https://github.com/xi-rong/pi-ssh-rpc.git
cd pi-ssh-rpc

# 运行全套单元与端到端集成测试（含 JSONL 分包/粘包、SSH 环境隔离、RPC 全流程、UDS Broker 断线重连、Pi Extension 测试）
npm test

# 无需 API Key，用内置 Mock Pi 本地体验完整 TUI
node ./bin/pi-ssh-rpc.mjs --pi-bin ./test/mock-pi.mjs
```

欢迎提交 Issue 与 Pull Request，详见 [CONTRIBUTING.md](./CONTRIBUTING.md)。

## License

[MIT](./LICENSE)
