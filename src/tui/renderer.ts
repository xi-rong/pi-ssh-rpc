import type { RpcSessionState, SessionStats } from "../protocol/types.ts";
import type { TransportMetadata } from "../transport/types.ts";
import { ANSI, displayWidth, padRightToWidth, renderMarkdownLines, truncateToWidth, wrapAnsiLine } from "./ansi.ts";
import type { LineEditor } from "./editor.ts";

export interface TranscriptUserItem {
	kind: "user";
	id: string;
	text: string;
}

export interface TranscriptAssistantItem {
	kind: "assistant";
	id: string;
	thinking: string;
	text: string;
	streaming: boolean;
	error?: string;
}

export interface TranscriptToolItem {
	kind: "tool";
	id: string;
	toolCallId: string;
	toolName: string;
	argsSummary: string;
	output: string;
	status: "running" | "done" | "error";
	durationMs?: number;
}

export interface TranscriptSystemItem {
	kind: "system";
	id: string;
	level: "info" | "warn" | "error";
	text: string;
}

export type TranscriptItem =
	| TranscriptUserItem
	| TranscriptAssistantItem
	| TranscriptToolItem
	| TranscriptSystemItem;

export type ActiveModal =
	| {
			kind: "select";
			title: string;
			options: string[];
			selectedIndex: number;
			searchable?: boolean;
			filterQuery?: string;
			onResolve: (value: string | null) => void;
	  }
	| {
			kind: "confirm";
			title: string;
			message: string;
			selectedYes: boolean;
			onResolve: (confirmed: boolean | null) => void;
	  }
	| {
			kind: "input";
			title: string;
			placeholder?: string;
			value: string;
			multiline?: boolean;
			onResolve: (value: string | null) => void;
	  };

export interface SlashSuggestion {
	command: string;
	description: string;
}

