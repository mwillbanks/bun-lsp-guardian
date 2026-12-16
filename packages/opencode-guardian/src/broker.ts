import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import {
  modernVersion,
  record,
  type Fields,
} from "../../guardian/src/mcp/protocol";
import { eventsExtension } from "../../guardian/src/mcp/events";

const subscriptionKey = "io.modelcontextprotocol/subscriptionId";
const _meta = {
  "io.modelcontextprotocol/protocolVersion": modernVersion,
  "io.modelcontextprotocol/clientCapabilities": {
    extensions: { [eventsExtension]: {} },
  },
};

// The stream and checkpoint share a transport, not a second verification owner.
export async function openBroker(
  command: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  notify: (params?: Fields) => void,
) {
  signal.throwIfAborted();
  const child = spawn(command, [], {
    cwd,
    env,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<void>((resolve) =>
    child.once("close", () => resolve()),
  );
  const active = Promise.withResolvers<void>();
  const pending = new Map<
    number,
    ReturnType<typeof Promise.withResolvers<Fields>>
  >();
  let sequence = 1,
    closing = false,
    failure: Error | undefined;
  function send(message: Fields) {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  }
  function fail(error: Error) {
    if (closing || failure) return;
    failure = error;
    active.reject(error);
    for (const request of pending.values()) request.reject(error);
    pending.clear();
    child.kill();
    notify();
  }
  const abort = () => fail(new Error("Guardian session interrupted"));
  signal.addEventListener("abort", abort, { once: true });
  child.once("error", fail);
  child.stdin.on("error", fail);
  const lines = createInterface({ input: child.stdout });
  lines.on("close", () => fail(Error("Guardian disconnected")));
  lines.on("line", (line) => {
    try {
      const { id, method, params, result, error } = JSON.parse(line);
      if (id === 1 && !closing) throw Error("Guardian stream rejected");
      if (params?._meta?.[subscriptionKey] === 1) {
        if (method === "notifications/events/active") {
          if (params.truncated) notify();
          active.resolve();
        }
        if (method === "notifications/events/event") notify(params);
      }
      const request = pending.get(id);
      if (!request) return;
      const value =
        result?._meta?.["guardian/evidence"] ?? result?.structuredContent;
      if (error || result?.isError || !record(value))
        request.reject(Error("Guardian status unavailable"));
      else request.resolve(value);
      pending.delete(id);
    } catch {
      fail(Error("Invalid Guardian response"));
    }
  });
  async function close() {
    closing = true;
    if (!failure) {
      send({ method: "notifications/cancelled", params: { requestId: 1 } });
      child.stdin.end();
    }
    for (const request of pending.values())
      request.reject(Error("Guardian session closed"));
    pending.clear();
    await closed;
    signal.removeEventListener("abort", abort);
  }
  try {
    send({
      id: 1,
      method: "events/stream",
      params: {
        name: "guardian.evidence.changed",
        arguments: { autoVerify: false },
        _meta,
      },
    });
    await active.promise;
  } catch (error) {
    await close();
    throw error;
  }
  return {
    close,
    assertConnected() {
      if (failure || closing) throw failure ?? Error("Guardian session closed");
    },
    async status(files: string[], coverage: boolean, cancel: AbortSignal) {
      this.assertConnected();
      cancel.throwIfAborted();
      const id = ++sequence;
      const request = Promise.withResolvers<Fields>();
      pending.set(id, request);
      const stop = () => {
        send({ method: "notifications/cancelled", params: { requestId: id } });
        request.reject(cancel.reason);
      };
      cancel.addEventListener("abort", stop, { once: true });
      try {
        send({
          id,
          method: "tools/call",
          params: {
            name: coverage ? "get_coverage" : "get_status",
            arguments: coverage ? { files } : { scope: "affected", files },
            _meta,
          },
        });
        return await request.promise;
      } finally {
        pending.delete(id);
        cancel.removeEventListener("abort", stop);
      }
    },
  };
}
