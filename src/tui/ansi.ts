/**
 * Zero-dependency ANSI styling, CJK-aware display width calculation,
 * ANSI-preserving line wrapping, and lightweight Markdown-to-ANSI rendering.
 */

const ANSI_REGEX = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;

export const ANSI = {
	reset: "\x1b[0m",
	bold: "\x1b[1m",
	dim: "\x1b[2m",
	italic: "\x1b[3m",
	underline: "\x1b[4m",
	inverse: "\x1b[7m",
	fgBlack: "\x1b[30m",
	fgRed: "\x1b[31m",
	fgGreen: "\x1b[32m",
	fgYellow: "\x1b[33m",
	fgBlue: "\x1b[34m",
	fgMagenta: "\x1b[35m",
	fgCyan: "\x1b[36m",
	fgWhite: "\x1b[37m",
	fgGray: "\x1b[90m",
	fgBrightCyan: "\x1b[96m",
	fgBrightGreen: "\x1b[92m",
	fgBrightYellow: "\x1b[93m",
	fgBrightRed: "\x1b[91m",
	fgBrightWhite: "\x1b[97m",
	fgMutedBlue: "\x1b[38;5;68m",
	fgSoftCyan: "\x1b[38;5;110m",
	fgSoftPurple: "\x1b[38;5;176m",
	fgSoftGreen: "\x1b[38;5;114m",
	fgSoftYellow: "\x1b[38;5;222m",
	bgBlue: "\x1b[44m",
	bgCyan: "\x1b[46m",
	bgGreen: "\x1b[42m",
	bgMagenta: "\x1b[45m",
	bgDarkGray: "\x1b[48;5;236m",
	bgHeader: "\x1b[48;5;235m",
	bgModal: "\x1b[48;5;234m",
	bgSelected: "\x1b[48;5;24m",
} as const;

export function stripAnsi(text: string): string {
	return text.replace(ANSI_REGEX, "");
}

/**
 * Returns terminal cell width (0, 1, or 2) for a Unicode code point.
 * Covers East Asian Wide/Fullwidth (CJK), Hangul, Emoji, and combining marks.
 */
