import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseSshTarget } from "../transport/ssh-spec.ts";

export interface SavedHostProfile {
	name: string;
	target: string; // e.g. "devbox:/home/user/proj" or "alice@192.0.2.10:~/projects"
	piBin?: string;
	persist?: boolean;
	persistSession?: string;
	sshOptions?: string[];
}

export interface DiscoveredSshHost {
	alias: string;
	hostname?: string;
	user?: string;
	port?: number;
}

export function defaultHostsFilePath(): string {
	return join(homedir(), ".pi-ssh-rpc", "hosts.json");
}

export function loadSavedHosts(filePath = defaultHostsFilePath()): SavedHostProfile[] {
	if (!existsSync(filePath)) return [];
	try {
		const raw = readFileSync(filePath, "utf8");
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter(
			(item): item is SavedHostProfile =>
				Boolean(item && typeof item === "object" && typeof item.name === "string" && typeof item.target === "string"),
		);
	} catch {
		return [];
	}
}

export function saveHosts(profiles: SavedHostProfile[], filePath = defaultHostsFilePath()): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	writeFileSync(filePath, `${JSON.stringify(profiles, null, 2)}\n`, { mode: 0o600 });
}

export function upsertSavedHost(profile: SavedHostProfile, filePath = defaultHostsFilePath()): SavedHostProfile[] {
	// Validate target syntax before saving.
	parseSshTarget(profile.target);
	const current = loadSavedHosts(filePath);
	const idx = current.findIndex((p) => p.name === profile.name);
	if (idx >= 0) {
		current[idx] = profile;
	} else {
		current.push(profile);
	}
	saveHosts(current, filePath);
	return current;
}

export function removeSavedHost(name: string, filePath = defaultHostsFilePath()): boolean {
	const current = loadSavedHosts(filePath);
	const next = current.filter((p) => p.name !== name);
	if (next.length === current.length) return false;
	saveHosts(next, filePath);
	return true;
}

/**
 * Resolves a `--ssh` argument against saved profiles in `~/.pi-ssh-rpc/hosts.json` first.
 * Supports overriding the remote path on a saved alias, e.g. `--ssh mylab:/other/dir`.
 */
export function resolveHostProfile(
	rawSshArg: string,
	filePath = defaultHostsFilePath(),
): {
	target: string;
	profile?: SavedHostProfile;
} {
	const saved = loadSavedHosts(filePath);
	const exact = saved.find((p) => p.name === rawSshArg);
	if (exact) {
		return { target: exact.target, profile: exact };
	}

	const colonIdx = rawSshArg.indexOf(":");
	if (colonIdx > 0 && !rawSshArg.startsWith("ssh://") && !rawSshArg.startsWith("[")) {
		const alias = rawSshArg.slice(0, colonIdx);
		const overridePath = rawSshArg.slice(colonIdx + 1);
		const matched = saved.find((p) => p.name === alias);
		if (matched) {
			const baseSpec = parseSshTarget(matched.target);
			const portPart = baseSpec.port ? `ssh://${baseSpec.host}:${baseSpec.port}${overridePath.startsWith("/") ? overridePath : `/${overridePath}`}` : `${baseSpec.host}:${overridePath}`;
			return { target: portPart, profile: matched };
		}
	}

	return { target: rawSshArg };
}

/**
 * Parses `~/.ssh/config` to discover named SSH host aliases (similar to Codex Desktop's
 * Connections -> SSH host list), skipping wildcard patterns (`*`, `?`, `!`).
 */
export function discoverSshConfigHosts(sshConfigPath = join(homedir(), ".ssh", "config")): DiscoveredSshHost[] {
	if (!existsSync(sshConfigPath)) return [];
	let content: string;
	try {
		content = readFileSync(sshConfigPath, "utf8");
	} catch {
		return [];
	}

	const hosts: DiscoveredSshHost[] = [];
	let currentEntries: DiscoveredSshHost[] = [];

	for (const rawLine of content.split(/\r?\n/)) {
		const line = rawLine.replace(/#.*$/, "").trim();
		if (!line) continue;

		const match = line.match(/^(\S+)[\s=]+(.+)$/);
		if (!match) continue;
		const key = match[1]!.toLowerCase();
		const value = match[2]!.trim();

		if (key === "host") {
			currentEntries = [];
			for (const token of value.split(/\s+/)) {
				if (!token || token.includes("*") || token.includes("?") || token.startsWith("!")) continue;
				const entry: DiscoveredSshHost = { alias: token };
				hosts.push(entry);
				currentEntries.push(entry);
			}
		} else if (key === "hostname") {
			for (const e of currentEntries) e.hostname = value;
		} else if (key === "user") {
			for (const e of currentEntries) e.user = value;
		} else if (key === "port") {
			const port = Number.parseInt(value, 10);
			if (!Number.isNaN(port)) {
				for (const e of currentEntries) e.port = port;
			}
		}
	}

	return hosts;
}
