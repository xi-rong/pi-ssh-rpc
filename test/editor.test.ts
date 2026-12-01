import assert from "node:assert/strict";
import test from "node:test";
import { displayWidth, renderMarkdownLines, stripAnsi, wrapAnsiLine } from "../src/tui/ansi.ts";
import { LineEditor } from "../src/tui/editor.ts";
import { filterSelectOptions } from "../src/tui/renderer.ts";

test("displayWidth & wrapAnsiLine handle CJK wide characters and ANSI styles accurately", () => {
	assert.equal(displayWidth("hello"), 5);
	assert.equal(displayWidth("你好Pi"), 6);
	assert.equal(displayWidth("\x1b[36m中文测试\x1b[0m"), 8);

	const wrapped = wrapAnsiLine("\x1b[32m你好世界ABC\x1b[0m", 6);
	assert.equal(wrapped.length, 2);
	assert.equal(displayWidth(wrapped[0]!), 6);
	assert.equal(displayWidth(wrapped[1]!), 5);
});

test("LineEditor supports CJK editing, multiline layout, history, and slash tab completion", () => {
	const editor = new LineEditor();
	editor.insert("你好世界");
	editor.moveLeft();
	editor.insert("Pi");
	assert.equal(editor.value, "你好世Pi界");

	const layout = editor.layout(20);
	assert.equal(layout.cursorRow, 0);
	// "你好世" = 6 cells, "Pi" = 2 cells => cursor at col 8
	assert.equal(layout.cursorCol, 8);

	// Multiline insert
	editor.moveLineEnd();
	editor.insertNewline();
	editor.insert("second line");
	const multi = editor.layout(20);
	assert.equal(multi.lines.length, 2);
	assert.equal(multi.cursorRow, 1);

	// Submit saves to history and clears editor
	const submitted = editor.submit();
	assert.equal(submitted, "你好世Pi界\nsecond line");
	assert.equal(editor.value, "");

	// History recall preserves draft
	editor.insert("draft");
	editor.moveUpOrHistory();
	assert.equal(editor.value, "你好世Pi界\nsecond line");
	editor.moveDownOrHistory(); // move to line 2
	editor.moveDownOrHistory(); // restore draft
	assert.equal(editor.value, "draft");

	// Slash command tab completion
	editor.setValue("/con");
	const matches = editor.completeSlashCommand(["/connect", "/compact", "/help"]);
	assert.deepEqual(matches, ["/connect"]);
	assert.equal(editor.value, "/connect ");
});

test("renderMarkdownLines renders CJK-aligned Markdown tables without raw pipe separators", () => {
	const md = [
		"| 路径 | 大小 | 内容 |",
		"|---|---|---|",
		"| AGENTS.md | 8K | 工作区规则 |",
		"| docs/ | 60K | 架构说明 |",
	].join("\n");
	const lines = renderMarkdownLines(md, 80).map(stripAnsi);
	assert.equal(lines.length, 4);
	// No raw `|---|---|---|` pipes remaining
	assert.ok(!lines.some((l) => l.includes("|---")));
	// Header rule is rendered with clean Unicode horizontal lines
	assert.match(lines[1]!, /^─+$/);
	// Columns align to equal cell widths
	assert.equal(displayWidth(lines[0]!), displayWidth(lines[2]!));
	assert.equal(displayWidth(lines[2]!), displayWidth(lines[3]!));
});

test("filterSelectOptions matches against label, meta, and searchText", () => {
	const filtered = filterSelectOptions(
		[
			{ label: "deepseek-v4.1-flash", meta: "deepseek · 128k", value: "deepseek/deepseek-v4.1-flash" },
			{ label: "claude-sonnet-4", meta: "anthropic · 200k", value: "anthropic/claude-sonnet-4" },
		],
		"anthropic",
	);
	assert.equal(filtered.length, 1);
	assert.equal(filtered[0]?.value, "anthropic/claude-sonnet-4");
});
