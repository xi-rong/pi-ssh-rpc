import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { discoverSshConfigHosts, resolveHostProfile, upsertSavedHost } from "../src/config/hosts.ts";
import { buildDirectRemotePiScript, wrapForRemoteShell } from "../src/transport/ssh-env.ts";
import { parseSshTarget, remotePathShellExpr, shellQuote } from "../src/transport/ssh-spec.ts";

test("parseSshTarget parses aliases, user@host:path, ssh:// URLs, and IPv6 targets", () => {
	assert.deepEqual(parseSshTarget("lab"), { host: "lab" });
	assert.deepEqual(parseSshTarget("lab:/srv/repo"), { host: "lab", remotePath: "/srv/repo" });
	assert.deepEqual(parseSshTarget("alice@192.0.2.10:~/projects/demo"), {
		host: "alice@192.0.2.10",
		remotePath: "~/projects/demo",
	});
	assert.deepEqual(parseSshTarget("ssh://alice@example.com:2222/opt/app"), {
		host: "alice@example.com",
		port: 2222,
		remotePath: "/opt/app",
	});
	assert.deepEqual(parseSshTarget("ssh://lab/~/projects/foo"), {
		host: "lab",
		remotePath: "~/projects/foo",
	});
	assert.deepEqual(parseSshTarget("[2001:db8::1]:/var/work"), {
		host: "2001:db8::1",
		remotePath: "/var/work",
	});
	assert.throws(() => parseSshTarget(""));
	assert.throws(() => parseSshTarget(":/only/path"));
});

test("remotePathShellExpr expands tilde on remote $HOME and shellQuote escapes quotes safely", () => {
	assert.equal(remotePathShellExpr("~"), '"$HOME"');
	assert.equal(remotePathShellExpr("~/projects/my app"), '"$HOME"/\'projects/my app\'');
	assert.equal(shellQuote("it's safe; $(rm -rf /)"), "'it'\\''s safe; $(rm -rf /)'");
});

test("wrapForRemoteShell keeps JSONL stdout 100% clean even if startup emits noise", async () => {
	const mockPi = resolve("test/mock-pi.mjs");
	const dir = mkdtempSync(join(tmpdir(), "pi-ssh-rpc-env-test-"));
	try {
		// Inject noisy echo during startup (before stdout fd 3 is restored)
		const baseScript = buildDirectRemotePiScript({
			remotePath: dir,
			piBin: mockPi,
			piArgs: ["--no-session"],
		});
		const noisyScript = baseScript.replace("exec 3>&1 1>&2", "exec 3>&1 1>&2\necho 'NOISY MOTD FROM BASHRC'");
		const wrapped = wrapForRemoteShell(noisyScript);

		const result = await new Promise<{ stdout: string; stderr: string }>((resolvePromise, reject) => {
			const child = execFile("/bin/sh", ["-c", wrapped], (err, stdout, stderr) => {
				if (err) reject(err);
				else resolvePromise({ stdout, stderr });
			});
			child.stdin?.write('{"id":"q1","type":"get_state"}\n');
			child.stdin?.end();
		});

		// Noise must have been routed to stderr, NOT stdout!
		assert.match(result.stderr, /NOISY MOTD FROM BASHRC/);
		const parsed = JSON.parse(result.stdout.trim());
		assert.equal(parsed.id, "q1");
		assert.equal(parsed.type, "response");
		assert.equal(parsed.success, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("discoverSshConfigHosts & saved host profiles resolve aliases cleanly", () => {
	const dir = mkdtempSync(join(tmpdir(), "pi-ssh-rpc-hosts-test-"));
	try {
		const sshCfg = join(dir, "ssh_config");
		writeFileSync(
			sshCfg,
			[
				"# Dev server",
				"Host devbox",
				"  HostName 192.0.2.10",
				"  User alice",
				"  Port 22",
				"",
				"Host *",
				"  ServerAliveInterval 60",
			].join("\n"),
		);

		const discovered = discoverSshConfigHosts(sshCfg);
		assert.equal(discovered.length, 1);
		assert.deepEqual(discovered[0], {
			alias: "devbox",
			hostname: "192.0.2.10",
			user: "alice",
			port: 22,
		});

		const hostsFile = join(dir, "hosts.json");
		upsertSavedHost({ name: "mygpu", target: "lab:~/projects/default", persist: true }, hostsFile);
		const exact = resolveHostProfile("mygpu", hostsFile);
		assert.equal(exact.target, "lab:~/projects/default");
		assert.equal(exact.profile?.persist, true);

		const overridden = resolveHostProfile("mygpu:/data/other", hostsFile);
		assert.equal(overridden.target, "lab:/data/other");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
