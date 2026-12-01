import { codePointWidth } from "./ansi.ts";

export interface EditorLayout {
	lines: string[];
	cursorRow: number;
	cursorCol: number;
}

/**
 * Local zero-latency multiline terminal text editor.
 * Supports CJK/UTF-8 editing, cursor navigation, word deletion, kill/yank shortcuts,
 * bracketed paste, prompt history, and slash-command tab completion.
 */
export class LineEditor {
	private text = "";
	private cursor = 0; // UTF-16 code unit offset, always aligned to code point boundary
	private readonly history: string[] = [];
	private historyIndex = -1;
	private historyDraft = "";

	get value(): string {
		return this.text;
	}

	get cursorIndex(): number {
		return this.cursor;
	}

	setValue(value: string): void {
		this.text = value.replace(/\r\n?/g, "\n");
		this.cursor = this.text.length;
		this.historyIndex = -1;
	}

	clear(): void {
		this.text = "";
		this.cursor = 0;
		this.historyIndex = -1;
		this.historyDraft = "";
	}

	insert(str: string): void {
		if (!str) return;
		const normalized = str.replace(/\r\n?/g, "\n");
		this.text = this.text.slice(0, this.cursor) + normalized + this.text.slice(this.cursor);
		this.cursor += normalized.length;
		this.historyIndex = -1;
	}

	insertNewline(): void {
		this.insert("\n");
	}

	backspace(): void {
		if (this.cursor === 0) return;
		const prev = this.prevCodePointIndex(this.cursor);
		this.text = this.text.slice(0, prev) + this.text.slice(this.cursor);
		this.cursor = prev;
	}

	deleteForward(): void {
		if (this.cursor >= this.text.length) return;
		const next = this.nextCodePointIndex(this.cursor);
		this.text = this.text.slice(0, this.cursor) + this.text.slice(next);
	}

	deleteWordBackward(): void {
		if (this.cursor === 0) return;
		let pos = this.cursor;
		while (pos > 0 && /\s/.test(this.text[pos - 1]!)) pos--;
		while (pos > 0 && !/\s/.test(this.text[pos - 1]!)) pos--;
		this.text = this.text.slice(0, pos) + this.text.slice(this.cursor);
		this.cursor = pos;
	}

	killToLineEnd(): void {
		const nl = this.text.indexOf("\n", this.cursor);
		if (nl === -1) {
			this.text = this.text.slice(0, this.cursor);
		} else if (nl === this.cursor) {
			this.text = this.text.slice(0, this.cursor) + this.text.slice(this.cursor + 1);
		} else {
			this.text = this.text.slice(0, this.cursor) + this.text.slice(nl);
		}
	}

	killToLineStart(): void {
		const nl = this.text.lastIndexOf("\n", this.cursor - 1);
		const start = nl === -1 ? 0 : nl + 1;
		this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
		this.cursor = start;
	}

	moveLeft(): void {
		if (this.cursor > 0) this.cursor = this.prevCodePointIndex(this.cursor);
	}

	moveRight(): void {
		if (this.cursor < this.text.length) this.cursor = this.nextCodePointIndex(this.cursor);
	}

	moveWordLeft(): void {
		let pos = this.cursor;
		while (pos > 0 && /\s/.test(this.text[pos - 1]!)) pos--;
		while (pos > 0 && !/\s/.test(this.text[pos - 1]!)) pos--;
		this.cursor = pos;
	}

	moveWordRight(): void {
		let pos = this.cursor;
		while (pos < this.text.length && !/\s/.test(this.text[pos]!)) pos++;
		while (pos < this.text.length && /\s/.test(this.text[pos]!)) pos++;
		this.cursor = pos;
	}

	moveLineStart(): void {
		const nl = this.text.lastIndexOf("\n", this.cursor - 1);
		this.cursor = nl === -1 ? 0 : nl + 1;
	}

	moveLineEnd(): void {
		const nl = this.text.indexOf("\n", this.cursor);
		this.cursor = nl === -1 ? this.text.length : nl;
	}

	moveUpOrHistory(): void {
		const currentLineStart = this.text.lastIndexOf("\n", this.cursor - 1);
		if (currentLineStart !== -1) {
			// Move to previous line in multiline input
			const col = this.cursor - (currentLineStart + 1);
			const prevLineStart = this.text.lastIndexOf("\n", currentLineStart - 1) + 1;
			const prevLineLen = currentLineStart - prevLineStart;
			this.cursor = prevLineStart + Math.min(col, prevLineLen);
			return;
		}
		// On first line: recall previous history entry
		if (this.history.length === 0) return;
		if (this.historyIndex === -1) {
			this.historyDraft = this.text;
			this.historyIndex = this.history.length - 1;
		} else if (this.historyIndex > 0) {
			this.historyIndex--;
		}
		this.text = this.history[this.historyIndex] ?? "";
		this.cursor = this.text.length;
	}

