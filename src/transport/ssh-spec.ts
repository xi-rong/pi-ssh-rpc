/**
 * Parses SSH remote target specifications and provides safe POSIX shell quoting.
 *
 * Supported formats:
 *   - `lab`                              -> host="lab"
 *   - `lab:/home/user/repo`              -> host="lab", remotePath="/home/user/repo"
 *   - `user@host:~/projects/app`         -> host="user@host", remotePath="~/projects/app"
 *   - `ssh://user@host:2222/srv/app`     -> host="user@host", port=2222, remotePath="/srv/app"
 *   - `ssh://lab/~/projects/app`         -> host="lab", remotePath="~/projects/app"
 *   - `[2001:db8::1]:/srv/app`           -> host="2001:db8::1", remotePath="/srv/app"
 *   - `[user@2001:db8::1]:~/app`         -> host="user@2001:db8::1", remotePath="~/app"
 */

export interface SshTargetSpec {
	/** SSH destination passed to `ssh` (supports ~/.ssh/config aliases and user@host). */
	host: string;
	/** Optional explicit port (from ssh://... URL). */
	port?: number;
	/** Optional remote working directory (tilde expanded on remote host). */
	remotePath?: string;
}

export function parseSshTarget(raw: string): SshTargetSpec {
	const input = raw.trim();
	if (!input) {
		throw new Error("SSH target cannot be empty. Expected e.g. 'lab:/path' or 'user@host:/path'.");
	}

	// 1. ssh:// URL syntax
	if (input.startsWith("ssh://")) {
		let url: URL;
		try {
			url = new URL(input);
		} catch {
			throw new Error(`Invalid SSH URL: '${input}'`);
		}
		if (!url.hostname) {
			throw new Error(`Missing host in SSH URL: '${input}'`);
		}
		const hostname = url.hostname.startsWith("[") && url.hostname.endsWith("]")
			? url.hostname.slice(1, -1)
			: url.hostname;
		const host = url.username ? `${decodeURIComponent(url.username)}@${hostname}` : hostname;
		const port = url.port ? Number.parseInt(url.port, 10) : undefined;
		let remotePath: string | undefined;
		if (url.pathname && url.pathname !== "/") {
			const decoded = decodeURIComponent(url.pathname);
			// Support ssh://host/~/path -> ~/path
			remotePath = decoded.startsWith("/~/") || decoded === "/~" ? decoded.slice(1) : decoded;
		}
		return {
			host,
			...(port !== undefined && !Number.isNaN(port) ? { port } : {}),
			...(remotePath ? { remotePath } : {}),
		};
	}

	// 2. Bracketed IPv6 syntax: [host]:path or [user@host]:path
	if (input.startsWith("[")) {
		const closeIdx = input.indexOf("]");
		if (closeIdx === -1) {
			throw new Error(`Unclosed '[' in SSH target: '${input}'`);
		}
		const host = input.slice(1, closeIdx).trim();
		if (!host) throw new Error(`Missing host in SSH target: '${input}'`);
		const rest = input.slice(closeIdx + 1);
		if (!rest) return { host };
		if (!rest.startsWith(":")) {
			throw new Error(`Unexpected characters after ']' in SSH target: '${input}'`);
		}
		const remotePath = rest.slice(1).trim();
		return remotePath ? { host, remotePath } : { host };
	}

	// 3. Standard scp-like syntax: [user@]host[:path]
	const colonIdx = input.indexOf(":");
	if (colonIdx === -1) {
		return { host: input };
	}

	const host = input.slice(0, colonIdx).trim();
	const remotePath = input.slice(colonIdx + 1).trim();
	if (!host) {
		throw new Error(`Missing host before ':' in SSH target: '${input}'`);
	}
	return remotePath ? { host, remotePath } : { host };
}

/**
 * Safely quotes a string as a single POSIX shell argument.
 */
export function shellQuote(value: string): string {
	if (value.length === 0) return "''";
	if (/^[a-zA-Z0-9_./:@%+=,-]+$/.test(value)) return value;
	return `'${value.replace(/'/g, "'\\''")}'`;
}

/**
 * Builds a POSIX shell expression for a remote path, expanding leading `~` or `~/`
 * against the REMOTE `$HOME` (never the local machine's home directory).
 */
export function remotePathShellExpr(remotePath: string): string {
	if (remotePath === "~") return '"$HOME"';
	if (remotePath.startsWith("~/")) {
		const sub = remotePath.slice(2);
		return `"$HOME"/${shellQuote(sub)}`;
	}
	return shellQuote(remotePath);
}

/**
 * Sanitizes a persistent session name into a safe filename component.
 */
export function sanitizeSessionName(name: string): string {
	const cleaned = name.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "");
	return cleaned || "default";
}
