import { type ChildProcessWithoutNullStreams, execFile, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { BROKER_VERSION, REMOTE_BROKER_SOURCE } from "../remote/broker-source.ts";
import { buildBaseSshArgs } from "./ssh.ts";
import { buildEnvProbeSnippet, wrapForRemoteShell } from "./ssh-env.ts";
import { remotePathShellExpr, sanitizeSessionName, type SshTargetSpec, shellQuote } from "./ssh-spec.ts";
import type { RpcTransport, TransportExitInfo, TransportMetadata } from "./types.ts";

export interface SshPersistTransportOptions {
	target: SshTargetSpec;
	sessionName: string;
	piBin?: string;
	piArgs?: string[];
	sshBin?: string;
	sshOptions?: string[];
	controlMaster?: boolean;
	controlPersistSeconds?: number;
	connectTimeoutSeconds?: number;
	serverAliveIntervalSeconds?: number;
}

export interface RemotePersistSessionInfo {
	name: string;
	cwd: string;
	piBin: string;
	piArgs: string[];
	brokerPid: number;
	piPid: number;
	socket: string;
	startedAt: string;
}

function buildBrokerDeployAndRunScript(options: {
	subcommand: "ensure" | "list" | "kill";
	sessionName?: string;
	remotePath?: string;
	piBin?: string;
	piArgs?: string[];
}): string {
	const brokerB64 = Buffer.from(REMOTE_BROKER_SOURCE, "utf8").toString("base64");
	const requiredBins = options.subcommand === "ensure"
		? options.piBin && options.piBin.includes("/")
			? ["node"]
			: ["node", options.piBin ?? "pi"]
		: ["node"];

	const lines: string[] = [
		"set -e",
		"exec 3>&1 1>&2",
		buildEnvProbeSnippet(requiredBins),
		'if ! command -v node >/dev/null 2>&1; then',
		'  printf "[pi-ssh-rpc] Remote node executable not found. Searched PATH: %s\\n" "$PATH" >&2',
		"  exit 127",
		"fi",
		'BROKER_DIR="$HOME/.pi-ssh-rpc"',
		'BROKER_FILE="$BROKER_DIR/broker.mjs"',
		'BROKER_VER_FILE="$BROKER_DIR/broker.version"',
		'mkdir -p "$BROKER_DIR" && chmod 700 "$BROKER_DIR"',
		`WANT_VER=${shellQuote(BROKER_VERSION)}`,
		'CUR_VER=$(cat "$BROKER_VER_FILE" 2>/dev/null || true)',
		'if [ ! -f "$BROKER_FILE" ] || [ "$CUR_VER" != "$WANT_VER" ]; then',
		`  printf %s ${brokerB64} | base64 -d > "$BROKER_FILE.tmp"`,
		'  chmod 700 "$BROKER_FILE.tmp"',
		'  mv "$BROKER_FILE.tmp" "$BROKER_FILE"',
		'  printf %s "$WANT_VER" > "$BROKER_VER_FILE"',
		"fi",
	];

	if (options.subcommand === "ensure") {
		const safeName = sanitizeSessionName(options.sessionName ?? "default");
		const piBin = options.piBin ?? "pi";
		const piBinExpr = piBin.startsWith("~/") || piBin === "~" ? remotePathShellExpr(piBin) : shellQuote(piBin);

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
			'ABS_CWD=$(pwd)',
			"exec 1>&3 3>&-",
			`exec node "$BROKER_FILE" ensure ${shellQuote(safeName)} "$ABS_CWD" "$PI_CMD" ${(options.piArgs ?? []).map(shellQuote).join(" ")}`,
		);
	} else if (options.subcommand === "list") {
		lines.push("exec 1>&3 3>&-", 'exec node "$BROKER_FILE" list');
	} else if (options.subcommand === "kill") {
		const safeName = sanitizeSessionName(options.sessionName ?? "default");
		lines.push("exec 1>&3 3>&-", `exec node "$BROKER_FILE" kill ${shellQuote(safeName)}`);
	}

	return lines.join("\n");
}

/**
 * Persistent & reattachable SSH transport backed by a zero-dep Node.js UDS broker
 * running on the remote server (`~/.pi-ssh-rpc/sessions/<name>.sock`).
 *
 * - Detaching (`stop()`) closes the local SSH tunnel while leaving Pi running remotely.
 * - `stop({ killRemote: true })` sends the broker shutdown sentinel to stop remote Pi cleanly.
 */
export class SshPersistTransport extends EventEmitter implements RpcTransport {
	readonly metadata: TransportMetadata;
	private readonly options: SshPersistTransportOptions;
	private readonly safeSessionName: string;
	private child: ChildProcessWithoutNullStreams | undefined;
	private stopping = false;

	constructor(options: SshPersistTransportOptions) {
		super();
		this.options = options;
		this.safeSessionName = sanitizeSessionName(options.sessionName);
		const pathSuffix = options.target.remotePath ? `:${options.target.remotePath}` : "";
		this.metadata = {
			mode: "ssh-persist",
			label: `SSH-PERSIST[${this.safeSessionName}] ${options.target.host}${pathSuffix}`,
			host: options.target.host,
			cwd: options.target.remotePath,
			persistSession: this.safeSessionName,
		};
	}

