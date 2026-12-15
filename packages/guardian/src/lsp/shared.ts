// A stdio client owns only its MCP history. One local worker serializes verification.
// Never replay requests on a broken connection: a forced run may already have executed.
import { createServer, createConnection, type Socket } from "node:net";
import {
  writeSync,
  closeSync,
  unlinkSync,
  rmdirSync,
  lstatSync,
  mkdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

type Reply = Record<string, unknown>;
type Verify = (
  method: string,
  args: object,
  signal: AbortSignal,
  subscriber: AbortSignal,
) => Promise<Reply>;

// Each subscriber still prepares its own revision after the preceding check.
// Sharing protects useful running work, never a possibly stale response.
export class VerificationQueue {
  tail = Promise.resolve();
  private groups = new Map<
    string | symbol,
    { count: number; active?: AbortController }
  >();

  private waiting = new Set<() => Promise<void>>();
  private running = false;

  constructor(private verify: Verify) {}

  private async drain() {
    for (const run of this.waiting) {
      this.waiting.delete(run);
      await run();
    }
    this.running = false;
  }

  request(method: string, args: { files?: string[] }, signal: AbortSignal) {
    signal.throwIfAborted();
    if (method === "details") return this.verify(method, args, signal, signal);
    const key =
      method === "bunTest/status"
        ? JSON.stringify([...new Set(args.files)].sort())
        : Symbol();
    const controller = new AbortController();
    const group = this.groups.get(key) ?? { count: 0 };
    this.groups.set(key, group);
    group.count++;
    const leave = () => {
      if (--group.count) return;
      this.groups.delete(key);
      group.active?.abort();
    };
    const result = Promise.withResolvers<Reply>();
    const cancel = () => {
      this.waiting.delete(run);
      leave();
      result.reject(signal.reason);
    };
    const queued =
      process.env.GUARDIAN_PROFILE === "1" ? performance.now() : undefined;
    const run = async () => {
      const queueMs =
        queued === undefined ? undefined : performance.now() - queued;
      group.active = controller;
      try {
        const reply = await this.verify(
          method,
          args,
          controller.signal,
          signal,
        );
        result.resolve(queueMs === undefined ? reply : { ...reply, queueMs });
      } catch (error) {
        result.reject(error);
      } finally {
        group.active = undefined;
        if (!signal.aborted) leave();
        signal.removeEventListener("abort", cancel);
      }
    };
    signal.addEventListener("abort", cancel, { once: true });
    this.waiting.add(run);
    if (!this.running) {
      this.running = true;
      this.tail = Promise.resolve().then(() => this.drain());
    }
    return result.promise;
  }
}
// Codex injects per-session command shims. Remove them from execution as well
// as discovery; other PATH entries (including empty components) keep their order.
function ownerEnvironment() {
  const env = { ...process.env };
  if (env.PATH !== undefined) {
    const paths = env.PATH.split(":").filter(
      (path) =>
        !/\/(?:arg0\/codex-arg0-[^/]+|\.codex\/tmp\/arg0-macos\/codex-arg0[A-Za-z0-9]{6})\/?$/.test(
          path,
        ),
    );
    if (!paths.length)
      throw Error("No executable search path outside Codex shims");
    env.PATH = paths.join(":");
  }
  return env;
}

function address(entry: string, env: NodeJS.ProcessEnv) {
  if (!process.getuid) throw Error("Shared Guardian needs a local Unix socket");
  const uid = process.getuid();
  const dir = "/tmp/bun-guardian-" + uid;
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const root = lstatSync(dir);
  if (!root.isDirectory() || root.uid !== uid || (root.mode & 0o077) !== 0)
    throw Error("Expected a private Guardian socket directory");
  const build = statSync(entry, { bigint: true });
  const identity = JSON.stringify([
    realpathSync(process.cwd()),
    entry,
    build.ino.toString(),
    build.ctimeNs.toString(),
    Bun.version,
    process.execPath,
    Object.entries(env).sort(([a], [b]) => a.localeCompare(b)),
  ]);
  return join(dir, Bun.SHA256.hash(identity, "hex").slice(0, 48));
}

export class OwnerLifetime {
  private clients = 0;
  private generation = 0;

  connect() {
    this.clients++;
    this.generation++;
  }

  disconnect() {
    return --this.clients === 0;
  }

  async retire(tail: Promise<void>, close: () => void) {
    const generation = this.generation;
    await tail;
    // Even a client that already left again owns a fresh grace period.
    if (!this.clients && generation === this.generation) close();
  }
}

export async function serveShared(
  entry: string,
  verify: Verify,
  stop: () => void,
  announce = (message: string) => {
    writeSync(1, message);
    if (message !== "busy") closeSync(1);
  },
) {
  const path = address(entry, ownerEnvironment());
  const owner = new OwnerLifetime();
  const queue = new VerificationQueue(verify);
  function retire() {
    void owner.retire(queue.tail, () => {
      server.close();
      stop();
    });
  }
  const server = createServer((socket) => {
    owner.connect();
    clearTimeout(idle);
    const disconnectSocket = () => socket.destroy();
    socket.on("error", disconnectSocket);
    const requests = new Map<number, AbortController>();
    function disconnect() {
      for (const controller of requests.values()) controller.abort();
      requests.clear();
    }
    socket.once("end", disconnect);
    socket.once("close", () => {
      disconnect();
      if (owner.disconnect()) idle = setTimeout(retire, 5000);
    });
    const lines = createInterface({ input: socket });
    lines.on("error", disconnectSocket);
    lines.on("line", (line) => {
      try {
        const { id, method, args } = JSON.parse(line);
        if (method === "cancel") {
          requests.get(id)?.abort();
          return;
        }
        if (
          !Number.isSafeInteger(id) ||
          requests.has(id) ||
          ![
            "bunTest/status",
            "bunTest/coverage",
            "bunTest/run",
            "details",
          ].includes(method)
        )
          throw Error("Invalid verification request");
        const controller = new AbortController();
        requests.set(id, controller);
        void queue
          .request(method, args, controller.signal)
          .then((result) => {
            if (!controller.signal.aborted)
              socket.write(JSON.stringify({ id, result }) + "\n");
          })
          .catch(() => {
            if (!controller.signal.aborted) socket.destroy();
          })
          .finally(() => requests.delete(id));
      } catch {
        socket.destroy();
      }
    });
  });
  // Reap a startup orphan if its requesting client goes away before connecting.
  let idle = setTimeout(retire, 10000);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
  } catch (error) {
    clearTimeout(idle);
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
    announce("busy");
    return;
  }
  announce("ready:" + path);
  server.once("close", () => clearTimeout(idle));
  return { server, retire };
}
async function dial(path: string) {
  return new Promise<Socket>((resolve, reject) => {
    const s = createConnection(path);
    s.on("error", reject);
    s.once("connect", () => resolve(s));
  });
}
async function attach(entry: string, command: string[]) {
  const env = ownerEnvironment();
  const path = address(entry, env);
  function identity() {
    const s = lstatSync(path, { bigint: true, throwIfNoEntry: false });
    if (s && !s.isSocket()) throw Error("Unexpected Guardian endpoint");
    return s ? [s.dev, s.ino, s.ctimeNs].join("-") : undefined;
  }
  // A clean close unlinks the socket. Reclaim a killed owner's inode only
  // after two refused connections and a failed bind to that same address.
  for (let attempt = 0; attempt < 4; attempt++) {
    const prior = identity();
    try {
      return await dial(path);
    } catch (error) {
      if (
        !["ENOENT", "ECONNREFUSED"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
    const child = Bun.spawn([...command, "--guardian-owner"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      detached: true,
      env,
    });
    let busy = false;
    const deadline = setTimeout(() => child.kill(), 10000);
    try {
      const handshake = await new Response(child.stdout).text();
      busy = handshake === "busy";
      // A competing launcher can exit before its pipe is read. Only the
      // verified socket connection establishes readiness, never the pipe.
      if (handshake && !busy && handshake !== "ready:" + path)
        throw Error("Guardian owner workspace identity changed");
    } finally {
      clearTimeout(deadline);
      child.unref();
    }
    try {
      return await dial(path);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT") continue;
      if (code !== "ECONNREFUSED") throw error;
      if (!busy || !prior || prior !== identity()) continue;
      const claim = path + "." + prior;
      try {
        mkdirSync(claim, { mode: 0o700 });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw e;
      }
      try {
        if (identity() === prior) unlinkSync(path);
      } finally {
        rmdirSync(claim);
      }
    }
  }
  throw Error("Shared Guardian could not acquire a workspace socket");
}

export function sharedVerifier(entry: string, command: string[]) {
  let connecting: Promise<ReturnType<typeof bind>> | undefined;
  let closed = false;
  let sequence = 0;

  function bind(socket: Socket) {
    const pending = new Map<
      number,
      { resolve(value: Reply): void; reject(error: Error): void }
    >();
    const disconnectSocket = () => socket.destroy();
    socket.on("timeout", disconnectSocket);
    socket.on("error", disconnectSocket);
    socket.once("close", () => {
      for (const call of pending.values())
        call.reject(Error("Lost Guardian owner; request not replayed"));
      pending.clear();
    });
    const lines = createInterface({ input: socket });
    lines.on("error", disconnectSocket);
    lines.on("line", (line) => {
      try {
        const { id, result } = JSON.parse(line);
        pending.get(id)?.resolve(result);
      } catch {
        socket.destroy();
      }
    });
    if (closed) socket.destroy();
    return { socket, pending };
  }

  async function initialize() {
    if (closed) throw Error("Guardian client closed");
    if (connecting) {
      const current = connecting;
      const channel = await current;
      if (!channel.socket.destroyed) return channel;
      if (connecting === current) connecting = undefined;
    }
    connecting ??= attach(entry, command)
      .then(bind)
      .catch((error) => {
        connecting = undefined;
        throw error;
      });
    return connecting;
  }
  return {
    initialize,
    async request(method: string, args: object, signal: AbortSignal) {
      const { socket, pending } = await initialize();
      signal.throwIfAborted();
      if (socket.destroyed)
        throw Error("Lost Guardian owner; request not replayed");
      const id = ++sequence;
      const cancel = () => {
        pending.get(id)?.reject(signal.reason);
        if (!socket.destroyed)
          socket.write(JSON.stringify({ id, method: "cancel" }) + "\n");
      };
      socket.setTimeout(90000);
      try {
        return await new Promise<Reply>((resolve, reject) => {
          pending.set(id, { resolve, reject });
          signal.addEventListener("abort", cancel, { once: true });
          socket.write(JSON.stringify({ id, method, args }) + "\n");
        });
      } finally {
        signal.removeEventListener("abort", cancel);
        pending.delete(id);
        if (!pending.size) socket.setTimeout(0);
      }
    },
    close() {
      closed = true;
      void connecting?.then(
        ({ socket }) => socket.destroy(),
        () => {},
      );
    },
  };
}
