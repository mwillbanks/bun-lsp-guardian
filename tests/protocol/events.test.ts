import { expect, test } from "bun:test";
import { Interests } from "../../packages/guardian/src/verification/interests";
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
  return {
    frames,
    wait,
    open,
    publish,
    emit: streams.publish,
    timers,
    close: streams.close,
  };
}

const name = "guardian.evidence.changed";
test("project each listener's own safe paths during live delivery and replay", async () => {
  const f = fixture();
  const args = {
    name,
    arguments: {
      include: ["src/**"],
      exclude: ["src/private/**"],
      dependencies: true,
      coverage: true,
    },
  };
  const a = f.open(1, "events/stream", args);
  await f.wait(1);
  const { cursor } = (f.frames[0] as { params: Fields }).params;
  const result = {
    ownerId: "owner",
    status: "FAIL",
    transition: "failure",
    affectedFiles: ["src/dependent.ts"],
  };
  const files = [
    "other/b.ts",
    "src/private/file.ts",
    "src/../secret",
    "src/a.ts",
  ];
  f.emit({ ...result, sequence: 1 }, files);
  f.emit({ ...result, sequence: 2, coverage: true }, files);
  await f.wait(2);
  a.controller.abort();
  await a.done;
  const b = f.open(2, "events/stream", { ...args, cursor });
  await f.wait(4);
  f.close();
  await b.done;
  for (const index of [1, 3]) {
    const { data } = (f.frames[index] as { params: { data: Fields } }).params;
    expect(data.sequence).toBe(2);
    expect(data.paths).toEqual(["src/a.ts", "src/dependent.ts"]);
  }
  expect(f.timers.size).toBe(0);
});
test("warn late subscribers and replay when dependency metadata was lost", async () => {
  const f = fixture();
  const owner = new Interests("owner");
  const controller = new AbortController();
  owner.attachInterest({}, f.emit, controller.signal);
  const target = "tests/target.test.ts";
  owner.invalidate("src/retained.ts", [target]);
  for (let i = 1; i < 256; i++)
    owner.invalidate(`other/${i}.ts`, [`other/${i}.test.ts`]);
  owner.invalidate("src/shared.ts", [target]);
  const args = {
    name,
    arguments: {
      include: [target],
      dependencies: true,
      transitions: ["failure"],
    },
  };
  const live = f.open(1, "events/stream", args);
  await f.wait(1);
  const { cursor } = (f.frames[0] as { params: Fields }).params;
  owner.publish({ files: ["src/shared.ts"], result: { status: "FAIL" } });
  owner.publish({ files: ["src/retained.ts"], result: { status: "FAIL" } });
  await f.wait(2);
  expect(f.frames[1]).toMatchObject({
    method: "notifications/events/active",
    params: { truncated: true },
  });
  await f.wait(4);
  live.controller.abort();
  await live.done;
  const replay = f.open(2, "events/stream", { ...args, cursor });
  await f.wait(7);
  expect(f.frames[4]).toMatchObject({ params: { truncated: true } });
  for (const index of [2, 5]) {
    expect(f.frames[index]).toMatchObject({
      params: { data: { transition: "gap" } },
    });
    expect(f.frames[index + 1]).toMatchObject({
      params: { data: { transition: "failure", paths: [target] } },
    });
  }
  controller.abort();
  f.close();
  await replay.done;
  expect(f.timers.size).toBe(0);
});

