import { appendFileSync } from "node:fs";
import {
	discoverSshConfigHosts,
	loadSavedHosts,
	recordRecentWorkspace,
	removeSavedHost,
	resolveHostProfile,
	setDefaultHost,
	upsertSavedHost,
} from "../config/hosts.ts";
import { PiRpcClient } from "../protocol/client.ts";
import type {
	AgentMessage,
	MessageContentBlock,
	PiSessionEvent,
	RpcExtensionUIRequest,
	RpcSlashCommand,
} from "../protocol/types.ts";
import { LocalTransport } from "../transport/local.ts";
import { SshTransport } from "../transport/ssh.ts";
import { SshPersistTransport } from "../transport/ssh-persist.ts";
import {
	formatRelativeTime,
	listLocalPiSessions,
	listRemoteDirectories,
	listRemotePiSessions,
	type PiSessionSummary,
} from "../transport/ssh-remote-ops.ts";
import { parseSshTarget, type SshTargetSpec } from "../transport/ssh-spec.ts";
import type { RpcTransport, TransportExitInfo } from "../transport/types.ts";
import { LineEditor } from "./editor.ts";
import {
	type ActiveModal,
	filterSelectOptions,
	type RenderState,
	type SelectOptionItem,
	type SlashSuggestion,
	type TranscriptAssistantItem,
	type TranscriptToolItem,
	TuiRenderer,
} from "./renderer.ts";

export interface ConnectionConfig {
	mode: "local" | "ssh" | "ssh-persist";
	cwd: string;
	embedded?: boolean;
	sshTarget?: SshTargetSpec;
	persistSession?: string;
	piBin?: string;
	piArgs: string[];
	sshBin?: string;
	sshOptions?: string[];
	controlMaster?: boolean;
	debugLogPath?: string;
}

const BUILTIN_SLASH_CATALOG: Array<SlashSuggestion & { needsArg?: boolean }> = [
	{ command: "/resume", description: "Browse & switch historical sessions on this Pi host" },
	{ command: "/sessions", description: "Alias for /resume (list & switch sessions on Pi host)" },
	{ command: "/new", description: "Start a fresh blank session on the Pi host" },
	{ command: "/model", description: "Select active LLM model on the Pi host (Ctrl+P)" },
	{ command: "/thinking", description: "Select reasoning/thinking level (Shift+Tab to cycle)" },
	{ command: "/skills", description: "Browse & invoke skills, prompts & extension commands on Pi host" },
	{ command: "/skill", description: "Alias for /skills (browse remote skills & commands)" },
	{ command: "/ssh", description: "Switch SSH host, browse remote folders, or set default" },
	{ command: "/local", description: "Return to local Pi session" },
	{ command: "/fork", description: "Fork conversation from an earlier prompt on the Pi host" },
	{ command: "/compact", description: "Compact conversation context to save tokens" },
	{ command: "/stats", description: "Show token usage, cost, and context percentage" },
	{ command: "/settings", description: "Configure compaction, retry, queue mode & thinking display" },
	{ command: "/export", description: "Export current session on the Pi host to HTML" },
	{ command: "/name", description: "Rename current session (/name <title>)", needsArg: true },
	{ command: "/reconnect", description: "Reconnect to current host after sleep/disconnect" },
	{ command: "/thinking-toggle", description: "Show/hide assistant thinking blocks" },
	{ command: "/steer", description: "Send mid-run steering guidance (/steer <msg>)", needsArg: true },
	{ command: "/followup", description: "Queue follow-up message (/followup <msg>)", needsArg: true },
	{ command: "/clear", description: "Clear local viewport display" },
	{ command: "/detach", description: "Detach from --persist session (remote Pi stays alive)" },
	{ command: "/kill-remote", description: "Stop remote --persist Pi broker and exit" },
	{ command: "/help", description: "Show all commands and keybindings" },
	{ command: "/quit", description: "Exit remote view (detaches in --persist mode)" },
	{ command: "/exit", description: "Exit remote view (detaches in --persist mode)" },
];

const BUILTIN_SLASH_COMMANDS = BUILTIN_SLASH_CATALOG.map((c) => c.command);

export function createTransportFromConfig(config: ConnectionConfig, resumeSessionFile?: string): RpcTransport {
	const piArgs = [...config.piArgs];
	if (resumeSessionFile && !piArgs.includes("--session") && !piArgs.includes("--no-session")) {
		const filtered: string[] = [];
		for (let i = 0; i < piArgs.length; i++) {
			if (piArgs[i] === "--continue" || piArgs[i] === "-c") continue;
			filtered.push(piArgs[i]!);
		}
		filtered.push("--session", resumeSessionFile);
		piArgs.splice(0, piArgs.length, ...filtered);
	}

	if (config.mode === "local") {
		return new LocalTransport({
			cwd: config.cwd,
			piBin: config.piBin,
			piArgs,
		});
	}

	if (!config.sshTarget) {
		throw new Error("SSH target is required for remote mode.");
	}

	if (config.mode === "ssh-persist") {
		return new SshPersistTransport({
			target: config.sshTarget,
			sessionName: config.persistSession ?? "default",
			piBin: config.piBin,
			piArgs,
			sshBin: config.sshBin,
			sshOptions: config.sshOptions,
			controlMaster: config.controlMaster,
		});
	}

	return new SshTransport({
		target: config.sshTarget,
		piBin: config.piBin,
		piArgs,
		sshBin: config.sshBin,
		sshOptions: config.sshOptions,
		controlMaster: config.controlMaster,
	});
}

/**
 * Interactive local terminal TUI application driving Pi over a pluggable RPC transport.
 */
export class PiTuiApp {
	private config: ConnectionConfig;
	private client!: PiRpcClient;
	private readonly renderer = new TuiRenderer();
	private readonly editor = new LineEditor();
	private state!: RenderState;

	private serverCommands: RpcSlashCommand[] = [];
	private activeAssistant: TranscriptAssistantItem | null = null;
	private readonly activeTools = new Map<string, TranscriptToolItem>();
	private activeBashTool: TranscriptToolItem | null = null;
	private nextItemId = 0;
	private lastRemoteSessionFile: string | undefined;

	private renderScheduled = false;
	private spinnerTimer: ReturnType<typeof setInterval> | undefined;
	private toastTimer: ReturnType<typeof setTimeout> | undefined;
	private lastCtrlCAt = 0;
	private inBracketedPaste = false;
	private pasteBuffer = "";
	private inputRemainder = "";
	private running = false;
	private exitResolve: (() => void) | undefined;

	constructor(config: ConnectionConfig) {
		this.config = config;
	}

	async run(): Promise<void> {
		this.running = true;
		const initialTransport = createTransportFromConfig(this.config);
		this.state = {
			transport: initialTransport.metadata,
			connected: false,
			embedded: this.config.embedded,
			items: [],
			steeringQueue: [],
			followUpQueue: [],
			extensionStatuses: new Map(),
			extensionWidgets: new Map(),
			showThinking: true,
			spinnerFrame: 0,
			scrollOffset: 0,
			modal: null,
			slashSuggestions: [],
			slashSelectedIndex: 0,
		};

		this.renderer.enter();
		this.setupTerminalInput();
		this.startSpinnerLoop();
		this.scheduleRender();

		await this.attachTransport(initialTransport);

		await new Promise<void>((resolve) => {
			this.exitResolve = resolve;
		});
	}

	private async attachTransport(transport: RpcTransport): Promise<void> {
		this.state.transport = transport.metadata;
		this.state.connected = false;
		this.state.sessionState = undefined;
		this.state.sessionStats = undefined;
		this.activeAssistant = null;
		this.activeTools.clear();
		this.activeBashTool = null;
		this.serverCommands = [];

		this.addSystemMessage("info", `Connecting to ${transport.metadata.label}...`);
		this.scheduleRender();

		const debugLog = this.config.debugLogPath
			? (dir: "tx" | "rx" | "stderr" | "sys", payload: unknown) => {
					try {
						appendFileSync(
							this.config.debugLogPath!,
							`${JSON.stringify({ ts: new Date().toISOString(), dir, payload })}\n`,
						);
					} catch {
						// Ignore debug log write errors.
					}
				}
			: undefined;

		const client = new PiRpcClient(transport, { debugLog });
		this.client = client;

		client.on("event", (event: PiSessionEvent) => this.handleSessionEvent(event));
		client.on("extension-ui", (req: RpcExtensionUIRequest) => this.handleExtensionUI(req));
		client.on("error", () => {
			// Startup/runtime transport errors are surfaced via attachTransport catch & exit handlers.
		});
		client.on("stderr", (text: string) => {
			const trimmed = text.trim();
			if (!trimmed) return;
			// Surface broker/connection diagnostics cleanly without cluttering with empty lines.
			if (trimmed.includes("[pi-ssh-rpc]") || trimmed.includes("[pi-ssh-rpc-broker]") || trimmed.toLowerCase().includes("error")) {
				this.addSystemMessage("warn", trimmed);
				this.scheduleRender();
			}
		});
		client.on("protocol-error", (err: Error) => {
			this.addSystemMessage("warn", `RPC protocol warning: ${err.message}`);
			this.scheduleRender();
		});
		client.on("exit", (info: TransportExitInfo, err: Error) => {
			if (this.client !== client) return;
			this.state.connected = false;
			if (this.state.sessionState) {
				this.state.sessionState.isStreaming = false;
			}
			if (this.activeAssistant) {
				this.activeAssistant.streaming = false;
				this.activeAssistant = null;
			}
			if (!info.intentional) {
				this.addSystemMessage(
					"error",
					`${err.message}\nType /reconnect to reconnect, or /connect to switch host.`,
				);
			}
			this.scheduleRender();
		});

		try {
			await client.start();
			const state = await client.getState(20_000);
			this.state.connected = true;
			this.state.sessionState = state;
			if (state.sessionFile) {
				this.lastRemoteSessionFile = state.sessionFile;
			}

			// Hydrate existing conversation messages & server commands over pure RPC.
			const [messagesRes, commandsRes, statsRes] = await Promise.allSettled([
				client.getMessages(),
				client.getCommands(),
				client.getSessionStats(),
			]);

			if (messagesRes.status === "fulfilled" && Array.isArray(messagesRes.value?.messages)) {
				this.hydrateMessages(messagesRes.value.messages);
			}
			if (commandsRes.status === "fulfilled" && Array.isArray(commandsRes.value?.commands)) {
				this.serverCommands = commandsRes.value.commands;
			}
			if (statsRes.status === "fulfilled") {
				this.state.sessionStats = statsRes.value;
			}

			// Remember this remote workspace in MRU list so users never retype it.
			if (this.config.sshTarget) {
				const rawTarget = this.config.sshTarget.remotePath
					? `${this.config.sshTarget.host}:${this.config.sshTarget.remotePath}`
					: this.config.sshTarget.host;
				try {
					recordRecentWorkspace(rawTarget, {
						...(this.config.mode === "ssh-persist"
							? { persist: true, persistSession: this.config.persistSession }
							: {}),
					});
				} catch {
					// Ignore hosts.json write errors in read-only sandboxes.
				}
			}

			const reattachNote = transport.metadata.reattached ? " (reattached)" : "";
			const modelStr = state.model ? `${state.model.provider}/${state.model.id}` : "no model";
			if (this.state.items.length === 0) {
				// Keep startup view clean; show connection confirmation as a subtle toast.
				this.showToast(`Connected ${transport.metadata.label}${reattachNote} · ${modelStr}`);
			} else {
				this.addSystemMessage(
					"info",
					`Connected to ${transport.metadata.label}${reattachNote} · model=${modelStr} · session=${state.sessionId.slice(0, 8)}`,
				);
			}
			this.renderer.setWindowTitle(`pi-ssh-rpc — ${transport.metadata.label}`);
			this.scheduleRender();
		} catch (err) {
			this.state.connected = false;
			const msg = err instanceof Error ? err.message : String(err);
			const stderrTail = client.getStderr().trim();
			const hint =
				this.config.mode === "local" && msg.includes("ENOENT")
					? "\nLocal 'pi' is not installed in PATH. Type /ssh to connect to a remote server right here (no restart needed), or install local Pi."
					: "\nType /ssh (or /connect) to switch host, or /reconnect to retry.";
			this.addSystemMessage(
				"error",
				`Connection failed: ${msg}${stderrTail ? `\n${stderrTail}` : ""}${hint}`,
			);
			this.scheduleRender();
		}
	}

