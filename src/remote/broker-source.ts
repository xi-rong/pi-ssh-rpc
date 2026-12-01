/**
 * Self-contained zero-dependency Node.js remote session broker.
 *
 * Deployed transparently to `~/.pi-ssh-rpc/broker.mjs` on the remote host when `--persist`
 * is used. Because any host running Pi already has Node.js, this requires ZERO extra
 * server tooling (no tmux, no socat, no open TCP ports — only a 0600 Unix Domain Socket).
 *
 * Capabilities:
 * - Spawns `pi --mode rpc` in a detached daemon so SSH drops / client detach NEVER send
 *   stdin EOF or SIGHUP to Pi.
 * - Buffers live JSONL lines from the current in-flight run (bounded ring buffer) and
 *   replays them when a client reattaches mid-turn.
 * - Supports `ensure`, `daemon`, `attach`, `list`, and `kill` subcommands.
 */

export const BROKER_VERSION = "1";

export const REMOTE_BROKER_SOURCE = `#!/usr/bin/env node
// pi-ssh-rpc remote persistent RPC broker v${BROKER_VERSION}
import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

const SHUTDOWN_SENTINEL = "__pi_ssh_rpc_broker_shutdown";
const BASE_DIR = process.env.PI_SSH_RPC_BROKER_DIR || join(homedir(), ".pi-ssh-rpc", "sessions");
mkdirSync(BASE_DIR, { recursive: true, mode: 0o700 });

function pathsFor(name) {
  const safe = String(name || "default").replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "default";
  return {
    name: safe,
    sock: join(BASE_DIR, safe + ".sock"),
    meta: join(BASE_DIR, safe + ".json"),
    log: join(BASE_DIR, safe + ".log"),
  };
}

function tryConnect(sockPath, timeoutMs = 800) {
  return new Promise((resolve) => {
    const socket = net.createConnection(sockPath);
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (!ok) socket.destroy();
      resolve(ok ? socket : null);
    };
    const timer = setTimeout(() => finish(false), timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function runDaemon(name, cwd, piBin, piArgs) {
  const p = pathsFor(name);
  if (existsSync(p.sock)) {
    try { unlinkSync(p.sock); } catch {}
  }

  const child = spawn(piBin, ["--mode", "rpc", ...piArgs], {
    cwd,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  let activeClient = null;
  let shuttingDown = false;
  let isStreaming = false;
  // Ring buffer of JSONL lines emitted during an active turn (plus last 200 lines max).
  let turnBuffer = [];
  let turnBufferBytes = 0;
  const MAX_BUFFER_LINES = 400;
  const MAX_BUFFER_BYTES = 2 * 1024 * 1024;
  let partialOut = Buffer.alloc(0);

  function pushBufferedLine(lineBuf) {
    turnBuffer.push(lineBuf);
    turnBufferBytes += lineBuf.length;
    while (turnBuffer.length > MAX_BUFFER_LINES || turnBufferBytes > MAX_BUFFER_BYTES) {
      const removed = turnBuffer.shift();
      if (removed) turnBufferBytes -= removed.length;
    }
  }

  function inspectEventLine(lineBuf) {
    try {
      const str = lineBuf.toString("utf8").trim();
      if (!str) return;
      const obj = JSON.parse(str);
      if (obj && typeof obj === "object") {
        if (obj.type === "agent_start") {
          isStreaming = true;
          turnBuffer = [];
          turnBufferBytes = 0;
        } else if (obj.type === "agent_settled") {
          isStreaming = false;
        }
      }
    } catch {}
  }

  child.stdout.on("data", (chunk) => {
    // Forward raw bytes immediately to active client if connected.
    if (activeClient && !activeClient.destroyed) {
      activeClient.write(chunk);
    }
    // Track line boundaries for turn buffering so reattach never misses mid-turn events.
    const combined = partialOut.length > 0 ? Buffer.concat([partialOut, chunk]) : chunk;
    let offset = 0;
    while (offset < combined.length) {
      const lf = combined.indexOf(0x0a, offset);
      if (lf === -1) break;
      const line = combined.subarray(offset, lf + 1);
      offset = lf + 1;
      inspectEventLine(line);
      if (isStreaming) {
        pushBufferedLine(Buffer.from(line));
      }
    }
    partialOut = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
  });

  child.stderr.on("data", (chunk) => {
    try { process.stderr.write(chunk); } catch {}
  });

  function cleanupAndExit(code = 0) {
    if (activeClient && !activeClient.destroyed) {
      activeClient.end();
    }
    try { server.close(); } catch {}
    try { if (existsSync(p.sock)) unlinkSync(p.sock); } catch {}
    try { if (existsSync(p.meta)) unlinkSync(p.meta); } catch {}
    process.exit(code);
  }

  function requestPiShutdown() {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      if (child.stdin.writable) child.stdin.end();
    } catch {}
    setTimeout(() => {
      try { child.kill("SIGTERM"); } catch {}
    }, 2000).unref();
    setTimeout(() => {
      try { child.kill("SIGKILL"); } catch {}
      cleanupAndExit(0);
    }, 4000).unref();
  }

  child.on("exit", () => cleanupAndExit(0));
  child.on("error", (err) => {
    process.stderr.write("[pi-ssh-rpc-broker] Pi spawn error: " + err.message + "\\n");
    cleanupAndExit(1);
  });

  const server = net.createServer((client) => {
    if (activeClient && !activeClient.destroyed) {
      activeClient.end();
    }
    activeClient = client;

    // Replay in-flight turn events if Pi is currently streaming.
    if (isStreaming && turnBuffer.length > 0) {
      for (const line of turnBuffer) {
        client.write(line);
      }
    }

    let inPartial = Buffer.alloc(0);
    client.on("data", (chunk) => {
      const combined = inPartial.length > 0 ? Buffer.concat([inPartial, chunk]) : chunk;
      let offset = 0;
      while (offset < combined.length) {
        const lf = combined.indexOf(0x0a, offset);
        if (lf === -1) break;
        const line = combined.subarray(offset, lf + 1);
        offset = lf + 1;

        let isControl = false;
        try {
          const parsed = JSON.parse(line.toString("utf8"));
          if (parsed && parsed.type === SHUTDOWN_SENTINEL) {
            isControl = true;
            requestPiShutdown();
          }
        } catch {}

        if (!isControl && child.stdin.writable) {
          child.stdin.write(line);
        }
      }
      inPartial = offset < combined.length ? Buffer.from(combined.subarray(offset)) : Buffer.alloc(0);
    });

    client.on("close", () => {
      if (activeClient === client) activeClient = null;
    });
    client.on("error", () => {
      if (activeClient === client) activeClient = null;
    });
  });

  server.listen(p.sock, () => {
    try { chmodSync(p.sock, 0o600); } catch {}
    writeFileSync(
      p.meta,
      JSON.stringify({
        name: p.name,
        cwd,
        piBin,
        piArgs,
        brokerPid: process.pid,
        piPid: child.pid,
        socket: p.sock,
        startedAt: new Date().toISOString(),
      }),
      { mode: 0o600 },
    );
  });

  process.on("SIGTERM", requestPiShutdown);
  process.on("SIGINT", requestPiShutdown);
}

async function attachSocket(sockPath, reattached) {
  const socket = await tryConnect(sockPath, 3000);
  if (!socket) {
    process.stderr.write("[pi-ssh-rpc-broker] Unable to connect to session socket: " + sockPath + "\\n");
    process.exit(1);
  }
  process.stderr.write("[pi-ssh-rpc-broker] connected reattached=" + String(reattached) + "\\n");

  socket.on("data", (chunk) => {
    process.stdout.write(chunk);
  });
  socket.on("close", () => {
    process.exit(0);
  });
  socket.on("error", (err) => {
    process.stderr.write("[pi-ssh-rpc-broker] socket error: " + err.message + "\\n");
    process.exit(1);
  });

  process.stdin.on("data", (chunk) => {
    if (!socket.destroyed) socket.write(chunk);
  });
  process.stdin.on("end", () => {
    // Detach cleanly WITHOUT shutting down the remote Pi process!
    socket.end();
  });
  process.stdin.resume();
}

async function ensureAndAttach(name, cwd, piBin, piArgs) {
  const p = pathsFor(name);
  const existing = existsSync(p.sock) ? await tryConnect(p.sock, 400) : null;
  if (existing) {
    existing.destroy();
    await attachSocket(p.sock, true);
    return;
  }

  // Clean stale socket if present
  if (existsSync(p.sock)) {
    try { unlinkSync(p.sock); } catch {}
  }

  const logFd = openSync(p.log, "a", 0o600);
  const daemon = spawn(
    process.execPath,
    [process.argv[1], "daemon", p.name, cwd, piBin, ...piArgs],
    {
      cwd,
      env: process.env,
      detached: true,
      stdio: ["ignore", logFd, logFd],
    },
  );
  daemon.unref();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (existsSync(p.sock)) {
      const probe = await tryConnect(p.sock, 300);
      if (probe) {
        probe.destroy();
        await attachSocket(p.sock, false);
        return;
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }

  let logTail = "";
  try { logTail = readFileSync(p.log, "utf8").slice(-2000); } catch {}
  process.stderr.write("[pi-ssh-rpc-broker] Timed out starting remote Pi daemon.\\n" + logTail + "\\n");
  process.exit(1);
}

async function listSessions() {
  const entries = readdirSync(BASE_DIR).filter((f) => f.endsWith(".json"));
  const active = [];
  for (const file of entries) {
    const metaPath = join(BASE_DIR, file);
    try {
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      const probe = meta.socket && existsSync(meta.socket) ? await tryConnect(meta.socket, 300) : null;
      if (probe) {
        probe.destroy();
        active.push(meta);
      } else {
        try { unlinkSync(metaPath); } catch {}
        try { if (meta.socket && existsSync(meta.socket)) unlinkSync(meta.socket); } catch {}
      }
    } catch {}
  }
  process.stdout.write(JSON.stringify(active) + "\\n");
}

async function killSession(name) {
  const p = pathsFor(name);
  const socket = existsSync(p.sock) ? await tryConnect(p.sock, 500) : null;
  if (!socket) {
    process.stdout.write(JSON.stringify({ killed: false, reason: "Session not running" }) + "\\n");
    return;
  }
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.destroy();
      resolve();
    }, 3000);
    socket.once("close", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.write(JSON.stringify({ type: SHUTDOWN_SENTINEL }) + "\\n");
  });
  process.stdout.write(JSON.stringify({ killed: true, name: p.name }) + "\\n");
}

const [cmd, ...rest] = process.argv.slice(2);
if (cmd === "daemon") {
  const [name, cwd, piBin, ...piArgs] = rest;
  await runDaemon(name, cwd, piBin, piArgs);
} else if (cmd === "ensure") {
  const [name, cwd, piBin, ...piArgs] = rest;
  await ensureAndAttach(name, cwd, piBin, piArgs);
} else if (cmd === "list") {
  await listSessions();
} else if (cmd === "kill") {
  await killSession(rest[0]);
} else {
  process.stderr.write("Usage: broker.mjs <ensure|daemon|list|kill> ...\\n");
  process.exit(2);
}
`;
