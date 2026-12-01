import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { parseSshTarget } from "../transport/ssh-spec.ts";

export interface SavedHostProfile {
	name: string;
	target: string; // e.g. "devbox:~/projects/myapp" or "alice@192.0.2.10:~/projects"
	piBin?: string;
	persist?: boolean;
	persistSession?: string;
	sshOptions?: string[];
	lastUsedAt?: string;
	isDefault?: boolean;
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
		return parsed
			.filter(
				(item): item is SavedHostProfile =>
					Boolean(item && typeof item === "object" && typeof item.name === "string" && typeof item.target === "string"),
			)
			.sort((a, b) => {
				if (a.isDefault && !b.isDefault) return -1;
				if (!a.isDefault && b.isDefault) return 1;
				const ta = a.lastUsedAt ? Date.parse(a.lastUsedAt) : 0;
				const tb = b.lastUsedAt ? Date.parse(b.lastUsedAt) : 0;
				return tb - ta;
			});
	} catch {
		return [];
	}
}

export function saveHosts(profiles: SavedHostProfile[], filePath = defaultHostsFilePath()): void {
	mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
	writeFileSync(filePath, `${JSON.stringify(profiles, null, 2)}\n`, { mode: 0o600 });
}

export function upsertSavedHost(profile: SavedHostProfile, filePath = defaultHostsFilePath()): SavedHostProfile[] {
	parseSshTarget(profile.target);
	const current = loadSavedHosts(filePath);
	const idx = current.findIndex((p) => p.name === profile.name);
	const merged: SavedHostProfile = {
		...profile,
		lastUsedAt: profile.lastUsedAt ?? new Date().toISOString(),
	};
	if (idx >= 0) {
		current[idx] = { ...current[idx], ...merged };
	} else {
		current.push(merged);
	}
	saveHosts(current, filePath);
	return current;
}

/**
 * Records a successfully opened remote workspace (host + path) in MRU order so users
 * never need to retype the remote host or directory next time.
 */
export function recordRecentWorkspace(
	rawTarget: string,
	options?: { persist?: boolean; persistSession?: string },
	filePath = defaultHostsFilePath(),
): SavedHostProfile {
	const parsed = parseSshTarget(rawTarget);
	const normalized = parsed.remotePath ? `${parsed.host}:${parsed.remotePath}` : parsed.host;
	const current = loadSavedHosts(filePath);

	const existing = current.find((p) => p.target === normalized);
	const now = new Date().toISOString();
	if (existing) {
		existing.lastUsedAt = now;
		if (options?.persist !== undefined) existing.persist = options.persist;
		if (options?.persistSession !== undefined) existing.persistSession = options.persistSession;
		saveHosts(current, filePath);
		return existing;
	}

	const hostShort = parsed.host.replace(/^.*@/, "");
	const folderShort = parsed.remotePath
		? parsed.remotePath.replace(/\/+$/, "").split("/").filter(Boolean).pop() ?? "home"
		: "home";
	let name = folderShort === "home" || folderShort === "~" ? hostShort : `${hostShort}:${folderShort}`;
	if (current.some((p) => p.name === name)) {
		name = normalized;
	}

	const created: SavedHostProfile = {
		name,
		target: normalized,
		...(options?.persist ? { persist: true, persistSession: options.persistSession } : {}),
		lastUsedAt: now,
	};
	current.unshift(created);
	saveHosts(current.slice(0, 30), filePath);
	return created;
}

export function setDefaultHost(nameOrTarget: string | null, filePath = defaultHostsFilePath()): SavedHostProfile | null {
	const current = loadSavedHosts(filePath);
	for (const p of current) p.isDefault = false;
	if (!nameOrTarget) {
		saveHosts(current, filePath);
		return null;
	}
	let targetProfile = current.find((p) => p.name === nameOrTarget || p.target === nameOrTarget);
	if (!targetProfile) {
		targetProfile = recordRecentWorkspace(nameOrTarget, undefined, filePath);
		const reloaded = loadSavedHosts(filePath);
		for (const p of reloaded) p.isDefault = p.name === targetProfile.name;
		saveHosts(reloaded, filePath);
		return reloaded.find((p) => p.isDefault) ?? targetProfile;
	}
	targetProfile.isDefault = true;
	targetProfile.lastUsedAt = new Date().toISOString();
	saveHosts(current, filePath);
	return targetProfile;
}

export function getDefaultHost(filePath = defaultHostsFilePath()): SavedHostProfile | undefined {
	return loadSavedHosts(filePath).find((p) => p.isDefault);
}

export function getLastUsedHost(filePath = defaultHostsFilePath()): SavedHostProfile | undefined {
	const all = loadSavedHosts(filePath);
	return all[0];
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
			const portPart = baseSpec.port
				? `ssh://${baseSpec.host}:${baseSpec.port}${overridePath.startsWith("/") ? overridePath : `/${overridePath}`}`
				: `${baseSpec.host}:${overridePath}`;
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
