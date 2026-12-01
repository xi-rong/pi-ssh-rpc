import { EventEmitter } from "node:events";
import type { RpcTransport, TransportExitInfo } from "../transport/types.ts";
import { encodeJsonl, JsonlFramer } from "./jsonl.ts";
import type {
	AgentMessage,
	BashResult,
	CompactionResult,
	ImageContent,
	ModelInfo,
	PiSessionEvent,
	PromptDisposition,
	QueuedInputDisposition,
	RpcCommand,
	RpcExtensionUIRequest,
	RpcExtensionUIResponse,
	RpcResponse,
	RpcSessionState,
	RpcSlashCommand,
	SessionStats,
	ThinkingLevel,
} from "./types.ts";

export const DEFAULT_RPC_TIMEOUT_MS = 60_000;

export class PiRpcTimeoutError extends Error {
	readonly command: string;
	readonly timeoutMs: number;

	constructor(command: string, timeoutMs: number) {
		super(`Timed out after ${timeoutMs}ms waiting for Pi response to '${command}'.`);
		this.name = "PiRpcTimeoutError";
		this.command = command;
		this.timeoutMs = timeoutMs;
	}
}

interface PendingRequest {
	resolve: (response: RpcResponse) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout> | undefined;
	command: string;
	timeoutMs: number;
	timeoutPaused: boolean;
}

export interface PiRpcClientOptions {
	requestTimeoutMs?: number;
	debugLog?: (direction: "tx" | "rx" | "stderr" | "sys", payload: unknown) => void;
}

/**
 * Transport-agnostic Pi RPC client.
 * Handles strict JSONL framing, request/response correlation, compaction timeout pausing,
 * stderr ring buffering, extension UI routing, and orderly shutdown.
 */
export class PiRpcClient extends EventEmitter {
	private readonly transport: RpcTransport;
	private readonly options: PiRpcClientOptions;
	private readonly framer: JsonlFramer;
	private readonly pending = new Map<string, PendingRequest>();
	private nextId = 0;
	private compacting = false;
	private stderrRing = "";
	private started = false;

	constructor(transport: RpcTransport, options: PiRpcClientOptions = {}) {
		super();
		this.transport = transport;
		this.options = options;

		this.framer = new JsonlFramer({
			onRecord: (record) => this.handleRecord(record),
			onParseError: (error, rawLine) => {
				this.options.debugLog?.("sys", { kind: "protocol_error", error: error.message, rawLine: rawLine.slice(0, 500) });
				this.emit("protocol-error", error, rawLine);
			},
		});

		this.transport.on("stdout", (chunk) => this.framer.feed(chunk));
		this.transport.on("stderr", (text) => {
			this.stderrRing = (this.stderrRing + text).slice(-64_000);
			this.options.debugLog?.("stderr", text);
			this.emit("stderr", text);
		});
		this.transport.on("error", (error) => {
			this.options.debugLog?.("sys", { kind: "transport_error", error: error.message });
			this.failAllPending(error);
			// Avoid Node's uncaught EventEmitter 'error' crash when callers handle startup/command rejections directly.
			if (this.listenerCount("error") > 0) {
				this.emit("error", error);
			}
		});
		this.transport.on("exit", (info: TransportExitInfo) => {
			this.framer.flush();
			this.started = false;
			const tail = this.stderrRing.trim();
			const detail = info.reason ?? `Pi transport exited (code=${info.code ?? "null"}, signal=${info.signal ?? "none"})`;
			const error = new Error(tail ? `${detail}\n${tail}` : detail);
			this.failAllPending(error);
			this.emit("exit", info, error);
		});
	}

	get metadata() {
		return this.transport.metadata;
	}

	get isConnected(): boolean {
		return this.started && this.transport.isOpen;
	}

	getStderr(): string {
		return this.stderrRing;
	}

	async start(): Promise<void> {
		if (this.started) return;
		this.stderrRing = "";
		this.framer.reset();
		await this.transport.start();
		this.started = true;
	}

	async stop(options?: { killRemote?: boolean }): Promise<void> {
		this.started = false;
		this.failAllPending(new Error("Pi RPC client stopped."));
		await this.transport.stop(options);
	}

