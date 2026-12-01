/**
 * Fast one-shot SSH remote helpers (reusing OpenSSH ControlMaster sockets):
 *  1. `listRemoteDirectories`: Codex-style interactive remote folder browser
 *  2. `listRemotePiSessions`: Discovers Pi session `.jsonl` files on the remote host
 *     (and supports local mode too) for `/resume` session switching.
 */

import { execFile } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildBaseSshArgs } from "./ssh.ts";
import { buildEnvProbeSnippet, wrapForRemoteShell } from "./ssh-env.ts";
import { remotePathShellExpr, type SshTargetSpec } from "./ssh-spec.ts";

export interface RemoteDirListing {
	cwd: string;
	displayCwd: string;
	parent: string | null;
	dirs: string[];
}

export interface PiSessionSummary {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	firstMessage: string;
	messageCount: number;
	modifiedMs: number;
}

function runOneShotSsh(
	target: SshTargetSpec,
	posixScript: string,
	options: { sshBin?: string; sshOptions?: string[]; controlMaster?: boolean } = {},
): Promise<string> {
	return new Promise((resolve, reject) => {
		const sshBin = options.sshBin ?? "ssh";
		const args = [...buildBaseSshArgs({ target, ...options }), wrapForRemoteShell(posixScript)];
		execFile(sshBin, args, { maxBuffer: 4 * 1024 * 1024, timeout: 15_000 }, (err, stdout, stderr) => {
			if (err) {
				reject(new Error(stderr.trim() || err.message));
				return;
			}
			resolve(stdout.trim());
		});
	});
}

/**
 * Lists subdirectories of `remotePath` on the SSH host using a lightweight POSIX shell
 * call (reuses ControlMaster so browsing feels nearly instant).
 */
export async function listRemoteDirectories(
	target: SshTargetSpec,
	remotePath = "~",
	options?: { sshBin?: string; sshOptions?: string[]; controlMaster?: boolean },
): Promise<RemoteDirListing> {
	const dirExpr = remotePathShellExpr(remotePath || "~");
	const script = [
		"set -e",
		"exec 3>&1 1>&2",
		`TARGET=${dirExpr}`,
		'cd "$TARGET"',
		'ABS=$(pwd)',
		'HOME_DIR="$HOME"',
		"exec 1>&3 3>&-",
		'printf "CWD\\t%s\\n" "$ABS"',
		'printf "HOME\\t%s\\n" "$HOME_DIR"',
		// List non-hidden directories first (up to 200), sorted alphabetically
		'for d in */; do [ -d "$d" ] && printf "DIR\\t%s\\n" "${d%/}"; done | head -n 200',
	].join("\n");

	const out = await runOneShotSsh(target, script, options);
	let cwd = "/";
	let remoteHome = "";
	const dirs: string[] = [];

	for (const line of out.split("\n")) {
		const tab = line.indexOf("\t");
		if (tab === -1) continue;
		const tag = line.slice(0, tab);
		const val = line.slice(tab + 1).trim();
		if (tag === "CWD") cwd = val;
		else if (tag === "HOME") remoteHome = val;
		else if (tag === "DIR" && val && val !== "*") dirs.push(val);
	}

	const displayCwd =
		remoteHome && (cwd === remoteHome || cwd.startsWith(`${remoteHome}/`))
			? `~${cwd.slice(remoteHome.length)}`
			: cwd;

	const parent = cwd === "/" ? null : cwd.replace(/\/+$/, "").split("/").slice(0, -1).join("/") || "/";
	return { cwd, displayCwd, parent, dirs };
}

/**
 * Node.js snippet that scans Pi's `~/.pi/agent/sessions/` directory on either local or
 * remote host and returns session summaries sorted by most recently modified.
 */
const SESSION_SCAN_SCRIPT = `
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const filterCwd = process.argv[2] || "";
const root = join(homedir(), ".pi", "agent", "sessions");
const results = [];

function walk(dir, depth) {
  if (depth > 3 || !existsSync(dir)) return;
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const full = join(dir, ent.name);
    if (ent.isDirectory()) {
      walk(full, depth + 1);
    } else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
      try {
        const st = statSync(full);
        const content = readFileSync(full, "utf8");
        const lines = content.split("\\n");
        let id = ent.name.replace(/\\.jsonl$/, "");
        let cwd = "";
        let name = undefined;
        let firstMessage = "";
        let messageCount = 0;
        for (const raw of lines) {
          if (!raw.trim()) continue;
          let obj;
          try { obj = JSON.parse(raw); } catch { continue; }
          if (obj.type === "session") {
            if (obj.id) id = obj.id;
            if (obj.cwd) cwd = obj.cwd;
          } else if (obj.type === "session_info" && typeof obj.name === "string") {
            name = obj.name;
          } else if (obj.type === "message" && obj.message) {
            messageCount += 1;
            if (!firstMessage && obj.message.role === "user") {
              const c = obj.message.content;
              if (typeof c === "string") firstMessage = c;
              else if (Array.isArray(c)) {
                const t = c.find((b) => b && b.type === "text" && typeof b.text === "string");
                if (t) firstMessage = t.text;
              }
            }
          }
        }
        if (filterCwd && cwd && cwd !== filterCwd) continue;
        results.push({
          path: full,
          id,
          cwd,
          ...(name ? { name } : {}),
          firstMessage: firstMessage.replace(/\\s+/g, " ").trim().slice(0, 100),
          messageCount,
          modifiedMs: st.mtimeMs,
        });
      } catch {}
    }
  }
}

walk(root, 0);
results.sort((a, b) => b.modifiedMs - a.modifiedMs);
process.stdout.write(JSON.stringify(results.slice(0, 50)) + "\\n");
`;

