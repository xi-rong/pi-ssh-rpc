# Contributing to `pi-ssh-rpc`

Thanks for considering contributing!

## Development Setup

- Node.js `>= 22.18.0` (no external runtime dependencies or build step required).
- Run all unit and integration tests:
  ```bash
  npm test
  ```
- Test the interactive TUI offline using the mock Pi RPC server:
  ```bash
  node ./bin/pi-ssh-rpc.mjs --pi-bin ./test/mock-pi.mjs
  ```

## Guidelines

1. Keep zero external runtime dependencies so the package stays fast and portable as an official Pi package.
2. Preserve 100% server-hosted isolation in SSH mode — never read local `~/.pi/` credentials or session files when connected remotely.
3. Add or update unit/integration tests in `test/` for protocol, transport, editor, or extension changes.
4. Keep both `README.md` (Chinese) and `README.en.md` (English) up to date for user-facing features.
