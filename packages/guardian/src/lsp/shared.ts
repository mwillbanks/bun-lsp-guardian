// A stdio client owns only its MCP history. One local worker serializes verification.
// Never replay requests on a broken connection: a forced run may already have executed.
import { now } from "../deadline";
import { lintArgs } from "./lint";
import { bunTool, childEnvironment } from "../runtime";
import { startWriter, validRow, type AnalyticsRow } from "../mcp/telemetry";
import { createServer, createConnection, type Socket } from "node:net";
import {
  orderedWriter,
  writeChunk,
  reportTransportError,
  readInput,
} from "../transport";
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
import {
  AutoChecks,
  Interests,
  type EvidenceSink,
  type InterestFilter,
} from "../verification/interests";

type Reply = Record<string, unknown>;
type Verify = (
  method: string,
  args: object,
  signal: AbortSignal,
  subscriber: AbortSignal,
) => Promise<Reply>;

export function profileClock() {
  return process.env.GUARDIAN_PROFILE === "1"
    ? () => performance.now()
    : undefined;
}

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

  constructor(
    private verify: Verify,
    private interests = new Interests(),
    private queueClock?: () => number,
  ) {}

  private auto = new AutoChecks(async (files, signal) => {
    const epoch = this.interests.epoch;
    try {
      await this.request(
        "bunTest/status",
        { files, scope: "affected", compact: true },
        signal,
      );
    } catch {
      if (!signal.aborted && epoch === this.interests.epoch)
        this.interests.publish({
          result: { status: "UNAVAILABLE", scope: "affected" },
          files,
        });
    }
  });

  async subscribe(
    sink: EvidenceSink,
    signal: AbortSignal,
    auto?: InterestFilter,
  ) {
    const observer = this.interests.attachInterest({}, sink, signal);
    if (auto) {
      const leave = this.auto.enroll(this.interests, auto, signal);
      try {
        await this.interests.prepare(signal);
        signal.throwIfAborted();
      } catch (error) {
        leave();
        observer.dispose();
        throw error;
      }
    }
  }

  private async drain() {
    for (const run of this.waiting) {
      this.waiting.delete(run);
      await run();
    }
    this.running = false;
  }

  request(
    method: string,
    args: {
      files?: string[];
      scope?: string;
      compact?: boolean;
      deadline?: number;
    },
    signal: AbortSignal,
  ) {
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
    const queued = this.queueClock?.();
    const run = async () => {
      const queueMs =
        queued === undefined ? undefined : this.queueClock!() - queued;
      group.active = controller;
      const epoch = this.interests.epoch;
      try {
        const reply = await this.verify(
          method,
          args,
          controller.signal,
          signal,
        );
        if (!controller.signal.aborted && epoch === this.interests.epoch)
          this.interests.publish({
            result: { ...reply, coverageMode: method === "bunTest/coverage" },
            files: args.files ?? [],
          });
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
export function ownerEnvironment(source: NodeJS.ProcessEnv = process.env) {
  const env = childEnvironment(source);
  // Strip client-only correlation IDs from both launch and identity.
  // Telemetry consent belongs to the connection, not the verification owner.
  delete env.GUARDIAN_TELEMETRY;
  delete env.CODEX_THREAD_ID;
  delete env.OPENCODE_SESSION_ID;
  delete env.OPENCODE_MESSAGE_ID;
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
    lintArgs,
    bunTool(env.PATH)?.identity,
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

function socketOutput(socket: Socket) {
  let queued = 0;
  const writer = orderedWriter<string>(
    (line) => writeChunk(socket, line),
    () => socket.destroy(),
  );
  return {
    close: writer.close,
    get queued() {
      return queued;
    },
    send(message: object) {
      if (socket.destroyed || !socket.writable) return;
      const line = JSON.stringify(message) + "\n";
      const size = Buffer.byteLength(line);
      queued += size;
      void writer.send(line).then(() => {
        queued -= size;
      });
    },
  };
}

export async function serveShared(
  entry: string,
  verify: Verify,
  stop: () => void,
  announce = (message: string) => {
    try {
      writeSync(1, message);
    } catch (error) {
      // Another client may have connected while the launcher was leaving.
      reportTransportError(error);
    } finally {
      if (message !== "busy") closeSync(1);
    }
  },
  interests = new Interests(),
  createWriter = startWriter,
) {
  let writer: ReturnType<typeof startWriter> | null;
  const path = address(entry, ownerEnvironment());
  const owner = new OwnerLifetime();
  const queue = new VerificationQueue(verify, interests, profileClock());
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
    let submit: ((row: AnalyticsRow) => void) | undefined;
    const output = socketOutput(socket);
    const requests = new Map<number, AbortController>();
    let disconnected = false;
    function disconnect() {
      if (disconnected) return;
      disconnected = true;
      output.close();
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
        if (disconnected || socket.destroyed) return;
        const { id, method, args } = JSON.parse(line);
        if (method === "analytics") {
          if (!Array.isArray(args) || args.length > 256) return;
          for (const row of args) {
            if (!validRow(row)) continue;
            try {
              if (writer === undefined) writer = createWriter() ?? null;
              submit ??= writer?.session();
              submit?.(row);
            } catch {
              // A failed telemetry allocation must not disconnect a verification client.
              writer ??= null;
              return;
            }
          }
          return;
        }
        if (method === "cancel") {
          requests.get(id)?.abort();
          requests.delete(id);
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
            "subscribe",
          ].includes(method)
        )
          throw Error("Invalid verification request");
        const controller = new AbortController();
        requests.set(id, controller);
        if (method === "subscribe") {
          void queue
            .subscribe(
              (event, files) => {
                if (output.queued > 1024 * 1024) {
                  socket.destroy();
                  return;
                }
                output.send({ id, event, files });
              },
              controller.signal,
              args,
            )
            .then(() => {
              if (!controller.signal.aborted) output.send({ id, result: {} });
            })
            .catch(() => {
              if (!controller.signal.aborted) socket.destroy();
            });
          return;
        }
        void queue
          .request(method, args, controller.signal)
          .then((result) => {
            if (!controller.signal.aborted) output.send({ id, result });
          })
          .catch(() => {
            if (!controller.signal.aborted) socket.destroy();
          })
          .finally(() => {
            if (requests.get(id) === controller) requests.delete(id);
          });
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
  server.once("close", () => {
    clearTimeout(idle);
    void writer?.close().catch(reportTransportError);
  });
  return { server, retire };
}
async function dial(path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const socket = createConnection(path);
  const cancel = () => socket.destroy(signal.reason);
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await new Promise<Socket>((resolve, reject) => {
      socket.on("error", reject);
      socket.once("connect", () => resolve(socket));
    });
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
async function attach(entry: string, command: string[], signal: AbortSignal) {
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
    signal.throwIfAborted();
    const prior = identity();
    try {
      return await dial(path, signal);
    } catch (error) {
      if (
        !["ENOENT", "ECONNREFUSED"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
    signal.throwIfAborted();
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
      const chunks: Uint8Array[] = [];
      for await (const chunk of readInput(child.stdout, signal))
        chunks.push(chunk);
      signal.throwIfAborted();
      const handshake = Buffer.concat(chunks).toString();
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
      return await dial(path, signal);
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
  const lifetime = new AbortController();
  let connecting: Promise<ReturnType<typeof bind>> | undefined;
  let active: ReturnType<typeof bind> | undefined;
  let sequence = 0;
  let scheduled = false;
  const rows: AnalyticsRow[] = [];
  let dropped = 0;
  function flush() {
    scheduled = false;
    if (!rows.length || !active) return;
    if (active.output.queued > 65536) dropped += rows.length;
    else {
      rows[0]![6] += dropped;
      dropped = 0;
      active.output.send({ method: "analytics", args: rows });
    }
    rows.length = 0;
  }
  function analytics(row: AnalyticsRow) {
    if (lifetime.signal.aborted) return;
    if (rows.length === 256) {
      dropped++;
      return;
    }
    rows.push(row);
    if (!active) {
      if (!connecting)
        void initialize().catch(() => {
          rows.length = 0;
        });
    } else if (!scheduled) {
      scheduled = true;
      queueMicrotask(flush);
    }
  }

  function bind(socket: Socket) {
    if (lifetime.signal.aborted) {
      socket.destroy();
      throw lifetime.signal.reason;
    }
    const output = socketOutput(socket);
    const listeners = new Map<number, { sink: EvidenceSink; detach(): void }>();
    const pending = new Map<
      number,
      ReturnType<typeof Promise.withResolvers<Reply>>
    >();
    function disconnect() {
      if (active?.socket !== socket) return;
      active = undefined;
      connecting = undefined;
      output.close();

      const local = lifetime.signal.aborted;
      if (local) socket.end();
      else socket.destroy();
      for (const call of pending.values())
        call.reject(
          local
            ? lifetime.signal.reason
            : Error("Lost Guardian owner; request not replayed"),
        );
      pending.clear();
      for (const { sink, detach } of listeners.values()) {
        detach();
        if (!local) {
          try {
            sink({ transition: "gap" }, []);
          } catch (error) {
            reportTransportError(error);
          }
        }
      }
      listeners.clear();
    }
    socket.on("timeout", disconnect);
    socket.on("error", disconnect);
    socket.once("end", disconnect);
    socket.once("close", disconnect);
    const lines = createInterface({ input: socket });
    lines.on("error", disconnect);
    lines.on("line", (line) => {
      try {
        const { id, result, event, files } = JSON.parse(line);
        if (event) listeners.get(id)?.sink(event, files);
        else pending.get(id)?.resolve(result);
      } catch {
        disconnect();
      }
    });
    const channel = { socket, pending, listeners, output, disconnect };
    active = channel;
    flush();
    return channel;
  }

  async function initialize() {
    lifetime.signal.throwIfAborted();
    connecting ??= attach(entry, command, lifetime.signal)
      .then(bind)
      .catch((error) => {
        connecting = undefined;
        throw error;
      });
    const channel = await connecting;
    lifetime.signal.throwIfAborted();
    return channel;
  }

  async function request(
    method: string,
    args: object | undefined,
    signal: AbortSignal,
    sink?: EvidenceSink,
  ) {
    signal.throwIfAborted();
    // A single cancelled request must not cancel a launch needed by other calls.
    const interrupted = Promise.withResolvers<never>();
    const interrupt = () => interrupted.reject(signal.reason);
    signal.addEventListener("abort", interrupt, { once: true });
    const channel = await Promise.race([
      initialize(),
      interrupted.promise,
    ]).finally(() => signal.removeEventListener("abort", interrupt));
    signal.throwIfAborted();
    lifetime.signal.throwIfAborted();
    const { socket, output, pending, listeners } = channel;
    if (active !== channel || socket.destroyed || !socket.writable)
      throw Error("Lost Guardian owner; request not replayed");
    const id = ++sequence;
    const reply = Promise.withResolvers<Reply>();
    const cancel = () => {
      listeners.delete(id);
      pending.get(id)?.reject(signal.reason);
      if (active === channel) output.send({ id, method: "cancel" });
    };
    const detach = () => signal.removeEventListener("abort", cancel);
    pending.set(id, reply);
    if (sink) listeners.set(id, { sink, detach });
    signal.addEventListener("abort", cancel, { once: true });
    // Other subscribers and analytics can keep a shared socket active.
    // Bound each reply independently, without dropping unrelated clients.
    const budget =
      args && "deadline" in args && typeof args.deadline === "number"
        ? Math.max(1, Math.min(90_000, args.deadline - now() + 1000))
        : 90_000;
    const timer = setTimeout(() => {
      reply.reject(Error("Guardian owner request timed out"));
      if (active === channel) output.send({ id, method: "cancel" });
    }, budget);
    try {
      output.send({ id, method, args });
      return await reply.promise;
    } catch (error) {
      listeners.delete(id);
      throw error;
    } finally {
      clearTimeout(timer);
      if (!listeners.has(id)) detach();
      pending.delete(id);
    }
  }
  return {
    initialize,
    analytics,
    async subscribe(
      sink: EvidenceSink,
      signal: AbortSignal,
      auto?: InterestFilter,
    ) {
      await request("subscribe", auto, signal, sink);
    },
    request(method: string, args: object, signal: AbortSignal) {
      return request(method, args, signal);
    },
    close() {
      if (lifetime.signal.aborted) return;
      flush();
      rows.length = 0;
      lifetime.abort(Error("Guardian client closed"));
      active?.disconnect();
    },
  };
}