for (const source of ["files", "affectedFiles"]) {
  test(`signal live and replay gaps only beyond 512 ${source}`, async () => {
    const f = fixture();
    const args = {
      name,
      arguments: { include: ["target.ts"], dependencies: true },
    };
    const live = f.open(1, "events/stream", args);
    await f.wait(1);
    const { cursor } = (f.frames[0] as { params: Fields }).params;
    const result = { ownerId: "owner", status: "FAIL", transition: "failure" };
    function publish(sequence: number, count: number) {
      const paths = Array.from(
        { length: count - 1 },
        (_, i) => `other/${i}.ts`,
      );
      paths.push("target.ts");
      if (source === "files") f.emit({ ...result, sequence }, paths);
      else f.emit({ ...result, sequence, affectedFiles: paths }, ["shared.ts"]);
    }
    publish(1, 512);
    await f.wait(2);
    expect(f.frames[1]).toMatchObject({
      params: { data: { sequence: 1, paths: ["target.ts"] } },
    });
    publish(2, 513);
    publish(3, 512);
    await f.wait(3);
    expect(f.frames[2]).toMatchObject({
      method: "notifications/events/active",
      params: { truncated: true },
    });
    await f.wait(4);
    live.controller.abort();
    await live.done;
    const replay = f.open(2, "events/stream", { ...args, cursor });
    await f.wait(6);
    expect(f.frames[4]).toMatchObject({
      method: "notifications/events/active",
      params: { truncated: true },
    });
    for (const index of [3, 5])
      expect(f.frames[index]).toMatchObject({
        params: { data: { sequence: 3, paths: ["target.ts"] } },
      });
    f.close();
    await replay.done;
    expect(f.timers.size).toBe(0);
  });
}

test("push replays matching evidence once and acknowledges gaps", async () => {
  const f = fixture();
  const params = {
    name,
    arguments: { include: ["src/**"], providers: ["lint"] },
  };
  const a = f.open(1, "events/stream", params);
  await f.wait(1);
  const active = f.frames[0] as { params: { cursor: string } };
  expect(f.frames[0]).toEqual({
    jsonrpc: "2.0",
    method: "notifications/events/active",
    params: {
      cursor: expect.any(String),
      truncated: false,
      heartbeatMs: 30000,
      _meta: { "io.modelcontextprotocol/subscriptionId": 1 },
    },
  });
  f.publish(1);
  f.publish(1);
  await f.wait(2);
  a.controller.abort();
  await a.done;
  expect(f.timers.size).toBe(0);
  const b = f.open(2, "events/stream", {
    ...params,
    cursor: active.params.cursor,
  });
  await f.wait(4);
  const occurrence = f.frames[1] as { params: Fields };
  expect(occurrence).toMatchObject({
    method: "notifications/events/event",
    params: {
      name,
      timestamp: "1970-01-01T00:00:00.000Z",
      data: { status: "FAIL", transition: "failure" },
    },
  });
  expect(JSON.stringify(occurrence)).not.toContain("secret");
  expect(f.frames[3]).toMatchObject({
    params: {
      eventId: occurrence.params.eventId,
      cursor: occurrence.params.cursor,
    },
  });
  f.publish(3);
  f.publish(2);
  await f.wait(6);
  expect(f.frames[4]).toMatchObject({
    method: "notifications/events/active",
    params: { truncated: true },
  });
  f.publish(1, "replacement");
  await f.wait(8);
  expect(f.frames[6]).toMatchObject({ params: { truncated: true } });
  f.close();
  await b.done;
  expect(f.timers.size).toBe(0);
});
test("end an overflowing stream and release its enrollment", async () => {
  const f = fixture();
  const stream = f.open(1, "events/stream", { name });
  await f.wait(1);
  for (let sequence = 1; sequence <= 257; sequence++) f.publish(sequence);
  await stream.done;
  expect(f.timers.size).toBe(0);
  expect(f.frames).toHaveLength(1);
  f.close();
});

test("reject unsafe filters and report an unknown cursor", async () => {
  const f = fixture();
  await expect(
    f.open(1, "events/stream", { name, arguments: { include: ["../outside"] } })
      .done,
  ).rejects.toMatchObject({ code: -32602 });
  await expect(
    f.open(2, "events/stream", { name: "unknown" }).done,
  ).rejects.toMatchObject({ code: -32023 });
  const stream = f.open(3, "events/stream", {
    name,
    cursor: "foreign",
    arguments: { exclude: ["src/**"] },
  });
  f.publish(1);
  await f.wait(1);
  expect(f.frames[0]).toMatchObject({ params: { truncated: true } });
  f.timers.values().next().value!();
  await f.wait(2);
  expect(f.frames[1]).toMatchObject({
    method: "notifications/events/heartbeat",
  });
  f.close();
  await stream.done;
});
