/**
 * Strict LF-only byte-stream JSONL framer for Pi's RPC protocol.
 *
 * Key properties mandated by Pi's RPC spec:
 * 1. Splits ONLY on ASCII LF (0x0A), never on Unicode U+2028 / U+2029 (which Node's
 *    `readline` erroneously treats as line breaks even inside valid JSON strings).
 * 2. Operates on raw Buffers before UTF-8 decoding so multi-byte sequences (e.g. CJK,
 *    emoji) split across arbitrary SSH/TCP packet boundaries never corrupt into U+FFFD.
 * 3. Strips an optional preceding CR (0x0D) to tolerate CRLF input.
 * 4. Accumulates incomplete fragments in an array and calls Buffer.concat once per line
 *    so multi-MiB tool outputs remain O(n) instead of O(n^2).
 */

const LF = 0x0a;
const CR = 0x0d;

export interface JsonlFramerCallbacks {
	onRecord: (record: Record<string, unknown>, rawLine: string) => void;
	onParseError?: (error: Error, rawLine: string) => void;
}

export class JsonlFramer {
	private chunks: Buffer[] = [];
	private bufferedBytes = 0;
	private readonly maxLineBytes: number;
	private readonly callbacks: JsonlFramerCallbacks;

	constructor(callbacks: JsonlFramerCallbacks, maxLineBytes = 64 * 1024 * 1024) {
		this.callbacks = callbacks;
		this.maxLineBytes = maxLineBytes;
	}

	feed(chunk: Buffer | Uint8Array | string): void {
		const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		if (buf.length === 0) return;

		let offset = 0;
		while (offset < buf.length) {
			const lfIndex = buf.indexOf(LF, offset);
			if (lfIndex === -1) {
				const tail = buf.subarray(offset);
				this.pushFragment(tail);
				return;
			}

			const segment = buf.subarray(offset, lfIndex);
			offset = lfIndex + 1;

			let lineBuf: Buffer;
			if (this.chunks.length > 0) {
				this.chunks.push(segment);
				lineBuf = Buffer.concat(this.chunks, this.bufferedBytes + segment.length);
				this.chunks = [];
				this.bufferedBytes = 0;
			} else {
				lineBuf = segment;
			}

			if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === CR) {
				lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
			}

			this.emitLine(lineBuf);
		}
	}

	/** Flush any remaining non-empty trailing buffer when the stream hits EOF. */
	flush(): void {
		if (this.chunks.length === 0) return;
		let lineBuf = Buffer.concat(this.chunks, this.bufferedBytes);
		this.chunks = [];
		this.bufferedBytes = 0;
		if (lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === CR) {
			lineBuf = lineBuf.subarray(0, lineBuf.length - 1);
		}
		if (lineBuf.length > 0) {
			this.emitLine(lineBuf);
		}
	}

	reset(): void {
		this.chunks = [];
		this.bufferedBytes = 0;
	}

	private pushFragment(fragment: Buffer): void {
		if (this.bufferedBytes + fragment.length > this.maxLineBytes) {
			const dropped = this.bufferedBytes + fragment.length;
			this.chunks = [];
			this.bufferedBytes = 0;
			this.callbacks.onParseError?.(
				new Error(`JSONL line exceeded max size (${dropped} > ${this.maxLineBytes} bytes); buffer reset.`),
				"",
			);
			return;
		}
		this.chunks.push(fragment);
		this.bufferedBytes += fragment.length;
	}

	private emitLine(lineBuf: Buffer): void {
		if (lineBuf.length === 0) return;
		const rawLine = lineBuf.toString("utf8");
		if (rawLine.trim().length === 0) return;

		let parsed: unknown;
		try {
			parsed = JSON.parse(rawLine);
		} catch (err) {
			const message = err instanceof Error ? err.message : String(err);
			this.callbacks.onParseError?.(new Error(`Invalid JSONL record: ${message}`), rawLine);
			return;
		}

		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
			this.callbacks.onParseError?.(new Error("Expected JSON object record on Pi RPC stdout."), rawLine);
			return;
		}

		this.callbacks.onRecord(parsed as Record<string, unknown>, rawLine);
	}
}

/** Serialize one JSONL record terminated by ASCII LF (`\n`). */
export function encodeJsonl(record: object): Buffer {
	return Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
}
