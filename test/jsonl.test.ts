import assert from "node:assert/strict";
import test from "node:test";
import { encodeJsonl, JsonlFramer } from "../src/protocol/jsonl.ts";

test("JsonlFramer handles multi-byte UTF-8 CJK/emoji split across arbitrary chunk boundaries", () => {
	const records: Record<string, unknown>[] = [];
	const errors: Error[] = [];
	const framer = new JsonlFramer({
		onRecord: (rec) => records.push(rec),
		onParseError: (err) => errors.push(err),
	});

	const payload = { type: "message_update", delta: "你好世界🚀远程Pi测试" };
	const raw = encodeJsonl(payload);

	// Feed 1 byte at a time to stress-test multi-byte UTF-8 split handling.
	for (let i = 0; i < raw.length; i++) {
		framer.feed(raw.subarray(i, i + 1));
	}

	assert.equal(errors.length, 0);
	assert.deepEqual(records, [payload]);
});

test("JsonlFramer handles sticky frames (multiple records in one chunk) and CRLF", () => {
	const records: Record<string, unknown>[] = [];
	const framer = new JsonlFramer({
		onRecord: (rec) => records.push(rec),
	});

	const combined = Buffer.from(
		'{"type":"agent_start"}\r\n{"type":"turn_start"}\n{"type":"agent_settled","aborted":false}\r\n',
		"utf8",
	);
	framer.feed(combined);

	assert.equal(records.length, 3);
	assert.equal(records[0]?.type, "agent_start");
	assert.equal(records[1]?.type, "turn_start");
	assert.equal(records[2]?.type, "agent_settled");
});

test("JsonlFramer does NOT split on Unicode U+2028 or U+2029 inside JSON strings", () => {
	const records: Record<string, unknown>[] = [];
	const errors: Error[] = [];
	const framer = new JsonlFramer({
		onRecord: (rec) => records.push(rec),
		onParseError: (err) => errors.push(err),
	});

	// Raw U+2028 (Line Separator) and U+2029 (Paragraph Separator) inside a valid JSON string
	const rawJson = `{"type":"text","body":"before\u2028middle\u2029after"}\n`;
	framer.feed(Buffer.from(rawJson, "utf8"));

	assert.equal(errors.length, 0);
	assert.equal(records.length, 1);
	assert.equal(records[0]?.body, "before\u2028middle\u2029after");
});

test("JsonlFramer handles multi-MiB payloads and recovers cleanly from malformed lines", () => {
	const records: Record<string, unknown>[] = [];
	const errors: Error[] = [];
	const framer = new JsonlFramer({
		onRecord: (rec) => records.push(rec),
		onParseError: (err) => errors.push(err),
	});

	const bigText = "A".repeat(2 * 1024 * 1024);
	const bigLine = encodeJsonl({ type: "tool_execution_end", output: bigText });
	const badLine = Buffer.from("not-json-warning-from-somewhere\n", "utf8");
	const goodLine = encodeJsonl({ type: "agent_settled", aborted: false });

	// Feed bigLine in 64KiB slices
	for (let i = 0; i < bigLine.length; i += 65536) {
		framer.feed(bigLine.subarray(i, i + 65536));
	}
	framer.feed(badLine);
	framer.feed(goodLine);

	assert.equal(errors.length, 1);
	assert.equal(records.length, 2);
	assert.equal((records[0]?.output as string).length, 2 * 1024 * 1024);
	assert.equal(records[1]?.type, "agent_settled");
});
