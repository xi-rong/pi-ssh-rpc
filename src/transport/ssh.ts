import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildDirectRemotePiScript, wrapForRemoteShell } from "./ssh-env.ts";
import type { SshTargetSpec } from "./ssh-spec.ts";
import type { RpcTransport, TransportExitInfo, TransportMetadata } from "./types.ts";

export interface SshTransportOptions {
	target: SshTargetSpec;
	piBin?: string;
	piArgs?: string[];
	sshBin?: string;
	sshOptions?: string[];
	controlMaster?: boolean;
	controlPersistSeconds?: number;
	connectTimeoutSeconds?: number;
	serverAliveIntervalSeconds?: number;
}

/**
 * Ensures `~/.pi-ssh-rpc/mux` exists with 0700 permissions for OpenSSH ControlMaster sockets.
 * Uses OpenSSH `%C` (SHA-1 hash of %l%h%p%r) to stay well below macOS's 104-byte Unix
 * socket path limit.
 */
export function ensureSshControlPath(): string {
	const dir = join(homedir(), ".pi-ssh-rpc", "mux");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return join(dir, "%C");
}

export function buildBaseSshArgs(options: {
	target: SshTargetSpec;
	sshOptions?: string[];
	controlMaster?: boolean;
	controlPersistSeconds?: number;
	connectTimeoutSeconds?: number;
	serverAliveIntervalSeconds?: number;
}): string[] {
	const args: string[] = [
		// Disable PTY allocation so SSH never translates LF -> CRLF or echoes input.
		"-T",
		// Disable SSH escape character (~) so JSON payloads containing `\n~.` cannot drop the tunnel.
		"-e",
		"none",
		"-o",
		`ConnectTimeout=${options.connectTimeoutSeconds ?? 15}`,
		"-o",
		`ServerAliveInterval=${options.serverAliveIntervalSeconds ?? 15}`,
		"-o",
		"ServerAliveCountMax=3",
	];

	if (options.controlMaster !== false) {
		const controlPath = ensureSshControlPath();
		args.push(
			"-o",
			"ControlMaster=auto",
			"-o",
			`ControlPath=${controlPath}`,
			"-o",
			`ControlPersist=${options.controlPersistSeconds ?? 600}`,
		);
	}

	if (options.target.port !== undefined) {
		args.push("-p", String(options.target.port));
	}

	if (options.sshOptions) {
		for (const opt of options.sshOptions) {
			args.push("-o", opt);
		}
	}

	args.push("--", options.target.host);
	return args;
}

/**
 * Direct SSH transport: runs `pi --mode rpc` on the remote server over an 8-bit clean
 * SSH stdio pipe, honoring ~/.ssh/config, ProxyJump, and ControlMaster multiplexing.
 */
export class SshTransport extends EventEmitter implements RpcTransport {
	readonly metadata: TransportMetadata;
	private readonly options: SshTransportOptions;
	private child: ChildProcessWithoutNullStreams | undefined;
	private stopping = false;

	constructor(options: SshTransportOptions) {
		super();
		this.options = options;
		const pathSuffix = options.target.remotePath ? `:${options.target.remotePath}` : "";
		this.metadata = {
			mode: "ssh",
			label: `SSH ${options.target.host}${pathSuffix}`,
			host: options.target.host,
			cwd: options.target.remotePath,
		};
	}

	get isOpen(): boolean {
		return Boolean(this.child && !this.child.killed && this.child.stdin.writable);
	}

	async start(): Promise<void> {
		if (this.child) throw new Error("SshTransport is already started.");
		this.stopping = false;

		const sshBin = this.options.sshBin ?? "ssh";
		const script = buildDirectRemotePiScript({
			remotePath: this.options.target.remotePath,
			piBin: this.options.piBin ?? "pi",
			piArgs: this.options.piArgs ?? [],
		});
		const remoteCmd = wrapForRemoteShell(script);
		const sshArgs = [...buildBaseSshArgs(this.options), remoteCmd];

		const child = spawn(sshBin, sshArgs, {
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;

		child.stdout.on("data", (chunk: Buffer) => {
			this.emit("stdout", chunk);
		});
		child.stderr.on("data", (chunk: Buffer) => {
			this.emit("stderr", chunk.toString("utf8"));
		});
		child.on("error", (err) => {
			this.emit("error", new Error(`Failed to invoke '${sshBin}': ${err.message}`));
		});
		child.on("exit", (code, signal) => {
			this.child = undefined;
			let reason: string | undefined;
			if (code === 255) {
				reason = `SSH connection to '${this.options.target.host}' failed or dropped (exit 255).`;
			} else if (code === 127) {
				reason = `Remote Pi executable '${this.options.piBin ?? "pi"}' not found on '${this.options.target.host}'.`;
			} else if (code === 126) {
				reason = `Remote directory '${this.options.target.remotePath ?? ""}' not found on '${this.options.target.host}'.`;
			}
			const info: TransportExitInfo = {
				code,
				signal,
				intentional: this.stopping,
				...(reason ? { reason } : {}),
			};
			this.emit("exit", info);
		});

		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, 120);
			child.once("error", (err) => {
				clearTimeout(timer);
				reject(new Error(`Failed to invoke '${sshBin}': ${err.message}`));
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				reject(new Error(`SSH exited immediately during startup (code=${code}, signal=${signal ?? "none"}).`));
			});
		});
	}

	write(data: Buffer): void {
		if (!this.child?.stdin.writable) {
			throw new Error("SSH stdin pipe is not writable.");
		}
		this.child.stdin.write(data);
	}

	closeStdin(): void {
		if (this.child?.stdin.writable) {
			this.child.stdin.end();
		}
	}

	async stop(): Promise<void> {
		const child = this.child;
		if (!child) return;
		this.stopping = true;

		// Closing SSH stdin propagates EOF to remote `pi --mode rpc`, triggering orderly shutdown.
		try {
			if (child.stdin.writable) child.stdin.end();
		} catch {
			// Ignore.
		}

		const exitedGracefully = await waitForExit(child, 2_500);
		if (exitedGracefully) return;

		try {
			child.kill("SIGTERM");
		} catch {
			return;
		}
		const exitedOnTerm = await waitForExit(child, 1_500);
		if (exitedOnTerm) return;

		try {
			child.kill("SIGKILL");
		} catch {
			// Already gone.
		}
		await waitForExit(child, 500);
		try {
			child.stdout.destroy();
			child.stderr.destroy();
			child.unref();
		} catch {
			// Ignore.
		}
	}
}

function waitForExit(child: ChildProcessWithoutNullStreams, timeoutMs: number): Promise<boolean> {
	if (child.exitCode !== null || child.signalCode !== null) {
		return Promise.resolve(true);
	}
	return new Promise<boolean>((resolve) => {
		const onExit = () => {
			clearTimeout(timer);
			resolve(true);
		};
		const timer = setTimeout(() => {
			child.off("exit", onExit);
			resolve(false);
		}, timeoutMs);
		child.once("exit", onExit);
	});
}
