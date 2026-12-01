/**
 * Official Pi Coding Agent Extension: Full Server-Hosted SSH Remote Mode (/ssh)
 *
 * Install as a standard Pi package:
 *   pi install git:github.com/xi-rong/pi-ssh-rpc
 *
 * Inside official `pi`:
 *   /ssh                                    Connect to default host, or open recent/SSH host picker
 *   /ssh list                               Always open host & workspace picker
 *   /ssh last                               One-step jump to most recently used remote workspace
 *   /ssh <alias|host[:/path]>               Connect directly (starts a NEW session by default)
 *   /ssh <target> --persist [name]          Connect with server-side persistent UDS broker
 *   /ssh default <alias|target|clear>       Set or clear default remote host for instant `/ssh`
 *   /ssh add <alias> <target> [--persist]   Save a named SSH profile
 *   /ssh remove <alias>                     Remove a saved profile
 *   /ssh sessions <host>                    List live --persist sessions on remote host
 *   /ssh kill <host> <name>                 Stop a live --persist session on remote host
 *
 * Startup flags:
 *   pi --ssh devbox:~/projects/myapp
 *   pi --ssh devbox:~/projects/myapp --ssh-persist work
 */

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	discoverSshConfigHosts,
	getDefaultHost,
	getLastUsedHost,
	loadSavedHosts,
	recordRecentWorkspace,
	removeSavedHost,
	resolveHostProfile,
	setDefaultHost,
	upsertSavedHost,
} from "../src/config/hosts.ts";
import { killRemotePersistSession, listRemotePersistSessions } from "../src/transport/ssh-persist.ts";
import { listRemoteDirectories } from "../src/transport/ssh-remote-ops.ts";
import { parseSshTarget } from "../src/transport/ssh-spec.ts";

export interface PiTuiHandle {
	stop(): void;
	start(): void;
	requestRender(full?: boolean): void;
}

export interface PiExtensionUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	input(title: string, placeholder?: string): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
	setStatus?(key: string, text?: string): void;
	custom<T>(
		factory: (
			tui: PiTuiHandle,
			theme: unknown,
			keybindings: unknown,
			done: (value: T) => void,
		) => { render(width: number): string[]; invalidate(): void },
	): Promise<T>;
}

export interface PiExtensionContext {
	mode?: "tui" | "rpc" | "json" | "print";
	hasUI?: boolean;
	ui: PiExtensionUI;
}

export interface PiExtensionAPI {
	registerFlag(name: string, options: { description: string; type: "string" | "boolean"; default?: string | boolean }): void;
	getFlag(name: string): string | boolean | undefined;
	registerCommand(
		name: string,
		options: {
			description: string;
			handler: (args: string, ctx: PiExtensionContext) => Promise<void> | void;
		},
	): void;
	on(event: string, handler: (event: unknown, ctx: PiExtensionContext) => Promise<unknown> | unknown): void;
}

