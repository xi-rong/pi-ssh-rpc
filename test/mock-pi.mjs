#!/usr/bin/env node
/**
 * Realistic mock `pi --mode rpc` server for automated tests & local offline demo.
 * Strictly follows Pi's JSONL protocol (stdin commands -> stdout responses & session events).
 */

const state = {
	model: {
		id: "claude-sonnet-4-20250514",
		name: "Claude Sonnet 4",
		provider: "anthropic",
		reasoning: true,
		contextWindow: 200000,
	},
	thinkingLevel: "medium",
	isStreaming: false,
	isCompacting: false,
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	sessionFile: "/tmp/mock-pi-session.jsonl",
	sessionId: "mock-sess-001",
	sessionName: undefined,
	autoCompactionEnabled: true,
	messageCount: 0,
	pendingMessageCount: 0,
};

const availableModels = [
	state.model,
	{
		id: "gpt-5.4",
		name: "GPT-5.4",
		provider: "openai",
		reasoning: true,
		contextWindow: 256000,
	},
];

const messages = [];
let steeringQueue = [];
let followUpQueue = [];
let activeRunAborted = false;
let activeRunTimers = [];
let pendingUiResolver = null;

function send(obj) {
	process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function respondOk(id, command, data) {
	send({ ...(id ? { id } : {}), type: "response", command, success: true, ...(data !== undefined ? { data } : {}) });
}

function respondErr(id, command, error) {
	send({ ...(id ? { id } : {}), type: "response", command, success: false, error });
}

function clearTimers() {
	for (const t of activeRunTimers) clearTimeout(t);
	activeRunTimers = [];
}

function runPrompt(text) {
	state.isStreaming = true;
	activeRunAborted = false;
	const userMsg = { role: "user", content: text, timestamp: Date.now() };
	messages.push(userMsg);
	state.messageCount = messages.length;

	send({ type: "agent_start" });
	send({ type: "turn_start" });
	send({ type: "message_start", message: userMsg });
	send({ type: "message_end", message: userMsg });

	// Trigger extension UI confirm flow when prompt contains "[confirm]"
	if (text.includes("[confirm]")) {
		const uiId = `ui_${Date.now()}`;
		send({
			type: "extension_ui_request",
			id: uiId,
			method: "confirm",
			title: "Allow remote action?",
			message: "Proceed with test action?",
		});
		pendingUiResolver = (resp) => {
			const reply = resp.confirmed ? "Confirmed by user." : "Cancelled by user.";
			finishAssistantTurn(reply, false);
		};
		return;
	}

	// Slow multi-step run (used to test abort & persist mid-stream detach/reattach)
	if (text.includes("[slow]")) {
		const assistantStart = { role: "assistant", content: [], stopReason: "pending" };
		send({ type: "message_start", message: assistantStart });
		const chunks = ["Working ", "on ", "slow ", "task ", "done!"];
		chunks.forEach((delta, idx) => {
			const timer = setTimeout(() => {
				if (activeRunAborted) return;
				send({
					type: "message_update",
					usage: { input: 10, output: idx + 1, totalTokens: 10 + idx + 1 },
					assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta },
				});
				if (idx === chunks.length - 1) {
					const full = chunks.join("");
					const finalMsg = { role: "assistant", content: [{ type: "text", text: full }], stopReason: "stop" };
					messages.push(finalMsg);
					state.messageCount = messages.length;
					send({ type: "message_end", message: finalMsg });
					send({ type: "turn_end", message: finalMsg, toolResults: [] });
					send({ type: "agent_end", messages: [finalMsg], willRetry: false });
					state.isStreaming = false;
					send({ type: "agent_settled", aborted: false });
				}
			}, (idx + 1) * 90);
			activeRunTimers.push(timer);
		});
		return;
	}

	// Tool execution demo
	if (text.includes("[tool]")) {
		const callId = "call_mock_1";
		send({ type: "tool_execution_start", toolCallId: callId, toolName: "read", args: { path: "README.md" } });
		send({
			type: "tool_execution_update",
			toolCallId: callId,
			toolName: "read",
			args: { path: "README.md" },
			partialResult: { content: [{ type: "text", text: "partial..." }] },
		});
		send({
			type: "tool_execution_end",
			toolCallId: callId,
			toolName: "read",
			result: { content: [{ type: "text", text: "file contents ok" }] },
			isError: false,
			durationMs: 12,
		});
	}

	finishAssistantTurn(`Echo from Pi (${process.cwd()}): ${text}`, true);
}

function finishAssistantTurn(replyText, includeThinking) {
	const assistantStart = { role: "assistant", content: [], stopReason: "pending" };
	send({ type: "message_start", message: assistantStart });
	if (includeThinking) {
		send({
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Analyzing request..." },
		});
	}
	send({
		type: "message_update",
		usage: { input: 42, output: 12, totalTokens: 54 },
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: replyText },
	});
	const finalMsg = {
		role: "assistant",
		content: [
			...(includeThinking ? [{ type: "thinking", thinking: "Analyzing request..." }] : []),
			{ type: "text", text: replyText },
		],
		stopReason: "stop",
	};
	messages.push(finalMsg);
	state.messageCount = messages.length;
	send({ type: "message_end", message: finalMsg });
	send({ type: "turn_end", message: finalMsg, toolResults: [] });
	send({ type: "agent_end", messages: [finalMsg], willRetry: false });
	state.isStreaming = false;
	send({ type: "agent_settled", aborted: false });
}

