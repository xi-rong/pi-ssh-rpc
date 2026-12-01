import {
	discoverSshConfigHosts,
	loadSavedHosts,
	removeSavedHost,
	resolveHostProfile,
	upsertSavedHost,
} from "./config/hosts.ts";
import { PiRpcClient } from "./protocol/client.ts";
import type { PiSessionEvent } from "./protocol/types.ts";
import { killRemotePersistSession, listRemotePersistSessions } from "./transport/ssh-persist.ts";
import { parseSshTarget } from "./transport/ssh-spec.ts";
import { type ConnectionConfig, createTransportFromConfig, PiTuiApp } from "./tui/app.ts";

export interface ParsedCliArgs {
	subcommand?: "hosts";
	subcommandArgs: string[];
	ssh?: string;
	persist?: string;
	listSessions: boolean;
	killSession?: string;
	cwd: string;
	piBin?: string;
	sshBin?: string;
	sshOptions: string[];
	controlMaster: boolean;
	debugLogPath?: string;
	printPrompt?: string;
	embedded: boolean;
	help: boolean;
	piArgs: string[];
}

export function parseCliArgs(argv: string[]): ParsedCliArgs {
	if (argv[0] === "hosts") {
		return {
			subcommand: "hosts",
			subcommandArgs: argv.slice(1),
			listSessions: false,
			cwd: process.cwd(),
			sshOptions: [],
			controlMaster: true,
			embedded: false,
			help: false,
			piArgs: [],
		};
	}

	const result: ParsedCliArgs = {
		subcommandArgs: [],
		listSessions: false,
		cwd: process.cwd(),
		sshOptions: [],
		controlMaster: true,
		embedded: false,
		help: false,
		piArgs: [],
	};

	let i = 0;
	while (i < argv.length) {
		const arg = argv[i]!;
		if (arg === "--") {
			result.piArgs.push(...argv.slice(i + 1));
			break;
		}
		if (arg === "-h" || arg === "--help") {
			result.help = true;
			i += 1;
		} else if (arg === "--ssh") {
			const val = argv[i + 1];
			if (!val) throw new Error("Missing value for --ssh (e.g. --ssh lab:/path)");
			result.ssh = val;
			i += 2;
		} else if (arg.startsWith("--ssh=")) {
			result.ssh = arg.slice("--ssh=".length);
			i += 1;
		} else if (arg === "--persist" || arg === "--attach") {
			const next = argv[i + 1];
			if (next && !next.startsWith("-")) {
				result.persist = next;
				i += 2;
			} else {
				result.persist = "default";
				i += 1;
			}
		} else if (arg.startsWith("--persist=") || arg.startsWith("--attach=")) {
			result.persist = arg.slice(arg.indexOf("=") + 1) || "default";
			i += 1;
		} else if (arg === "--list-sessions") {
			result.listSessions = true;
			i += 1;
		} else if (arg === "--kill-session") {
			const val = argv[i + 1];
			if (!val) throw new Error("Missing session name for --kill-session");
			result.killSession = val;
			i += 2;
		} else if (arg === "--cwd") {
			const val = argv[i + 1];
			if (!val) throw new Error("Missing value for --cwd");
			result.cwd = val;
			i += 2;
		} else if (arg === "--pi-bin") {
			const val = argv[i + 1];
			if (!val) throw new Error("Missing value for --pi-bin");
			result.piBin = val;
			i += 2;
		} else if (arg === "--ssh-bin") {
			const val = argv[i + 1];
			if (!val) throw new Error("Missing value for --ssh-bin");
			result.sshBin = val;
			i += 2;
		} else if (arg === "--ssh-opt") {
			const val = argv[i + 1];
			if (!val) throw new Error("Missing value for --ssh-opt");
			result.sshOptions.push(val);
			i += 2;
		} else if (arg === "--no-control-master") {
			result.controlMaster = false;
			i += 1;
		} else if (arg === "--embedded") {
			result.embedded = true;
			i += 1;
		} else if (arg === "--debug-log") {
			const val = argv[i + 1];
			if (!val) throw new Error("Missing path for --debug-log");
			result.debugLogPath = val;
			i += 2;
		} else if (arg === "-p" || arg === "--print") {
			const val = argv[i + 1];
			if (!val) throw new Error("Missing prompt text for --print");
			result.printPrompt = val;
			i += 2;
		} else {
			// Forward all Pi flags (--model, --provider, --session, --continue, --no-session, --name, etc.)
			result.piArgs.push(arg);
			i += 1;
		}
	}

	return result;
}