export interface ExtensionOptions {
	/** Injectable runner for automated tests. */
	runRemoteShell?: (cliArgs: string[]) => number | null;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_BIN = resolve(__dirname, "..", "bin", "pi-ssh-rpc.mjs");

function defaultRunRemoteShell(cliArgs: string[]): number | null {
	const result = spawnSync(process.execPath, [CLI_BIN, ...cliArgs], {
		stdio: "inherit",
		env: process.env,
	});
	return result.status;
}

function updateLocalStatusHint(ctx: PiExtensionContext): void {
	const def = getDefaultHost();
	if (def) {
		ctx.ui.setStatus?.("ssh", `SSH default: ${def.target}`);
	} else {
		ctx.ui.setStatus?.("ssh", undefined);
	}
}

async function launchRemoteSession(
	ctx: PiExtensionContext,
	rawTarget: string,
	options: { persist?: string; runRemoteShell: (cliArgs: string[]) => number | null },
): Promise<void> {
	if (ctx.mode !== "tui") {
		ctx.ui.notify("Remote /ssh TUI requires interactive Pi TUI mode.", "warning");
		return;
	}

	const cliArgs = ["--embedded", "--ssh", rawTarget];
	if (options.persist) {
		cliArgs.push("--persist", options.persist);
	}

	const exitCode = await ctx.ui.custom<number | null>((tui, _theme, _kb, done) => {
		tui.stop();
		process.stdout.write("\x1b[2J\x1b[H");
		let status: number | null = null;
		try {
			status = options.runRemoteShell(cliArgs);
		} finally {
			tui.start();
			tui.requestRender(true);
		}
		done(status);
		return { render: () => [], invalidate: () => {} };
	});

	updateLocalStatusHint(ctx);
	if (exitCode && exitCode !== 0) {
		ctx.ui.notify(`Remote SSH session exited with code ${exitCode}.`, "warning");
	} else {
		ctx.ui.notify("Returned to local Pi session.", "info");
	}
}

/**
 * Interactive Codex-style remote directory browser over SSH (reuses ControlMaster so
 * navigating folders feels instant and removes the need to type remote paths manually).
 */
async function browseRemoteDirectory(ctx: PiExtensionContext, hostAlias: string, startPath = "~"): Promise<string | undefined> {
	let currentPath = startPath;

	while (true) {
		try {
			const listing = await listRemoteDirectories({ host: hostAlias }, currentPath);
			const options: string[] = [`✓ Open current directory (${listing.displayCwd})`];
			if (listing.parent) {
				options.push(`..  (up to ${listing.parent})`);
			}
			for (const d of listing.dirs) {
				options.push(`📁 ${d}/`);
			}
			options.push("✎ Type path manually...");

			const picked = await ctx.ui.select(`Browse ${hostAlias}:${listing.displayCwd}`, options);
			if (!picked) return undefined;

			if (picked.startsWith("✓ Open current directory")) {
				return listing.displayCwd;
			}
			if (picked.startsWith("..  (up to ") && listing.parent) {
				currentPath = listing.parent;
				continue;
			}
			if (picked.startsWith("✎ Type path manually")) {
				const manual = await ctx.ui.input(
					`Remote directory on '${hostAlias}' (empty for $HOME)`,
					listing.displayCwd === "~" ? "~/projects/..." : listing.displayCwd,
				);
				if (manual === undefined) return undefined;
				return manual.trim() || "~";
			}
			if (picked.startsWith("📁 ")) {
				const dirName = picked.slice("📁 ".length).replace(/\/$/, "");
				currentPath = listing.displayCwd === "~" ? `~/${dirName}` : `${listing.displayCwd.replace(/\/+$/, "")}/${dirName}`;
			}
		} catch {
			// Fallback cleanly to direct text input if SSH folder listing fails
			const manual = await ctx.ui.input(`Remote directory on '${hostAlias}' (empty for $HOME)`, "~/projects/...");
			if (manual === undefined) return undefined;
			return manual.trim() || "~";
		}
	}
}

async function handleSshPicker(
	ctx: PiExtensionContext,
	runRemoteShell: (cliArgs: string[]) => number | null,
): Promise<void> {
	const saved = loadSavedHosts();
	const discovered = discoverSshConfigHosts();

	type Choice = { label: string; run: () => Promise<void> };
	const choices: Choice[] = [];

	// 1. Saved & recently used workspaces first (MRU order, 1 keypress Enter to connect!)
	for (const p of saved) {
		const tag = p.isDefault ? "★ default" : "recent";
		const persistTag = p.persist ? ` · persist:${p.persistSession ?? "default"}` : "";
		choices.push({
			label: `[${tag}] ${p.target}${persistTag}`,
			run: () =>
				launchRemoteSession(ctx, p.name, {
					...(p.persist ? { persist: p.persistSession ?? "default" } : {}),
					runRemoteShell,
				}),
		});
	}

	// 2. Auto-discovered ~/.ssh/config hosts with interactive remote folder browser
	for (const h of discovered) {
		const desc = [h.user ? `${h.user}@` : "", h.hostname ?? h.alias, h.port ? `:${h.port}` : ""].join("");
		choices.push({
			label: `[ssh] ${h.alias} (${desc}) — browse folders...`,
			run: async () => {
				const pickedPath = await browseRemoteDirectory(ctx, h.alias, "~");
				if (!pickedPath) return;
				const fullTarget = pickedPath === "~" ? h.alias : `${h.alias}:${pickedPath}`;
				recordRecentWorkspace(fullTarget);
				// Start a NEW fresh session by default (users can `/resume` anytime inside).
				await launchRemoteSession(ctx, fullTarget, { runRemoteShell });
			},
		});
	}

	// 3. Add custom target manually
	choices.push({
		label: "+ Add & connect custom SSH target...",
		run: async () => {
			const input = await ctx.ui.input("SSH target (user@host:/path or alias:/path)", "devbox:~/projects/myapp");
			if (!input?.trim()) return;
			const targetStr = input.trim();
			try {
				parseSshTarget(targetStr);
				recordRecentWorkspace(targetStr);
				await launchRemoteSession(ctx, targetStr, { runRemoteShell });
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
			}
		},
	});

	const selected = await ctx.ui.select("SSH Remote Pi (Server-Hosted · New Session)", choices.map((c) => c.label));
	if (!selected) return;
	const match = choices.find((c) => c.label === selected);
	if (match) {
		await match.run();
	}
}

export function createSshRemoteExtension(options: ExtensionOptions = {}) {
	const runRemoteShell = options.runRemoteShell ?? defaultRunRemoteShell;

	return function sshRemoteExtension(pi: PiExtensionAPI): void {
		pi.registerFlag("ssh", {
			description: "Launch into server-hosted remote Pi over SSH",
			type: "string",
		});

		pi.registerFlag("ssh-persist", {
			description: "Persistent remote session name when using --ssh",
			type: "string",
		});

		pi.on("session_start", async (_event, ctx) => {
			if (ctx.mode !== "tui") return;
			updateLocalStatusHint(ctx);
			const initialSsh = pi.getFlag("ssh");
			if (typeof initialSsh === "string" && initialSsh.trim()) {
				const persistFlag = pi.getFlag("ssh-persist");
				await launchRemoteSession(ctx, initialSsh.trim(), {
					persist: typeof persistFlag === "string" && persistFlag.trim() ? persistFlag.trim() : undefined,
					runRemoteShell,
				});
			}
		});

		pi.registerCommand("ssh", {
			description: "Remote Pi over SSH",
			handler: async (args, ctx) => {
				if (ctx.mode !== "tui") {
					ctx.ui.notify("/ssh requires interactive Pi TUI mode.", "warning");
					return;
				}

				const trimmed = (args ?? "").trim();
				if (!trimmed) {
					// If user configured a default SSH host (`/ssh default ...`), jump straight in!
					const def = getDefaultHost();
					if (def) {
						await launchRemoteSession(ctx, def.name, {
							...(def.persist ? { persist: def.persistSession ?? "default" } : {}),
							runRemoteShell,
						});
						return;
					}
					await handleSshPicker(ctx, runRemoteShell);
					return;
				}

				const parts = trimmed.split(/\s+/);
				const sub = parts[0]!.toLowerCase();

				if (sub === "list" || sub === "switch") {
					await handleSshPicker(ctx, runRemoteShell);
					return;
				}

				if (sub === "last") {
					const last = getLastUsedHost();
					if (!last) {
						ctx.ui.notify("No recent SSH workspace saved yet. Opening picker...", "info");
						await handleSshPicker(ctx, runRemoteShell);
						return;
					}
					await launchRemoteSession(ctx, last.name, {
						...(last.persist ? { persist: last.persistSession ?? "default" } : {}),
						runRemoteShell,
					});
					return;
				}

				if (sub === "default") {
					const val = parts[1];
					if (!val || val === "clear" || val === "none") {
						setDefaultHost(null);
						updateLocalStatusHint(ctx);
						ctx.ui.notify("Cleared default SSH host. /ssh will open the workspace picker.", "info");
					} else {
						try {
							const saved = setDefaultHost(val);
							updateLocalStatusHint(ctx);
							ctx.ui.notify(
								`Default SSH workspace set to '${saved?.target}'. Plain /ssh now connects immediately (use /ssh list to switch).`,
								"info",
							);
						} catch (err) {
							ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
						}
					}
					return;
				}

				if (sub === "add") {
					const name = parts[1];
					const target = parts[2];
					if (!name || !target) {
						ctx.ui.notify("Usage: /ssh add <alias> <user@host[:/path]> [--persist [name]]", "warning");
						return;
					}
					let persist = false;
					let persistSession: string | undefined;
					for (let i = 3; i < parts.length; i++) {
						if (parts[i] === "--persist") {
							persist = true;
							const next = parts[i + 1];
							if (next && !next.startsWith("-")) {
								persistSession = next;
								i += 1;
							}
						}
					}
					try {
						upsertSavedHost({ name, target, ...(persist ? { persist, persistSession } : {}) });
						ctx.ui.notify(`Saved SSH profile '${name}' → ${target}`, "info");
					} catch (err) {
						ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
					}
					return;
				}

				if (sub === "remove" || sub === "rm") {
					const name = parts[1];
					if (!name) {
						ctx.ui.notify("Usage: /ssh remove <alias>", "warning");
						return;
					}
					const ok = removeSavedHost(name);
					updateLocalStatusHint(ctx);
					ctx.ui.notify(ok ? `Removed SSH profile '${name}'.` : `SSH profile '${name}' not found.`, ok ? "info" : "warning");
					return;
				}

				if (sub === "sessions") {
					const rawHost = parts[1];
					if (!rawHost) {
						ctx.ui.notify("Usage: /ssh sessions <host-or-alias>", "warning");
						return;
					}
					try {
						const resolved = resolveHostProfile(rawHost);
						const target = parseSshTarget(resolved.target);
						const list = await listRemotePersistSessions(target);
						if (list.length === 0) {
							ctx.ui.notify(`No active persistent Pi sessions on '${target.host}'.`, "info");
						} else {
							const summary = list.map((s) => `${s.name} (pid=${s.piPid}, cwd=${s.cwd})`).join(" | ");
							ctx.ui.notify(`Remote sessions on ${target.host}: ${summary}`, "info");
						}
					} catch (err) {
						ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
					}
					return;
				}

				if (sub === "kill") {
					const rawHost = parts[1];
					const sessionName = parts[2];
					if (!rawHost || !sessionName) {
						ctx.ui.notify("Usage: /ssh kill <host-or-alias> <session-name>", "warning");
						return;
					}
					try {
						const resolved = resolveHostProfile(rawHost);
						const target = parseSshTarget(resolved.target);
						const res = await killRemotePersistSession(target, sessionName);
						ctx.ui.notify(
							res.killed
								? `Stopped remote persistent session '${sessionName}' on ${target.host}.`
								: `Failed to stop '${sessionName}': ${res.reason ?? "not running"}`,
							res.killed ? "info" : "warning",
						);
					} catch (err) {
						ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
					}
					return;
				}

				// Direct connect: /ssh <alias|host[:/path]> [--persist [name]]
				const targetArg = parts[0]!;
				let persist: string | undefined;
				for (let i = 1; i < parts.length; i++) {
					if (parts[i] === "--persist") {
						const next = parts[i + 1];
						persist = next && !next.startsWith("-") ? next : "default";
						if (next && !next.startsWith("-")) i += 1;
					}
				}
				await launchRemoteSession(ctx, targetArg, { persist, runRemoteShell });
			},
		});
	};
}

export default createSshRemoteExtension();