	private hydrateMessages(messages: AgentMessage[]): void {
		if (messages.length === 0) return;
		this.state.items = [];
		for (const msg of messages) {
			if (msg.role === "user") {
				const text = extractMessageText(msg.content);
				if (text) {
					this.state.items.push({ kind: "user", id: this.genId(), text });
				}
			} else if (msg.role === "assistant") {
				const { text, thinking } = extractAssistantBlocks(msg.content);
				if (text || thinking || msg.errorMessage) {
					this.state.items.push({
						kind: "assistant",
						id: this.genId(),
						thinking,
						text,
						streaming: false,
						...(msg.errorMessage ? { error: msg.errorMessage } : {}),
					});
				}
			} else if (msg.role === "toolResult") {
				const out = extractMessageText(msg.content);
				this.state.items.push({
					kind: "tool",
					id: this.genId(),
					toolCallId: msg.toolCallId ?? this.genId(),
					toolName: msg.toolName ?? "tool",
					argsSummary: "",
					output: out,
					status: msg.isError ? "error" : "done",
				});
			} else if (msg.role === "bashExecution") {
				this.state.items.push({
					kind: "tool",
					id: this.genId(),
					toolCallId: this.genId(),
					toolName: "bash",
					argsSummary: String(msg.command ?? ""),
					output: String(msg.output ?? ""),
					status: msg.exitCode && msg.exitCode !== 0 ? "error" : "done",
				});
			}
		}
	}

	private handleSessionEvent(event: PiSessionEvent): void {
		switch (event.type) {
			case "agent_start": {
				if (this.state.sessionState) this.state.sessionState.isStreaming = true;
				this.scheduleRender();
				return;
			}
			case "agent_settled": {
				if (this.state.sessionState) this.state.sessionState.isStreaming = false;
				if (this.activeAssistant) {
					this.activeAssistant.streaming = false;
					this.activeAssistant = null;
				}
				void this.refreshStateAndStats();
				this.scheduleRender();
				return;
			}
			case "message_start": {
				const msg = event.message as AgentMessage | undefined;
				if (!msg) return;
				if (msg.role === "assistant") {
					const item: TranscriptAssistantItem = {
						kind: "assistant",
						id: this.genId(),
						thinking: "",
						text: "",
						streaming: true,
					};
					this.activeAssistant = item;
					this.state.items.push(item);
					this.scheduleRender();
				}
				return;
			}
			case "message_update": {
				const delta = event.assistantMessageEvent as Record<string, unknown> | undefined;
				if (!delta) return;
				if (!this.activeAssistant) {
					this.activeAssistant = {
						kind: "assistant",
						id: this.genId(),
						thinking: "",
						text: "",
						streaming: true,
					};
					this.state.items.push(this.activeAssistant);
				}
				const kind = delta.type;
				if (kind === "text_delta" && typeof delta.delta === "string") {
					this.activeAssistant.text += delta.delta;
				} else if (kind === "thinking_delta" && typeof delta.delta === "string") {
					this.activeAssistant.thinking += delta.delta;
				} else if (kind === "text_end" && typeof delta.content === "string" && !this.activeAssistant.text) {
					this.activeAssistant.text = delta.content;
				} else if (kind === "thinking_end" && typeof delta.content === "string" && !this.activeAssistant.thinking) {
					this.activeAssistant.thinking = delta.content;
				}
				this.scheduleRender();
				return;
			}
			case "message_end": {
				const msg = event.message as AgentMessage | undefined;
				if (!msg) return;
				if (msg.role === "assistant") {
					const { text, thinking } = extractAssistantBlocks(msg.content);
					if (this.activeAssistant) {
						if (text) this.activeAssistant.text = text;
						if (thinking) this.activeAssistant.thinking = thinking;
						if (msg.errorMessage) this.activeAssistant.error = msg.errorMessage;
						this.activeAssistant.streaming = false;
						this.activeAssistant = null;
					} else if (text || thinking || msg.errorMessage) {
						this.state.items.push({
							kind: "assistant",
							id: this.genId(),
							thinking,
							text,
							streaming: false,
							...(msg.errorMessage ? { error: msg.errorMessage } : {}),
						});
					}
					this.scheduleRender();
				}
				return;
			}
			case "tool_execution_start": {
				const toolCallId = String(event.toolCallId ?? this.genId());
				const toolName = String(event.toolName ?? "tool");
				const argsSummary = summarizeToolArgs(toolName, event.args as Record<string, unknown> | undefined);
				const item: TranscriptToolItem = {
					kind: "tool",
					id: this.genId(),
					toolCallId,
					toolName,
					argsSummary,
					output: "",
					status: "running",
				};
				this.activeTools.set(toolCallId, item);
				this.state.items.push(item);
				this.scheduleRender();
				return;
			}
			case "tool_execution_update": {
				const toolCallId = String(event.toolCallId ?? "");
				const item = this.activeTools.get(toolCallId);
				if (item && event.partialResult) {
					const pr = event.partialResult as { content?: MessageContentBlock[] };
					if (pr.content) {
						item.output = extractMessageText(pr.content);
					}
					this.scheduleRender();
				}
				return;
			}
			case "tool_execution_end": {
				const toolCallId = String(event.toolCallId ?? "");
				const item = this.activeTools.get(toolCallId);
				if (item) {
					item.status = event.isError ? "error" : "done";
					if (typeof event.durationMs === "number") item.durationMs = Math.round(event.durationMs);
					const res = event.result as { content?: MessageContentBlock[] } | undefined;
					if (res?.content) {
						item.output = extractMessageText(res.content);
					}
					this.activeTools.delete(toolCallId);
					this.scheduleRender();
				}
				return;
			}
			case "bash_execution_update": {
				if (this.activeBashTool && typeof event.delta === "string") {
					this.activeBashTool.output += event.delta;
					this.scheduleRender();
				}
				return;
			}
			case "queue_update": {
				this.state.steeringQueue = Array.isArray(event.steering) ? (event.steering as string[]) : [];
				this.state.followUpQueue = Array.isArray(event.followUp) ? (event.followUp as string[]) : [];
				this.scheduleRender();
				return;
			}
			case "compaction_start": {
				if (this.state.sessionState) this.state.sessionState.isCompacting = true;
				this.addSystemMessage("info", `Compacting context (${String(event.reason ?? "auto")})...`);
				this.scheduleRender();
				return;
			}
			case "compaction_end": {
				if (this.state.sessionState) this.state.sessionState.isCompacting = false;
				if (event.aborted) {
					this.addSystemMessage("warn", "Context compaction aborted.");
				} else if (event.errorMessage) {
					this.addSystemMessage("error", `Compaction failed: ${String(event.errorMessage)}`);
				} else {
					const res = event.result as { tokensBefore?: number; estimatedTokensAfter?: number } | undefined;
					const detail = res?.tokensBefore ? ` (${res.tokensBefore} -> ~${res.estimatedTokensAfter ?? "?"} tokens)` : "";
					this.addSystemMessage("info", `Context compacted${detail}.`);
				}
				void this.refreshStateAndStats();
				this.scheduleRender();
				return;
			}
			case "auto_retry_start": {
				this.addSystemMessage(
					"warn",
					`Retrying (${String(event.attempt)}/${String(event.maxAttempts)}) in ${String(event.delayMs)}ms: ${String(event.errorMessage ?? "")}`,
				);
				this.scheduleRender();
				return;
			}
			case "session_info_changed": {
				if (this.state.sessionState) {
					this.state.sessionState.sessionName = typeof event.name === "string" ? event.name : undefined;
				}
				this.scheduleRender();
				return;
			}
			case "thinking_level_changed": {
				if (this.state.sessionState && typeof event.level === "string") {
					this.state.sessionState.thinkingLevel = event.level as typeof this.state.sessionState.thinkingLevel;
				}
				this.scheduleRender();
				return;
			}
			case "extension_error": {
				this.addSystemMessage("error", `Extension error (${String(event.event ?? "unknown")}): ${String(event.error ?? "")}`);
				this.scheduleRender();
				return;
			}
		}
	}

