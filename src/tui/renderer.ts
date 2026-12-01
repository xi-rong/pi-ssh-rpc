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

export interface SelectOptionItem {
	/** Primary display label (left column). */
	label: string;
	/** Optional right-aligned dim metadata (e.g. "11m ago · 11 msgs" or "openai-codex"). */
	meta?: string;
	/** Value returned to onResolve (defaults to label). */
	value?: string;
	/** Marks active/current item with a subtle dot. */
	active?: boolean;
	/** Extra searchable text (e.g. provider name or path). */
	searchText?: string;
}

export type ActiveModal =
	| {
			kind: "select";
			title: string;
			subtitle?: string;
			options: Array<string | SelectOptionItem>;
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

export function normalizeSelectOption(opt: string | SelectOptionItem): SelectOptionItem {
	return typeof opt === "string" ? { label: opt, value: opt } : { ...opt, value: opt.value ?? opt.label };
}

export function filterSelectOptions(options: Array<string | SelectOptionItem>, query: string): SelectOptionItem[] {
	const normalized = options.map(normalizeSelectOption);
	const q = query.trim().toLowerCase();
	if (!q) return normalized;
	return normalized.filter((item) => {
		const hay = `${item.label} ${item.meta ?? ""} ${item.searchText ?? ""}`.toLowerCase();
		return hay.includes(q);
	});
}

/**
 * Full-screen synchronized-output terminal renderer matching official Pi & Codex CLI:
 * - 100% native transparent terminal background (zero black modal boxes or heavy color blocks)
 * - Bottom-docked inline panels between two clean horizontal rules for `/resume`, `/model`,
 *   `/skills`, `/ssh`, `confirm`, and `input` (identical to official Pi's `ctx.ui.select()`!)
 * - Two-column right-aligned metadata in all pickers
 * - Clean Pi-style 2-line bottom footer + minimal subtle top SSH indicator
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

		// 1. Clean transparent top SSH status line + hairline separator (no heavy bg strip!)
		const headerLines = this.buildHeaderLines(state, cols);

		// 2. Extension widgets (above dock)
		const widgetLines: string[] = [];
		if (!state.modal) {
			for (const [, widget] of state.extensionWidgets) {
				if (widget.placement === "aboveEditor") {
					for (const wl of widget.lines.slice(0, 5)) {
						widgetLines.push(` ${ANSI.fgMutedBlue}│${ANSI.reset} ${truncateToWidth(wl, cols - 4)}`);
					}
				}
			}
		}

		// 3. Pending queue banner
		const queueLines: string[] = [];
		if (!state.modal && (state.steeringQueue.length > 0 || state.followUpQueue.length > 0)) {
			const parts: string[] = [];
			if (state.steeringQueue.length > 0) parts.push(`steer(${state.steeringQueue.length})`);
			if (state.followUpQueue.length > 0) parts.push(`followUp(${state.followUpQueue.length})`);
			queueLines.push(` ${ANSI.fgSoftYellow}queued: ${parts.join(", ")} (esc to clear)${ANSI.reset}`);
		}

		// 4. Bottom Dock: EITHER inline Pi/Codex-style interactive panel (when modal is active)
		//    OR the standard Pi two-divider input dock (+ optional slash dropdown below!)
		let dockLines: string[];
		let cursorOffsetInDock: { row: number; col: number } | null = null;

		if (state.modal) {
			const panel = this.buildInlineModalDock(state.modal, cols, rows);
			dockLines = panel.lines;
			cursorOffsetInDock = panel.cursor;
		} else {
			const inputDock = this.buildEditorDock(state, editor, cols, rows);
			dockLines = inputDock.lines;
			cursorOffsetInDock = inputDock.cursor;
		}

		// 5. Official Pi-style 2-line minimal footer
		const footerLines = this.buildFooterLines(state, cols);

		// 6. Transcript viewport height
		const fixedHeight =
			headerLines.length + widgetLines.length + queueLines.length + dockLines.length + footerLines.length;
		const viewportHeight = Math.max(3, rows - fixedHeight);
		this.lastViewportHeight = viewportHeight;

		// 7. Build transcript visual lines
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

		// 8. Assemble full frame buffer
		const frameLines: string[] = [
			...headerLines,
			...viewportLines,
			...widgetLines,
			...queueLines,
			...dockLines,
			...footerLines,
		];

		// 9. Compute exact 1-based hardware cursor coordinates
		const dockStartRow0 = headerLines.length + viewportLines.length + widgetLines.length + queueLines.length;
		const showCursor = cursorOffsetInDock !== null;
		const cursorRow1Based = cursorOffsetInDock ? dockStartRow0 + cursorOffsetInDock.row + 1 : 1;
		const cursorCol1Based = cursorOffsetInDock ? cursorOffsetInDock.col + 1 : 1;

		// 10. Atomic synchronized output (?2026)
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

	private buildHeaderLines(state: RenderState, cols: number): string[] {
		const statusDot = !state.connected
			? `${ANSI.fgRed}●${ANSI.reset}`
			: state.sessionState?.isStreaming
				? `${ANSI.fgSoftYellow}${SPINNER[state.spinnerFrame % SPINNER.length]}${ANSI.reset}`
				: `${ANSI.fgSoftGreen}●${ANSI.reset}`;

		const modeTag =
			state.transport.mode === "local"
				? `${ANSI.fgSoftGreen}local${ANSI.reset}`
				: state.transport.mode === "ssh-persist"
					? `${ANSI.fgSoftPurple}ssh·persist${ANSI.reset}`
					: `${ANSI.fgSoftCyan}ssh${ANSI.reset}`;

		const targetLabel =
			state.transport.mode === "local"
				? state.transport.cwd ?? "."
				: `${state.transport.host ?? ""}${state.transport.cwd ? `:${state.transport.cwd}` : ""}`;

		const left = ` ${statusDot} ${modeTag}  ${ANSI.fgWhite}${targetLabel}${ANSI.reset}`;
		const rightHint = state.embedded
			? `${ANSI.fgGray}/resume · /model · /skills · /local${ANSI.reset} `
			: `${ANSI.fgGray}/resume · /model · /skills · /ssh${ANSI.reset} `;

		return [
			alignLeftRight(left, rightHint, cols),
			`${ANSI.fgGray}${"─".repeat(cols)}${ANSI.reset}`,
		];
	}

	private buildEditorDock(
		state: RenderState,
		editor: LineEditor,
		cols: number,
		rows: number,
	): { lines: string[]; cursor: { row: number; col: number } } {
		const lines: string[] = [];

		// Subtle toast/hint line above the divider if present (never overlaps modals)
		if (state.statusToast) {
			lines.push(` ${ANSI.fgSoftYellow}${truncateToWidth(state.statusToast, cols - 2)}${ANSI.reset}`);
		} else if (state.completionHint) {
			lines.push(` ${ANSI.fgGray}${truncateToWidth(state.completionHint, cols - 2)}${ANSI.reset}`);
		}

		const isStreaming = Boolean(state.sessionState?.isStreaming);
		const ruleColor = !state.connected ? ANSI.fgRed : isStreaming ? ANSI.fgSoftYellow : ANSI.fgMutedBlue;
		const rule = `${ruleColor}${"─".repeat(cols)}${ANSI.reset}`;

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

		lines.push(rule);
		const editorStartRow = lines.length;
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
			lines.push(`${gutter}${content}`);
		}
		lines.push(rule);

		// Native Pi-style `/` autocomplete dropdown rendered cleanly BELOW the bottom rule!
		if (state.slashSuggestions.length > 0) {
			const maxShown = Math.min(7, state.slashSuggestions.length);
			const start = Math.max(
				0,
				Math.min(state.slashSelectedIndex - Math.floor(maxShown / 2), state.slashSuggestions.length - maxShown),
			);
			const slice = state.slashSuggestions.slice(start, start + maxShown);
			const cmdColW = Math.min(20, Math.max(14, ...slice.map((s) => displayWidth(s.command) + 2)));
			for (let i = 0; i < slice.length; i++) {
				const absIdx = start + i;
				const item = slice[i]!;
				const isSel = absIdx === state.slashSelectedIndex;
				const prefix = isSel ? "→ " : "  ";
				const cmdPart = padRightToWidth(item.command, cmdColW);
				const descMax = Math.max(10, cols - 4 - cmdColW);
				const descPart = truncateToWidth(item.description, descMax);
				if (isSel) {
					lines.push(` ${ANSI.fgSoftPurple}${prefix}${cmdPart}${descPart}${ANSI.reset}`);
				} else {
					lines.push(` ${ANSI.fgWhite}${prefix}${cmdPart}${ANSI.fgGray}${descPart}${ANSI.reset}`);
				}
			}
			if (state.slashSuggestions.length > maxShown) {
				lines.push(` ${ANSI.fgGray}  (${state.slashSelectedIndex + 1}/${state.slashSuggestions.length})${ANSI.reset}`);
			}
		}

		return {
			lines,
			cursor: {
				row: editorStartRow + (layout.cursorRow - inputScrollTop),
				col: 2 + layout.cursorCol,
			},
		};
	}

	/**
	 * Official Pi & Codex CLI style inline bottom-docked panel.
	 * Uses the terminal's own transparent background, clean horizontal rules,
	 * and crisp two-column alignment (zero ugly floating black boxes!).
	 */
	private buildInlineModalDock(
		modal: ActiveModal,
		cols: number,
		rows: number,
	): { lines: string[]; cursor: { row: number; col: number } | null } {
		const rule = `${ANSI.fgMutedBlue}${"─".repeat(cols)}${ANSI.reset}`;
		const lines: string[] = [rule, ""];
		let cursor: { row: number; col: number } | null = null;

		if (modal.kind === "select") {
			const filtered = filterSelectOptions(modal.options, modal.filterQuery ?? "");
			const safeIdx = filtered.length > 0 ? Math.max(0, Math.min(modal.selectedIndex, filtered.length - 1)) : 0;

			// Header line: title on left (soft purple like official Pi), match count on right (dim gray)
			const titleLeft = ` ${ANSI.fgSoftPurple}${modal.title}${ANSI.reset}`;
			const countRight = modal.searchable
				? `${ANSI.fgGray}${filtered.length}/${modal.options.length} ${ANSI.reset}`
				: modal.subtitle
					? `${ANSI.fgGray}${modal.subtitle} ${ANSI.reset}`
					: "";
			lines.push(alignLeftRight(titleLeft, countRight, cols));

			// Clean Codex/Pi-style search prompt line (only when searchable)
			if (modal.searchable) {
				const q = modal.filterQuery ?? "";
				const searchRow = lines.length;
				const qDisplay = q.length > 0 ? `${ANSI.fgBrightWhite}${q}${ANSI.reset}` : `${ANSI.fgGray}Type to filter...${ANSI.reset}`;
				lines.push(` ${ANSI.fgGray}>${ANSI.reset} ${qDisplay}`);
				cursor = {
					row: searchRow,
					col: 3 + Math.min(Math.max(0, cols - 6), displayWidth(q)),
				};
			}

			lines.push("");

			if (filtered.length === 0) {
				lines.push(`   ${ANSI.fgGray}No matching items${ANSI.reset}`);
			} else {
				const maxItems = Math.min(filtered.length, Math.max(5, Math.min(12, Math.floor(rows * 0.45))));
				const start = Math.max(0, Math.min(safeIdx - Math.floor(maxItems / 2), filtered.length - maxItems));
				const slice = filtered.slice(start, start + maxItems);

				for (let i = 0; i < slice.length; i++) {
					const absIdx = start + i;
					const item = slice[i]!;
					const isSel = absIdx === safeIdx;
					const pointer = isSel ? `${ANSI.fgSoftPurple}→${ANSI.reset}` : " ";
					const activeDot = item.active ? `${ANSI.fgSoftGreen}●${ANSI.reset} ` : "";
					const metaStr = item.meta ? `${ANSI.fgGray}${item.meta}${ANSI.reset} ` : "";
					const metaW = item.meta ? displayWidth(item.meta) + 3 : 0;
					const maxLabelW = Math.max(12, cols - 5 - (item.active ? 2 : 0) - metaW);
					const truncatedLabel = truncateToWidth(item.label, maxLabelW);
					const styledLabel = isSel
						? `${ANSI.fgSoftPurple}${truncatedLabel}${ANSI.reset}`
						: `${ANSI.fgWhite}${truncatedLabel}${ANSI.reset}`;
					const leftPart = ` ${pointer} ${activeDot}${styledLabel}`;
					lines.push(alignLeftRight(leftPart, metaStr, cols));
				}

				if (filtered.length > maxItems) {
					lines.push(`   ${ANSI.fgGray}(${safeIdx + 1}/${filtered.length})${ANSI.reset}`);
				}
			}

			lines.push("");
			const hint = modal.searchable
				? " ↑↓ navigate · type to search · enter select · esc cancel"
				: " ↑↓ navigate · enter select · esc cancel";
			lines.push(`${ANSI.fgGray}${hint}${ANSI.reset}`);
		} else if (modal.kind === "confirm") {
			lines.push(` ${ANSI.fgSoftPurple}${modal.title}${ANSI.reset}`);
			lines.push("");
			for (const ml of wrapAnsiLine(modal.message, Math.max(20, cols - 4)).slice(0, 6)) {
				lines.push(` ${ANSI.fgWhite}${ml}${ANSI.reset}`);
			}
			lines.push("");
			const yesBtn = modal.selectedYes
				? `${ANSI.fgSoftPurple}→ Yes${ANSI.reset}`
				: `${ANSI.fgGray}  Yes${ANSI.reset}`;
			const noBtn = !modal.selectedYes
				? `${ANSI.fgSoftPurple}→ No${ANSI.reset}`
				: `${ANSI.fgGray}  No${ANSI.reset}`;
			lines.push(` ${yesBtn}    ${noBtn}    ${ANSI.fgGray}(←/→ or y/n · enter confirm · esc cancel)${ANSI.reset}`);
		} else if (modal.kind === "input") {
			lines.push(` ${ANSI.fgSoftPurple}${modal.title}${ANSI.reset}`);
			lines.push("");
			const val = modal.value;
			const inputRow = lines.length;
			const displayVal = val.length > 0 ? `${ANSI.fgBrightWhite}${val}${ANSI.reset}` : `${ANSI.fgGray}${modal.placeholder ?? ""}${ANSI.reset}`;
			lines.push(` ${ANSI.fgGray}>${ANSI.reset} ${truncateToWidth(displayVal, Math.max(10, cols - 4))}`);
			cursor = {
				row: inputRow,
				col: 3 + Math.min(Math.max(0, cols - 5), displayWidth(val)),
			};
			lines.push("");
			lines.push(` ${ANSI.fgGray}enter submit · esc cancel${ANSI.reset}`);
		}

		lines.push(rule);
		return { lines, cursor };
	}

	private buildFooterLines(state: RenderState, cols: number): string[] {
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
		const line1Left = ` ${ANSI.fgGray}${location}${sessName}${ANSI.reset}`;
		const line1Right = extParts.length > 0 ? `${ANSI.fgSoftCyan}${extParts.join(" · ")}${ANSI.reset} ` : "";
		const line1 = alignLeftRight(line1Left, line1Right, cols);

		const costStr = `$${(state.sessionStats?.cost ?? 0).toFixed(3)}`;
		const ctxUsage = state.sessionStats?.contextUsage;
		const ctxStr = ctxUsage
			? `${ctxUsage.percent !== null ? `${ctxUsage.percent.toFixed(1)}%` : "?"}/${formatCompactTokens(ctxUsage.contextWindow)}`
			: "";
		const line2Left = ` ${ANSI.fgGray}${[costStr, ctxStr].filter(Boolean).join("  ")}${ANSI.reset}`;

		const modelId = state.sessionState?.model?.id ?? (state.connected ? "no model" : "disconnected");
		const thinkLevel = state.sessionState?.thinkingLevel ?? "off";
		const line2Right = `${ANSI.fgGray}${modelId} • ${thinkLevel}${ANSI.reset} `;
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
			lines.push(` ${ANSI.fgSoftCyan}SSH Remote Session${ANSI.reset} ${ANSI.fgGray}· ${host}:${cwd}${ANSI.reset}`);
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