export interface RenderState {
	transport: TransportMetadata;
	connected: boolean;
	embedded?: boolean;
	sessionState?: RpcSessionState;
	sessionStats?: SessionStats;
	items: TranscriptItem[];
	steeringQueue: string[];
	followUpQueue: string[];
	extensionStatuses: Map<string, string>;
	extensionWidgets: Map<string, { lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
	showThinking: boolean;
	spinnerFrame: number;
	scrollOffset: number; // 0 = pinned to bottom; >0 = scrolled up by N visual lines
	modal: ActiveModal | null;
	slashSuggestions: SlashSuggestion[];
	slashSelectedIndex: number;
	statusToast?: string;
	completionHint?: string;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Full-screen synchronized-output terminal renderer.
 * Renders header, scrollable transcript, extension widgets, queue panel, local input dock,
 * footer bar, and modal dialog overlays with zero flicker.
 */
export class TuiRenderer {
	private readonly stream: NodeJS.WriteStream;
	private enteredAltScreen = false;
	private lastTotalLines = 0;
	private lastViewportHeight = 10;
	private readonly onProcessExit = () => {
		this.leave();
	};

	constructor(stream: NodeJS.WriteStream = process.stdout) {
		this.stream = stream;
	}

	get columns(): number {
		return Math.max(40, this.stream.columns || 80);
	}

	get rows(): number {
		return Math.max(12, this.stream.rows || 24);
	}

	get maxScrollOffset(): number {
		return Math.max(0, this.lastTotalLines - this.lastViewportHeight);
	}

	enter(): void {
		if (this.enteredAltScreen) return;
		this.enteredAltScreen = true;
		process.on("exit", this.onProcessExit);
		// Enter alt screen, enable bracketed paste, enable SGR mouse wheel reporting.
		this.stream.write("\x1b[?1049h\x1b[?2004h\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H");
	}

	leave(): void {
		if (!this.enteredAltScreen) return;
		this.enteredAltScreen = false;
		process.off("exit", this.onProcessExit);
		try {
			this.stream.write("\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?25h\x1b[?1049l");
		} catch {
			// Ignore stream write errors during shutdown.
		}
	}

	setWindowTitle(title: string): void {
		const safe = title.replace(/[\x00-\x1f\x7f]/g, "");
		this.stream.write(`\x1b]0;${safe}\x07`);
	}

	render(state: RenderState, editor: LineEditor): void {
		const cols = this.columns;
		const rows = this.rows;

		// 1. Header bar (1 line)
		const headerLine = this.buildHeaderLine(state, cols);

		// 2. Extension widgets (above editor)
		const widgetLines: string[] = [];
		for (const [, widget] of state.extensionWidgets) {
			if (widget.placement === "aboveEditor") {
				for (const wl of widget.lines.slice(0, 6)) {
					widgetLines.push(` ${ANSI.fgCyan}▎${ANSI.reset} ${truncateToWidth(wl, cols - 4)}`);
				}
			}
		}

		// 3. Pending queue banner
		const queueLines: string[] = [];
		if (state.steeringQueue.length > 0 || state.followUpQueue.length > 0) {
			const parts: string[] = [];
			if (state.steeringQueue.length > 0) parts.push(`steer(${state.steeringQueue.length})`);
			if (state.followUpQueue.length > 0) parts.push(`followUp(${state.followUpQueue.length})`);
			queueLines.push(
				` ${ANSI.fgYellow}⏳ Queued: ${parts.join(", ")} — Esc/Ctrl+C to clear & restore${ANSI.reset}`,
			);
		}

		// 4. Live slash-command dropdown menu OR toast/hint
		const noticeLines: string[] = [];
		if (!state.modal && state.slashSuggestions.length > 0) {
			const maxShown = Math.min(7, state.slashSuggestions.length);
			const start = Math.max(
				0,
				Math.min(state.slashSelectedIndex - Math.floor(maxShown / 2), state.slashSuggestions.length - maxShown),
			);
			const slice = state.slashSuggestions.slice(start, start + maxShown);
			const cmdColW = Math.min(22, Math.max(12, ...slice.map((s) => displayWidth(s.command) + 2)));
			for (let i = 0; i < slice.length; i++) {
				const absIdx = start + i;
				const item = slice[i]!;
				const isSel = absIdx === state.slashSelectedIndex;
				const prefix = isSel ? "▸ " : "  ";
				const cmdPart = padRightToWidth(item.command, cmdColW);
				const descMax = Math.max(10, cols - 6 - cmdColW);
				const descPart = truncateToWidth(item.description, descMax);
				if (isSel) {
					noticeLines.push(
						` ${ANSI.bgSelected}${ANSI.fgBrightWhite}${ANSI.bold}${prefix}${cmdPart}${ANSI.reset}${ANSI.bgSelected}${ANSI.fgWhite}${padRightToWidth(descPart, descMax)} ${ANSI.reset}`,
					);
				} else {
					noticeLines.push(` ${ANSI.fgBrightCyan}${prefix}${cmdPart}${ANSI.fgGray}${descPart}${ANSI.reset}`);
				}
			}
		} else if (state.completionHint) {
			noticeLines.push(` ${ANSI.fgGray}${truncateToWidth(state.completionHint, cols - 2)}${ANSI.reset}`);
		} else if (state.statusToast) {
			noticeLines.push(` ${ANSI.fgBrightYellow}${truncateToWidth(state.statusToast, cols - 2)}${ANSI.reset}`);
		}

		// 5. Input box layout (1..6 visible editor rows + top/bottom borders)
		const innerWidth = Math.max(10, cols - 4);
		const layout = editor.layout(innerWidth);
		const maxVisibleInputRows = Math.min(6, Math.max(1, Math.floor(rows / 4)));
		const visibleInputRows = Math.min(maxVisibleInputRows, Math.max(1, layout.lines.length));
		let inputScrollTop = 0;
		if (layout.cursorRow >= visibleInputRows) {
			inputScrollTop = layout.cursorRow - visibleInputRows + 1;
		}
		const visibleEditorSlice = layout.lines.slice(inputScrollTop, inputScrollTop + visibleInputRows);

		const isStreaming = Boolean(state.sessionState?.isStreaming);
		const inputBorderColor = isStreaming ? ANSI.fgYellow : state.connected ? ANSI.fgCyan : ANSI.fgRed;
		const promptLabel = isStreaming ? " steer / prompt " : " prompt ";
		const topRuleLen = Math.max(1, cols - 3 - displayWidth(promptLabel));
		const inputBoxLines: string[] = [
			`${inputBorderColor}╭─${ANSI.bold}${promptLabel}${ANSI.reset}${inputBorderColor}${"─".repeat(topRuleLen)}╮${ANSI.reset}`,
		];

		for (let i = 0; i < visibleInputRows; i++) {
			const rawLine = visibleEditorSlice[i] ?? "";
			const isPlaceholder = editor.value.length === 0 && i === 0;
			const content = isPlaceholder
				? `${ANSI.fgGray}${truncateToWidth(
						isStreaming
							? "Type to steer active run (Enter: steer, Alt+Enter: newline, Esc: abort)..."
							: "Ask Pi anything... (/help, /model, /thinking, !cmd, Alt+Enter: newline)",
						innerWidth,
					)}${ANSI.reset}`
				: rawLine;
			inputBoxLines.push(
				`${inputBorderColor}│${ANSI.reset} ${padRightToWidth(content, innerWidth)} ${inputBorderColor}│${ANSI.reset}`,
			);
		}
		inputBoxLines.push(`${inputBorderColor}╰${"─".repeat(Math.max(2, cols - 2))}╯${ANSI.reset}`);

		// 6. Footer bar (1 line)
		const footerLine = this.buildFooterLine(state, cols);

		// 7. Transcript viewport height calculation
		const fixedHeight = 1 + widgetLines.length + queueLines.length + noticeLines.length + inputBoxLines.length + 1;
		const viewportHeight = Math.max(3, rows - fixedHeight);
		this.lastViewportHeight = viewportHeight;

		// 8. Build transcript visual lines
		const transcriptLines = this.buildTranscriptLines(state, cols);
		this.lastTotalLines = transcriptLines.length;

		const clampedScroll = Math.max(0, Math.min(state.scrollOffset, Math.max(0, transcriptLines.length - viewportHeight)));
		const endIdx = Math.max(0, transcriptLines.length - clampedScroll);
		const startIdx = Math.max(0, endIdx - viewportHeight);
		const visibleTranscript = transcriptLines.slice(startIdx, endIdx);

		// Pad top or bottom neatly so transcript fills viewport
		const viewportLines: string[] = [];
		for (let i = 0; i < viewportHeight; i++) {
			viewportLines.push(visibleTranscript[i] ?? "");
		}
		if (clampedScroll > 0 && viewportLines.length > 0) {
			const banner = ` ${ANSI.bgBlue}${ANSI.fgBrightWhite} ↓ ${clampedScroll} more lines below (PgDn / End to return) ${ANSI.reset}`;
			viewportLines[viewportLines.length - 1] = banner;
		}

		// 9. Assemble full frame buffer
		const frameLines: string[] = [
			headerLine,
			...viewportLines,
			...widgetLines,
			...queueLines,
			...noticeLines,
			...inputBoxLines,
			footerLine,
		];

		// 10. Overlay modal dialog if active
		let cursorRow1Based = 1 + viewportHeight + widgetLines.length + queueLines.length + noticeLines.length + 2 + (layout.cursorRow - inputScrollTop);
		let cursorCol1Based = 3 + layout.cursorCol;
		let showCursor = true;

		if (state.modal) {
			const overlay = this.renderModalOverlay(state.modal, cols, rows, frameLines);
			if (overlay.cursor) {
				cursorRow1Based = overlay.cursor.row;
				cursorCol1Based = overlay.cursor.col;
				showCursor = true;
			} else {
				showCursor = false;
			}
		}

		// 11. Emit frame atomically using DEC synchronized output (?2026)
		const chunks: string[] = ["\x1b[?2026h\x1b[?25l\x1b[H"];
		for (let r = 0; r < rows; r++) {
			const line = frameLines[r] ?? "";
			chunks.push(`\x1b[${r + 1};1H\x1b[2K${line}`);
		}
		if (showCursor) {
			const safeR = Math.max(1, Math.min(rows, cursorRow1Based));
			const safeC = Math.max(1, Math.min(cols, cursorCol1Based));
			chunks.push(`\x1b[${safeR};${safeC}H\x1b[?25h`);
		}
		chunks.push("\x1b[?2026l");
		this.stream.write(chunks.join(""));
	}

	private buildHeaderLine(state: RenderState, cols: number): string {
		const modeBadge =
			state.transport.mode === "local"
				? `${ANSI.bgGreen}${ANSI.fgBlack}${ANSI.bold} LOCAL ${ANSI.reset}`
				: state.transport.mode === "ssh-persist"
					? `${ANSI.bgMagenta}${ANSI.fgBrightWhite}${ANSI.bold} SSH·PERSIST ${ANSI.reset}`
					: `${ANSI.bgCyan}${ANSI.fgBlack}${ANSI.bold} SSH ${ANSI.reset}`;

		const targetLabel =
			state.transport.mode === "local"
				? state.transport.cwd ?? "."
				: `${state.transport.host ?? ""}${state.transport.cwd ? `:${state.transport.cwd}` : ""}${
						state.transport.persistSession ? ` [${state.transport.persistSession}]` : ""
					}`;

		const model = state.sessionState?.model
			? `${state.sessionState.model.provider}/${state.sessionState.model.id}`
			: "connecting...";
		const thinking = state.sessionState?.thinkingLevel ? `think:${state.sessionState.thinkingLevel}` : "";
		const ctxPct =
			state.sessionStats?.contextUsage?.percent !== null && state.sessionStats?.contextUsage?.percent !== undefined
				? `ctx:${Math.round(state.sessionStats.contextUsage.percent)}%`
				: "";

		const spin = state.sessionState?.isStreaming
			? `${ANSI.fgBrightYellow}${SPINNER[state.spinnerFrame % SPINNER.length]} RUN${ANSI.reset}`
			: state.connected
				? `${ANSI.fgBrightGreen}● IDLE${ANSI.reset}`
				: `${ANSI.fgBrightRed}● DISCONNECTED${ANSI.reset}`;

		const left = `${modeBadge} ${ANSI.bold}${ANSI.fgBrightWhite}${targetLabel}${ANSI.reset}`;
		const rightParts = [model, thinking, ctxPct, spin].filter(Boolean);
		const right = rightParts.join(` ${ANSI.fgGray}│${ANSI.reset} `);

		const leftW = displayWidth(left);
		const rightW = displayWidth(right);
		if (leftW + rightW + 2 <= cols) {
			const gap = " ".repeat(cols - leftW - rightW);
			return `${ANSI.bgHeader}${left}${gap}${right}${ANSI.reset}`;
		}
		return `${ANSI.bgHeader}${truncateToWidth(`${left}  ${right}`, cols)}${ANSI.reset}`;
	}

	private buildFooterLine(state: RenderState, cols: number): string {
		const extParts: string[] = [];
		for (const [k, v] of state.extensionStatuses) {
			extParts.push(`${k}:${v}`);
		}
		const defaultHints = state.embedded
			? "/: commands · Ctrl+P: model · Shift+Tab: thinking · /local: back to local Pi · Ctrl+C: abort/exit"
			: "/: commands · Ctrl+P: model · Shift+Tab: thinking · /ssh: switch host · Ctrl+C: abort/exit";
		const left = extParts.length > 0
			? `${ANSI.fgCyan}${extParts.join(" · ")}${ANSI.reset}`
			: `${ANSI.fgGray}${defaultHints}${ANSI.reset}`;
		const sessionTag = state.sessionState?.sessionName
			? `session:${state.sessionState.sessionName}`
			: state.sessionState?.sessionId
				? `sid:${state.sessionState.sessionId.slice(0, 8)}`
				: "";
		const right = `${ANSI.fgGray}${sessionTag}${ANSI.reset}`;
		const leftW = displayWidth(left);
		const rightW = displayWidth(right);
		if (leftW + rightW + 2 <= cols) {
			return `${left}${" ".repeat(cols - leftW - rightW)}${right}`;
		}
		return truncateToWidth(left, cols);
	}

	private buildTranscriptLines(state: RenderState, cols: number): string[] {
		const lines: string[] = [];
		const contentW = Math.max(20, cols - 4);

		if (state.items.length === 0) {
			lines.push("");
			lines.push(`  ${ANSI.bold}${ANSI.fgBrightCyan}pi-ssh-rpc${ANSI.reset} ${ANSI.fgGray}— Local Zero-Latency Shell for Pi Coding Agent (RPC Mode)${ANSI.reset}`);
			lines.push(`  ${ANSI.fgGray}Target: ${state.transport.label}${ANSI.reset}`);
			lines.push(`  ${ANSI.fgGray}All LLM requests, auth, sessions, extensions, and tools execute on the Pi host.${ANSI.reset}`);
			lines.push(`  ${ANSI.fgGray}Type a prompt or /help to see commands. Prefix !cmd to run bash directly on the Pi host.${ANSI.reset}`);
			lines.push("");
			return lines;
		}

		for (const item of state.items) {
			if (item.kind === "user") {
				lines.push("");
				lines.push(` ${ANSI.bold}${ANSI.fgBrightGreen}❯ You${ANSI.reset}`);
				for (const raw of item.text.split("\n")) {
					for (const wrapped of wrapAnsiLine(raw, contentW)) {
						lines.push(`   ${ANSI.fgBrightWhite}${wrapped}${ANSI.reset}`);
					}
				}
			} else if (item.kind === "assistant") {
				lines.push("");
				const spin = item.streaming ? ` ${ANSI.fgBrightYellow}${SPINNER[state.spinnerFrame % SPINNER.length]}${ANSI.reset}` : "";
				lines.push(` ${ANSI.bold}${ANSI.fgBrightCyan}◆ Pi${ANSI.reset}${spin}`);
				if (item.thinking && state.showThinking) {
					const thinkLines = item.thinking.trim().split("\n");
					const preview = thinkLines.slice(-12);
					lines.push(`   ${ANSI.dim}${ANSI.italic}${ANSI.fgGray}💭 thinking (${thinkLines.length} lines):${ANSI.reset}`);
					for (const tl of preview) {
						for (const w of wrapAnsiLine(tl, contentW - 2)) {
							lines.push(`   ${ANSI.dim}${ANSI.italic}${ANSI.fgGray}│ ${w}${ANSI.reset}`);
						}
					}
				}
				if (item.text) {
					for (const ml of renderMarkdownLines(item.text, contentW)) {
						lines.push(`   ${ml}`);
					}
				}
				if (item.error) {
					for (const w of wrapAnsiLine(`Error: ${item.error}`, contentW)) {
						lines.push(`   ${ANSI.fgBrightRed}${w}${ANSI.reset}`);
					}
				}
			} else if (item.kind === "tool") {
				const icon =
					item.status === "running"
						? `${ANSI.fgYellow}${SPINNER[state.spinnerFrame % SPINNER.length]}${ANSI.reset}`
						: item.status === "error"
							? `${ANSI.fgBrightRed}✗${ANSI.reset}`
							: `${ANSI.fgBrightGreen}✓${ANSI.reset}`;
				const dur = item.durationMs !== undefined ? ` ${ANSI.fgGray}(${item.durationMs}ms)${ANSI.reset}` : "";
				const header = `   ${icon} ${ANSI.bold}${ANSI.fgYellow}${item.toolName}${ANSI.reset} ${ANSI.fgGray}${truncateToWidth(item.argsSummary, Math.max(10, contentW - item.toolName.length - 16))}${ANSI.reset}${dur}`;
				lines.push(header);
				if (item.output.trim()) {
					const outLines = item.output.replace(/\r\n/g, "\n").split("\n");
					const maxPreview = item.status === "error" ? 12 : 6;
					const shown = outLines.slice(0, maxPreview);
					for (const ol of shown) {
						lines.push(`     ${ANSI.fgGray}│ ${truncateToWidth(ol, Math.max(10, contentW - 4))}${ANSI.reset}`);
					}
					if (outLines.length > maxPreview) {
						lines.push(`     ${ANSI.fgGray}│ … (${outLines.length - maxPreview} more lines)${ANSI.reset}`);
					}
				}
			} else if (item.kind === "system") {
				const color =
					item.level === "error" ? ANSI.fgBrightRed : item.level === "warn" ? ANSI.fgBrightYellow : ANSI.fgGray;
				for (const raw of item.text.split("\n")) {
					for (const w of wrapAnsiLine(raw, contentW)) {
						lines.push(`   ${color}${w}${ANSI.reset}`);
					}
				}
			}
		}

		lines.push("");
		return lines;
	}

	private renderModalOverlay(
		modal: ActiveModal,
		cols: number,
		rows: number,
		frameLines: string[],
	): { cursor?: { row: number; col: number } } {
		const boxW = Math.min(cols - 4, Math.max(44, Math.floor(cols * 0.7)));
		const innerW = boxW - 4;
		const boxLines: string[] = [];
		let cursorInBox: { rowOffset: number; colOffset: number } | undefined;

		const titleStr = ` ${modal.title} `;
		const topFill = Math.max(1, boxW - 4 - displayWidth(titleStr));
		boxLines.push(
			`${ANSI.bgModal}${ANSI.fgBrightCyan}╭─${ANSI.bold}${titleStr}${ANSI.reset}${ANSI.bgModal}${ANSI.fgBrightCyan}${"─".repeat(topFill)}╮${ANSI.reset}`,
		);

		if (modal.kind === "select") {
			const query = (modal.filterQuery ?? "").trim().toLowerCase();
			const filtered = query
				? modal.options.filter((opt) => opt.toLowerCase().includes(query))
				: modal.options;
			const safeIdx = filtered.length > 0 ? Math.max(0, Math.min(modal.selectedIndex, filtered.length - 1)) : 0;

			if (modal.searchable) {
				const qDisplay = modal.filterQuery ? modal.filterQuery : `${ANSI.fgGray}type to filter...${ANSI.reset}`;
				const countTag = `${ANSI.fgGray}(${filtered.length}/${modal.options.length})${ANSI.reset}`;
				const rowOffset = boxLines.length;
				const searchLine = `🔍 ${qDisplay}  ${countTag}`;
				boxLines.push(
					`${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.fgBrightWhite} ${padRightToWidth(truncateToWidth(searchLine, innerW), innerW)} ${ANSI.fgBrightCyan}│${ANSI.reset}`,
				);
				cursorInBox = {
					rowOffset,
					colOffset: 5 + Math.min(Math.max(0, innerW - 10), displayWidth(modal.filterQuery ?? "")),
				};
			}

			if (filtered.length === 0) {
				boxLines.push(
					`${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.fgGray} ${padRightToWidth("  (no matching items)", innerW)} ${ANSI.fgBrightCyan}│${ANSI.reset}`,
				);
			} else {
				const maxItems = Math.min(filtered.length, Math.max(4, rows - 12));
				const start = Math.max(0, Math.min(safeIdx - Math.floor(maxItems / 2), filtered.length - maxItems));
				const slice = filtered.slice(start, start + maxItems);
				for (let i = 0; i < slice.length; i++) {
					const absIdx = start + i;
					const selected = absIdx === safeIdx;
					const label = truncateToWidth(slice[i] ?? "", innerW - 2);
					const rowStyle = selected ? `${ANSI.bgSelected}${ANSI.fgBrightWhite}${ANSI.bold}` : `${ANSI.bgModal}${ANSI.fgWhite}`;
					const prefix = selected ? "▸ " : "  ";
					boxLines.push(
						`${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.reset}${rowStyle} ${padRightToWidth(prefix + label, innerW)} ${ANSI.reset}${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.reset}`,
					);
				}
			}
			const hint = modal.searchable
				? "Type to filter · ↑/↓ select · Enter confirm · Esc cancel"
				: "↑/↓ select · Enter confirm · Esc cancel";
			boxLines.push(
				`${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.fgGray} ${padRightToWidth(hint, innerW)} ${ANSI.fgBrightCyan}│${ANSI.reset}`,
			);
		} else if (modal.kind === "confirm") {
			for (const ml of wrapAnsiLine(modal.message, innerW).slice(0, 6)) {
				boxLines.push(
					`${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.fgWhite} ${padRightToWidth(ml, innerW)} ${ANSI.fgBrightCyan}│${ANSI.reset}`,
				);
			}
			const yesBtn = modal.selectedYes
				? `${ANSI.bgGreen}${ANSI.fgBlack}${ANSI.bold} [ Yes ] ${ANSI.reset}`
				: `${ANSI.fgGray} [ Yes ] ${ANSI.reset}`;
			const noBtn = !modal.selectedYes
				? `${ANSI.bgBlue}${ANSI.fgBrightWhite}${ANSI.bold} [ No ] ${ANSI.reset}`
				: `${ANSI.fgGray} [ No ] ${ANSI.reset}`;
			const btnRow = `${yesBtn}   ${noBtn}   ${ANSI.fgGray}(←/→ or y/n, Enter)${ANSI.reset}`;
			boxLines.push(
				`${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.bgModal} ${padRightToWidth(btnRow, innerW)} ${ANSI.fgBrightCyan}│${ANSI.reset}`,
			);
		} else if (modal.kind === "input") {
			const val = modal.value;
			const displayVal = val.length > 0 ? val : `${ANSI.fgGray}${modal.placeholder ?? ""}${ANSI.reset}`;
			const rowOffset = boxLines.length;
			boxLines.push(
				`${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.fgBrightWhite} ${padRightToWidth(truncateToWidth(displayVal, innerW), innerW)} ${ANSI.fgBrightCyan}│${ANSI.reset}`,
			);
			cursorInBox = { rowOffset, colOffset: 2 + Math.min(innerW - 1, displayWidth(val)) };
			boxLines.push(
				`${ANSI.bgModal}${ANSI.fgBrightCyan}│${ANSI.fgGray} ${padRightToWidth("Enter submit · Esc cancel", innerW)} ${ANSI.fgBrightCyan}│${ANSI.reset}`,
			);
		}

		boxLines.push(`${ANSI.bgModal}${ANSI.fgBrightCyan}╰${"─".repeat(boxW - 2)}╯${ANSI.reset}`);

		const startRow = Math.max(1, Math.floor((rows - boxLines.length) / 2));
		const leftPad = " ".repeat(Math.max(0, Math.floor((cols - boxW) / 2)));
		for (let i = 0; i < boxLines.length && startRow + i < frameLines.length; i++) {
			frameLines[startRow + i] = `${leftPad}${boxLines[i]}`;
		}

		if (cursorInBox) {
			return {
				cursor: {
					row: startRow + cursorInBox.rowOffset + 1,
					col: leftPad.length + cursorInBox.colOffset + 1,
				},
			};
		}
		return {};
	}
}