function printHelp(): void {
	process.stdout.write(`pi-ssh-rpc — Local zero-latency terminal TUI shell for Pi Coding Agent (RPC Mode)

Usage:
  pi-ssh-rpc [options] [-- <pi-args...>]
  pi-ssh-rpc --ssh <target> [options] [-- <pi-args...>]
  pi-ssh-rpc hosts <list|add|remove> ...

Modes:
  (default)                     Run local 'pi --mode rpc' in current directory
  --ssh <target>                Run Pi ENTIRELY on remote server over SSH RPC pipe
                                Target formats:
                                  lab
                                  lab:/home/user/project
                                  user@host:~/projects/app
                                  ssh://user@host:2222/srv/app
                                  <saved-host-alias>[:/override/path]

Persistent / Reattachable Remote Sessions:
  --persist [name]              Keep remote 'pi --mode rpc' alive in a server-side UDS
  --attach [name]               broker (~/.pi-ssh-rpc/sessions/<name>.sock) across SSH drops
                                and local client restarts (default name: "default")
  --list-sessions               List active persistent sessions on the --ssh host
  --kill-session <name>         Gracefully stop a persistent session on the --ssh host

Connection & Pi Options:
  --cwd <dir>                   Local working directory (local mode)
  --pi-bin <path>               Custom 'pi' executable path (local or remote)
  --ssh-opt <k=v>               Extra OpenSSH -o option (repeatable)
  --no-control-master           Disable SSH ControlMaster socket multiplexing
  --debug-log <file>            Write raw JSONL RPC trace to local file
  -p, --print <prompt>          Run a single prompt non-interactively and stream output
  -h, --help                    Show this help message

Any other flags (e.g. --model, --provider, --continue, --session, --no-session, --name)
are forwarded directly to 'pi --mode rpc' on the target host.

Saved SSH Host Profiles (Codex-style):
  pi-ssh-rpc hosts list
  pi-ssh-rpc hosts add devbox user@host:~/projects --persist
  pi-ssh-rpc hosts remove lab
`);
}

async function handleHostsSubcommand(args: string[]): Promise<void> {
	const action = args[0] ?? "list";
	if (action === "list") {
		const saved = loadSavedHosts();
		const sshHosts = discoverSshConfigHosts();
		process.stdout.write("Saved hosts (~/.pi-ssh-rpc/hosts.json):\n");
		if (saved.length === 0) {
			process.stdout.write("  (none — add one with: pi-ssh-rpc hosts add <alias> <user@host:/path>)\n");
		} else {
			for (const p of saved) {
				process.stdout.write(`  ${p.name.padEnd(16)} ${p.target}${p.persist ? `  [persist:${p.persistSession ?? "default"}]` : ""}\n`);
			}
		}
		process.stdout.write("\nDiscovered from ~/.ssh/config:\n");
		if (sshHosts.length === 0) {
			process.stdout.write("  (none)\n");
		} else {
			for (const h of sshHosts) {
				const desc = [h.user ? `${h.user}@` : "", h.hostname ?? h.alias, h.port ? `:${h.port}` : ""].join("");
				process.stdout.write(`  ${h.alias.padEnd(16)} ${desc}\n`);
			}
		}
		return;
	}

	if (action === "add") {
		const name = args[1];
		const target = args[2];
		if (!name || !target) {
			throw new Error("Usage: pi-ssh-rpc hosts add <alias> <user@host[:/path]> [--persist [session]] [--pi-bin <path>]");
		}
		let persist = false;
		let persistSession: string | undefined;
		let piBin: string | undefined;
		for (let i = 3; i < args.length; i++) {
			if (args[i] === "--persist") {
				persist = true;
				const next = args[i + 1];
				if (next && !next.startsWith("-")) {
					persistSession = next;
					i += 1;
				}
			} else if (args[i] === "--pi-bin" && args[i + 1]) {
				piBin = args[i + 1];
				i += 1;
			}
		}
		upsertSavedHost({ name, target, ...(persist ? { persist, persistSession } : {}), ...(piBin ? { piBin } : {}) });
		process.stdout.write(`Saved SSH host profile '${name}' -> ${target}\n`);
		return;
	}

	if (action === "remove" || action === "rm") {
		const name = args[1];
		if (!name) throw new Error("Usage: pi-ssh-rpc hosts remove <alias>");
		const removed = removeSavedHost(name);
		process.stdout.write(removed ? `Removed host profile '${name}'.\n` : `Host profile '${name}' not found.\n`);
		return;
	}

	throw new Error(`Unknown hosts action '${action}'. Expected list, add, or remove.`);
}

