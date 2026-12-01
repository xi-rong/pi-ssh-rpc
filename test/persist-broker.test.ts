import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { JsonlFramer } from "../src/protocol/jsonl.ts";
import { REMOTE_BROKER_SOURCE } from "../src/remote/broker-source.ts";

const MOCK_PI = resolve("test/mock-pi.mjs");

test("Remote UDS persistent broker keeps Pi alive across client disconnects and supports reattach + list + kill", async () => {
	// Use /tmp so the Unix domain socket path stays well under macOS's 104-byte sun_path limit.
	const dir = mkdtempSync("/tmp/pi-ssh-rpc-brk-");
	const brokerFile = join(dir, "broker.mjs");
	const brokerDir = join(dir, "sessions");

	writeFileSync(brokerFile, REMOTE_BROKER_SOURCE, { mode: 0o700 });
	chmodSync(brokerFile, 0o700);

	const env = { ...process.env, PI_SSH_RPC_BROKER_DIR: brokerDir };

	try {
		// 1. Client 1 attaches (spawns detached broker + mock-pi) and sends a slow prompt
		const client1 = spawn(process.execPath, [brokerFile, "ensure", "work1", process.cwd(), MOCK_PI], {
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});

		const c1Records: Record<string, unknown>[] = [];
		const c1Framer = new JsonlFramer({ onRecord: (r) => c1Records.push(r) });
		client1.stdout.on("data", (chunk: Buffer) => c1Framer.feed(chunk));

		// Wait until broker prints connected banner on stderr
		await new Promise<void>((r, reject) => {
			let stderr = "";
			client1.stderr.on("data", (d: Buffer) => {
				stderr += d.toString("utf8");
				if (stderr.includes("connected reattached=false")) r();
			});
			client1.once("exit", (code) => reject(new Error(`client1 exited early (${code}): ${stderr}`)));
		});

		// Send a slow streaming prompt and wait for first delta, then ABORT/DETACH client 1!
		client1.stdin.write('{"id":"p1","type":"prompt","message":"run [slow]"}\n');
		await new Promise<void>((r) => {
			const check = setInterval(() => {
				if (c1Records.some((rec) => rec.type === "message_update")) {
					clearInterval(check);
					r();
				}
			}, 25);
		});

		// Simulate SSH drop / local client detach by closing client1 stdin!
		client1.stdin.end();
		await new Promise<void>((r) => client1.once("exit", () => r()));

		// Wait enough time for the slow run to finish while NO client is attached!
		await new Promise((r) => setTimeout(r, 600));

		// 2. Verify `list` shows the remote session is STILL ALIVE!
		const listOut = await new Promise<string>((r, reject) => {
			execFile(process.execPath, [brokerFile, "list"], { env }, (err, stdout) => {
				if (err) reject(err);
				else r(stdout.trim());
			});
		});
		const sessions = JSON.parse(listOut) as Array<{ name: string; piPid: number }>;
		assert.equal(sessions.length, 1);
		assert.equal(sessions[0]?.name, "work1");

		// 3. Client 2 reattaches to the SAME live Pi process and verifies message history survived!
		const client2 = spawn(process.execPath, [brokerFile, "ensure", "work1", process.cwd(), MOCK_PI], {
			env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const c2Records: Record<string, unknown>[] = [];
		const c2Framer = new JsonlFramer({ onRecord: (r) => c2Records.push(r) });
		client2.stdout.on("data", (chunk: Buffer) => c2Framer.feed(chunk));

		await new Promise<void>((r, reject) => {
			let stderr = "";
			client2.stderr.on("data", (d: Buffer) => {
				stderr += d.toString("utf8");
				if (stderr.includes("connected reattached=true")) r();
			});
			client2.once("exit", (code) => reject(new Error(`client2 exited early (${code}): ${stderr}`)));
		});

		client2.stdin.write('{"id":"m1","type":"get_messages"}\n');
		const msgResp = await new Promise<Record<string, unknown>>((r) => {
			const check = setInterval(() => {
				const found = c2Records.find((rec) => rec.type === "response" && rec.id === "m1");
				if (found) {
					clearInterval(check);
					r(found);
				}
			}, 25);
		});
		const msgs = (msgResp.data as { messages: Array<{ role: string; content: unknown }> }).messages;
		assert.equal(msgs.length, 2);
		assert.equal(msgs[0]?.role, "user");
		assert.equal(msgs[1]?.role, "assistant");
		assert.match(JSON.stringify(msgs[1]?.content), /Working on slow task done!/);

		// Detach client 2 cleanly
		client2.stdin.end();
		await new Promise<void>((r) => client2.once("exit", () => r()));

		// 4. Cleanly kill the remote persistent broker & Pi process
		const killOut = await new Promise<string>((r, reject) => {
			execFile(process.execPath, [brokerFile, "kill", "work1"], { env }, (err, stdout) => {
				if (err) reject(err);
				else r(stdout.trim());
			});
		});
		assert.equal(JSON.parse(killOut).killed, true);

		// Verify list is now empty
		const listAfter = await new Promise<string>((r, reject) => {
			execFile(process.execPath, [brokerFile, "list"], { env }, (err, stdout) => {
				if (err) reject(err);
				else r(stdout.trim());
			});
		});
		assert.deepEqual(JSON.parse(listAfter), []);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
