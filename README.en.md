<div align="center">

# `pi-ssh-rpc`

**Zero-Latency Local CLI/TUI & Official SSH Remote Package for [Pi Coding Agent](https://pi.dev)**  
*100% Server-Hosted Runtime · Instant Local Editing & Scrolling · Seamless `/ssh` ↔ `/local` Switching · Persistent Reattachable Sessions · Zero Runtime Dependencies*

[![CI](https://github.com/xi-rong/pi-ssh-rpc/actions/workflows/ci.yml/badge.svg)](https://github.com/xi-rong/pi-ssh-rpc/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >= 22.18](https://img.shields.io/badge/Node.js-%3E%3D22.18-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Pi Package](https://img.shields.io/badge/Pi-Package-ff6b35)](https://pi.dev)

[简体中文](./README.md) | **English**

</div>

---

## Why `pi-ssh-rpc`?

Bringing a **Codex Desktop / CLI-style SSH remote experience** to Pi Coding Agent has a few common pitfalls with existing workarounds:

- Plain `ssh` + remote `pi`: Every keystroke, paste, and scroll suffers network round-trip latency and drops when your laptop sleeps.
- Tool-forwarding extensions (e.g. `pi-ssh` / `@99percentpeople/pi-ssh-remote`): Only forward `read/write/edit/bash` over SSH while the **Pi process, LLM API requests, credentials, and session history still run locally**.
- Web frontends (e.g. `pi-remote`): Require a browser rather than a native terminal CLI/TUI workflow.

**`pi-ssh-rpc`** speaks Pi's native headless **`pi --mode rpc`** protocol (strict LF-delimited JSONL) over SSH. It ships as both an **official installable Pi Package** (`pi install`) and a **standalone local CLI (`pi-ssh-rpc`)**:

| Approach | Pi Process, LLM Auth & Sessions | Interface | In-Pi `/ssh` Switching | Survives Sleep / Drops |
|---|---|---|---|---|
| `ssh` + remote `pi` | Remote | Remote TTY (keystroke lag) | No | Needs external `tmux`/`mosh` |
| `pi-ssh` tool forwarders | **Local** (tools only) | Native TUI | No | No |
| `pi-remote` | Remote (`--mode rpc`) | Web / PWA | No | Partial |
| **`pi-ssh-rpc` (this repo)** | **100% Remote (`--mode rpc`)** | **Zero-latency Local CLI/TUI** | **Yes (`/ssh` ↔ `/local`)** | **Built-in (`--persist` UDS Broker)** |

---

## Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│  Local Machine (macOS / Linux)                                          │
│                                                                         │
│   Official `pi` (/ssh) ──▶ tui.stop() handoff ──▶ pi-ssh-rpc Local TUI  │
│                              ▲                    ├─ 0ms typing/paste   │
│                              │ (/local returns)   ├─ local scroll/modal │
│                              └────────────────────┤─ strict LF JSONL    │
└───────────────────────────────────────────────────┼─────────┬───────────┘
                                                    │ ssh -T -e none
                                                    │ ControlMaster mux
                                                    ▼
┌─────────────────────────────────────────────────────────────────────────┐
│  Remote Server (only needs official `pi` — no plugin, no tmux/socat)    │
│                                                                         │
│   Direct mode:  SSH stdin/stdout ─────────────────▶ pi --mode rpc       │
│   Persist mode: SSH ──▶ broker.mjs (~/.pi-ssh-rpc/*.sock, 0600) ──▶ pi rpc  │
│                                                     ├─ LLM API & auth   │
│                                                     ├─ Sessions         │
│                                                     ├─ Skills & ext.    │
│                                                     └─ read/write/bash  │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Key Features

- **Official Pi Package**: Install with `pi install git:github.com/xi-rong/pi-ssh-rpc`. Type `/ssh` inside native `pi` to switch to a server-hosted remote Pi, and `/local` or `/quit` to return immediately to your local Pi session.
- **100% Server-Hosted Execution**: Models (`Ctrl+P` / `/model`), skills & extension commands (`/skill`), sessions, API keys/OAuth, and all tool calls come **exclusively from the remote server**. The remote server does **not** need this plugin installed.
- **Zero-Latency Local TUI**: Flicker-free DEC synchronized output (`?2026`), CJK wide-character alignment, bracketed paste, local mouse wheel / `PgUp` / `PgDn` scrolling, live `/` slash-command dropdown, and searchable `/model` & `/skill` modals.
- **Zero-Dependency Persistent Sessions (`--persist`)**: Automatically deploys a tiny user-private Node.js Unix Domain Socket broker (`~/.pi-ssh-rpc/sessions/<name>.sock`, `0600`) on the server so remote Pi keeps running across laptop sleep, Wi-Fi drops, or local terminal closes — reattach anytime with zero state loss.
- **Hardened SSH Engineering**:
  - Shell-agnostic non-interactive `PATH` discovery (`nvm`, `fnm`, `volta`, `asdf`, `mise`, `pnpm`, `npm-global`, `conda`, `~/.local/bin`, login shell fallback) with `exec 3>&1 1>&2 ... exec 1>&3 3>&-` so `.bashrc`/MOTD output can never corrupt JSONL `stdout`;
  - Full `~/.ssh/config` auto-discovery, custom ports, `ProxyJump`, `ControlMaster` multiplexing (`~/.pi-ssh-rpc/mux/%C`), `-T -e none` 8-bit clean piping, and Codex-style saved host profiles (`~/.pi-ssh-rpc/hosts.json`);
  - Byte-level LF-only (`0x0A`) JSONL framing that never splits on Unicode `U+2028`/`U+2029` or corrupts multi-byte UTF-8 across TCP packet boundaries.
- **Zero External Runtime Dependencies**: Runs natively on Node.js `>= 22.18.0` with ~45ms cold start.

---

## Installation

### Prerequisites

- **Local machine**: Node.js `>= 22.18.0`, OpenSSH (`ssh`).
- **Remote server**: Official `pi` installed (`curl -fsSL https://pi.dev/install.sh | sh`) with your remote provider credentials configured.

### Option 1: Install as an Official Pi Package (Recommended)

```bash
pi install git:github.com/xi-rong/pi-ssh-rpc
```

Launch `pi` and run `/ssh` to connect.

### Option 2: Install as a Standalone CLI (`pi-ssh-rpc`)

```bash
git clone https://github.com/xi-rong/pi-ssh-rpc.git
cd pi-ssh-rpc
npm run install:local   # symlinks to ~/.local/bin/pi-ssh-rpc (no sudo needed)
```

Ensure `~/.local/bin` is in your `$PATH` and verify with `pi-ssh-rpc --help`.

---

## Usage

### 1. Inside Official `pi`

```bash
pi
```

Slash commands inside native `pi`:

```text
/ssh                                            # Connect to default host, or open recent workspaces & SSH folder browser
/ssh list                                       # Always open workspace & SSH host picker
/ssh last                                       # One-step jump to most recently used remote workspace
/ssh default devbox:~/projects/myapp            # Pin default remote workspace (plain /ssh connects immediately)
/ssh default clear                              # Clear default host
/ssh devbox:~/projects/myapp                    # Direct connect & start a new fresh remote session
/ssh devbox:~/projects/myapp --persist work     # Connect with persistent server-side UDS broker
/ssh add devbox user@host:~/projects --persist  # Save a reusable SSH profile
/ssh remove devbox                              # Remove a saved profile
/ssh sessions devbox                            # List active remote --persist sessions
/ssh kill devbox work                           # Gracefully stop a remote --persist session
```

Or jump straight into remote mode on launch:

```bash
pi --ssh devbox:~/projects/myapp
pi --ssh devbox:~/projects/myapp --ssh-persist work
```

### 2. Shortcuts & Commands Inside the Remote TUI

| Shortcut / Command | Description |
|---|---|
| `/` | Opens live slash-command dropdown (`↑/↓` select, `Enter` run, `Tab` complete) |
| `/resume` or `/sessions` | Searchable remote session picker — switch any historical remote session or start a new one |
| `Ctrl+P` or `/model` | Searchable remote model picker (lists models configured on the remote host) |
| `Shift+Tab` or `/thinking` | Cycle or pick thinking/reasoning level on the remote host |
| `/skill` or `/skills` | Searchable picker for remote skills, prompt templates, and extension commands |
| `/ssh` | Hot-switch to another remote host or add a new SSH profile |
| `/local` or `/quit` | Exit remote view (detaches in `--persist` mode) and return to native local `pi` |
| `/fork` | Fork conversation from an earlier prompt on the remote host |
| `/settings` | Toggle remote auto-compaction, steering/follow-up queue modes, and thinking display |
| `/compact`, `/stats`, `/new`, `/name`, `/export` | Full remote session management over RPC |
| `!<command>` | Run bash directly on the remote host with live streaming output |
| `Alt+Enter` / `Shift+Enter` / `Ctrl+J` | Insert newline in local multiline editor |
| Mouse wheel / `PgUp` / `PgDn` / `Shift+↑↓` | Local zero-latency viewport scrolling |
| `Esc` / `Ctrl+C` (while running) | Clear queue (restoring text to editor) and `abort` active run |
| `/detach` / `/kill-remote` | Detach from or gracefully terminate a `--persist` remote broker |

### 3. Standalone CLI (`pi-ssh-rpc`)

```bash
pi-ssh-rpc                                               # Local Pi mode
pi-ssh-rpc --ssh devbox:~/projects/myapp                 # Direct SSH mode
pi-ssh-rpc --ssh devbox:~/projects/myapp --persist work  # Persistent reattachable mode
pi-ssh-rpc --ssh devbox --list-sessions                  # List remote persistent sessions
pi-ssh-rpc --ssh devbox --kill-session work              # Stop remote persistent session
pi-ssh-rpc hosts add devbox user@host:~/projects --persist
pi-ssh-rpc hosts list
pi-ssh-rpc --ssh devbox:~/projects/myapp --print "Summarize recent git commits"
```

---

## Security Model

- Remote persistent brokers listen exclusively on user-owned Unix Domain Sockets (`0700` dir, `0600` socket) — **zero TCP ports are opened**.
- Authentication relies entirely on your existing OpenSSH setup (keys, `ssh-agent`, `ProxyJump`). No passwords or remote LLM keys are stored locally.
- Saved host aliases live in `~/.pi-ssh-rpc/hosts.json` (`0600`).

---

## Development & Testing

```bash
git clone https://github.com/xi-rong/pi-ssh-rpc.git
cd pi-ssh-rpc

# Run full unit & E2E integration test suite
npm test

# Try the interactive TUI offline without any API key using the built-in mock Pi server
node ./bin/pi-ssh-rpc.mjs --pi-bin ./test/mock-pi.mjs
```

Contributions are welcome — see [CONTRIBUTING.md](./CONTRIBUTING.md).

## License

[MIT](./LICENSE)
