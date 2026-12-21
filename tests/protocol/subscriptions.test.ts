import { expect, test } from "bun:test";
import { Interests } from "../../packages/guardian/src/verification/interests";
import { createStreams } from "../../packages/guardian/src/mcp/subscriptions";
import {
  decodeRequest,
  modernVersion,
  type Fields,
} from "../../packages/guardian/src/mcp/protocol";

test("owner gaps retire legacy listeners even when notification delivery fails", async () => {
  const active: AbortSignal[] = [];
  const frames: object[] = [];
  const streams = createStreams({
    now: () => 0,
    accepts: () => true,
    start: (_, signal) => {
      active.push(signal!);
      return Promise.resolve();
    },
  });
  const subscribe = () =>
    streams.extension(
      decodeRequest(
        {
          id: 1,
          method: "resources/subscribe",
          params: { uri: "guardian://current" },
        },
        {},
        new AbortController().signal,
      ),
      async (frame) => {
        frames.push(frame);
        throw Error("disconnected");
      },
    );
  await subscribe();
  streams.publish({ transition: "gap" }, []);
  expect(active[0]?.aborted).toBe(true);
  expect(frames).toHaveLength(1);
  streams.publish({ transition: "gap" }, []);
  expect(frames).toHaveLength(1);
  await subscribe();
  expect(active[1]?.aborted).toBe(false);
  streams.close();
  expect(active[1]?.aborted).toBe(true);
});

test("a failed owner attachment does not retain a subscription", async () => {
  const signals: AbortSignal[] = [];
  const streams = createStreams({
    now: () => 0,
    accepts: () => true,
    start: (_, signal) => {
      signals.push(signal!);
      return Promise.reject(Error("owner unavailable"));
    },
  });
  for (const id of [1, 2]) {
    const ctx = decodeRequest(
      {
        id,
        method: "resources/subscribe",
        params: { uri: "guardian://current" },
      },
      {},
      new AbortController().signal,
    );
    await expect(streams.extension(ctx, async () => 1)).rejects.toThrow(
      "owner unavailable",
    );
  }
  expect(signals.map((s) => s.aborted)).toEqual([true, true]);
  streams.close();
});

function fixture() {
  const frames: object[] = [];
  let next = Promise.withResolvers<void>();
  const send = async (frame: object) => {
    frames.push(frame);
    next.resolve();
    next = Promise.withResolvers<void>();
    return 1;
  };
  const wait = async (n: number) => {
    while (frames.length < n) await next.promise;
  };
  const timers = new Set<() => void>();
  const streams = createStreams({
    start: () => undefined,
    accepts: (value) => value === "guardian://current",
    now: () => 0,
    schedule: (callback) => {
      timers.add(callback);
      return () => {
        timers.delete(callback);
      };
    },
  });
  function open(id: number, method: string, params: Fields, modern = true) {
    const controller = new AbortController();
    const _meta = modern
      ? {
          "io.modelcontextprotocol/protocolVersion": modernVersion,
          "io.modelcontextprotocol/clientCapabilities": {},
        }
      : {};
    const ctx = decodeRequest(
      { id, method, params: { ...params, _meta } },
      {},
      controller.signal,
    );
    return { controller, done: streams.extension(ctx, send) };
  }
  function publish(sequence: number, ownerId = "owner") {
    streams.publish(
      {
        sequence,
        ownerId,
        status: "FAIL",
        transition: "failure",
        providers: { lint: {} },
        text: "secret",
      },
      ["src/a.ts"],
    );
  }
  return {
    frames,
    wait,
    open,
    publish,
    timers,
    close: streams.close,
    sink: streams.publish,
  };
}

test("acknowledge effective scopes before interleaved updates and isolate cancellation", async () => {
  const f = fixture();
  const uri = "guardian://current";
  const notifications = { resourceSubscriptions: [uri] };
  const open = (id: number) =>
    f.open(id, "subscriptions/listen", {
      notifications: { ...notifications, toolsListChanged: true },
    });
  const a = open(1),
    b = open(2);
  f.publish(1);
  await f.wait(4);
  const frame = (id: number, name: string, body: Fields) => ({
    jsonrpc: "2.0",
    method: "notifications/" + name,
    params: {
      _meta: { "io.modelcontextprotocol/subscriptionId": id },
      ...body,
    },
  });
  const ack = (id: number) =>
    frame(id, "subscriptions/acknowledged", { notifications });
  const update = (id: number) => frame(id, "resources/updated", { uri });
  expect(f.frames).toEqual([ack(1), ack(2), update(1), update(2)]);
  a.controller.abort();
  await a.done;
  f.publish(1);
  f.publish(2);
  await f.wait(5);
  expect(f.frames.slice(4)).toEqual([update(2)]);
  f.close();
  await b.done;
  await expect(
    f.open(3, "subscriptions/listen", {
      notifications: { resourceSubscriptions: ["*"] },
    }).done,
  ).rejects.toMatchObject({ code: -32602 });
});
test("a worker gap keeps the owner subscription live across generation reset", async () => {
  const f = fixture();
  const owner = new Interests("owner");
  const uri = "guardian://current";
  const stream = f.open(1, "subscriptions/listen", {
    notifications: { resourceSubscriptions: [uri] },
  });
  owner.attachInterest({}, f.sink, stream.controller.signal);
  owner.publish({ files: [], result: { status: "PASS", generation: 10 } });
  owner.disconnect();
  owner.publish({ files: [], result: { status: "FAIL", generation: 1 } });
  owner.invalidate("src/a.ts");
  await f.wait(5);
  expect(f.frames.slice(1)).toEqual(
    Array(4).fill(
      expect.objectContaining({
        method: "notifications/resources/updated",
      }),
    ),
  );
  stream.controller.abort();
  await stream.done;
  f.close();
});

test("legacy subscriptions use URI updates without stream metadata", async () => {
  const f = fixture(),
    params = { uri: "guardian://current" };
  await f.open(1, "resources/subscribe", params, false).done;
  f.publish(1);
  await f.open(2, "resources/unsubscribe", params, false).done;
  f.publish(2);
  expect(f.frames).toEqual([
    { jsonrpc: "2.0", method: "notifications/resources/updated", params },
  ]);
});
