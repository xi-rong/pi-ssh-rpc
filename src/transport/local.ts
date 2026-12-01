import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import type { RpcTransport, TransportExitInfo, TransportMetadata } from "./types.ts";

export interface LocalTransportOptions {
	cwd: string;
	piBin?: string;
	piArgs?: string[];
	env?: NodeJS.ProcessEnv;
}

/**
 * Local subprocess transport: spawns `pi --mode rpc` directly on the local machine.
 */
export class LocalTransport extends EventEmitter implements RpcTransport {
	readonly metadata: TransportMetadata;
	private readonly options: LocalTransportOptions;
	private child: ChildProcessWithoutNullStreams | undefined;
	private stopping = false;

	constructor(options: LocalTransportOptions) {
		super();
		this.options = options;
		this.metadata = {
			mode: "local",
			label: `LOCAL ${options.cwd}`,
			cwd: options.cwd,
		};
	}

	get isOpen(): boolean {
		return Boolean(this.child && !this.child.killed && this.child.stdin.writable);
	}

	async start(): Promise<void> {
		if (this.child) throw new Error("LocalTransport is already started.");
		this.stopping = false;

		const bin = this.options.piBin ?? process.env.PI_BIN ?? "pi";
		const args = ["--mode", "rpc", ...(this.options.piArgs ?? [])];

		const child = spawn(bin, args, {
			cwd: this.options.cwd,
			env: { ...process.env, ...this.options.env },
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
			this.emit("error", new Error(`Failed to start local Pi ('${bin}'): ${err.message}`));
		});
		child.on("exit", (code, signal) => {
			this.child = undefined;
			const info: TransportExitInfo = {
				code,
				signal,
				intentional: this.stopping,
				...(code === 127 ? { reason: `Local Pi executable '${bin}' not found in PATH.` } : {}),
			};
			this.emit("exit", info);
		});

		// Verify immediate spawn errors (e.g. ENOENT) settle cleanly.
		await new Promise<void>((resolve, reject) => {
			const timer = setTimeout(resolve, 60);
			child.once("error", (err) => {
				clearTimeout(timer);
				reject(new Error(`Failed to start local Pi ('${bin}'): ${err.message}`));
			});
			child.once("exit", (code, signal) => {
				clearTimeout(timer);
				reject(new Error(`Local Pi exited immediately during startup (code=${code}, signal=${signal ?? "none"}).`));
			});
		});
	}

	write(data: Buffer): void {
		if (!this.child?.stdin.writable) {
			throw new Error("Local Pi stdin is not writable.");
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

		// Pi's RPC spec: closing stdin initiates an orderly shutdown.
		try {
			if (child.stdin.writable) child.stdin.end();
		} catch {
			// Ignore write-after-end races.
		}

		const exitedGracefully = await waitForExit(child, 2_000);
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
			// Already exited.
		}
		await waitForExit(child, 500);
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
