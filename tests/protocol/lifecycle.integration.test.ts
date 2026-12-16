import { expect, test } from "bun:test";
import {
  createTasks,
  taskExtension,
} from "../../packages/guardian/src/mcp/tasks";
import { createStreams } from "../../packages/guardian/src/mcp/subscriptions";
import {
  subscription,
  Journal,
  eventsExtension,
} from "../../packages/guardian/src/mcp/events";
import {
  decodeRequest,
  modernVersion,
  type Fields,
} from "../../packages/guardian/src/mcp/protocol";

const name = "guardian.evidence.changed";
const extensions = { [taskExtension]: {}, [eventsExtension]: {} };
function request(method: string, params: Fields = {}, modern = true) {
  const _meta = modern
    ? {
        "io.modelcontextprotocol/protocolVersion": modernVersion,
        "io.modelcontextprotocol/clientCapabilities": { extensions },
      }
    : {};
  return decodeRequest(
    { id: 3, method, params: { ...params, _meta } },
    { extensions },
    new AbortController().signal,
  );
}

test("transport teardown disarms heartbeat and task promotion before returning", async () => {
  const streams = createStreams({
    start: () => undefined,
    accepts: () => false,
  });
  const ready = Promise.withResolvers<void>();
  const active = streams.extension(
    request("events/stream", { name }),
    async () => {
      ready.resolve();
      return 1;
    },
  );
  await ready.promise;
  streams.close();
  await active;
  const tasks = createTasks();
  try {
    expect(
      await tasks.handle(
        request("tools/call", { name: "get_coverage" }),
        async () => ({ content: [] }),
      ),
    ).toEqual({ content: [] });
  } finally {
    tasks.stop();
  }
});
test("detach legacy consumer on broken connection; report startup errors", async () => {
  const detached = Promise.withResolvers<void>();
  const streams = createStreams({
    start: (_, signal) => {
      signal!.addEventListener("abort", () => detached.resolve());
      return Promise.resolve();
    },
    accepts: () => true,
  });
  const ctx = request(
    "resources/subscribe",
    { uri: "guardian://receipt/example" },
    false,
  );
  await streams.extension(ctx, async () => {
    throw Error("closed");
  });
  streams.publish(
    { ownerId: "owner", status: "PASS", transition: "pass", sequence: 1 },
    [],
  );
  await detached.promise;
  streams.close();
  const failed = createStreams({
    start: () => Promise.reject(Error("offline")),
    accepts: () => true,
  });
  await expect(failed.extension(ctx, async () => 1)).rejects.toThrow("offline");
  await expect(
    failed.extension(request("events/stream", { name }), async () => 1),
  ).rejects.toThrow("offline");
  failed.close();
});
test("owner loss or a rejected transport releases active enrollment", async () => {
  for (const lost of [true, false]) {
    let active: AbortSignal | undefined;
    const streams = createStreams({
      start: (_, signal) => {
        active = signal;
        return Promise.resolve();
      },
      accepts: () => true,
      now: () => 0,
      schedule: () => () => {},
    });
    const done = streams.extension(
      request("events/stream", { name, arguments: { autoVerify: true } }),
      async () => {
        throw Error("closed");
      },
    );
    if (lost) {
      streams.publish({ transition: "gap" }, []);
      await expect(done).rejects.toThrow("resubscribe");
    } else await done;
    expect(active?.aborted).toBe(true);
    streams.close();
  }
});
test("reject invalid subscriptions and expire old cursors", () => {
  for (const p of [
    { cursor: 1 },
    { maxAgeMs: -1 },
    { heartbeatMs: 0 },
    { arguments: { dependencies: 1 } },
    { arguments: { include: [false] } },
    { arguments: { autoVerify: 3 } },
  ])
    expect(() => subscription({ name, ...p })).toThrow();
  let now = 0;
  const journal = new Journal(() => now);
  const cursor = journal.cursor;
  for (let sequence = 1; sequence <= 129; sequence++)
    journal.append(
      {
        ownerId: "owner",
        sequence,
        status: "PASS",
        transition: "pass",
        providers: { tests: {} },
        pending: 0,
        selected: 2,
        scope: "affected",
      },
      ["a.ts"],
    );
  now = 200;
  expect(
    journal.resume(subscription({ name, cursor, maxAgeMs: 100 })),
  ).toMatchObject({ entries: [], truncated: true });
});