	get isOpen(): boolean {
		return Boolean(this.child && !this.child.killed && this.child.stdin.writable);
	}

	async start(): Promise<void> {
		if (this.child) throw new Error("SshPersistTransport is already started.");
		this.stopping = false;

		const sshBin = this.options.sshBin ?? "ssh";
		const script = buildBrokerDeployAndRunScript({
			subcommand: "ensure",
			sessionName: this.safeSessionName,
			remotePath: this.options.target.remotePath,
			piBin: this.options.piBin ?? "pi",
			piArgs: this.options.piArgs ?? [],
		});
		const remoteCmd = wrapForRemoteShell(script);
		const sshArgs = [...buildBaseSshArgs(this.options), remoteCmd];

		const child = spawn(sshBin, sshArgs, { stdio: ["pipe", "pipe", "pipe"] });
		this.child = child;

		child.stdout.on("data", (chunk: Buffer) => {
			this.emit("stdout", chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			const text = chunk.toString("utf8");
			if (text.includes("reattached=true")) {
				this.metadata.reattached = true;
			}
			this.emit("stderr", text);
		});
		child.on("error", (err) => {
			this.emit("error", new Error(`Failed to invoke '${sshBin}': ${err.message}`));
		});
		child.on("exit", (code, signal) => {
			this.child = undefined;
			const info: TransportExitInfo = {
				code,
				signal,
				intentional: this.stopping,
				...(code === 255
					? { reason: `SSH connection to '${this.options.target.host}' dropped (remote Pi session '${this.safeSessionName}' remains alive!).` }
					: {}),
			};
			this.emit("exit", info);
		});

		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, 150);
			child.once("error", (err) => {
				clearTimeout(timer);
				reject(new Error(`Failed to invoke '${sshBin}': ${err.message}`));
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				reject(new Error(`Persistent SSH attach exited during startup (code=${code}, signal=${signal ?? "none"}).`));
			});
		});
	}

	write(data: Buffer): void {
		if (!this.child?.stdin.writable) {
			throw new Error("Persistent SSH stdin pipe is not writable.");
		}
		this.child.stdin.write(data);
	}

	closeStdin(): void {
		if (this.child?.stdin.writable) {
			this.child.stdin.end();
		}
	}

	async stop(options?: { killRemote?: boolean }): Promise<void> {
		const child = this.child;
		if (!child) return;
		this.stopping = true;

		if (options?.killRemote && child.stdin.writable) {
			try {
				child.stdin.write('{"type":"__pi_ssh_rpc_broker_shutdown"}\n');
			} catch {
				// Ignore.
			}
		}

		// Ending stdin detaches cleanly from the remote UDS broker without killing Pi!
		try {
			if (child.stdin.writable) child.stdin.end();
		} catch {
			// Ignore.
		}

		await new Promise<void>((resolve) => {
			if (child.exitCode !== null || child.signalCode !== null) {
				resolve();
				return;
			}
			const onExit = () => {
				clearTimeout(timer);
				resolve();
			};
			const timer = setTimeout(() => {
				child.off("exit", onExit);
				try {
					child.kill("SIGTERM");
				} catch {
					// Ignore.
				}
				resolve();
			}, 1_200);
			child.once("exit", onExit);
		});
		try {
			child.stdout.destroy();
			child.stderr.destroy();
			child.unref();
		} catch {
			// Ignore.
		}
	}
}

function runOneShotSsh(
	target: SshTargetSpec,
	script: string,
	options: { sshBin?: string; sshOptions?: string[]; controlMaster?: boolean } = {},
): Promise<string> {
	return new Promise((resolve, reject) => {
		const sshBin = options.sshBin ?? "ssh";
		const args = [...buildBaseSshArgs({ target, ...options }), wrapForRemoteShell(script)];
		execFile(sshBin, args, { maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
			if (err) {
				reject(new Error(`SSH command failed: ${stderr.trim() || err.message}`));
				return;
			}
			resolve(stdout.trim());
		});
	});
}

export async function listRemotePersistSessions(
	target: SshTargetSpec,
	options?: { sshBin?: string; sshOptions?: string[]; controlMaster?: boolean },
): Promise<RemotePersistSessionInfo[]> {
	const script = buildBrokerDeployAndRunScript({ subcommand: "list" });
	const out = await runOneShotSsh(target, script, options);
	if (!out) return [];
	return JSON.parse(out) as RemotePersistSessionInfo[];
}

export async function killRemotePersistSession(
	target: SshTargetSpec,
	sessionName: string,
	options?: { sshBin?: string; sshOptions?: string[]; controlMaster?: boolean },
): Promise<{ killed: boolean; name?: string; reason?: string }> {
	const script = buildBrokerDeployAndRunScript({ subcommand: "kill", sessionName });
	const out = await runOneShotSsh(target, script, options);
	return JSON.parse(out || '{"killed":false}') as { killed: boolean; name?: string; reason?: string };
}
