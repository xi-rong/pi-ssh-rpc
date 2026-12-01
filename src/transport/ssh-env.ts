import { remotePathShellExpr, shellQuote } from "./ssh-spec.ts";

/**
 * Generates a shell-agnostic (works even if the remote user's login shell is bash, zsh,
 * dash, fish, or tcsh!) remote command wrapper for non-interactive SSH execution.
 *
 * Critical guarantees:
 * 1. Redirects ALL startup/profile stdout to stderr (`exec 3>&1 1>&2`) before probing
 *    environment paths or sourcing nvm/conda/shell profiles, so MOTDs or rc echoes can
 *    NEVER corrupt Pi's JSONL protocol on stdout.
 * 2. Restores pristine stdout (`exec 1>&3 3>&-`) immediately before `exec`'ing the target.
 * 3. Discovers `node` and `pi` across nvm, fnm, volta, asdf, mise, pnpm, npm-global,
 *    bun, homebrew, conda, ~/.local/bin, and login-shell PATH fallback.
 */

export function buildEnvProbeSnippet(requiredBinaries: string[]): string {
	const checkCmd = requiredBinaries.map((b) => `command -v ${shellQuote(b)} >/dev/null 2>&1`).join(" && ");

	return [
		// Helper to prepend existing directories to PATH without duplicates.
		'add_path() { [ -d "$1" ] || return 0; case ":$PATH:" in *":$1:"*) ;; *) PATH="$1:$PATH" ;; esac; }',
		// Common user and system binary locations
		'add_path "/usr/local/bin"',
		'add_path "/opt/homebrew/bin"',
		'add_path "$HOME/.local/bin"',
		'add_path "$HOME/bin"',
		'add_path "$HOME/.npm-global/bin"',
		'add_path "$HOME/.npm/bin"',
		'add_path "$HOME/.pnpm-global/bin"',
		'add_path "$HOME/.local/share/pnpm"',
		'add_path "$HOME/Library/pnpm"',
		'add_path "$HOME/.volta/bin"',
		'add_path "$HOME/.fnm/current/bin"',
		'add_path "$HOME/.local/share/fnm/aliases/default/bin"',
		'add_path "$HOME/.asdf/shims"',
		'add_path "$HOME/.local/share/mise/shims"',
		'add_path "$HOME/.bun/bin"',
		'add_path "$HOME/.cargo/bin"',
		'add_path "$HOME/miniconda3/bin"',
		'add_path "$HOME/anaconda3/bin"',
		'add_path "$HOME/miniforge3/bin"',
		'add_path "$HOME/mambaforge/bin"',
		// Fast nvm path probe without paying full nvm.sh startup cost unless needed
		'NVM_ROOT="${NVM_DIR:-$HOME/.nvm}"',
		'if [ -d "$NVM_ROOT/versions/node" ]; then',
		'  if [ -f "$NVM_ROOT/alias/default" ]; then',
		'    NVM_DEF=$(cat "$NVM_ROOT/alias/default" 2>/dev/null | tr -d " \\r\\n")',
		'    for d in "$NVM_ROOT/versions/node/$NVM_DEF"/bin "$NVM_ROOT/versions/node/v$NVM_DEF"*/bin "$NVM_ROOT/versions/node/$NVM_DEF"*/bin; do',
		'      [ -d "$d" ] && add_path "$d"',
		'    done',
		'  fi',
		'  LATEST_NVM=$(ls -1d "$NVM_ROOT/versions/node"/*/bin 2>/dev/null | sort -V | tail -n 1)',
		'  [ -n "$LATEST_NVM" ] && add_path "$LATEST_NVM"',
		'fi',
		'export PATH',
		// If still missing a required binary, query the user's login shell PATH safely
		`if ! (${checkCmd}); then`,
		'  for shbin in "$SHELL" /bin/zsh /bin/bash; do',
		'    [ -x "$shbin" ] || continue',
		'    case "$shbin" in *bash|*zsh)',
		'      PROBED_PATH=$("$shbin" -lc \'printf "%s" "$PATH"\' </dev/null 2>/dev/null | tail -n 1)',
		'      if [ -n "$PROBED_PATH" ]; then PATH="$PROBED_PATH:$PATH"; export PATH; fi',
		`      if ${checkCmd}; then break; fi`,
		'      ;;',
		'    esac',
		'  done',
		'fi',
		// Final fallback: source nvm.sh directly if present and still missing
		`if ! (${checkCmd}) && [ -s "$NVM_ROOT/nvm.sh" ]; then`,
		'  . "$NVM_ROOT/nvm.sh" >/dev/null 2>&1 || true',
		'fi',
	].join("\n");
}

export interface DirectRemotePiScriptOptions {
	remotePath?: string;
	piBin: string;
	piArgs: string[];
}

/**
 * Generates the POSIX `sh` script body that resolves PATH, enters `remotePath`,
 * restores stdout, and `exec`s `pi --mode rpc ...`.
 */
export function buildDirectRemotePiScript(options: DirectRemotePiScriptOptions): string {
	const piBinExpr = options.piBin.startsWith("~/") || options.piBin === "~"
		? remotePathShellExpr(options.piBin)
		: shellQuote(options.piBin);

	const requiredBins = options.piBin.includes("/") ? ["node"] : ["node", options.piBin];
	const quotedArgs = ["--mode", "rpc", ...options.piArgs].map(shellQuote).join(" ");

	const lines: string[] = [
		"set -e",
		// Keep fd 3 as the pristine JSONL stdout pipe; redirect startup noise to stderr.
		"exec 3>&1 1>&2",
		buildEnvProbeSnippet(requiredBins),
	];

	if (options.remotePath) {
		const dirExpr = remotePathShellExpr(options.remotePath);
		lines.push(
			`TARGET_DIR=${dirExpr}`,
			'if [ ! -d "$TARGET_DIR" ]; then',
			'  printf "[pi-ssh-rpc] Remote directory not found: %s\\n" "$TARGET_DIR" >&2',
			"  exit 126",
			"fi",
			'cd "$TARGET_DIR"',
		);
	}

	lines.push(
		`PI_CMD=${piBinExpr}`,
		'if ! command -v "$PI_CMD" >/dev/null 2>&1 && [ ! -x "$PI_CMD" ]; then',
		'  printf "[pi-ssh-rpc] Remote Pi executable not found: %s\\n[pi-ssh-rpc] Searched PATH: %s\\n" "$PI_CMD" "$PATH" >&2',
		"  exit 127",
		"fi",
		// Restore pristine stdout for JSONL framing and replace shell process with Pi.
		"exec 1>&3 3>&-",
		`exec "$PI_CMD" ${quotedArgs}`,
	);

	return lines.join("\n");
}

/**
 * Wraps an arbitrary POSIX `sh` script into a single remote command string that executes
 * safely regardless of the remote account's login shell (bash, zsh, dash, fish, tcsh).
 *
 * Notice: `sh -c '...'` uses single quotes with zero embedded single quotes, and decodes
 * the base64 payload into a variable rather than piping into `sh`, keeping SSH stdin
 * (fd 0) 100% intact for Pi's RPC stream.
 */
export function wrapForRemoteShell(posixScript: string): string {
	const b64 = Buffer.from(posixScript, "utf8").toString("base64");
	return `sh -c 'S=$(printf %s ${b64} | base64 -d) && eval "$S"'`;
}