async function runHeadlessPrint(config: ConnectionConfig, promptText: string): Promise<void> {
	const transport = createTransportFromConfig(config);
	const client = new PiRpcClient(transport);

	client.on("stderr", (text: string) => {
		process.stderr.write(text);
	});

	await client.start();

	const settled = new Promise<void>((resolve, reject) => {
		client.on("event", (event: PiSessionEvent) => {
			if (event.type === "message_update") {
				const delta = event.assistantMessageEvent as Record<string, unknown> | undefined;
				if (delta?.type === "text_delta" && typeof delta.delta === "string") {
					process.stdout.write(delta.delta);
				}
			} else if (event.type === "agent_settled") {
				process.stdout.write("\n");
				resolve();
			}
		});
		client.on("exit", (_info, err) => reject(err));
	});

	const res = await client.prompt(promptText);
	if (res.disposition !== "handled") {
		await settled;
	}
	await client.stop({ killRemote: false });
}

export async function main(argv: string[]): Promise<void> {
	let parsed: ParsedCliArgs;
	try {
		parsed = parseCliArgs(argv);
	} catch (err) {
		process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
		process.exitCode = 2;
		return;
	}

	if (parsed.help) {
		printHelp();
		return;
	}

	if (parsed.subcommand === "hosts") {
		try {
			await handleHostsSubcommand(parsed.subcommandArgs);
		} catch (err) {
			process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
			process.exitCode = 2;
		}
		return;
	}

	let mode: ConnectionConfig["mode"] = "local";
	let sshTarget: ConnectionConfig["sshTarget"];
	let persistSession = parsed.persist;
	let piBin = parsed.piBin;
	const sshOptions = [...parsed.sshOptions];

	if (parsed.ssh) {
		const resolved = resolveHostProfile(parsed.ssh);
		sshTarget = parseSshTarget(resolved.target);
		if (resolved.profile) {
			if (!persistSession && resolved.profile.persist) {
				persistSession = resolved.profile.persistSession ?? "default";
			}
			if (!piBin && resolved.profile.piBin) {
				piBin = resolved.profile.piBin;
			}
			if (resolved.profile.sshOptions) {
				sshOptions.unshift(...resolved.profile.sshOptions);
			}
		}

		if (parsed.listSessions) {
			const sessions = await listRemotePersistSessions(sshTarget, {
				sshBin: parsed.sshBin,
				sshOptions,
				controlMaster: parsed.controlMaster,
			});
			if (sessions.length === 0) {
				process.stdout.write(`No active persistent Pi sessions on '${sshTarget.host}'.\n`);
			} else {
				for (const s of sessions) {
					process.stdout.write(`${s.name.padEnd(18)} pid=${s.piPid}  cwd=${s.cwd}  started=${s.startedAt}\n`);
				}
			}
			return;
		}

		if (parsed.killSession) {
			const res = await killRemotePersistSession(sshTarget, parsed.killSession, {
				sshBin: parsed.sshBin,
				sshOptions,
				controlMaster: parsed.controlMaster,
			});
			process.stdout.write(
				res.killed
					? `Stopped remote persistent Pi session '${res.name ?? parsed.killSession}'.\n`
					: `Could not stop '${parsed.killSession}': ${res.reason ?? "unknown error"}\n`,
			);
			return;
		}

		mode = persistSession ? "ssh-persist" : "ssh";
	} else if (parsed.listSessions || parsed.killSession) {
		process.stderr.write("Error: --list-sessions and --kill-session require --ssh <host>.\n");
		process.exitCode = 2;
		return;
	}

	const config: ConnectionConfig = {
		mode,
		cwd: parsed.cwd,
		embedded: parsed.embedded,
		sshTarget,
		persistSession,
		piBin,
		piArgs: parsed.piArgs,
		sshBin: parsed.sshBin,
		sshOptions,
		controlMaster: parsed.controlMaster,
		debugLogPath: parsed.debugLogPath,
	};

	if (parsed.printPrompt !== undefined) {
		await runHeadlessPrint(config, parsed.printPrompt);
		return;
	}

	const app = new PiTuiApp(config);
	await app.run();
	// Ensure clean immediate exit back to parent shell or embedded native Pi TUI
	// (prevents OpenSSH ControlPersist background processes from keeping stdio handles alive).
	process.exit(0);
}
