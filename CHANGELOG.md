# Changelog

## [0.1.0] - 2026-12-01

### Added
- Official Pi package manifest (`pi.extensions`: `./extensions/ssh-remote.ts`) supporting `pi install git:github.com/...` and `pi install ./path`.
- `/ssh` command and `--ssh` / `--ssh-persist` CLI flags inside official Pi TUI with seamless `tui.stop()` / `tui.start()` handoff and `/local` return.
- Zero-dependency local TUI shell (`pi-ssh-rpc`) speaking Pi's strict LF-only JSONL RPC protocol.
- Pluggable transports: `LocalTransport`, `SshTransport` (`ControlMaster`, `~/.ssh/config`, `ProxyJump`, `-T -e none`, non-interactive env probe with stdout isolation), and `SshPersistTransport` (zero-dep remote Node.js UDS broker).
- Codex-style SSH host profile management (`~/.pi-ssh-rpc/hosts.json` + `~/.ssh/config` auto-discovery).
