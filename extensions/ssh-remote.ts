/**
 * Official Pi Coding Agent Extension: Full Server-Hosted SSH Remote Mode (/ssh)
 *
 * Install as a standard Pi package:
 *   pi install git:github.com/<owner>/pi-ssh-rpc
 *   # or local path:
 *   pi install /path/to/pi-ssh-rpc
 *
 * Inside official `pi`:
 *   /ssh                          Open Codex-style SSH host picker & connect
 *   /ssh lab:~/projects/app       Connect directly to remote server-hosted Pi
 *   /ssh add lab user@host:~/dir  Save an SSH connection profile
 *   /ssh remove lab               Remove a saved profile
 *   /ssh sessions lab             List live --persist sessions on remote host
 *   /ssh kill lab work            Stop a live --persist session on remote host
 *
 * Also supports startup flags:
 *   pi --ssh lab:~/projects/app
 *   pi --ssh lab:~/projects/app --ssh-persist work
 *
 * Architecture:
 *   Uses Pi's official interactive terminal handoff (`ctx.ui.custom` + `tui.stop()` /
 *   `tui.start()`), suspending the local Pi TUI and attaching our zero-latency local
 *   RPC TUI to a 100% server-hosted `pi --mode rpc` over SSH (or persistent UDS broker).
 *   Typing `/local` (or `/detach` / `/exit`) returns cleanly to your native local Pi session.
 */

import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	discoverSshConfigHosts,
	loadSavedHosts,
	removeSavedHost,
	resolveHostProfile,
	upsertSavedHost,
} from "../src/config/hosts.ts";
import { killRemotePersistSession, listRemotePersistSessions } from "../src/transport/ssh-persist.ts";
import { parseSshTarget } from "../src/transport/ssh-spec.ts";

// Minimal structural types matching Pi's ExtensionAPI so this package has ZERO runtime
// dependencies and works across both `@earendil-works/pi-coding-agent` and
// `@mariozechner/pi-coding-agent`.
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

async function launchRemoteSession(
	ctx: PiExtensionContext,
	rawTarget: string,
	options: { persist?: string; runRemoteShell: (cliArgs: string[]) => number | null },
): Promise<void> {
	// Recursion & headless guard: never launch interactive TUI when running inside remote `pi --mode rpc`.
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

	if (exitCode && exitCode !== 0) {
		ctx.ui.notify(`Remote SSH session exited with code ${exitCode}.`, "warning");
	} else {
		ctx.ui.notify("Returned to local Pi session.", "info");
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

	for (const p of saved) {
		choices.push({
			label: `[saved] ${p.name} → ${p.target}${p.persist ? ` (persist:${p.persistSession ?? "default"})` : ""}`,
			run: () => launchRemoteSession(ctx, p.name, { runRemoteShell }),
		});
	}

	for (const h of discovered) {
		const desc = [h.user ? `${h.user}@` : "", h.hostname ?? h.alias, h.port ? `:${h.port}` : ""].join("");
		choices.push({
			label: `[~/.ssh/config] ${h.alias} (${desc})`,
			run: async () => {
				const remotePath = await ctx.ui.input(
					`Remote directory on '${h.alias}' (leave empty for $HOME)`,
					"~/projects/...",
				);
				if (remotePath === undefined) return;
				const fullTarget = remotePath.trim() ? `${h.alias}:${remotePath.trim()}` : h.alias;
				await launchRemoteSession(ctx, fullTarget, { persist: h.alias, runRemoteShell });
			},
		});
	}

	choices.push({
		label: "+ Add & connect new SSH host (auto-saved)...",
		run: async () => {
			const input = await ctx.ui.input(
				"SSH target (user@host:/remote/path or alias:/path)",
				"devbox:~/projects/myapp",
			);
			if (!input?.trim()) return;
			const targetStr = input.trim();
			try {
				const parsed = parseSshTarget(targetStr);
				const autoName = parsed.remotePath
					? `${parsed.host.replace(/^.*@/, "")}-${parsed.remotePath.split("/").filter(Boolean).pop() ?? "home"}`
					: parsed.host.replace(/^.*@/, "");
				upsertSavedHost({ name: autoName, target: targetStr, persist: true, persistSession: autoName });
				ctx.ui.notify(`Saved SSH profile '${autoName}' → ${targetStr}`, "info");
				await launchRemoteSession(ctx, autoName, { runRemoteShell });
			} catch (err) {
				ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
			}
		},
	});

	const selected = await ctx.ui.select("SSH Remote Pi (100% Server-Hosted)", choices.map((c) => c.label));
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
			description: "Launch directly into 100% server-hosted remote Pi over SSH (e.g. --ssh lab:~/proj)",
			type: "string",
		});

		pi.registerFlag("ssh-persist", {
			description: "Persistent remote session name when using --ssh",
			type: "string",
		});

		pi.on("session_start", async (_event, ctx) => {
			if (ctx.mode !== "tui") return;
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
			description: "Connect to a server-hosted remote Pi over SSH (/ssh, /ssh <target>, /ssh add|remove|sessions|kill)",
			handler: async (args, ctx) => {
				if (ctx.mode !== "tui") {
					ctx.ui.notify("/ssh requires interactive Pi TUI mode.", "warning");
					return;
				}

				const trimmed = (args ?? "").trim();
				if (!trimmed) {
					await handleSshPicker(ctx, runRemoteShell);
					return;
				}

				const parts = trimmed.split(/\s+/);
				const sub = parts[0]!.toLowerCase();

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
