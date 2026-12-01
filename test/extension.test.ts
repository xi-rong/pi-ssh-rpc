import assert from "node:assert/strict";
import test from "node:test";
import {
	createSshRemoteExtension,
	type PiExtensionAPI,
	type PiExtensionContext,
} from "../extensions/ssh-remote.ts";

test("Pi ssh-remote extension registers /ssh command & flags, guards non-TUI mode, and hands off via tui.stop/start", async () => {
	const commands = new Map<string, (args: string, ctx: PiExtensionContext) => Promise<void> | void>();
	const flags = new Map<string, unknown>();
	const events = new Map<string, (event: unknown, ctx: PiExtensionContext) => Promise<unknown> | unknown>();
	const launchedArgs: string[][] = [];

	const extension = createSshRemoteExtension({
		runRemoteShell: (cliArgs) => {
			launchedArgs.push(cliArgs);
			return 0;
		},
	});

	const mockApi: PiExtensionAPI = {
		registerFlag: (name, opts) => flags.set(name, opts),
		getFlag: (name) => (name === "ssh" ? "lab:~/projects/demo" : undefined),
		registerCommand: (name, opts) => commands.set(name, opts.handler),
		on: (event, handler) => events.set(event, handler),
	};

	extension(mockApi);

	assert.ok(flags.has("ssh"));
	assert.ok(flags.has("ssh-persist"));
	assert.ok(commands.has("ssh"));
	assert.ok(events.has("session_start"));

	// 1. Recursion guard: in remote `rpc` mode, /ssh refuses to launch a nested TUI
	const notices: Array<{ msg: string; type?: string }> = [];
	const rpcCtx: PiExtensionContext = {
		mode: "rpc",
		ui: {
			select: async () => undefined,
			input: async () => undefined,
			notify: (msg, type) => notices.push({ msg, type }),
			custom: async () => {
				throw new Error("custom() must not be called in rpc mode");
			},
		},
	};
	await commands.get("ssh")!("lab:~/proj", rpcCtx);
	assert.equal(launchedArgs.length, 0);
	assert.match(notices[0]?.msg ?? "", /TUI mode/);

	// 2. Interactive TUI mode: /ssh lab:~/proj suspends Pi TUI, runs embedded SSH shell, then resumes Pi TUI
	const lifecycle: string[] = [];
	const tuiCtx: PiExtensionContext = {
		mode: "tui",
		ui: {
			select: async () => undefined,
			input: async () => undefined,
			notify: (msg, type) => notices.push({ msg, type }),
			custom: async (factory) => {
				let resolved!: number | null;
				const tuiHandle = {
					stop: () => lifecycle.push("stop"),
					start: () => lifecycle.push("start"),
					requestRender: () => lifecycle.push("render"),
				};
				factory(tuiHandle, {}, {}, (val) => {
					resolved = val as number | null;
				});
				return resolved as never;
			},
		},
	};

	await commands.get("ssh")!("lab:~/proj --persist work", tuiCtx);
	assert.deepEqual(lifecycle, ["stop", "start", "render"]);
	assert.deepEqual(launchedArgs[0], ["--embedded", "--ssh", "lab:~/proj", "--persist", "work"]);

	// 3. Startup flag `--ssh` automatically triggers remote session on session_start
	await events.get("session_start")!({}, tuiCtx);
	assert.deepEqual(launchedArgs[1], ["--embedded", "--ssh", "lab:~/projects/demo"]);
});