function handleRecord(rec) {
	if (rec.type === "extension_ui_response") {
		if (pendingUiResolver) {
			const fn = pendingUiResolver;
			pendingUiResolver = null;
			fn(rec);
		}
		return;
	}

	const id = rec.id;
	switch (rec.type) {
		case "get_state":
			respondOk(id, "get_state", state);
			return;
		case "get_messages":
			respondOk(id, "get_messages", { messages });
			return;
		case "get_commands":
			respondOk(id, "get_commands", {
				commands: [{ name: "review", description: "Review repository changes", source: "skill" }],
			});
			return;
		case "get_available_models":
			respondOk(id, "get_available_models", { models: availableModels });
			return;
		case "set_model": {
			const found = availableModels.find((m) => m.provider === rec.provider && m.id === rec.modelId);
			if (!found) {
				respondErr(id, "set_model", `Model not found: ${rec.provider}/${rec.modelId}`);
				return;
			}
			state.model = found;
			respondOk(id, "set_model", found);
			return;
		}
		case "get_available_thinking_levels":
			respondOk(id, "get_available_thinking_levels", { levels: ["off", "low", "medium", "high"] });
			return;
		case "set_thinking_level":
			state.thinkingLevel = rec.level;
			send({ type: "thinking_level_changed", level: rec.level });
			respondOk(id, "set_thinking_level");
			return;
		case "get_session_stats":
			respondOk(id, "get_session_stats", {
				sessionFile: state.sessionFile,
				sessionId: state.sessionId,
				totalMessages: messages.length,
				tokens: { input: 100, output: 50, cacheRead: 20, total: 170 },
				cost: 0.0012,
				contextUsage: { tokens: 170, contextWindow: 200000, percent: 0.085 },
			});
			return;
		case "set_session_name":
			state.sessionName = rec.name;
			send({ type: "session_info_changed", name: rec.name });
			respondOk(id, "set_session_name");
			return;
		case "new_session":
			messages.length = 0;
			state.messageCount = 0;
			state.sessionId = `mock-sess-${Date.now()}`;
			respondOk(id, "new_session", { cancelled: false });
			return;
		case "prompt": {
			if (state.isStreaming) {
				if (!rec.streamingBehavior) {
					respondErr(id, "prompt", "Agent is streaming; specify streamingBehavior.");
					return;
				}
				if (rec.streamingBehavior === "steer") steeringQueue.push(rec.message);
				else followUpQueue.push(rec.message);
				send({ type: "queue_update", steering: [...steeringQueue], followUp: [...followUpQueue] });
				respondOk(id, "prompt", { disposition: "queued" });
				return;
			}
			if (rec.message === "[compact-delay]") {
				send({ type: "compaction_start", reason: "threshold" });
				setTimeout(() => {
					send({
						type: "compaction_end",
						reason: "threshold",
						result: { summary: "compacted", tokensBefore: 5000, estimatedTokensAfter: 1000 },
						aborted: false,
						willRetry: false,
					});
					respondOk(id, "prompt", { disposition: "started" });
					runPrompt("post-compact");
				}, 220);
				return;
			}
			respondOk(id, "prompt", { disposition: "started" });
			runPrompt(String(rec.message ?? ""));
			return;
		}
		case "steer":
			steeringQueue.push(rec.message);
			send({ type: "queue_update", steering: [...steeringQueue], followUp: [...followUpQueue] });
			respondOk(id, "steer", { disposition: "queued" });
			return;
		case "follow_up":
			followUpQueue.push(rec.message);
			send({ type: "queue_update", steering: [...steeringQueue], followUp: [...followUpQueue] });
			respondOk(id, "follow_up", { disposition: "queued" });
			return;
		case "clear_queue": {
			const cleared = { steering: [...steeringQueue], followUp: [...followUpQueue] };
			steeringQueue = [];
			followUpQueue = [];
			send({ type: "queue_update", steering: [], followUp: [] });
			respondOk(id, "clear_queue", cleared);
			return;
		}
		case "abort":
			activeRunAborted = true;
			clearTimers();
			if (state.isStreaming) {
				state.isStreaming = false;
				send({ type: "agent_settled", aborted: true });
			}
			respondOk(id, "abort");
			return;
		case "bash": {
			send({ type: "bash_execution_update", id, delta: "line1\n" });
			send({ type: "bash_execution_update", id, delta: "line2\n" });
			respondOk(id, "bash", {
				output: "line1\nline2\n",
				exitCode: 0,
				cancelled: false,
				truncated: false,
			});
			return;
		}
		case "compact":
			send({ type: "compaction_start", reason: "manual" });
			send({
				type: "compaction_end",
				reason: "manual",
				result: { summary: "Manual summary", tokensBefore: 1000, estimatedTokensAfter: 200 },
				aborted: false,
				willRetry: false,
			});
			respondOk(id, "compact", { summary: "Manual summary", tokensBefore: 1000, estimatedTokensAfter: 200 });
			return;
		default:
			respondErr(id, String(rec.type ?? "unknown"), `Unsupported mock command: ${String(rec.type)}`);
	}
}

let buf = Buffer.alloc(0);
process.stdin.on("data", (chunk) => {
	buf = Buffer.concat([buf, chunk]);
	let offset = 0;
	while (offset < buf.length) {
		const lf = buf.indexOf(0x0a, offset);
		if (lf === -1) break;
		const line = buf.subarray(offset, lf).toString("utf8").trim();
		offset = lf + 1;
		if (!line) continue;
		try {
			handleRecord(JSON.parse(line));
		} catch (err) {
			send({ type: "response", command: "parse", success: false, error: `Failed to parse command: ${err.message}` });
		}
	}
	buf = buf.subarray(offset);
});

process.stdin.on("end", () => {
	clearTimers();
	process.exit(0);
});
process.stdin.resume();
