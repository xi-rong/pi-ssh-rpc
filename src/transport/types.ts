/**
 * Pluggable transport abstraction for Pi RPC mode.
 * Both local subprocesses and remote SSH / persistent broker streams implement this interface.
 */

export interface TransportExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
	intentional: boolean;
	reason?: string;
}

export interface TransportMetadata {
	mode: "local" | "ssh" | "ssh-persist";
	label: string;
	host?: string;
	cwd?: string;
	persistSession?: string;
	reattached?: boolean;
}

export interface RpcTransportEvents {
	stdout: (chunk: Buffer) => void;
	stderr: (text: string) => void;
	exit: (info: TransportExitInfo) => void;
	error: (error: Error) => void;
}

export interface RpcTransport {
	readonly metadata: TransportMetadata;
	readonly isOpen: boolean;

	start(): Promise<void>;
	write(data: Buffer): void;
	closeStdin(): void;

	/**
	 * Gracefully stop the transport.
	 * In persistent mode, `stop()` detaches without killing the remote Pi process.
	 */
	stop(options?: { killRemote?: boolean }): Promise<void>;

	on<K extends keyof RpcTransportEvents>(event: K, listener: RpcTransportEvents[K]): this;
	off<K extends keyof RpcTransportEvents>(event: K, listener: RpcTransportEvents[K]): this;
}
