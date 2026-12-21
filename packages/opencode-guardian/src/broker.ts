import { spawn } from "node:child_process";
import {
  orderedWriter,
  writeChunk,
  reportTransportError,
} from "../../guardian/src/transport";
import { createInterface } from "node:readline";
import {
  modernVersion,
  record,
  type Fields,
} from "../../guardian/src/mcp/protocol";
import { eventsExtension } from "../../guardian/src/mcp/events";

const streamId = 1;
const maxCatalogPages = 64;
const subscriptionKey = "io.modelcontextprotocol/subscriptionId";
const _meta = {
  "io.modelcontextprotocol/protocolVersion": modernVersion,
  "io.modelcontextprotocol/clientInfo": { name: "opencode", version: "1" },
  "io.modelcontextprotocol/clientCapabilities": {
    extensions: { [eventsExtension]: {} },
  },
};

export type ObserveStatus = (call: {
  name: "get_coverage" | "get_status";
  arguments: { scope?: string; files: string[] };
  started: number;
  finished: number;
  evidence?: Fields;
}) => void;

export function spawnBroker(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
) {
  const child = spawn(command, [], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  let reaping = false;
  function reap(force: boolean) {
    if (reaping) return;
    reaping = true;
    if (force) child.kill();
    const terminate = force ? undefined : setTimeout(() => child.kill(), 1000);
    const kill = setTimeout(
      () => {
        child.kill("SIGKILL");
        child.stdin.destroy();
        child.stdout.destroy();
      },
      force ? 1000 : 2000,
    );
    void closed.then(() => {
      clearTimeout(terminate);
      clearTimeout(kill);
    });
  }
  return { child, closed, reap };
}

// The stream and checkpoint share a transport, not a second verification owner.
export async function openBroker(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  notify: (params?: Fields) => void,
) {
  signal.throwIfAborted();
  const { child, closed, reap } = spawnBroker(command, cwd, env);
  const active = Promise.withResolvers<void>();
  const pending = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<Fields>>
  >();
  let sequence = streamId;
  let closing = false;
  let streaming = false;
  let failure: Error | undefined;
  function assertConnected() {
    if (failure || closing) throw failure ?? Error("Guardian session closed");
  }
  const output = orderedWriter<Fields>(
    (message) =>
      writeChunk(
        child.stdin,
        JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n",
      ),
    fail,
  );
  function send(message: Fields) {
    if (!closing && !failure) void output.send(message);
  }
  function fail(reason: unknown) {
    if (closing || failure) return;
    const error = reason instanceof Error ? reason : Error(String(reason));
    failure = error;
    signal.removeEventListener("abort", abort);
    output.close();
    active.reject(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    reap(true);
    try {
      notify();
    } catch (error) {
      reportTransportError(error);
    }
  }
  const abort = () => fail(new Error("Guardian session interrupted"));
  signal.addEventListener("abort", abort, { once: true });
  child.once("error", fail);
  child.stdin.on("error", fail);
  child.stdin.once("close", () => fail(Error("Guardian input closed")));
  const lines = createInterface({ input: child.stdout });
  lines.on("error", fail);
  lines.on("close", () => fail(Error("Guardian disconnected")));
  lines.on("line", (line) => {
    if (closing || failure) return;
    try {
      const { id, method, params, result, error } = JSON.parse(line);
      if (id === streamId) {
        fail(Error(error?.message ?? "Guardian stream ended"));
        return;
      }
      if (params?._meta?.[subscriptionKey] === streamId) {
        if (method === "notifications/events/active") {
          if (params.truncated) notify();
          active.resolve();
        }
        if (method === "notifications/events/event") notify(params);
      }
      const request = pending.get(id);
      if (!request) return;
      if (error || result?.isError || !record(result))
        request.reject(
          Error(
            error?.message ??
              result?.content?.[0]?.text ??
              "Guardian request failed",
          ),
        );
      else request.resolve(result);
      pending.delete(id);
    } catch {
      fail(Error("Invalid Guardian response"));
    }
  });
  async function request(method: string, params: Fields, cancel: AbortSignal) {
    assertConnected();
    cancel.throwIfAborted();
    const id = ++sequence;
    const reply = Promise.withResolvers<Fields>();
    pending.set(id, reply);
    const stop = () => {
      send({ method: "notifications/cancelled", params: { requestId: id } });
      reply.reject(cancel.reason);
    };
    cancel.addEventListener("abort", stop, { once: true });
    try {
      send({ id, method, params: { ...params, _meta } });
      return await reply.promise;
    } finally {
      pending.delete(id);
      cancel.removeEventListener("abort", stop);
    }
  }
  function close() {
    if (closing) return closed;
    closing = true;
    signal.removeEventListener("abort", abort);
    output.close();
    for (const request of pending.values())
      request.reject(Error("Guardian session closed"));
    pending.clear();
    reap(false);
    if (!failure && child.stdin.writable) {
      const cancel = streaming
        ? JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/cancelled",
            params: { requestId: streamId },
          }) + "\n"
        : undefined;
      child.stdin.end(cancel);
    }
    return closed;
  }
  // A negotiation failure can close the transport before we await stream activation.
  void active.promise.catch(() => {});
  const tools = new Map<string, Fields>();
  try {
    const { capabilities } = await request("server/discover", {}, signal);
    if (
      !record(capabilities) ||
      !record(capabilities.tools) ||
      !record(capabilities.extensions) ||
      !record(capabilities.extensions[eventsExtension])
    )
      throw Error("Guardian does not offer tools and evidence events");
    let cursor: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; ; page++) {
      if (page === maxCatalogPages)
        throw Error("Guardian tool catalog exceeded the page limit");
      const { tools: entries, nextCursor } = await request(
        "tools/list",
        cursor === undefined ? {} : { cursor },
        signal,
      );
      if (!Array.isArray(entries)) throw Error("Invalid Guardian tool catalog");
      for (const tool of entries)
        if (
          record(tool) &&
          typeof tool.name === "string" &&
          record(tool.inputSchema) &&
          record(tool.inputSchema.properties)
        )
          tools.set(tool.name, tool.inputSchema.properties);
      if (nextCursor === undefined) break;
      if (typeof nextCursor !== "string" || !nextCursor || seen.has(nextCursor))
        throw Error("Invalid Guardian catalog cursor");
      seen.add(nextCursor);
      cursor = nextCursor;
    }
    signal.throwIfAborted();
    streaming = true;
    send({
      id: streamId,
      method: "events/stream",
      params: {
        name: "guardian.evidence.changed",
        arguments: { autoVerify: false },
        _meta,
      },
    });
    await active.promise;
    assertConnected();
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    assertConnected,
    async status(
      files: string[],
      coverage: boolean,
      cancel: AbortSignal,
      observe?: ObserveStatus,
    ) {
      const name = coverage ? "get_coverage" : "get_status";
      const properties = tools.get(name);
      if (!properties || !Object.hasOwn(properties, "files"))
        throw Error("Guardian does not offer scoped " + name);
      const explicitlyScoped = !coverage && Object.hasOwn(properties, "scope");
      const args = explicitlyScoped ? { scope: "affected", files } : { files };
      const params = { name, arguments: args } as const;
      assertConnected();
      cancel.throwIfAborted();
      const started = observe ? performance.timeOrigin + performance.now() : 0;
      let evidence: Fields | undefined;
      try {
        // Acceptance needs full provider and execution evidence, not a receipt.
        const result = await request("tools/call", params, cancel);
        cancel.throwIfAborted();
        assertConnected();
        const metadata = record(result._meta)
          ? result._meta["guardian/evidence"]
          : undefined;
        const value = metadata ?? result.structuredContent;
        if (!record(value))
          throw Error("Guardian verification evidence unavailable");
        evidence = value;
        return value;
      } finally {
        observe?.({
          ...params,
          started,
          finished: performance.timeOrigin + performance.now(),
          evidence,
        });
      }
    },
  };
}