export async function listRemotePiSessions(
	target: SshTargetSpec,
	options?: { filterCwd?: string; sshBin?: string; sshOptions?: string[]; controlMaster?: boolean },
): Promise<PiSessionSummary[]> {
	const scanB64 = Buffer.from(SESSION_SCAN_SCRIPT, "utf8").toString("base64");
	const cwdExpr = options?.filterCwd ? remotePathShellExpr(options.filterCwd) : "''";

	const script = [
		"set -e",
		"exec 3>&1 1>&2",
		buildEnvProbeSnippet(["node"]),
		'if ! command -v node >/dev/null 2>&1; then exit 127; fi',
		`FILTER_RAW=${cwdExpr}`,
		'FILTER_ABS=""',
		'if [ -n "$FILTER_RAW" ] && [ -d "$FILTER_RAW" ]; then FILTER_ABS=$(cd "$FILTER_RAW" && pwd); fi',
		`CODE=$(printf %s ${scanB64} | base64 -d)`,
		"exec 1>&3 3>&-",
		'exec node --input-type=module -e "$CODE" -- "$FILTER_ABS"',
	].join("\n");

	const out = await runOneShotSsh(target, script, options);
	if (!out) return [];
	return JSON.parse(out) as PiSessionSummary[];
}

export function listLocalPiSessions(filterCwd?: string): PiSessionSummary[] {
	const root = join(homedir(), ".pi", "agent", "sessions");
	const results: PiSessionSummary[] = [];

	function walk(dir: string, depth: number): void {
		if (depth > 3 || !existsSync(dir)) return;
		let entries;
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const ent of entries) {
			const full = join(dir, ent.name);
			if (ent.isDirectory()) {
				walk(full, depth + 1);
			} else if (ent.isFile() && ent.name.endsWith(".jsonl")) {
				try {
					const st = statSync(full);
					const content = readFileSync(full, "utf8");
					let id = ent.name.replace(/\.jsonl$/, "");
					let cwd = "";
					let name: string | undefined;
					let firstMessage = "";
					let messageCount = 0;
					for (const raw of content.split("\n")) {
						if (!raw.trim()) continue;
						let obj: Record<string, unknown>;
						try {
							obj = JSON.parse(raw) as Record<string, unknown>;
						} catch {
							continue;
						}
						if (obj.type === "session") {
							if (typeof obj.id === "string") id = obj.id;
							if (typeof obj.cwd === "string") cwd = obj.cwd;
						} else if (obj.type === "session_info" && typeof obj.name === "string") {
							name = obj.name;
						} else if (obj.type === "message" && obj.message && typeof obj.message === "object") {
							messageCount += 1;
							const msg = obj.message as { role?: string; content?: unknown };
							if (!firstMessage && msg.role === "user") {
								if (typeof msg.content === "string") firstMessage = msg.content;
								else if (Array.isArray(msg.content)) {
									const t = msg.content.find(
										(b): b is { type: string; text: string } =>
											Boolean(b && typeof b === "object" && (b as { type?: string }).type === "text"),
									);
									if (t) firstMessage = t.text;
								}
							}
						}
					}
					if (filterCwd && cwd && cwd !== filterCwd) continue;
					results.push({
						path: full,
						id,
						cwd,
						...(name ? { name } : {}),
						firstMessage: firstMessage.replace(/\s+/g, " ").trim().slice(0, 100),
						messageCount,
						modifiedMs: st.mtimeMs,
					});
				} catch {
					// Skip unreadable session files.
				}
			}
		}
	}

	walk(root, 0);
	results.sort((a, b) => b.modifiedMs - a.modifiedMs);
	return results.slice(0, 50);
}

/** Formats relative time like "2m ago", "3h ago", "2d ago". */
export function formatRelativeTime(timestampMs: number): string {
	const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
	if (diffSec < 60) return `${diffSec}s ago`;
	const diffMin = Math.floor(diffSec / 60);
	if (diffMin < 60) return `${diffMin}m ago`;
	const diffHr = Math.floor(diffMin / 60);
	if (diffHr < 24) return `${diffHr}h ago`;
	const diffDay = Math.floor(diffHr / 24);
	return `${diffDay}d ago`;
}