	private handleExtensionUI(req: RpcExtensionUIRequest): void {
		switch (req.method) {
			case "notify": {
				const level = req.notifyType === "error" ? "error" : req.notifyType === "warning" ? "warn" : "info";
				this.addSystemMessage(level, `[extension] ${req.message}`);
				this.showToast(req.message);
				this.scheduleRender();
				return;
			}
			case "setStatus": {
				if (req.statusText) {
					this.state.extensionStatuses.set(req.statusKey, req.statusText);
				} else {
					this.state.extensionStatuses.delete(req.statusKey);
				}
				this.scheduleRender();
				return;
			}
			case "setWidget": {
				if (req.widgetLines && req.widgetLines.length > 0) {
					this.state.extensionWidgets.set(req.widgetKey, {
						lines: req.widgetLines,
						placement: req.widgetPlacement ?? "aboveEditor",
					});
				} else {
					this.state.extensionWidgets.delete(req.widgetKey);
				}
				this.scheduleRender();
				return;
			}
			case "setTitle": {
				this.renderer.setWindowTitle(req.title);
				return;
			}
			case "set_editor_text": {
				this.editor.setValue(req.text);
				this.scheduleRender();
				return;
			}
			case "select": {
				this.openModal({
					kind: "select",
					title: req.title,
					options: req.options,
					selectedIndex: 0,
					onResolve: (value) => {
						this.client.sendExtensionUIResponse(
							value !== null
								? { type: "extension_ui_response", id: req.id, value }
								: { type: "extension_ui_response", id: req.id, cancelled: true },
						);
					},
				});
				return;
			}
			case "confirm": {
				this.openModal({
					kind: "confirm",
					title: req.title,
					message: req.message,
					selectedYes: true,
					onResolve: (confirmed) => {
						this.client.sendExtensionUIResponse(
							confirmed !== null
								? { type: "extension_ui_response", id: req.id, confirmed }
								: { type: "extension_ui_response", id: req.id, cancelled: true },
						);
					},
				});
				return;
			}
			case "input":
			case "editor": {
				this.openModal({
					kind: "input",
					title: req.title,
					placeholder: req.method === "input" ? req.placeholder : undefined,
					value: req.method === "editor" ? (req.prefill ?? "") : "",
					multiline: req.method === "editor",
					onResolve: (value) => {
						this.client.sendExtensionUIResponse(
							value !== null
								? { type: "extension_ui_response", id: req.id, value }
								: { type: "extension_ui_response", id: req.id, cancelled: true },
						);
					},
				});
				return;
			}
		}
	}

	// ---- User Submission & Slash Commands ----

	private async handleSubmit(rawText: string): Promise<void> {
		const trimmed = rawText.trim();
		if (!trimmed) return;

		this.state.scrollOffset = 0;
		this.state.completionHint = undefined;

		// Direct host bash execution (`!cmd`)
		if (trimmed.startsWith("!") && trimmed.length > 1) {
			const cmd = trimmed.slice(1).trim();
			await this.runDirectBash(cmd);
			return;
		}

		// Local built-in slash commands
		if (trimmed.startsWith("/")) {
			const [cmdName, ...rest] = trimmed.split(/\s+/);
			const argText = rest.join(" ").trim();
			const handled = await this.handleBuiltinSlashCommand(cmdName!.toLowerCase(), argText);
			if (handled) return;
		}

		if (!this.client.isConnected) {
			this.addSystemMessage("error", "Not connected to Pi. Use /reconnect or /connect.");
			this.scheduleRender();
			return;
		}

		const isStreaming = Boolean(this.state.sessionState?.isStreaming);
		this.state.items.push({ kind: "user", id: this.genId(), text: rawText });
		this.scheduleRender();

		try {
			if (isStreaming) {
				const res = await this.client.prompt(rawText, { streamingBehavior: "steer" });
				if (res.disposition === "queued") {
					this.showToast("Queued steering message.");
				}
			} else {
				if (this.state.sessionState) this.state.sessionState.isStreaming = true;
				const res = await this.client.prompt(rawText);
				if (res.disposition === "handled") {
					if (this.state.sessionState) this.state.sessionState.isStreaming = false;
				}
			}
		} catch (err) {
			if (this.state.sessionState) this.state.sessionState.isStreaming = false;
			this.addSystemMessage("error", `Prompt failed: ${err instanceof Error ? err.message : String(err)}`);
		}
		this.scheduleRender();
	}

