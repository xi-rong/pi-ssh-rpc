import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { PiRpcClient } from "../src/protocol/client.ts";
import type { PiSessionEvent, RpcExtensionUIRequest } from "../src/protocol/types.ts";
import { LocalTransport } from "../src/transport/local.ts";
import { SshTransport } from "../src/transport/ssh.ts";

const MOCK_PI = resolve("test/mock-pi.mjs");

test("PiRpcClient + LocalTransport handles full Pi RPC lifecycle, tool stream, extension UI, compaction pause, and abort", async () => {
	const transport = new LocalTransport({
		cwd: process.cwd(),
		piBin: MOCK_PI,
	});
	const client = new PiRpcClient(transport, { requestTimeoutMs: 5_000 });
	await client.start();

	try {
		const state = await client.getState();
		assert.equal(state.sessionId, "mock-sess-001");
		assert.equal(state.model?.id, "claude-sonnet-4-20250514");

		// 1. Prompt with tool execution
		const events: PiSessionEvent[] = [];
		const onEvent = (ev: PiSessionEvent) => events.push(ev);
		client.on("event", onEvent);

		const settled1 = new Promise<void>((r) => {
			const h = (ev: PiSessionEvent) => {
				if (ev.type === "agent_settled") {
					client.off("event", h);
					r();
				}
			};
			client.on("event", h);
		});
		const promptRes = await client.prompt("hello [tool]");
		assert.equal(promptRes.disposition, "started");
		await settled1;

		assert.ok(events.some((e) => e.type === "tool_execution_start" && e.toolName === "read"));
		assert.ok(events.some((e) => e.type === "tool_execution_end" && e.isError === false));

		// 2. Extension UI confirm request -> response
		const uiHandled = new Promise<void>((r) => {
			client.once("extension-ui", (req: RpcExtensionUIRequest) => {
				assert.equal(req.method, "confirm");
				client.sendExtensionUIResponse({ type: "extension_ui_response", id: req.id, confirmed: true });
				r();
			});
		});
		const settled2 = new Promise<void>((r) => {
			const h = (ev: PiSessionEvent) => {
				if (ev.type === "agent_settled") {
					client.off("event", h);
					r();
				}
			};
			client.on("event", h);
		});
		await client.prompt("please run [confirm]");
		await uiHandled;
		await settled2;

		const { messages } = await client.getMessages();
		const lastMsg = messages[messages.length - 1];
		assert.equal(lastMsg?.role, "assistant");
		assert.match(JSON.stringify(lastMsg?.content), /Confirmed by user/);

		// 3. Compaction pauses prompt timeout (timeout=120ms < 220ms compaction delay)
		const settled3 = new Promise<void>((r) => {
			const h = (ev: PiSessionEvent) => {
				if (ev.type === "agent_settled") {
					client.off("event", h);
					r();
				}
			};
			client.on("event", h);
		});
		const compactPromptRes = await client.prompt("[compact-delay]", { timeoutMs: 120 });
		assert.equal(compactPromptRes.disposition, "started");
		await settled3;

		// 4. Slow run + steer + clearQueue + abort
		const settled4 = new Promise<boolean>((r) => {
			const h = (ev: PiSessionEvent) => {
				if (ev.type === "agent_settled") {
					client.off("event", h);
					r(Boolean(ev.aborted));
				}
			};
			client.on("event", h);
		});
		await client.prompt("start [slow]");
		await client.steer("redirect direction");
		const cleared = await client.clearQueue();
		assert.deepEqual(cleared.steering, ["redirect direction"]);
		await client.abort();
		const wasAborted = await settled4;
		assert.equal(wasAborted, true);

		// 5. Direct bash execution with streaming updates
		const bashChunks: string[] = [];
		client.on("event", (ev: PiSessionEvent) => {
			if (ev.type === "bash_execution_update" && typeof ev.delta === "string") {
				bashChunks.push(ev.delta);
			}
		});
		const bashRes = await client.bash("echo hi");
		assert.equal(bashRes.exitCode, 0);
		assert.equal(bashChunks.join(""), "line1\nline2\n");

		client.off("event", onEvent);
	} finally {
		await client.stop();
	}
});

test("PiRpcClient rejects cleanly on ENOENT without throwing an unhandled EventEmitter error", async () => {
	const transport = new LocalTransport({
		cwd: process.cwd(),
		piBin: "/tmp/definitely-nonexistent-pi-binary-xyz",
	});
	const client = new PiRpcClient(transport);
	await assert.rejects(() => client.start(), /ENOENT/);
});

test("SshTransport executes remote wrapper cleanly via ssh shim with remote cwd & flags", async () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ssh-rpc-ssh-shim-"));
	const remoteDir = join(dir, "remote-proj");
	const fakeSsh = join(dir, "fake-ssh.sh");

	try {
		// Create remote directory and a local fake `ssh` that validates flags and runs the remote command locally via /bin/sh
		const { mkdirSync } = await import("node:fs");
		mkdirSync(remoteDir);
		writeFileSync(
			fakeSsh,
			[
				"#!/bin/sh",
				"# Strip options until `--`, then skip host, then execute remote command",
				'while [ "$#" -gt 0 ]; do',
				'  if [ "$1" = "--" ]; then shift; break; fi',
				"  shift",
				"done",
				'HOST="$1"; shift',
				'CMD="$1"',
				'exec /bin/sh -c "$CMD"',
			].join("\n"),
		);
		chmodSync(fakeSsh, 0o755);

		const transport = new SshTransport({
			target: { host: "lab", remotePath: remoteDir },
			piBin: MOCK_PI,
			sshBin: fakeSsh,
			controlMaster: false,
		});
		const client = new PiRpcClient(transport);
		await client.start();

		try {
			const settled = new Promise<string>((r) => {
				let acc = "";
				client.on("event", (ev: PiSessionEvent) => {
					if (ev.type === "message_update") {
						const d = ev.assistantMessageEvent as Record<string, unknown>;
						if (d?.type === "text_delta" && typeof d.delta === "string") acc += d.delta;
					} else if (ev.type === "agent_settled") {
						r(acc);
					}
				});
			});

			await client.prompt("hello remote");
			const text = await settled;
			// Verify remote process actually ran in remoteDir!
			assert.match(text, /remote-proj/);
			assert.match(text, /hello remote/);
		} finally {
			await client.stop();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
