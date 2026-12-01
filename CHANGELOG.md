# Changelog

## [0.3.0] - 2026-12-01

### Changed
- Redesigned `/resume`, `/model`, `/skills`, `/ssh`, `confirm`, and `input` modals as **inline bottom-docked panels** (between clean horizontal rules on transparent terminal background), matching official Pi's `ctx.ui.select()` and Codex CLI's picker layout.
- Added crisp two-column right-aligned metadata to all pickers (timestamps, message counts, providers, context windows).
- Removed opaque dark header background in favor of a transparent top status line + hairline divider, blending naturally with any terminal theme.
- Cleared stale loading toasts as soon as interactive pickers open.

### Added
- **CJK-aware Markdown table renderer**: aligns columns accurately across CJK & ASCII text with clean horizontal header rules instead of raw `|---|---|---|` text.

## [0.2.0] - 2026-12-01

### Changed
- Restyled remote TUI to closely match official Pi's calm, borderless aesthetic (two-line full-width horizontal rule input, 2-line minimal footer with cost/context/model, regular body typography, subtle top `[SSH]` status bar).
- Default `/ssh` now starts a **fresh blank session** on the remote host instead of always reattaching to a single persistent session (opt in to `--persist` when background persistence is needed).
- Shortened `/ssh` command description for cleaner display in Pi's autocomplete menu.

### Added
- **Interactive Remote Directory Browser** over SSH (`listRemoteDirectories`): browse remote folders with arrow keys instead of manually typing paths.
- **MRU Workspace Memory & Default Host** (`/ssh default <target>`, `/ssh last`, `/ssh list`): automatically remembers every opened `host:path` workspace and lets plain `/ssh` jump straight to your default host.
- **Remote Session Browser (`/resume` / `/sessions`)**: scans remote `~/.pi/agent/sessions/` and switches seamlessly via Pi RPC `switch_session`, or starts a new blank session on demand.

## [0.1.0] - 2026-12-01

### Added
- Official Pi package manifest (`pi.extensions`: `./extensions/ssh-remote.ts`) supporting `pi install git:github.com/...` and `pi install ./path`.
- `/ssh` command and `--ssh` / `--ssh-persist` CLI flags inside official Pi TUI with seamless `tui.stop()` / `tui.start()` handoff and `/local` return.
- Zero-dependency local TUI shell (`pi-ssh-rpc`) speaking Pi's strict LF-only JSONL RPC protocol.
- Pluggable transports: `LocalTransport`, `SshTransport` (`ControlMaster`, `~/.ssh/config`, `ProxyJump`, `-T -e none`, non-interactive env probe with stdout isolation), and `SshPersistTransport` (zero-dep remote Node.js UDS broker).
- Codex-style SSH host profile management (`~/.pi-ssh-rpc/hosts.json` + `~/.ssh/config` auto-discovery).