export function codePointWidth(cp: number): number {
	if (cp === 0 || cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
	// Combining diacritical marks & variation selectors / ZWJ
	if (
		(cp >= 0x0300 && cp <= 0x036f) ||
		(cp >= 0x1ab0 && cp <= 0x1aff) ||
		(cp >= 0x1dc0 && cp <= 0x1dff) ||
		(cp >= 0x200b && cp <= 0x200f) ||
		(cp >= 0x202a && cp <= 0x202e) ||
		(cp >= 0x20d0 && cp <= 0x20ff) ||
		(cp >= 0xfe00 && cp <= 0xfe0f) ||
		(cp >= 0xfe20 && cp <= 0xfe2f) ||
		(cp >= 0xe0100 && cp <= 0xe01ef)
	) {
		return 0;
	}
	// East Asian Wide / Fullwidth & Emoji blocks
	if (
		(cp >= 0x1100 && cp <= 0x115f) ||
		cp === 0x2329 ||
		cp === 0x232a ||
		(cp >= 0x2e80 && cp <= 0x303e) ||
		(cp >= 0x3040 && cp <= 0xa4cf) ||
		(cp >= 0xac00 && cp <= 0xd7a3) ||
		(cp >= 0xf900 && cp <= 0xfaff) ||
		(cp >= 0xfe10 && cp <= 0xfe19) ||
		(cp >= 0xfe30 && cp <= 0xfe6f) ||
		(cp >= 0xff01 && cp <= 0xff60) ||
		(cp >= 0xffe0 && cp <= 0xffe6) ||
		(cp >= 0x1f300 && cp <= 0x1faef) ||
		(cp >= 0x20000 && cp <= 0x3fffd)
	) {
		return 2;
	}
	return 1;
}

export function displayWidth(text: string): number {
	const plain = stripAnsi(text);
	let width = 0;
	for (const ch of plain) {
		const cp = ch.codePointAt(0);
		if (cp !== undefined) {
			width += codePointWidth(cp);
		}
	}
	return width;
}

export function truncateToWidth(text: string, maxWidth: number, ellipsis = "…"): string {
	if (maxWidth <= 0) return "";
	if (displayWidth(text) <= maxWidth) return text;

	const ellipsisW = displayWidth(ellipsis);
	const limit = Math.max(0, maxWidth - ellipsisW);
	let out = "";
	let width = 0;
	let i = 0;
	while (i < text.length) {
		if (text[i] === "\x1b" && text[i + 1] === "[") {
			const match = text.slice(i).match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
			if (match) {
				out += match[0];
				i += match[0].length;
				continue;
			}
		}
		const cp = text.codePointAt(i)!;
		const charLen = cp > 0xffff ? 2 : 1;
		const cw = codePointWidth(cp);
		if (width + cw > limit) break;
		out += text.slice(i, i + charLen);
		width += cw;
		i += charLen;
	}
	return `${out}${ANSI.reset}${ellipsis}`;
}

export function padRightToWidth(text: string, targetWidth: number): string {
	const w = displayWidth(text);
	if (w >= targetWidth) return text;
	return text + " ".repeat(targetWidth - w);
}

/**
 * Wraps a single line (potentially containing ANSI SGR codes and wide CJK characters)
 * to fit within `maxWidth` terminal columns, preserving active ANSI style across wraps.
 */
export function wrapAnsiLine(line: string, maxWidth: number): string[] {
	if (maxWidth <= 1) return [line];
	if (line.length === 0) return [""];

	const result: string[] = [];
	let current = "";
	let width = 0;
	let activeStyle = "";
	let i = 0;

	while (i < line.length) {
		if (line[i] === "\x1b" && line[i + 1] === "[") {
			const match = line.slice(i).match(/^\x1b\[[0-9;?]*[ -/]*[@-~]/);
			if (match) {
				const seq = match[0];
				current += seq;
				if (seq === ANSI.reset || seq === "\x1b[m") {
					activeStyle = "";
				} else if (seq.endsWith("m")) {
					activeStyle += seq;
				}
				i += seq.length;
				continue;
			}
		}

		const cp = line.codePointAt(i)!;
		const charLen = cp > 0xffff ? 2 : 1;
		const ch = line.slice(i, i + charLen);
		const cw = ch === "\t" ? 2 : codePointWidth(cp);
		const rendered = ch === "\t" ? "  " : ch;

		if (width + cw > maxWidth && width > 0) {
			result.push(activeStyle ? `${current}${ANSI.reset}` : current);
			current = activeStyle + rendered;
			width = cw;
		} else {
			current += rendered;
			width += cw;
		}
		i += charLen;
	}

	result.push(activeStyle ? `${current}${ANSI.reset}` : current);
	return result;
}

/**
 * Renders lightweight Markdown (including aligned CJK-aware tables!) into ANSI-styled lines.
 */
export function renderMarkdownLines(markdown: string, maxWidth: number): string[] {
	const rawLines = markdown.replace(/\r\n/g, "\n").split("\n");
	const out: string[] = [];
	let inCodeFence = false;
	let codeLang = "";

	for (let idx = 0; idx < rawLines.length; idx++) {
		const raw = rawLines[idx]!;
		const fenceMatch = raw.match(/^```([a-zA-Z0-9_+-]*)\s*$/);
		if (fenceMatch) {
			if (!inCodeFence) {
				inCodeFence = true;
				codeLang = fenceMatch[1] ?? "";
				const label = codeLang ? ` ${codeLang} ` : "";
				const ruleLen = Math.max(4, Math.min(maxWidth - 4, 36) - label.length);
				out.push(`${ANSI.fgGray}┌─${ANSI.fgSoftCyan}${label}${ANSI.fgGray}${"─".repeat(ruleLen)}${ANSI.reset}`);
			} else {
				inCodeFence = false;
				codeLang = "";
				out.push(`${ANSI.fgGray}└${"─".repeat(Math.max(4, Math.min(maxWidth - 3, 36)))}${ANSI.reset}`);
			}
			continue;
		}

		if (inCodeFence) {
			const codeWrapped = wrapAnsiLine(raw, Math.max(8, maxWidth - 2));
			for (const w of codeWrapped) {
				out.push(`${ANSI.fgGray}│ ${ANSI.fgWhite}${w}${ANSI.reset}`);
			}
			continue;
		}

		// Markdown table block detection: header row + separator row (`| --- | --- |`)
		if (
			raw.trim().startsWith("|") &&
			idx + 1 < rawLines.length &&
			isTableSeparatorLine(rawLines[idx + 1]!)
		) {
			const tableRows: string[][] = [parseTableRow(raw)];
			idx += 1; // skip separator row
			while (idx + 1 < rawLines.length && rawLines[idx + 1]!.trim().startsWith("|")) {
				idx += 1;
				tableRows.push(parseTableRow(rawLines[idx]!));
			}
			out.push(...renderTableRows(tableRows, maxWidth));
			continue;
		}

		// Headings (calm accent without heavy bolding, matching native Pi)
		const heading = raw.match(/^(#{1,4})\s+(.*)$/);
		if (heading) {
			const text = heading[2] ?? "";
			const styled = `${ANSI.fgSoftCyan}${text}${ANSI.reset}`;
			out.push(...wrapAnsiLine(styled, maxWidth));
			continue;
		}

		// Horizontal rule
		if (/^[-*_]{3,}\s*$/.test(raw)) {
			out.push(`${ANSI.fgGray}${"─".repeat(Math.max(8, Math.min(maxWidth, 60)))}${ANSI.reset}`);
			continue;
		}

		// Blockquote
		if (raw.startsWith("> ")) {
			const inner = formatInlineMarkdown(raw.slice(2));
			const wrapped = wrapAnsiLine(`${ANSI.italic}${ANSI.fgGray}${inner}${ANSI.reset}`, Math.max(8, maxWidth - 2));
			for (const w of wrapped) {
				out.push(`${ANSI.fgGray}▎ ${w}${ANSI.reset}`);
			}
			continue;
		}

		// Bullet lists
		const bullet = raw.match(/^(\s*)([-*+])\s+(.*)$/);
		if (bullet) {
			const indent = bullet[1] ?? "";
			const body = formatInlineMarkdown(bullet[3] ?? "");
			const styled = `${indent}${ANSI.fgSoftCyan}•${ANSI.reset} ${body}`;
			out.push(...wrapAnsiLine(styled, maxWidth));
			continue;
		}

		// Regular paragraph line
		const styled = formatInlineMarkdown(raw);
		out.push(...wrapAnsiLine(styled, maxWidth));
	}

	return out;
}

function isTableSeparatorLine(line: string): boolean {
	const trimmed = line.trim();
	if (!trimmed.includes("-")) return false;
	return /^\|?(\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?$/.test(trimmed);
}

function parseTableRow(line: string): string[] {
	let trimmed = line.trim();
	if (trimmed.startsWith("|")) trimmed = trimmed.slice(1);
	if (trimmed.endsWith("|")) trimmed = trimmed.slice(0, -1);
	return trimmed.split("|").map((cell) => cell.trim());
}

/**
 * Renders a Markdown table with clean Codex/Pi-style borderless aligned columns
 * and CJK-accurate display width balancing.
 */
function renderTableRows(rows: string[][], maxWidth: number): string[] {
	if (rows.length === 0) return [];
	const colCount = Math.max(...rows.map((r) => r.length));
	if (colCount === 0) return [];

	const gap = 2;
	const totalGap = gap * Math.max(0, colCount - 1);
	const available = Math.max(colCount * 4, maxWidth - totalGap);

	// Natural width per column
	const natural = new Array<number>(colCount).fill(3);
	for (const row of rows) {
		for (let c = 0; c < colCount; c++) {
			const formatted = formatInlineMarkdown(row[c] ?? "");
			natural[c] = Math.max(natural[c]!, displayWidth(formatted));
		}
	}

	// Shrink widest columns proportionally only if total exceeds terminal width
	const widths = [...natural];
	let sum = widths.reduce((a, b) => a + b, 0);
	while (sum > available) {
		let maxIdx = 0;
		for (let c = 1; c < colCount; c++) {
			if (widths[c]! > widths[maxIdx]!) maxIdx = c;
		}
		if (widths[maxIdx]! <= 6) break;
		widths[maxIdx]!--;
		sum--;
	}

	const out: string[] = [];
	const padSep = " ".repeat(gap);

	// Header row
	const header = rows[0]!;
	const headerCells: string[] = [];
	for (let c = 0; c < colCount; c++) {
		const w = widths[c]!;
		const cell = truncateToWidth(formatInlineMarkdown(header[c] ?? ""), w);
		headerCells.push(`${ANSI.fgSoftCyan}${padRightToWidth(cell, w)}${ANSI.reset}`);
	}
	out.push(headerCells.join(padSep));

	// Clean thin horizontal rule under header
	const ruleWidth = Math.min(maxWidth, widths.reduce((a, b) => a + b, 0) + totalGap);
	out.push(`${ANSI.fgGray}${"─".repeat(Math.max(4, ruleWidth))}${ANSI.reset}`);

	// Body rows
	for (let r = 1; r < rows.length; r++) {
		const row = rows[r]!;
		const cells: string[] = [];
		for (let c = 0; c < colCount; c++) {
			const w = widths[c]!;
			const formatted = formatInlineMarkdown(row[c] ?? "");
			const cell = truncateToWidth(formatted, w);
			cells.push(padRightToWidth(cell, w));
		}
		out.push(cells.join(padSep));
	}

	return out;
}

function formatInlineMarkdown(line: string): string {
	// Inline code spans first so inner markdown isn't formatted.
	const parts = line.split(/(`[^`]+`)/g);
	return parts
		.map((part) => {
			if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
				return `${ANSI.fgSoftCyan}${part.slice(1, -1)}${ANSI.reset}`;
			}
			return part.replace(/\*\*([^*]+)\*\*/g, `${ANSI.fgBrightWhite}$1${ANSI.reset}`);
		})
		.join("");
}