	sendExtensionUIResponse(response: RpcExtensionUIResponse): void {
		this.options.debugLog?.("tx", response);
		this.transport.write(encodeJsonl(response));
	}

	async sendCommand<T = unknown>(command: RpcCommand, timeoutMsOverride?: number): Promise<T> {
		const response = await this.requestRaw(command, timeoutMsOverride);
		if (!response.success) {
			throw new Error(response.error || `Command '${command.type}' failed.`);
		}
		return response.data as T;
	}

	// ---- High-level typed RPC methods ----

	getState(timeoutMs?: number): Promise<RpcSessionState> {
		return this.sendCommand<RpcSessionState>({ type: "get_state" }, timeoutMs);
	}

	getMessages(): Promise<{ messages: AgentMessage[] }> {
		return this.sendCommand<{ messages: AgentMessage[] }>({ type: "get_messages" });
	}

	getCommands(): Promise<{ commands: RpcSlashCommand[] }> {
		return this.sendCommand<{ commands: RpcSlashCommand[] }>({ type: "get_commands" });
	}

	getAvailableModels(): Promise<{ models: ModelInfo[] }> {
		return this.sendCommand<{ models: ModelInfo[] }>({ type: "get_available_models" });
	}

	setModel(provider: string, modelId: string): Promise<ModelInfo> {
		return this.sendCommand<ModelInfo>({ type: "set_model", provider, modelId });
	}

	cycleModel(): Promise<{ model: ModelInfo; thinkingLevel: ThinkingLevel; isScoped: boolean } | null> {
		return this.sendCommand({ type: "cycle_model" });
	}

	getAvailableThinkingLevels(): Promise<{ levels: ThinkingLevel[] }> {
		return this.sendCommand<{ levels: ThinkingLevel[] }>({ type: "get_available_thinking_levels" });
	}

	setThinkingLevel(level: ThinkingLevel): Promise<void> {
		return this.sendCommand<void>({ type: "set_thinking_level", level });
	}

	cycleThinkingLevel(): Promise<{ level: ThinkingLevel } | null> {
		return this.sendCommand({ type: "cycle_thinking_level" });
	}

	prompt(
		message: string,
		options?: { images?: ImageContent[]; streamingBehavior?: "steer" | "followUp"; timeoutMs?: number },
	): Promise<{ disposition: PromptDisposition }> {
		return this.sendCommand<{ disposition: PromptDisposition }>(
			{
				type: "prompt",
				message,
				...(options?.images ? { images: options.images } : {}),
				...(options?.streamingBehavior ? { streamingBehavior: options.streamingBehavior } : {}),
			},
			options?.timeoutMs,
		);
	}

	steer(message: string, images?: ImageContent[]): Promise<{ disposition: QueuedInputDisposition }> {
		return this.sendCommand<{ disposition: QueuedInputDisposition }>({
			type: "steer",
			message,
			...(images ? { images } : {}),
		});
	}

	followUp(message: string, images?: ImageContent[]): Promise<{ disposition: QueuedInputDisposition }> {
		return this.sendCommand<{ disposition: QueuedInputDisposition }>({
			type: "follow_up",
			message,
			...(images ? { images } : {}),
		});
	}

	clearQueue(): Promise<{ steering: string[]; followUp: string[] }> {
		return this.sendCommand<{ steering: string[]; followUp: string[] }>({ type: "clear_queue" });
	}

	abort(): Promise<void> {
		return this.sendCommand<void>({ type: "abort" }, 15_000);
	}

	newSession(parentSession?: string): Promise<{ cancelled: boolean }> {
		return this.sendCommand<{ cancelled: boolean }>({
			type: "new_session",
			...(parentSession ? { parentSession } : {}),
		});
	}

	switchSession(sessionPath: string): Promise<{ cancelled: boolean }> {
		return this.sendCommand<{ cancelled: boolean }>({ type: "switch_session", sessionPath });
	}

	setSessionName(name: string): Promise<void> {
		return this.sendCommand<void>({ type: "set_session_name", name });
	}

	compact(customInstructions?: string): Promise<CompactionResult> {
		return this.sendCommand<CompactionResult>(
			{ type: "compact", ...(customInstructions ? { customInstructions } : {}) },
			300_000,
		);
	}

