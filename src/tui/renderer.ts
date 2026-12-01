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
 * Full-screen synchronized-output terminal renderer styled to visually match
 * official Pi's calm, borderless aesthetic (two-line horizontal rule input +
 * 2-line minimal footer + clear, subtle SSH indicator).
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

		// 1. Minimal top SSH status strip (calm Pi styling, unmistakable remote indicator)
		const headerLine = this.buildHeaderLine(state, cols);

		// 2. Extension widgets (above editor)
		const widgetLines: string[] = [];
		for (const [, widget] of state.extensionWidgets) {
			if (widget.placement === "aboveEditor") {
				for (const wl of widget.lines.slice(0, 6)) {
					widgetLines.push(` ${ANSI.fgMutedBlue}│${ANSI.reset} ${truncateToWidth(wl, cols - 4)}`);
				}
			}
		}

		// 3. Pending queue banner
		const queueLines: string[] = [];
		if (state.steeringQueue.length > 0 || state.followUpQueue.length > 0) {
			const parts: string[] = [];
			if (state.steeringQueue.length > 0) parts.push(`steer(${state.steeringQueue.length})`);
			if (state.followUpQueue.length > 0) parts.push(`followUp(${state.followUpQueue.length})`);
			queueLines.push(` ${ANSI.fgSoftYellow}queued: ${parts.join(", ")} (esc to clear)${ANSI.reset}`);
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
			const cmdColW = Math.min(20, Math.max(12, ...slice.map((s) => displayWidth(s.command) + 2)));
			for (let i = 0; i < slice.length; i++) {
				const absIdx = start + i;
				const item = slice[i]!;
				const isSel = absIdx === state.slashSelectedIndex;
				const prefix = isSel ? "→ " : "  ";
				const cmdPart = padRightToWidth(item.command, cmdColW);
				const descMax = Math.max(10, cols - 6 - cmdColW);
				const descPart = truncateToWidth(item.description, descMax);
				if (isSel) {
					noticeLines.push(` ${ANSI.fgSoftPurple}${prefix}${cmdPart}${descPart}${ANSI.reset}`);
				} else {
					noticeLines.push(` ${ANSI.fgWhite}${prefix}${cmdPart}${ANSI.fgGray}${descPart}${ANSI.reset}`);
				}
			}
		} else if (state.completionHint) {
			noticeLines.push(` ${ANSI.fgGray}${truncateToWidth(state.completionHint, cols - 2)}${ANSI.reset}`);
		} else if (state.statusToast) {
			noticeLines.push(` ${ANSI.fgSoftYellow}${truncateToWidth(state.statusToast, cols - 2)}${ANSI.reset}`);
		}

		// 5. Official Pi-style borderless two-divider input area
		const promptPrefix = "> ";
		const innerWidth = Math.max(10, cols - 3);
		const layout = editor.layout(innerWidth);
		const maxVisibleInputRows = Math.min(6, Math.max(1, Math.floor(rows / 4)));
		const visibleInputRows = Math.min(maxVisibleInputRows, Math.max(1, layout.lines.length));
		let inputScrollTop = 0;
		if (layout.cursorRow >= visibleInputRows) {
			inputScrollTop = layout.cursorRow - visibleInputRows + 1;
		}
		const visibleEditorSlice = layout.lines.slice(inputScrollTop, inputScrollTop + visibleInputRows);

		const isStreaming = Boolean(state.sessionState?.isStreaming);
		const ruleColor = !state.connected ? ANSI.fgRed : isStreaming ? ANSI.fgSoftYellow : ANSI.fgMutedBlue;
		const rule = `${ruleColor}${"─".repeat(cols)}${ANSI.reset}`;

		const inputBoxLines: string[] = [rule];
		for (let i = 0; i < visibleInputRows; i++) {
			const rawLine = visibleEditorSlice[i] ?? "";
			const isPlaceholder = editor.value.length === 0 && i === 0;
			const gutter = i === 0 ? `${ANSI.fgGray}${promptPrefix}${ANSI.reset}` : "  ";
			const content = isPlaceholder
				? `${ANSI.fgGray}${truncateToWidth(
						isStreaming
							? "Type to steer active run (esc to interrupt)..."
							: "Type a message, / for commands, ! for remote bash...",
						innerWidth,
					)}${ANSI.reset}`
				: rawLine;
			inputBoxLines.push(`${gutter}${content}`);
		}
		inputBoxLines.push(rule);

		// 6. Official Pi-style 2-line minimal footer
		const footerLines = this.buildFooterLines(state, cols);

		// 7. Transcript viewport height calculation
		const fixedHeight =
			1 + widgetLines.length + queueLines.length + noticeLines.length + inputBoxLines.length + footerLines.length;
		const viewportHeight = Math.max(3, rows - fixedHeight);
		this.lastViewportHeight = viewportHeight;

		// 8. Build transcript visual lines
		const transcriptLines = this.buildTranscriptLines(state, cols);
		this.lastTotalLines = transcriptLines.length;

		const clampedScroll = Math.max(0, Math.min(state.scrollOffset, Math.max(0, transcriptLines.length - viewportHeight)));
		const endIdx = Math.max(0, transcriptLines.length - clampedScroll);
		const startIdx = Math.max(0, endIdx - viewportHeight);
		const visibleTranscript = transcriptLines.slice(startIdx, endIdx);

		const viewportLines: string[] = [];
		for (let i = 0; i < viewportHeight; i++) {
			viewportLines.push(visibleTranscript[i] ?? "");
		}
		if (clampedScroll > 0 && viewportLines.length > 0) {
			viewportLines[viewportLines.length - 1] =
				` ${ANSI.fgSoftCyan}↓ ${clampedScroll} more lines below (PgDn / End to return)${ANSI.reset}`;
		}

		// 9. Assemble full frame buffer
		const frameLines: string[] = [
			headerLine,
			...viewportLines,
			...widgetLines,
			...queueLines,
			...noticeLines,
			...inputBoxLines,
			...footerLines,
		];

		// 10. Overlay modal dialog if active
		let cursorRow1Based =
			1 + viewportHeight + widgetLines.length + queueLines.length + noticeLines.length + 2 + (layout.cursorRow - inputScrollTop);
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

		// 11. Atomic synchronized render (?2026)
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
		const statusDot = !state.connected
			? `${ANSI.fgRed}●${ANSI.reset}`
			: state.sessionState?.isStreaming
				? `${ANSI.fgSoftYellow}${SPINNER[state.spinnerFrame % SPINNER.length]}${ANSI.reset}`
				: `${ANSI.fgSoftGreen}●${ANSI.reset}`;

		const modeTag =
			state.transport.mode === "local"
				? `${ANSI.fgSoftGreen}[LOCAL]${ANSI.reset}`
				: state.transport.mode === "ssh-persist"
					? `${ANSI.fgSoftPurple}[SSH · persist:${state.transport.persistSession ?? "default"}]${ANSI.reset}`
					: `${ANSI.fgSoftCyan}[SSH]${ANSI.reset}`;

		const targetLabel =
			state.transport.mode === "local"
				? state.transport.cwd ?? "."
				: `${state.transport.host ?? ""}${state.transport.cwd ? `:${state.transport.cwd}` : ""}`;

		const left = ` ${statusDot} ${modeTag} ${ANSI.fgWhite}${targetLabel}${ANSI.reset}`;
		const rightHint = state.embedded
			? `${ANSI.fgGray}/resume sessions · /model · /local return${ANSI.reset} `
			: `${ANSI.fgGray}/resume sessions · /model · /ssh switch${ANSI.reset} `;

		const leftW = displayWidth(left);
		const rightW = displayWidth(rightHint);
		if (leftW + rightW + 2 <= cols) {
			return `${ANSI.bgHeader}${left}${" ".repeat(cols - leftW - rightW)}${rightHint}${ANSI.reset}`;
		}
		return `${ANSI.bgHeader}${truncateToWidth(left, cols)}${ANSI.reset}`;
	}

	private buildFooterLines(state: RenderState, cols: number): string[] {
		// Line 1: workspace path + session name (mirrors official Pi's ~/PiProject line)
		const location =
			state.transport.mode === "local"
				? state.transport.cwd ?? "."
				: `ssh://${state.transport.host ?? ""}${state.transport.cwd ? `/${state.transport.cwd.replace(/^\/+/, "")}` : ""}`;
		const sessName = state.sessionState?.sessionName
			? ` · ${state.sessionState.sessionName}`
			: state.sessionState?.sessionId
				? ` · #${state.sessionState.sessionId.slice(0, 8)}`
				: "";

		const extParts: string[] = [];
		for (const [k, v] of state.extensionStatuses) {
			extParts.push(`${k}:${v}`);
		}
		const line1Left = `${ANSI.fgGray}${location}${sessName}${ANSI.reset}`;
		const line1Right = extParts.length > 0 ? `${ANSI.fgSoftCyan}${extParts.join(" · ")}${ANSI.reset}` : "";
		const line1 = alignLeftRight(line1Left, line1Right, cols);

		// Line 2: $cost  ctx% on left, model • thinking on right (matches official Pi footer!)
		const costStr = `$${(state.sessionStats?.cost ?? 0).toFixed(3)}`;
		const ctxUsage = state.sessionStats?.contextUsage;
		const ctxStr = ctxUsage
			? `${ctxUsage.percent !== null ? `${ctxUsage.percent.toFixed(1)}%` : "?"}/${formatCompactTokens(ctxUsage.contextWindow)}`
			: "";
		const line2Left = `${ANSI.fgGray}${[costStr, ctxStr].filter(Boolean).join("  ")}${ANSI.reset}`;

		const modelId = state.sessionState?.model?.id ?? (state.connected ? "no model" : "disconnected");
		const thinkLevel = state.sessionState?.thinkingLevel ?? "off";
		const line2Right = `${ANSI.fgGray}${modelId} • ${thinkLevel}${ANSI.reset}`;
		const line2 = alignLeftRight(line2Left, line2Right, cols);

		return [line1, line2];
	}

	private buildTranscriptLines(state: RenderState, cols: number): string[] {
		const lines: string[] = [];
		const contentW = Math.max(20, cols - 4);

		if (state.items.length === 0) {
			const host = state.transport.host ?? "local";
			const cwd = state.transport.cwd ?? ".";
			lines.push("");
			lines.push(
				` ${ANSI.fgSoftCyan}SSH Remote Session${ANSI.reset} ${ANSI.fgGray}· ${host}:${cwd}${ANSI.reset}`,
			);
			lines.push(
				` ${ANSI.fgGray}escape interrupt · ctrl+p model · shift+tab thinking · / commands · ! bash${ANSI.reset}`,
			);
			lines.push(
				` ${ANSI.fgGray}Server-hosted: LLM requests, auth, sessions, skills & tools run on ${host}.${ANSI.reset}`,
			);
			lines.push(
				` ${ANSI.fgGray}Use /resume to switch remote sessions, /ssh to switch hosts, /local to return.${ANSI.reset}`,
			);
			lines.push("");
			return lines;
		}

		for (const item of state.items) {
			if (item.kind === "user") {
				lines.push("");
				const rawLines = item.text.split("\n");
				for (let li = 0; li < rawLines.length; li++) {
					const wrapped = wrapAnsiLine(rawLines[li] ?? "", contentW);
					for (let wi = 0; wi < wrapped.length; wi++) {
						const prefix = li === 0 && wi === 0 ? `${ANSI.fgSoftGreen}›${ANSI.reset} ` : "  ";
						lines.push(` ${prefix}${ANSI.fgBrightWhite}${wrapped[wi]}${ANSI.reset}`);
					}
				}
			} else if (item.kind === "assistant") {
				lines.push("");
				if (item.thinking && state.showThinking) {
					const thinkLines = item.thinking.trim().split("\n");
					const preview = thinkLines.slice(-10);
					lines.push(` ${ANSI.dim}${ANSI.italic}${ANSI.fgGray}thinking (${thinkLines.length} lines)${ANSI.reset}`);
					for (const tl of preview) {
						for (const w of wrapAnsiLine(tl, contentW - 2)) {
							lines.push(` ${ANSI.dim}${ANSI.italic}${ANSI.fgGray}│ ${w}${ANSI.reset}`);
						}
					}
				}
				if (item.text) {
					for (const ml of renderMarkdownLines(item.text, contentW)) {
						lines.push(` ${ml}`);
					}
				}
				if (item.streaming) {
					lines.push(` ${ANSI.fgGray}${SPINNER[state.spinnerFrame % SPINNER.length]}${ANSI.reset}`);
				}
				if (item.error) {
					for (const w of wrapAnsiLine(`Error: ${item.error}`, contentW)) {
						lines.push(` ${ANSI.fgRed}${w}${ANSI.reset}`);
					}
				}
			} else if (item.kind === "tool") {
				const icon =
					item.status === "running"
						? `${ANSI.fgSoftYellow}${SPINNER[state.spinnerFrame % SPINNER.length]}${ANSI.reset}`
						: item.status === "error"
							? `${ANSI.fgRed}✗${ANSI.reset}`
							: `${ANSI.fgSoftGreen}✓${ANSI.reset}`;
				const dur = item.durationMs !== undefined ? ` ${ANSI.fgGray}(${item.durationMs}ms)${ANSI.reset}` : "";
				const header = ` ${icon} ${ANSI.fgSoftYellow}${item.toolName}${ANSI.reset} ${ANSI.fgGray}${truncateToWidth(item.argsSummary, Math.max(10, contentW - item.toolName.length - 14))}${ANSI.reset}${dur}`;
				lines.push(header);
				if (item.output.trim()) {
					const outLines = item.output.replace(/\r\n/g, "\n").split("\n");
					const maxPreview = item.status === "error" ? 12 : 6;
					const shown = outLines.slice(0, maxPreview);
					for (const ol of shown) {
						lines.push(`   ${ANSI.fgGray}│ ${truncateToWidth(ol, Math.max(10, contentW - 4))}${ANSI.reset}`);
					}
					if (outLines.length > maxPreview) {
						lines.push(`   ${ANSI.fgGray}│ … (${outLines.length - maxPreview} more lines)${ANSI.reset}`);
					}
				}
			} else if (item.kind === "system") {
				const color =
					item.level === "error" ? ANSI.fgRed : item.level === "warn" ? ANSI.fgSoftYellow : ANSI.fgGray;
				for (const raw of item.text.split("\n")) {
					for (const w of wrapAnsiLine(raw, contentW)) {
						lines.push(` ${color}${w}${ANSI.reset}`);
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
		const boxW = Math.min(cols - 4, Math.max(48, Math.floor(cols * 0.76)));
		const innerW = boxW - 4;
		const boxLines: string[] = [];
		let cursorInBox: { rowOffset: number; colOffset: number } | undefined;

		const titleStr = ` ${modal.title} `;
		const topFill = Math.max(1, boxW - 3 - displayWidth(titleStr));
		boxLines.push(
			`${ANSI.bgModal}${ANSI.fgMutedBlue}╭─${ANSI.fgSoftPurple}${titleStr}${ANSI.fgMutedBlue}${"─".repeat(topFill)}╮${ANSI.reset}`,
		);

		if (modal.kind === "select") {
			const query = (modal.filterQuery ?? "").trim().toLowerCase();
			const filtered = query ? modal.options.filter((opt) => opt.toLowerCase().includes(query)) : modal.options;
			const safeIdx = filtered.length > 0 ? Math.max(0, Math.min(modal.selectedIndex, filtered.length - 1)) : 0;

			if (modal.searchable) {
				const qDisplay = modal.filterQuery ? modal.filterQuery : `${ANSI.fgGray}type to filter...${ANSI.reset}`;
				const countTag = `${ANSI.fgGray}(${filtered.length}/${modal.options.length})${ANSI.reset}`;
				const rowOffset = boxLines.length;
				const searchLine = `> ${qDisplay}  ${countTag}`;
				boxLines.push(
					`${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.fgWhite} ${padRightToWidth(truncateToWidth(searchLine, innerW), innerW)} ${ANSI.fgMutedBlue}│${ANSI.reset}`,
				);
				cursorInBox = {
					rowOffset,
					colOffset: 4 + Math.min(Math.max(0, innerW - 10), displayWidth(modal.filterQuery ?? "")),
				};
			}

			if (filtered.length === 0) {
				boxLines.push(
					`${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.fgGray} ${padRightToWidth("  (no matching items)", innerW)} ${ANSI.fgMutedBlue}│${ANSI.reset}`,
				);
			} else {
				const maxItems = Math.min(filtered.length, Math.max(4, rows - 12));
				const start = Math.max(0, Math.min(safeIdx - Math.floor(maxItems / 2), filtered.length - maxItems));
				const slice = filtered.slice(start, start + maxItems);
				for (let i = 0; i < slice.length; i++) {
					const absIdx = start + i;
					const selected = absIdx === safeIdx;
					const label = truncateToWidth(slice[i] ?? "", innerW - 2);
					const rowStyle = selected ? `${ANSI.bgModal}${ANSI.fgSoftPurple}` : `${ANSI.bgModal}${ANSI.fgWhite}`;
					const prefix = selected ? "→ " : "  ";
					boxLines.push(
						`${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.reset}${rowStyle} ${padRightToWidth(prefix + label, innerW)} ${ANSI.reset}${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.reset}`,
					);
				}
			}
			const hint = modal.searchable
				? "type to filter · ↑↓ navigate · enter select · esc cancel"
				: "↑↓ navigate · enter select · esc cancel";
			boxLines.push(
				`${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.fgGray} ${padRightToWidth(hint, innerW)} ${ANSI.fgMutedBlue}│${ANSI.reset}`,
			);
		} else if (modal.kind === "confirm") {
			for (const ml of wrapAnsiLine(modal.message, innerW).slice(0, 6)) {
				boxLines.push(
					`${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.fgWhite} ${padRightToWidth(ml, innerW)} ${ANSI.fgMutedBlue}│${ANSI.reset}`,
				);
			}
			const yesBtn = modal.selectedYes
				? `${ANSI.fgSoftPurple}[ Yes ]${ANSI.reset}`
				: `${ANSI.fgGray}  Yes  ${ANSI.reset}`;
			const noBtn = !modal.selectedYes
				? `${ANSI.fgSoftPurple}[ No ]${ANSI.reset}`
				: `${ANSI.fgGray}  No  ${ANSI.reset}`;
			const btnRow = `${yesBtn}   ${noBtn}   ${ANSI.fgGray}(←/→ or y/n, enter)${ANSI.reset}`;
			boxLines.push(
				`${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.bgModal} ${padRightToWidth(btnRow, innerW)} ${ANSI.fgMutedBlue}│${ANSI.reset}`,
			);
		} else if (modal.kind === "input") {
			const val = modal.value;
			const displayVal = val.length > 0 ? val : `${ANSI.fgGray}${modal.placeholder ?? ""}${ANSI.reset}`;
			const rowOffset = boxLines.length;
			boxLines.push(
				`${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.fgWhite} > ${padRightToWidth(truncateToWidth(displayVal, innerW - 2), innerW - 2)} ${ANSI.fgMutedBlue}│${ANSI.reset}`,
			);
			cursorInBox = { rowOffset, colOffset: 4 + Math.min(innerW - 3, displayWidth(val)) };
			boxLines.push(
				`${ANSI.bgModal}${ANSI.fgMutedBlue}│${ANSI.fgGray} ${padRightToWidth("enter submit · esc cancel", innerW)} ${ANSI.fgMutedBlue}│${ANSI.reset}`,
			);
		}

		boxLines.push(`${ANSI.bgModal}${ANSI.fgMutedBlue}╰${"─".repeat(boxW - 2)}╯${ANSI.reset}`);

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

function alignLeftRight(left: string, right: string, cols: number): string {
	const lw = displayWidth(left);
	const rw = displayWidth(right);
	if (!right) return truncateToWidth(left, cols);
	if (lw + rw + 2 <= cols) {
		return `${left}${" ".repeat(cols - lw - rw)}${right}`;
	}
	return truncateToWidth(`${left}  ${right}`, cols);
}

function formatCompactTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
	return String(n);
}