	moveDownOrHistory(): void {
		const nextNl = this.text.indexOf("\n", this.cursor);
		if (nextNl !== -1) {
			const currentLineStart = this.text.lastIndexOf("\n", this.cursor - 1) + 1;
			const col = this.cursor - currentLineStart;
			const afterNextNl = this.text.indexOf("\n", nextNl + 1);
			const nextLineEnd = afterNextNl === -1 ? this.text.length : afterNextNl;
			const nextLineLen = nextLineEnd - (nextNl + 1);
			this.cursor = nextNl + 1 + Math.min(col, nextLineLen);
			return;
		}
		if (this.historyIndex === -1) return;
		if (this.historyIndex < this.history.length - 1) {
			this.historyIndex++;
			this.text = this.history[this.historyIndex] ?? "";
		} else {
			this.historyIndex = -1;
			this.text = this.historyDraft;
		}
		this.cursor = this.text.length;
	}

	submit(): string {
		const submitted = this.text;
		if (submitted.trim().length > 0 && this.history[this.history.length - 1] !== submitted) {
			this.history.push(submitted);
			if (this.history.length > 200) this.history.shift();
		}
		this.clear();
		return submitted;
	}

	/**
	 * Attempts slash-command completion when the current buffer starts with `/`.
	 * Returns matched candidates (if multiple) or applies completion directly.
	 */
	completeSlashCommand(commands: string[]): string[] {
		if (!this.text.startsWith("/") || this.text.includes(" ") || this.text.includes("\n")) {
			return [];
		}
		const prefix = this.text.toLowerCase();
		const matches = commands.filter((c) => c.toLowerCase().startsWith(prefix));
		if (matches.length === 1) {
			this.text = `${matches[0]} `;
			this.cursor = this.text.length;
		} else if (matches.length > 1) {
			const common = longestCommonPrefix(matches);
			if (common.length > this.text.length) {
				this.text = common;
				this.cursor = this.text.length;
			}
		}
		return matches;
	}

	/**
	 * Computes soft-wrapped visual lines and exact (row, col) cell coordinates for
	 * hardware cursor positioning in the terminal.
	 */
	layout(width: number): EditorLayout {
		const maxW = Math.max(4, width);
		const lines: string[] = [];
		let line = "";
		let lineW = 0;
		let cursorRow = 0;
		let cursorCol = 0;
		let cursorFound = false;

		let i = 0;
		while (i <= this.text.length) {
			if (!cursorFound && i === this.cursor) {
				cursorRow = lines.length;
				cursorCol = lineW;
				cursorFound = true;
			}
			if (i === this.text.length) break;

			const cp = this.text.codePointAt(i)!;
			const charLen = cp > 0xffff ? 2 : 1;
			const ch = this.text.slice(i, i + charLen);
			i += charLen;

			if (ch === "\n") {
				lines.push(line);
				line = "";
				lineW = 0;
				continue;
			}

			const cw = ch === "\t" ? 2 : codePointWidth(cp);
			const rendered = ch === "\t" ? "  " : ch;
			if (lineW + cw > maxW && lineW > 0) {
				lines.push(line);
				line = rendered;
				lineW = cw;
			} else {
				line += rendered;
				lineW += cw;
			}
		}
		lines.push(line);

		if (!cursorFound) {
			cursorRow = lines.length - 1;
			cursorCol = lineW;
		}

		return { lines, cursorRow, cursorCol };
	}

	private prevCodePointIndex(index: number): number {
		if (index <= 0) return 0;
		const low = this.text.charCodeAt(index - 1);
		if (index >= 2 && low >= 0xdc00 && low <= 0xdfff) {
			const high = this.text.charCodeAt(index - 2);
			if (high >= 0xd800 && high <= 0xdbff) return index - 2;
		}
		return index - 1;
	}

	private nextCodePointIndex(index: number): number {
		if (index >= this.text.length) return this.text.length;
		const cp = this.text.codePointAt(index)!;
		return index + (cp > 0xffff ? 2 : 1);
	}
}

function longestCommonPrefix(values: string[]): string {
	if (values.length === 0) return "";
	let prefix = values[0]!;
	for (let i = 1; i < values.length; i++) {
		const v = values[i]!;
		let j = 0;
		while (j < prefix.length && j < v.length && prefix[j] === v[j]) j++;
		prefix = prefix.slice(0, j);
		if (!prefix) break;
	}
	return prefix;
}