	private async handleBuiltinSlashCommand(cmd: string, arg: string): Promise<boolean> {
		switch (cmd) {
			case "/help": {
				const serverCmdList =
					this.serverCommands.length > 0
						? `\nServer commands (${this.serverCommands.length}): ${this.serverCommands.map((c) => `/${c.name}`).join(", ")}`
						: "";
				this.addSystemMessage(
					"info",
					[
						"Built-in commands:",
						"  /ssh               Open Codex-style Local / SSH connection switcher (alias: /connect)",
						"  /ssh <alias|host>  One-step switch to a saved or ~/.ssh/config host (e.g. /ssh lab:~/proj)",
						"  /ssh add <name> <target> [--persist]  Save an SSH connection profile right inside TUI",
						"  /ssh remove <name> Remove a saved SSH profile",
						"  /local             One-step switch back to local Pi in current directory",
						"  /reconnect         Reconnect to current host (reattaches --persist or resumes session)",
						"  /model             Select active LLM model on the Pi host",
						"  /thinking          Select thinking/reasoning level on the Pi host",
						"  /thinking-toggle   Toggle visibility of assistant thinking blocks",
						"  /new               Start a fresh session on the Pi host",
						"  /compact [note]    Compact conversation context on the Pi host",
						"  /stats             Show session token & cost stats",
						"  /name <title>      Rename current session",
						"  /steer <msg>       Send steering guidance mid-run",
						"  /followup <msg>    Queue a follow-up message after current run",
						"  !<cmd>             Run a shell command directly on the Pi host",
						"  /clear             Clear local display buffer",
						"  /detach            Detach from remote persistent session (Pi stays alive)",
						"  /kill-remote       Shut down remote persistent Pi broker and exit",
						"  /exit              Exit pi-ssh-rpc (detaches in --persist mode)",
						"Keybindings: Enter=send · Alt+Enter/Ctrl+J=newline · PgUp/PgDn/Wheel=scroll · Esc/Ctrl+C=abort/exit",
					].join("\n") + serverCmdList,
				);
				this.scheduleRender();
				return true;
			}
			case "/clear": {
				this.state.items = [];
				this.state.scrollOffset = 0;
				this.scheduleRender();
				return true;
			}
			case "/thinking-toggle": {
				this.state.showThinking = !this.state.showThinking;
				this.showToast(`Thinking display: ${this.state.showThinking ? "ON" : "OFF"}`);
				this.scheduleRender();
				return true;
			}
			case "/local": {
				if (this.config.embedded) {
					await this.shutdown({ killRemote: false });
					return true;
				}
				await this.switchConnection({
					...this.config,
					mode: "local",
					cwd: process.cwd(),
					sshTarget: undefined,
					persistSession: undefined,
				});
				return true;
			}
			case "/ssh":
			case "/connect": {
				await this.handleSshSlashCommand(arg);
				return true;
			}
			case "/reconnect": {
				await this.reconnect();
				return true;
			}
			case "/exit":
			case "/quit": {
				await this.shutdown({ killRemote: false });
				return true;
			}
			case "/detach": {
				if (this.config.mode !== "ssh-persist") {
					this.addSystemMessage("warn", "/detach is only available in --persist mode. Use /exit to close.");
					this.scheduleRender();
					return true;
				}
				await this.shutdown({ killRemote: false });
				return true;
			}
			case "/kill-remote": {
				await this.shutdown({ killRemote: true });
				return true;
			}
			case "/new": {
				const res = await this.client.newSession();
				if (res.cancelled) {
					this.showToast("New session cancelled by extension.");
				} else {
					this.state.items = [];
					this.state.scrollOffset = 0;
					await this.refreshStateAndStats();
					this.addSystemMessage("info", "Started new session on Pi host.");
				}
				this.scheduleRender();
				return true;
			}
			case "/compact": {
				this.addSystemMessage("info", "Running context compaction on Pi host...");
				this.scheduleRender();
				try {
					await this.client.compact(arg || undefined);
				} catch (err) {
					this.addSystemMessage("error", `Compact failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				this.scheduleRender();
				return true;
			}
			case "/stats": {
				try {
					const stats = await this.client.getSessionStats();
					this.state.sessionStats = stats;
					const t = stats.tokens;
					const ctx = stats.contextUsage
						? `${stats.contextUsage.tokens ?? "?"}/${stats.contextUsage.contextWindow} (${stats.contextUsage.percent !== null ? `${Math.round(stats.contextUsage.percent)}%` : "?"})`
						: "n/a";
					this.addSystemMessage(
						"info",
						`Session ${stats.sessionId}\n  messages=${stats.totalMessages ?? "?"} · tokens(in=${t?.input ?? 0}, out=${t?.output ?? 0}, cacheRead=${t?.cacheRead ?? 0}) · cost=$${(stats.cost ?? 0).toFixed(4)} · context=${ctx}${stats.sessionFile ? `\n  file=${stats.sessionFile}` : ""}`,
					);
				} catch (err) {
					this.addSystemMessage("error", `Failed to fetch stats: ${err instanceof Error ? err.message : String(err)}`);
				}
				this.scheduleRender();
				return true;
			}
			case "/name": {
				if (!arg) {
					this.addSystemMessage("warn", "Usage: /name <session display name>");
					this.scheduleRender();
					return true;
				}
				try {
					await this.client.setSessionName(arg);
					await this.refreshStateAndStats();
					this.showToast(`Session renamed to '${arg}'`);
				} catch (err) {
					this.addSystemMessage("error", `Rename failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				this.scheduleRender();
				return true;
			}
			case "/steer": {
				if (!arg) {
					this.addSystemMessage("warn", "Usage: /steer <message>");
					this.scheduleRender();
					return true;
				}
				try {
					await this.client.steer(arg);
					this.showToast("Steering message queued.");
				} catch (err) {
					this.addSystemMessage("error", `Steer failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				this.scheduleRender();
				return true;
			}
			case "/followup": {
				if (!arg) {
					this.addSystemMessage("warn", "Usage: /followup <message>");
					this.scheduleRender();
					return true;
				}
				try {
					await this.client.followUp(arg);
					this.showToast("Follow-up message queued.");
				} catch (err) {
					this.addSystemMessage("error", `Follow-up failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				this.scheduleRender();
				return true;
			}
			case "/resume":
			case "/sessions": {
				await this.openSessionPicker(arg === "all");
				return true;
			}
			case "/model": {
				await this.openModelPicker();
				return true;
			}
			case "/thinking": {
				await this.openThinkingPicker();
				return true;
			}
			case "/skills":
			case "/skill": {
				await this.openSkillsPicker(arg);
				return true;
			}
			case "/fork": {
				await this.openForkPicker();
				return true;
			}
			case "/settings": {
				await this.openSettingsPicker();
				return true;
			}
			case "/export": {
				try {
					const res = await this.client.sendCommand<{ path: string }>({
						type: "export_html",
						...(arg ? { outputPath: arg } : {}),
					});
					this.addSystemMessage("info", `Exported session on Pi host to: ${res.path}`);
				} catch (err) {
					this.addSystemMessage("error", `Export failed: ${err instanceof Error ? err.message : String(err)}`);
				}
				this.scheduleRender();
				return true;
			}
			default:
				return false;
		}
	}

	private async runDirectBash(command: string): Promise<void> {
		if (!this.client.isConnected) {
			this.addSystemMessage("error", "Not connected to Pi.");
			this.scheduleRender();
			return;
		}
		const tool: TranscriptToolItem = {
			kind: "tool",
			id: this.genId(),
			toolCallId: this.genId(),
			toolName: "bash (!)",
			argsSummary: command,
			output: "",
			status: "running",
		};
		this.activeBashTool = tool;
		this.state.items.push(tool);
		this.scheduleRender();
		const started = Date.now();
		try {
			const res = await this.client.bash(command);
			tool.output = res.output;
			tool.status = res.cancelled || (res.exitCode !== null && res.exitCode !== 0) ? "error" : "done";
			tool.durationMs = Date.now() - started;
		} catch (err) {
			tool.output = err instanceof Error ? err.message : String(err);
			tool.status = "error";
		} finally {
			if (this.activeBashTool === tool) this.activeBashTool = null;
			this.scheduleRender();
		}
	}

	private async openSessionPicker(showAllDirs = false): Promise<void> {
		if (!this.client.isConnected) {
			this.addSystemMessage("error", "Not connected to Pi host.");
			this.scheduleRender();
			return;
		}
		this.showToast("Loading sessions from Pi host...");
		this.scheduleRender();

		let sessions: PiSessionSummary[] = [];
		try {
			if (this.config.mode === "local") {
				sessions = listLocalPiSessions(showAllDirs ? undefined : this.config.cwd);
			} else if (this.config.sshTarget) {
				sessions = await listRemotePiSessions(this.config.sshTarget, {
					filterCwd: showAllDirs ? undefined : this.config.sshTarget.remotePath,
					sshBin: this.config.sshBin,
					sshOptions: this.config.sshOptions,
					controlMaster: this.config.controlMaster,
				});
			}
		} catch (err) {
			this.addSystemMessage("error", `Failed to load sessions: ${err instanceof Error ? err.message : String(err)}`);
			this.scheduleRender();
			return;
		}

		const activePath = this.state.sessionState?.sessionFile;
		type Entry = { option: SelectOptionItem; run: () => void };
		const entries: Entry[] = [
			{
				option: {
					label: "+ New blank session",
					meta: "fresh thread",
					value: "__new__",
				},
				run: () => {
					void this.client
						.newSession()
						.then(async (res) => {
							if (res.cancelled) {
								this.showToast("New session cancelled by extension.");
							} else {
								this.state.items = [];
								this.state.scrollOffset = 0;
								await this.refreshStateAndStats();
								this.showToast("Started a new blank session.");
							}
							this.scheduleRender();
						})
						.catch((err) => {
							this.addSystemMessage("error", `Failed to create session: ${err instanceof Error ? err.message : String(err)}`);
							this.scheduleRender();
						});
				},
			},
		];

		for (const s of sessions) {
			const isCurrent = Boolean(activePath && s.path === activePath);
			const title = s.name?.trim() || s.firstMessage || `Session ${s.id.slice(0, 8)}`;
			const age = formatRelativeTime(s.modifiedMs);
			const dirSuffix = showAllDirs && s.cwd ? ` · ${s.cwd.split("/").slice(-2).join("/")}` : "";
			entries.push({
				option: {
					label: title,
					meta: `${age} · ${s.messageCount} msgs${dirSuffix}`,
					value: s.path,
					active: isCurrent,
					searchText: `${s.id} ${s.cwd}`,
				},
				run: () => {
					if (isCurrent) {
						this.showToast("Already on this session.");
						this.scheduleRender();
						return;
					}
					this.showToast("Switching session...");
					this.scheduleRender();
					void this.client
						.switchSession(s.path)
						.then(async (res) => {
							if (res.cancelled) {
								this.showToast("Session switch cancelled by extension.");
								this.scheduleRender();
								return;
							}
							const msgRes = await this.client.getMessages();
							this.state.items = [];
							this.hydrateMessages(msgRes.messages);
							this.state.scrollOffset = 0;
							await this.refreshStateAndStats();
							this.showToast(`Switched to session ${s.id.slice(0, 8)}`);
							this.scheduleRender();
						})
						.catch((err) => {
							this.addSystemMessage("error", `Switch session failed: ${err instanceof Error ? err.message : String(err)}`);
							this.scheduleRender();
						});
				},
			});
		}

		if (!showAllDirs && this.config.sshTarget?.remotePath) {
			entries.push({
				option: {
					label: "Show sessions from all directories on this host…",
					meta: "all dirs",
					value: "__all__",
				},
				run: () => {
					void this.openSessionPicker(true);
				},
			});
		}

		const hostLabel = this.config.sshTarget ? this.config.sshTarget.host : "local";
		this.openModal({
			kind: "select",
			title: `Resume Session · ${hostLabel}`,
			options: entries.map((e) => e.option),
			selectedIndex: 0,
			searchable: true,
			filterQuery: "",
			onResolve: (val) => {
				if (!val) return;
				const match = entries.find((e) => e.option.value === val);
				match?.run();
			},
		});
	}

	private async openModelPicker(): Promise<void> {
		if (!this.client.isConnected) {
			this.addSystemMessage("error", "Not connected to Pi host.");
			this.scheduleRender();
			return;
		}
		try {
			const { models } = await this.client.getAvailableModels();
			if (!models || models.length === 0) {
				this.showToast("No models configured on Pi host.");
				this.scheduleRender();
				return;
			}
			const currentKey = this.state.sessionState?.model
				? `${this.state.sessionState.model.provider}/${this.state.sessionState.model.id}`
				: "";
			const options: SelectOptionItem[] = models.map((m) => {
				const key = `${m.provider}/${m.id}`;
				const ctxTag = m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k` : "";
				return {
					label: m.id,
					meta: [m.provider, ctxTag].filter(Boolean).join(" · "),
					value: key,
					active: key === currentKey,
					searchText: `${m.provider} ${m.name ?? ""}`,
				};
			});
			const currentIdx = Math.max(0, options.findIndex((o) => o.active));
			const hostLabel = this.config.sshTarget ? this.config.sshTarget.host : "local";

			this.openModal({
				kind: "select",
				title: `Select Model · ${hostLabel}`,
				options,
				selectedIndex: currentIdx,
				searchable: true,
				filterQuery: "",
				onResolve: (choice) => {
					if (!choice) return;
					const chosen = models.find((m) => `${m.provider}/${m.id}` === choice);
					if (!chosen) return;
					void this.client
						.setModel(chosen.provider, chosen.id)
						.then(() => this.refreshStateAndStats())
						.then(() => {
							this.showToast(`Model: ${chosen.provider}/${chosen.id}`);
							this.scheduleRender();
						})
						.catch((err) => {
							this.addSystemMessage("error", `Failed to switch model: ${err instanceof Error ? err.message : String(err)}`);
							this.scheduleRender();
						});
				},
			});
		} catch (err) {
			this.addSystemMessage("error", `Failed to list models: ${err instanceof Error ? err.message : String(err)}`);
			this.scheduleRender();
		}
	}

	private async openSkillsPicker(initialFilter = ""): Promise<void> {
		if (!this.client.isConnected) {
			this.addSystemMessage("error", "Not connected to Pi host.");
			this.scheduleRender();
			return;
		}
		try {
			const { commands } = await this.client.getCommands();
			this.serverCommands = commands ?? [];
			if (this.serverCommands.length === 0) {
				this.addSystemMessage("info", "No skills, prompt templates, or extension commands found on this Pi host.");
				this.scheduleRender();
				return;
			}
			const options: SelectOptionItem[] = this.serverCommands.map((c) => ({
				label: `/${c.name}${c.description ? `  ${c.description}` : ""}`,
				meta: c.source,
				value: c.name,
				searchText: `${c.name} ${c.description ?? ""} ${c.source}`,
			}));
			const hostLabel = this.config.sshTarget ? this.config.sshTarget.host : "local";
			this.openModal({
				kind: "select",
				title: `Skills & Commands · ${hostLabel}`,
				options,
				selectedIndex: 0,
				searchable: true,
				filterQuery: initialFilter,
				onResolve: (choice) => {
					if (!choice) return;
					this.editor.setValue(`/${choice} `);
					this.showToast(`Selected /${choice} — press Enter to run.`);
					this.scheduleRender();
				},
			});
		} catch (err) {
			this.addSystemMessage("error", `Failed to fetch server commands: ${err instanceof Error ? err.message : String(err)}`);
			this.scheduleRender();
		}
	}

	private async openForkPicker(): Promise<void> {
		if (!this.client.isConnected) {
			this.addSystemMessage("error", "Not connected to Pi host.");
			this.scheduleRender();
			return;
		}
		try {
			const { messages } = await this.client.getForkMessages();
			if (!messages || messages.length === 0) {
				this.showToast("No previous user prompts available to fork.");
				this.scheduleRender();
				return;
			}
			const options = messages.map((m, i) => `#${i + 1} ${m.text.replace(/\s+/g, " ").slice(0, 90)}`);
			this.openModal({
				kind: "select",
				title: "Fork Session from Prompt",
				options,
				selectedIndex: options.length - 1,
				searchable: true,
				filterQuery: "",
				onResolve: (choice) => {
					if (!choice) return;
					const idx = options.indexOf(choice);
					const target = messages[idx];
					if (!target) return;
					void this.client
						.fork(target.entryId)
						.then(async (res) => {
							if (res.cancelled) {
								this.showToast("Fork cancelled by extension.");
							} else {
								const msgRes = await this.client.getMessages();
								this.hydrateMessages(msgRes.messages);
								await this.refreshStateAndStats();
								if (res.text) this.editor.setValue(res.text);
								this.showToast("Forked session; original prompt loaded into editor.");
							}
							this.scheduleRender();
						})
						.catch((err) => {
							this.addSystemMessage("error", `Fork failed: ${err instanceof Error ? err.message : String(err)}`);
							this.scheduleRender();
						});
				},
			});
		} catch (err) {
			this.addSystemMessage("error", `Failed to list fork points: ${err instanceof Error ? err.message : String(err)}`);
			this.scheduleRender();
		}
	}

	private async openSettingsPicker(): Promise<void> {
		if (!this.client.isConnected || !this.state.sessionState) {
			this.addSystemMessage("error", "Not connected to Pi host.");
			this.scheduleRender();
			return;
		}
		const st = this.state.sessionState;
		const items: Array<{ label: string; run: () => Promise<void> }> = [
			{
				label: `Auto-compaction: ${st.autoCompactionEnabled ? "ON" : "OFF"} (toggle)`,
				run: async () => {
					await this.client.sendCommand({ type: "set_auto_compaction", enabled: !st.autoCompactionEnabled });
					await this.refreshStateAndStats();
					this.showToast(`Auto-compaction: ${!st.autoCompactionEnabled ? "ON" : "OFF"}`);
				},
			},
			{
				label: `Steering mode: ${st.steeringMode} (toggle all / one-at-a-time)`,
				run: async () => {
					const next = st.steeringMode === "all" ? "one-at-a-time" : "all";
					await this.client.sendCommand({ type: "set_steering_mode", mode: next });
					await this.refreshStateAndStats();
					this.showToast(`Steering mode: ${next}`);
				},
			},
			{
				label: `Follow-up mode: ${st.followUpMode} (toggle all / one-at-a-time)`,
				run: async () => {
					const next = st.followUpMode === "all" ? "one-at-a-time" : "all";
					await this.client.sendCommand({ type: "set_follow_up_mode", mode: next });
					await this.refreshStateAndStats();
					this.showToast(`Follow-up mode: ${next}`);
				},
			},
			{
				label: `Show assistant thinking blocks: ${this.state.showThinking ? "ON" : "OFF"} (toggle)`,
				run: async () => {
					this.state.showThinking = !this.state.showThinking;
					this.showToast(`Thinking display: ${this.state.showThinking ? "ON" : "OFF"}`);
				},
			},
		];

		this.openModal({
			kind: "select",
			title: "Pi Session Settings (Server-Hosted)",
			options: items.map((i) => i.label),
			selectedIndex: 0,
			onResolve: (choice) => {
				if (!choice) return;
				const item = items.find((i) => i.label === choice);
				if (!item) return;
				void item
					.run()
					.then(() => this.scheduleRender())
					.catch((err) => {
						this.addSystemMessage("error", `Setting update failed: ${err instanceof Error ? err.message : String(err)}`);
						this.scheduleRender();
					});
			},
		});
	}

	private async openThinkingPicker(): Promise<void> {
		try {
			const { levels } = await this.client.getAvailableThinkingLevels();
			const options = levels.length > 0 ? levels : ["off", "minimal", "low", "medium", "high"];
			const currentIdx = Math.max(0, options.indexOf(this.state.sessionState?.thinkingLevel ?? "off"));
			this.openModal({
				kind: "select",
				title: "Select Thinking Level",
				options,
				selectedIndex: currentIdx,
				onResolve: (choice) => {
					if (!choice) return;
					void this.client
						.setThinkingLevel(choice as typeof options[number] & "off")
						.then(() => this.refreshStateAndStats())
						.then(() => {
							this.showToast(`Thinking level: ${choice}`);
							this.scheduleRender();
						})
						.catch((err) => {
							this.addSystemMessage("error", `Failed to set thinking level: ${err instanceof Error ? err.message : String(err)}`);
							this.scheduleRender();
						});
				},
			});
		} catch (err) {
			this.addSystemMessage("error", `Failed to list thinking levels: ${err instanceof Error ? err.message : String(err)}`);
			this.scheduleRender();
		}
	}

	private async handleSshSlashCommand(arg: string): Promise<void> {
		const trimmed = arg.trim();
		if (!trimmed) {
			await this.openConnectPicker();
			return;
		}

		const parts = trimmed.split(/\s+/);
		const first = parts[0]!.toLowerCase();

		if (first === "local") {
			if (this.config.embedded) {
				await this.shutdown({ killRemote: false });
				return;
			}
			await this.switchConnection({
				...this.config,
				mode: "local",
				cwd: process.cwd(),
				sshTarget: undefined,
				persistSession: undefined,
			});
			return;
		}

		if (first === "add") {
			const name = parts[1];
			const target = parts[2];
			if (!name || !target) {
				this.addSystemMessage("warn", "Usage: /ssh add <alias> <user@host[:/path]> [--persist [session]]");
				this.scheduleRender();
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
				this.addSystemMessage("info", `Saved SSH profile '${name}' → ${target}${persist ? " (persist)" : ""}. Type /ssh ${name} to connect.`);
			} catch (err) {
				this.addSystemMessage("error", err instanceof Error ? err.message : String(err));
			}
			this.scheduleRender();
			return;
		}

		if (first === "default") {
			const val = parts[1];
			if (!val || val === "clear" || val === "none") {
				setDefaultHost(null);
				this.addSystemMessage("info", "Cleared default SSH host. /ssh will open the host picker.");
			} else {
				try {
					const saved = setDefaultHost(val);
					this.addSystemMessage("info", `Set default SSH workspace to '${saved?.name}' (${saved?.target}).`);
				} catch (err) {
					this.addSystemMessage("error", err instanceof Error ? err.message : String(err));
				}
			}
			this.scheduleRender();
			return;
		}

		if (first === "remove" || first === "rm") {
			const name = parts[1];
			if (!name) {
				this.addSystemMessage("warn", "Usage: /ssh remove <alias>");
				this.scheduleRender();
				return;
			}
			const removed = removeSavedHost(name);
			this.addSystemMessage(removed ? "info" : "warn", removed ? `Removed SSH profile '${name}'.` : `SSH profile '${name}' not found.`);
			this.scheduleRender();
			return;
		}

		// Direct one-step jump: /ssh <saved-alias|host[:/path]> [--persist [name]]
		const rawTarget = parts[0]!;
		let explicitPersist: string | undefined;
		for (let i = 1; i < parts.length; i++) {
			if (parts[i] === "--persist") {
				const next = parts[i + 1];
				explicitPersist = next && !next.startsWith("-") ? next : "default";
				if (next && !next.startsWith("-")) i += 1;
			}
		}

		try {
			const resolved = resolveHostProfile(rawTarget);
			const target = parseSshTarget(resolved.target);
			const persistSession =
				explicitPersist ?? (resolved.profile?.persist ? (resolved.profile.persistSession ?? "default") : undefined);
			await this.switchConnection({
				...this.config,
				mode: persistSession ? "ssh-persist" : "ssh",
				sshTarget: target,
				persistSession,
				piBin: resolved.profile?.piBin ?? this.config.piBin,
				sshOptions: resolved.profile?.sshOptions ?? this.config.sshOptions,
			});
		} catch (err) {
			this.addSystemMessage("error", err instanceof Error ? err.message : String(err));
			this.scheduleRender();
		}
	}

	private async openConnectPicker(): Promise<void> {
		const saved = loadSavedHosts();
		const discovered = discoverSshConfigHosts();

		const isLocalActive = this.config.mode === "local" && this.state.connected;
		const activeHost = this.config.sshTarget?.host;
		const activePath = this.config.sshTarget?.remotePath;

		type Entry = { label: string; apply: () => void };
		const entries: Entry[] = [
			{
				label: this.config.embedded
					? `↩ LOCAL (return to native Pi)`
					: `${isLocalActive ? "●" : "○"} LOCAL (${process.cwd()})${isLocalActive ? "  [connected]" : ""}`,
				apply: () => {
					if (this.config.embedded) {
						void this.shutdown({ killRemote: false });
						return;
					}
					void this.switchConnection({
						...this.config,
						mode: "local",
						cwd: process.cwd(),
						sshTarget: undefined,
						persistSession: undefined,
					});
				},
			},
		];

		for (const p of saved) {
			let matchedActive = false;
			try {
				const parsed = parseSshTarget(p.target);
				matchedActive =
					this.config.mode !== "local" &&
					this.state.connected &&
					parsed.host === activeHost &&
					parsed.remotePath === activePath;
			} catch {
				// Ignore invalid saved entry during badge check.
			}
			entries.push({
				label: `${matchedActive ? "●" : "○"} ${p.name} → ${p.target}${p.persist ? " [persist]" : ""}${matchedActive ? "  [connected]" : ""}`,
				apply: () => {
					const target = parseSshTarget(p.target);
					void this.switchConnection({
						...this.config,
						mode: p.persist ? "ssh-persist" : "ssh",
						sshTarget: target,
						persistSession: p.persist ? (p.persistSession ?? "default") : undefined,
						piBin: p.piBin ?? this.config.piBin,
						sshOptions: p.sshOptions ?? this.config.sshOptions,
					});
				},
			});
		}

		for (const h of discovered) {
			const detail = [h.user ? `${h.user}@` : "", h.hostname ?? h.alias, h.port ? `:${h.port}` : ""].join("");
			const matchedActive = this.config.mode !== "local" && this.state.connected && h.alias === activeHost;
			entries.push({
				label: `${matchedActive ? "●" : "○"} [~/.ssh/config] ${h.alias} (${detail})${matchedActive ? "  [connected]" : ""}`,
				apply: () => {
					this.promptCustomRemotePath(h.alias);
				},
			});
		}

		entries.push({
			label: "+ Add & connect new SSH host (auto-saved)...",
			apply: () => {
				this.openModal({
					kind: "input",
					title: "Add & Connect SSH Target",
					placeholder: "e.g. devbox:~/projects/myapp or user@host:~/projects",
					value: "",
					onResolve: (raw) => {
						if (!raw?.trim()) return;
						const input = raw.trim();
						try {
							const target = parseSshTarget(input);
							const autoName = target.remotePath
								? `${target.host.replace(/^.*@/, "")}-${target.remotePath.split("/").filter(Boolean).pop() ?? "home"}`
								: target.host.replace(/^.*@/, "");
							upsertSavedHost({ name: autoName, target: input, persist: true });
							this.showToast(`Saved '${autoName}' → ${input}`);
							void this.switchConnection({
								...this.config,
								mode: "ssh-persist",
								sshTarget: target,
								persistSession: autoName,
							});
						} catch (err) {
							this.addSystemMessage("error", err instanceof Error ? err.message : String(err));
							this.scheduleRender();
						}
					},
				});
			},
		});

		this.openModal({
			kind: "select",
			title: "Connections — Local & SSH (Codex-Style)",
			options: entries.map((e) => e.label),
			selectedIndex: 0,
			onResolve: (choice) => {
				if (!choice) return;
				const idx = entries.findIndex((e) => e.label === choice);
				entries[idx]?.apply();
			},
		});
	}

	private promptCustomRemotePath(hostAlias: string, startPath = "~"): void {
		this.showToast(`Browsing ${hostAlias}:${startPath}...`);
		this.scheduleRender();
		void listRemoteDirectories(
			{ host: hostAlias },
			startPath,
			{ sshBin: this.config.sshBin, sshOptions: this.config.sshOptions, controlMaster: this.config.controlMaster },
		)
			.then((listing) => {
				type Entry = { label: string; run: () => void };
				const entries: Entry[] = [
					{
						label: `✓ Open current directory (${listing.displayCwd})`,
						run: () => {
							void this.switchConnection({
								...this.config,
								mode: "ssh",
								sshTarget: { host: hostAlias, remotePath: listing.displayCwd },
								persistSession: undefined,
							});
						},
					},
				];
				if (listing.parent) {
					entries.push({
						label: `..  (up to ${listing.parent})`,
						run: () => this.promptCustomRemotePath(hostAlias, listing.parent!),
					});
				}
				for (const d of listing.dirs) {
					const nextPath = listing.displayCwd === "~" ? `~/${d}` : `${listing.displayCwd.replace(/\/+$/, "")}/${d}`;
					entries.push({
						label: `📁 ${d}/`,
						run: () => this.promptCustomRemotePath(hostAlias, nextPath),
					});
				}
				entries.push({
					label: "✎ Type path manually...",
					run: () => {
						this.openModal({
							kind: "input",
							title: `Remote path on '${hostAlias}' (Enter for $HOME)`,
							placeholder: "~/projects/...",
							value: listing.displayCwd === "~" ? "" : listing.displayCwd,
							onResolve: (pathVal) => {
								if (pathVal === null) return;
								const remotePath = pathVal.trim() || undefined;
								void this.switchConnection({
									...this.config,
									mode: "ssh",
									sshTarget: { host: hostAlias, ...(remotePath ? { remotePath } : {}) },
									persistSession: undefined,
								});
							},
						});
					},
				});

				this.openModal({
					kind: "select",
					title: `Browse ${hostAlias}:${listing.displayCwd}`,
					options: entries.map((e) => e.label),
					selectedIndex: 0,
					searchable: true,
					filterQuery: "",
					onResolve: (choice) => {
						if (!choice) return;
						const match = entries.find((e) => e.label === choice);
						match?.run();
					},
				});
			})
			.catch(() => {
				// Fallback to manual input if folder listing fails
				this.openModal({
					kind: "input",
					title: `Remote path on '${hostAlias}' (Enter for $HOME)`,
					placeholder: "~/projects/...",
					value: "",
					onResolve: (pathVal) => {
						if (pathVal === null) return;
						const remotePath = pathVal.trim() || undefined;
						void this.switchConnection({
							...this.config,
							mode: "ssh",
							sshTarget: { host: hostAlias, ...(remotePath ? { remotePath } : {}) },
							persistSession: undefined,
						});
					},
				});
			});
	}

	private async switchConnection(nextConfig: ConnectionConfig): Promise<void> {
		this.addSystemMessage("info", "Switching Pi host connection...");
		this.scheduleRender();
		await this.client.stop({ killRemote: false });
		this.config = nextConfig;
		this.lastRemoteSessionFile = undefined;
		this.state.items = [];
		this.state.scrollOffset = 0;
		const transport = createTransportFromConfig(nextConfig);
		await this.attachTransport(transport);
	}

	private async reconnect(): Promise<void> {
		this.addSystemMessage("info", "Reconnecting to Pi host...");
		this.scheduleRender();
		await this.client.stop({ killRemote: false });
		const resumeFile = this.config.mode === "ssh-persist" ? undefined : this.lastRemoteSessionFile;
		const transport = createTransportFromConfig(this.config, resumeFile);
		await this.attachTransport(transport);
	}

	private async refreshStateAndStats(): Promise<void> {
		if (!this.client.isConnected) return;
		const [stateRes, statsRes] = await Promise.allSettled([
			this.client.getState(),
			this.client.getSessionStats(),
		]);
		if (stateRes.status === "fulfilled") {
			this.state.sessionState = stateRes.value;
			if (stateRes.value.sessionFile) {
				this.lastRemoteSessionFile = stateRes.value.sessionFile;
			}
		}
		if (statsRes.status === "fulfilled") {
			this.state.sessionStats = statsRes.value;
		}
	}

	private async handleAbortOrExit(isCtrlC: boolean): Promise<void> {
		const isStreaming = Boolean(this.state.sessionState?.isStreaming);

		// Per Pi RPC spec: send `clear_queue` before `abort`, then restore queued text in editor.
		if (isStreaming && this.client.isConnected) {
			try {
				const cleared = await this.client.clearQueue();
				const restored = [...cleared.steering, ...cleared.followUp].join("\n");
				if (restored && !this.editor.value) {
					this.editor.setValue(restored);
				}
				await this.client.abort();
				this.showToast("Aborted active run.");
			} catch (err) {
				this.addSystemMessage("error", `Abort failed: ${err instanceof Error ? err.message : String(err)}`);
			}
			this.scheduleRender();
			return;
		}

		if (this.activeBashTool && this.client.isConnected) {
			void this.client.abortBash();
			this.showToast("Aborted running bash command.");
			this.scheduleRender();
			return;
		}

		if (!isCtrlC) return;

		if (this.editor.value.length > 0) {
			this.editor.clear();
			this.showToast("Cleared input. Press Ctrl+C again to exit.");
			this.lastCtrlCAt = Date.now();
			this.scheduleRender();
			return;
		}

		const now = Date.now();
		if (now - this.lastCtrlCAt < 1500 || this.state.items.length === 0) {
			await this.shutdown({ killRemote: false });
		} else {
			this.lastCtrlCAt = now;
			const action = this.config.mode === "ssh-persist" ? "detach (remote Pi stays running)" : "exit";
			this.showToast(`Press Ctrl+C again to ${action}.`);
			this.scheduleRender();
		}
	}

	private async shutdown(options: { killRemote: boolean }): Promise<void> {
		if (!this.running) return;
		this.running = false;
		if (this.spinnerTimer) clearInterval(this.spinnerTimer);
		if (this.toastTimer) clearTimeout(this.toastTimer);
		this.teardownTerminalInput();
		this.renderer.leave();

		try {
			await this.client.stop({ killRemote: options.killRemote });
		} catch {
			// Ignore shutdown errors.
		}

		if (this.config.mode === "ssh-persist" && !options.killRemote) {
			process.stderr.write(
				`Detached from persistent remote Pi session '${this.config.persistSession ?? "default"}' on ${this.config.sshTarget?.host ?? ""}.\n` +
					`Reattach anytime with: pi-ssh-rpc --ssh ${this.config.sshTarget?.host ?? ""}${this.config.sshTarget?.remotePath ? `:${this.config.sshTarget.remotePath}` : ""} --persist ${this.config.persistSession ?? "default"}\n`,
			);
		}
		this.exitResolve?.();
	}

	// ---- Terminal Raw Input Handling ----

	private onStdinData = (chunk: Buffer): void => {
		const raw = this.inputRemainder + chunk.toString("utf8");
		this.inputRemainder = "";
		this.processInputStream(raw);
	};

	private onResize = (): void => {
		this.scheduleRender();
	};

	private onSignalExit = (): void => {
		void this.shutdown({ killRemote: false });
	};

	private setupTerminalInput(): void {
		if (process.stdin.isTTY) {
			process.stdin.setRawMode(true);
		}
		process.stdin.resume();
		process.stdin.on("data", this.onStdinData);
		process.stdout.on("resize", this.onResize);
		process.on("SIGTERM", this.onSignalExit);
		process.on("SIGHUP", this.onSignalExit);
	}

	private teardownTerminalInput(): void {
		process.stdin.off("data", this.onStdinData);
		process.stdout.off("resize", this.onResize);
		process.off("SIGTERM", this.onSignalExit);
		process.off("SIGHUP", this.onSignalExit);
		if (process.stdin.isTTY) {
			try {
				process.stdin.setRawMode(false);
			} catch {
				// Ignore.
			}
		}
		process.stdin.pause();
	}

	private processInputStream(data: string): void {
		let i = 0;
		while (i < data.length) {
			// Handle bracketed paste markers
			if (this.inBracketedPaste) {
				const endIdx = data.indexOf("\x1b[201~", i);
				if (endIdx === -1) {
					this.pasteBuffer += data.slice(i);
					return;
				}
				this.pasteBuffer += data.slice(i, endIdx);
				this.inBracketedPaste = false;
				const pasted = this.pasteBuffer;
				this.pasteBuffer = "";
				this.handleTextInsert(pasted);
				i = endIdx + 6;
				continue;
			}

			if (data.startsWith("\x1b[200~", i)) {
				this.inBracketedPaste = true;
				this.pasteBuffer = "";
				i += 6;
				continue;
			}

			// Escape sequences
			if (data[i] === "\x1b") {
				// Incomplete escape sequence at chunk boundary? Wait only if strictly truncated CSI
				if (i === data.length - 1) {
					this.handleKey({ kind: "escape" });
					i += 1;
					continue;
				}

				// SGR Mouse events: \x1b[<btn;x;yM or m
				const mouseMatch = data.slice(i).match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
				if (mouseMatch) {
					const btn = Number.parseInt(mouseMatch[1]!, 10);
					if (btn === 64) this.scrollBy(3);
					else if (btn === 65) this.scrollBy(-3);
					i += mouseMatch[0].length;
					continue;
				}

				// CSI sequences
				const csiMatch = data.slice(i).match(/^\x1b\[([0-9;]*?)([A-Za-z~])/);
				if (csiMatch) {
					const params = csiMatch[1] ?? "";
					const final = csiMatch[2]!;
					this.handleCsiKey(params, final);
					i += csiMatch[0].length;
					continue;
				}

				// SS3 Home/End/Arrows (\x1bOH, \x1bOF)
				if (data[i + 1] === "O" && i + 2 < data.length) {
					const code = data[i + 2];
					if (code === "H") this.handleKey({ kind: "home" });
					else if (code === "F") this.handleKey({ kind: "end" });
					else if (code === "A") this.handleKey({ kind: "up" });
					else if (code === "B") this.handleKey({ kind: "down" });
					else if (code === "C") this.handleKey({ kind: "right" });
					else if (code === "D") this.handleKey({ kind: "left" });
					i += 3;
					continue;
				}

				// Alt+Enter (\x1b\r or \x1b\n)
				if (data[i + 1] === "\r" || data[i + 1] === "\n") {
					this.handleKey({ kind: "newline" });
					i += 2;
					continue;
				}

				// Alt+B / Alt+F (word nav)
				if (data[i + 1] === "b" || data[i + 1] === "B") {
					this.handleKey({ kind: "word-left" });
					i += 2;
					continue;
				}
				if (data[i + 1] === "f" || data[i + 1] === "F") {
					this.handleKey({ kind: "word-right" });
					i += 2;
					continue;
				}

				// Plain Esc
				this.handleKey({ kind: "escape" });
				i += 1;
				continue;
			}

			const ch = data[i]!;
			const code = ch.charCodeAt(0);

			if (code === 0x03) {
				// Ctrl+C
				this.handleKey({ kind: "ctrl-c" });
				i += 1;
			} else if (code === 0x04) {
				// Ctrl+D
				this.handleKey({ kind: "ctrl-d" });
				i += 1;
			} else if (code === 0x0d) {
				// Enter
				this.handleKey({ kind: "enter" });
				i += 1;
			} else if (code === 0x0a) {
				// Ctrl+J -> newline
				this.handleKey({ kind: "newline" });
				i += 1;
			} else if (code === 0x7f || code === 0x08) {
				this.handleKey({ kind: "backspace" });
				i += 1;
			} else if (code === 0x09) {
				this.handleKey({ kind: "tab" });
				i += 1;
			} else if (code === 0x01) {
				this.handleKey({ kind: "home" });
				i += 1;
			} else if (code === 0x05) {
				this.handleKey({ kind: "end" });
				i += 1;
			} else if (code === 0x02) {
				this.handleKey({ kind: "left" });
				i += 1;
			} else if (code === 0x06) {
				this.handleKey({ kind: "right" });
				i += 1;
			} else if (code === 0x0b) {
				this.handleKey({ kind: "kill-end" });
				i += 1;
			} else if (code === 0x15) {
				this.handleKey({ kind: "kill-start" });
				i += 1;
			} else if (code === 0x17) {
				this.handleKey({ kind: "delete-word" });
				i += 1;
			} else if (code === 0x0c) {
				// Ctrl+L redraw
				this.scheduleRender();
				i += 1;
			} else if (code === 0x10) {
				// Ctrl+P: open model picker (matches Pi / PiTTy)
				this.handleKey({ kind: "ctrl-p" });
				i += 1;
			} else if (code >= 0x20) {
				// Collect contiguous printable characters (including surrogate pairs / CJK)
				const cp = data.codePointAt(i)!;
				const charLen = cp > 0xffff ? 2 : 1;
				this.handleTextInsert(data.slice(i, i + charLen));
				i += charLen;
			} else {
				i += 1;
			}
		}
	}

	private handleCsiKey(params: string, final: string): void {
		// Shift+Tab (\x1b[Z): cycle thinking level (matches official Pi)
		if (final === "Z") {
			this.handleKey({ kind: "shift-tab" });
			return;
		}
		// Kitty/xterm Shift+Enter (\x1b[13;2u) or Alt+Enter (\x1b[13;3u)
		if (final === "u" && (params === "13;2" || params === "13;3")) {
			this.handleKey({ kind: "newline" });
			return;
		}
		if (final === "A") {
			if (params === "1;2") this.scrollBy(3);
			else this.handleKey({ kind: "up" });
		} else if (final === "B") {
			if (params === "1;2") this.scrollBy(-3);
			else this.handleKey({ kind: "down" });
		} else if (final === "C") {
			if (params === "1;3" || params === "1;5") this.handleKey({ kind: "word-right" });
			else this.handleKey({ kind: "right" });
		} else if (final === "D") {
			if (params === "1;3" || params === "1;5") this.handleKey({ kind: "word-left" });
			else this.handleKey({ kind: "left" });
		} else if (final === "H") {
			if (params === "1;5") this.scrollToTop();
			else this.handleKey({ kind: "home" });
		} else if (final === "F") {
			if (params === "1;5") this.scrollToBottom();
			else this.handleKey({ kind: "end" });
		} else if (final === "~") {
			if (params === "3") this.handleKey({ kind: "delete" });
			else if (params === "5") this.scrollBy(Math.max(5, Math.floor(this.renderer.rows / 2)));
			else if (params === "6") this.scrollBy(-Math.max(5, Math.floor(this.renderer.rows / 2)));
			else if (params === "1" || params === "7") this.handleKey({ kind: "home" });
			else if (params === "4" || params === "8") this.handleKey({ kind: "end" });
		}
	}

	private handleTextInsert(text: string): void {
		if (this.state.modal) {
			const modal = this.state.modal;
			if (modal.kind === "input") {
				modal.value += text;
				this.scheduleRender();
			} else if (modal.kind === "select" && modal.searchable) {
				modal.filterQuery = (modal.filterQuery ?? "") + text;
				modal.selectedIndex = 0;
				this.scheduleRender();
			} else if (modal.kind === "confirm") {
				const lower = text.toLowerCase();
				if (lower === "y") {
					this.closeModal();
					modal.onResolve(true);
				} else if (lower === "n") {
					this.closeModal();
					modal.onResolve(false);
				}
			}
			return;
		}
		this.state.completionHint = undefined;
		this.editor.insert(text);
		this.updateSlashSuggestions();
		this.scheduleRender();
	}

	private handleKey(
		key:
			| { kind: "enter" | "newline" | "backspace" | "delete" | "delete-word" | "kill-end" | "kill-start" }
			| { kind: "left" | "right" | "up" | "down" | "word-left" | "word-right" | "home" | "end" | "tab" | "shift-tab" }
			| { kind: "escape" | "ctrl-c" | "ctrl-d" | "ctrl-p" },
	): void {
		// 1. Active modal intercepts keys
		if (this.state.modal) {
			this.handleModalKey(this.state.modal, key.kind);
			return;
		}

		// 2. Global shortcuts (match official Pi)
		if (key.kind === "ctrl-p") {
			if (this.client.isConnected) void this.openModelPicker();
			return;
		}
		if (key.kind === "shift-tab") {
			if (this.client.isConnected) {
				void this.client
					.cycleThinkingLevel()
					.then((res) => {
						if (res?.level && this.state.sessionState) {
							this.state.sessionState.thinkingLevel = res.level;
							this.showToast(`Thinking level: ${res.level}`);
						} else {
							this.showToast("Current model does not support thinking levels.");
						}
						this.scheduleRender();
					})
					.catch((err) => {
						this.showToast(`Thinking switch failed: ${err instanceof Error ? err.message : String(err)}`);
						this.scheduleRender();
					});
			}
			return;
		}

		// 3. Slash-command dropdown menu navigation when active
		if (this.state.slashSuggestions.length > 0) {
			if (key.kind === "up") {
				this.state.slashSelectedIndex =
					(this.state.slashSelectedIndex - 1 + this.state.slashSuggestions.length) % this.state.slashSuggestions.length;
				this.scheduleRender();
				return;
			}
			if (key.kind === "down") {
				this.state.slashSelectedIndex = (this.state.slashSelectedIndex + 1) % this.state.slashSuggestions.length;
				this.scheduleRender();
				return;
			}
			if (key.kind === "escape") {
				this.state.slashSuggestions = [];
				this.state.slashSelectedIndex = 0;
				this.scheduleRender();
				return;
			}
			if (key.kind === "tab") {
				const picked = this.state.slashSuggestions[this.state.slashSelectedIndex];
				if (picked) {
					this.editor.setValue(`${picked.command} `);
					this.updateSlashSuggestions();
					this.scheduleRender();
					return;
				}
			}
			if (key.kind === "enter") {
				const picked = this.state.slashSuggestions[this.state.slashSelectedIndex];
				if (picked) {
					const catalogEntry = BUILTIN_SLASH_CATALOG.find((c) => c.command === picked.command);
					if (catalogEntry?.needsArg) {
						this.editor.setValue(`${picked.command} `);
						this.updateSlashSuggestions();
						this.scheduleRender();
						return;
					}
					this.editor.clear();
					this.state.slashSuggestions = [];
					this.state.slashSelectedIndex = 0;
					this.scheduleRender();
					void this.handleSubmit(picked.command);
					return;
				}
			}
		}

		// 4. Normal local editor & viewport keys
		switch (key.kind) {
			case "ctrl-c":
				void this.handleAbortOrExit(true);
				return;
			case "escape":
				if (this.state.scrollOffset > 0) {
					this.scrollToBottom();
				} else {
					void this.handleAbortOrExit(false);
				}
				return;
			case "ctrl-d":
				if (this.editor.value.length === 0) {
					void this.shutdown({ killRemote: false });
				} else {
					this.editor.deleteForward();
					this.updateSlashSuggestions();
					this.scheduleRender();
				}
				return;
			case "enter": {
				const submitted = this.editor.submit();
				this.state.slashSuggestions = [];
				this.state.slashSelectedIndex = 0;
				this.scheduleRender();
				void this.handleSubmit(submitted);
				return;
			}
			case "newline":
				this.editor.insertNewline();
				break;
			case "backspace":
				this.editor.backspace();
				break;
			case "delete":
				this.editor.deleteForward();
				break;
			case "delete-word":
				this.editor.deleteWordBackward();
				break;
			case "kill-end":
				this.editor.killToLineEnd();
				break;
			case "kill-start":
				this.editor.killToLineStart();
				break;
			case "left":
				this.editor.moveLeft();
				break;
			case "right":
				this.editor.moveRight();
				break;
			case "word-left":
				this.editor.moveWordLeft();
				break;
			case "word-right":
				this.editor.moveWordRight();
				break;
			case "home":
				this.editor.moveLineStart();
				break;
			case "end":
				if (this.state.scrollOffset > 0 && this.editor.value.length === 0) {
					this.scrollToBottom();
				} else {
					this.editor.moveLineEnd();
				}
				break;
			case "up":
				this.editor.moveUpOrHistory();
				break;
			case "down":
				this.editor.moveDownOrHistory();
				break;
			case "tab": {
				const allCmds = [
					...BUILTIN_SLASH_COMMANDS,
					...this.serverCommands.map((c) => `/${c.name}`),
				];
				const unique = [...new Set(allCmds)];
				const matches = this.editor.completeSlashCommand(unique);
				if (matches.length > 1) {
					this.state.completionHint = `Matches: ${matches.join("  ")}`;
				} else {
					this.state.completionHint = undefined;
				}
				break;
			}
		}
		this.updateSlashSuggestions();
		this.scheduleRender();
	}

	private updateSlashSuggestions(): void {
		const val = this.editor.value;
		if (!val.startsWith("/") || val.includes(" ") || val.includes("\n")) {
			this.state.slashSuggestions = [];
			this.state.slashSelectedIndex = 0;
			return;
		}
		const prefix = val.toLowerCase();
		const all: SlashSuggestion[] = [
			...BUILTIN_SLASH_CATALOG.map((c) => ({
				command: c.command,
				description:
					c.command === "/local" && this.config.embedded ? "Return to native local Pi session" : c.description,
			})),
			...this.serverCommands.map((c) => ({
				command: `/${c.name}`,
				description: c.description ? `[${c.source}] ${c.description}` : `[${c.source}] remote command`,
			})),
		];
		const seen = new Set<string>();
		const filtered: SlashSuggestion[] = [];
		for (const item of all) {
			if (seen.has(item.command)) continue;
			if (item.command.toLowerCase().startsWith(prefix)) {
				seen.add(item.command);
				filtered.push(item);
			}
		}
		this.state.slashSuggestions = filtered;
		if (this.state.slashSelectedIndex >= filtered.length) {
			this.state.slashSelectedIndex = 0;
		}
	}

	private handleModalKey(modal: ActiveModal, kind: string): void {
		if (kind === "escape" || kind === "ctrl-c") {
			this.closeModal();
			modal.onResolve(null);
			return;
		}
		if (modal.kind === "select") {
			const filtered = filterSelectOptions(modal.options, modal.filterQuery ?? "");
			const count = Math.max(1, filtered.length);

			if (kind === "up") {
				modal.selectedIndex = (modal.selectedIndex - 1 + count) % count;
			} else if (kind === "down") {
				modal.selectedIndex = (modal.selectedIndex + 1) % count;
			} else if (kind === "backspace" && modal.searchable) {
				modal.filterQuery = (modal.filterQuery ?? "").slice(0, -1);
				modal.selectedIndex = 0;
			} else if (kind === "enter") {
				const safeIdx = Math.max(0, Math.min(modal.selectedIndex, filtered.length - 1));
				const chosen = filtered[safeIdx]?.value ?? null;
				this.closeModal();
				modal.onResolve(chosen);
				return;
			}
			this.scheduleRender();
		} else if (modal.kind === "confirm") {
			if (kind === "left" || kind === "right" || kind === "tab") {
				modal.selectedYes = !modal.selectedYes;
				this.scheduleRender();
			} else if (kind === "enter") {
				const result = modal.selectedYes;
				this.closeModal();
				modal.onResolve(result);
			}
		} else if (modal.kind === "input") {
			if (kind === "backspace") {
				modal.value = modal.value.slice(0, -1);
				this.scheduleRender();
			} else if (kind === "enter") {
				const val = modal.value;
				this.closeModal();
				modal.onResolve(val);
			}
		}
	}

	private openModal(modal: ActiveModal): void {
		this.state.statusToast = undefined;
		this.state.modal = modal;
		this.scheduleRender();
	}

	private closeModal(): void {
		this.state.modal = null;
		this.scheduleRender();
	}

	private scrollBy(deltaLines: number): void {
		const max = this.renderer.maxScrollOffset;
		this.state.scrollOffset = Math.max(0, Math.min(max, this.state.scrollOffset + deltaLines));
		this.scheduleRender();
	}

	private scrollToTop(): void {
		this.state.scrollOffset = this.renderer.maxScrollOffset;
		this.scheduleRender();
	}

	private scrollToBottom(): void {
		this.state.scrollOffset = 0;
		this.scheduleRender();
	}

	private addSystemMessage(level: "info" | "warn" | "error", text: string): void {
		this.state.items.push({ kind: "system", id: this.genId(), level, text });
	}

	private showToast(message: string): void {
		this.state.statusToast = message;
		if (this.toastTimer) clearTimeout(this.toastTimer);
		this.toastTimer = setTimeout(() => {
			this.state.statusToast = undefined;
			this.scheduleRender();
		}, 3500);
	}

	private startSpinnerLoop(): void {
		this.spinnerTimer = setInterval(() => {
			if (this.state.sessionState?.isStreaming || this.activeTools.size > 0 || this.activeBashTool) {
				this.state.spinnerFrame = (this.state.spinnerFrame + 1) % 10;
				this.scheduleRender();
			}
		}, 100);
		this.spinnerTimer.unref();
	}

	private scheduleRender(): void {
		if (!this.running || this.renderScheduled) return;
		this.renderScheduled = true;
		setImmediate(() => {
			this.renderScheduled = false;
			if (!this.running) return;
			this.renderer.render(this.state, this.editor);
		});
	}

	private genId(): string {
		return `item_${++this.nextItemId}`;
	}
}

function extractMessageText(content: string | MessageContentBlock[] | undefined): string {
	if (!content) return "";
	if (typeof content === "string") return content;
	return content
		.map((block) => {
			if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
				return block.text;
			}
			return "";
		})
		.filter(Boolean)
		.join("\n");
}

function extractAssistantBlocks(content: string | MessageContentBlock[] | undefined): { text: string; thinking: string } {
	if (!content) return { text: "", thinking: "" };
	if (typeof content === "string") return { text: content, thinking: "" };
	const texts: string[] = [];
	const thinkings: string[] = [];
	for (const block of content) {
		if (!block || typeof block !== "object") continue;
		if (block.type === "text" && typeof block.text === "string") texts.push(block.text);
		if (block.type === "thinking" && typeof block.thinking === "string") thinkings.push(block.thinking);
	}
	return { text: texts.join("\n"), thinking: thinkings.join("\n") };
}

function summarizeToolArgs(toolName: string, args?: Record<string, unknown>): string {
	if (!args) return "";
	if (toolName === "bash" && typeof args.command === "string") return args.command;
	if ((toolName === "read" || toolName === "write" || toolName === "edit") && typeof args.path === "string") {
		return args.path;
	}
	const keys = Object.keys(args);
	if (keys.length === 0) return "";
	const first = args[keys[0]!];
	const val = typeof first === "string" ? first : JSON.stringify(first);
	return `${keys[0]}=${val}`;
}