	bash(command: string, excludeFromContext = false): Promise<BashResult> {
		return this.sendCommand<BashResult>({ type: "bash", command, excludeFromContext }, 300_000);
	}

	abortBash(): Promise<void> {
		return this.sendCommand<void>({ type: "abort_bash" }, 15_000);
	}

	getSessionStats(): Promise<SessionStats> {
		return this.sendCommand<SessionStats>({ type: "get_session_stats" });
	}

	getForkMessages(): Promise<{ messages: Array<{ entryId: string; text: string }> }> {
		return this.sendCommand({ type: "get_fork_messages" });
	}

	fork(entryId: string): Promise<{ text: string; cancelled: boolean }> {
		return this.sendCommand({ type: "fork", entryId });
	}

	// ---- Internal request / event routing ----

	private requestRaw(command: RpcCommand, timeoutMsOverride?: number): Promise<RpcResponse> {
		if (!this.transport.isOpen) {
			return Promise.reject(new Error("Pi RPC transport is not connected."));
		}

		const id = `cli_${++this.nextId}`;
		const wire = { ...command, id };
		const timeoutMs = timeoutMsOverride ?? this.options.requestTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;

		return new Promise<RpcResponse>((resolve, reject) => {
			const pending: PendingRequest = {
				resolve,
				reject,
				timer: undefined,
				command: command.type,
				timeoutMs,
				timeoutPaused: command.type === "prompt" && this.compacting,
			};

			this.pending.set(id, pending);
			if (!pending.timeoutPaused) {
				pending.timer = this.scheduleTimeout(id, pending);
			}

			try {
				this.options.debugLog?.("tx", wire);
				this.transport.write(encodeJsonl(wire));
			} catch (err) {
				if (pending.timer) clearTimeout(pending.timer);
				this.pending.delete(id);
				reject(err instanceof Error ? err : new Error(String(err)));
			}
		});
	}

	private scheduleTimeout(id: string, pending: PendingRequest): ReturnType<typeof setTimeout> {
		return setTimeout(() => {
			if (this.pending.get(id) !== pending) return;
			this.pending.delete(id);
			pending.timer = undefined;
			pending.reject(new PiRpcTimeoutError(pending.command, pending.timeoutMs));
		}, pending.timeoutMs);
	}

	private pausePromptTimeouts(): void {
		for (const pending of this.pending.values()) {
			if (pending.command !== "prompt" || pending.timeoutPaused) continue;
			if (pending.timer) clearTimeout(pending.timer);
			pending.timer = undefined;
			pending.timeoutPaused = true;
		}
	}

	private resumePromptTimeouts(): void {
		for (const [id, pending] of this.pending) {
			if (pending.command !== "prompt" || !pending.timeoutPaused) continue;
			pending.timeoutPaused = false;
			pending.timer = this.scheduleTimeout(id, pending);
		}
	}

	private handleRecord(record: Record<string, unknown>): void {
		this.options.debugLog?.("rx", record);

		// 1. Command responses
		if (record.type === "response") {
			const id = typeof record.id === "string" ? record.id : undefined;
			if (id) {
				const pending = this.pending.get(id);
				if (pending) {
					if (pending.timer) clearTimeout(pending.timer);
					this.pending.delete(id);
					pending.resolve(record as unknown as RpcResponse);
				}
			} else if (record.success === false) {
				this.emit("protocol-error", new Error(String(record.error ?? "Unknown RPC parse error")), JSON.stringify(record));
			}
			return;
		}

		// 2. Extension UI requests
		if (record.type === "extension_ui_request") {
			this.emit("extension-ui", record as unknown as RpcExtensionUIRequest);
			return;
		}

		// 3. Compaction pause/resume for pending prompt timeouts
		if (record.type === "compaction_start") {
			this.compacting = true;
			this.pausePromptTimeouts();
		} else if (record.type === "compaction_end") {
			this.compacting = false;
			this.resumePromptTimeouts();
		}

		// 4. Session events
		this.emit("event", record as unknown as PiSessionEvent);
	}

	private failAllPending(error: Error): void {
		for (const pending of this.pending.values()) {
			if (pending.timer) clearTimeout(pending.timer);
			pending.reject(error);
		}
		this.pending.clear();
	}
}
