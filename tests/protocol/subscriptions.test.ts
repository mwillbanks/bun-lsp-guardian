import { expect, test } from "bun:test";
import { createStreams } from "../../packages/guardian/src/mcp/subscriptions";
import {
  decodeRequest,
  modernVersion,
  type Fields,
} from "../../packages/guardian/src/mcp/protocol";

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
  return { frames, wait, open, publish, timers, close: streams.close };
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
