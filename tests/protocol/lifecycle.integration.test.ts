import { expect, spyOn, test } from "bun:test";
import { PassThrough } from "node:stream";
import {
  reportTransportError,
  writeChunk,
} from "../../packages/guardian/src/transport";
import { join } from "node:path";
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

import { serveMcp } from "../../packages/guardian/mcp-lsp-bridge";
import { serveLsp } from "../../packages/guardian/bun-test-lsp";
import { frame } from "../../packages/guardian/src/lsp/client";
import { serveTypes } from "../../packages/guardian/src/lsp/providers";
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

function lines(...methods: string[]) {
  return Buffer.from(
    methods
      .map(
        (method, id) =>
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            method,
            params: {
              name,
              _meta: {
                "io.modelcontextprotocol/protocolVersion": modernVersion,
                "io.modelcontextprotocol/clientCapabilities": { extensions },
              },
            },
          }) + "\n",
      )
      .join(""),
  );
}

test("the executable reaps a broken output with stdin still open", async () => {
  const child = Bun.spawn(
    [
      Bun.which("bun")!,
      join(import.meta.dir, "../../packages/guardian/mcp-lsp-bridge.ts"),
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 3000,
      killSignal: "SIGKILL",
      env: { ...process.env, GUARDIAN_SHARED: "0", GUARDIAN_TELEMETRY: "0" },
    },
  );
  const errors = new Response(child.stderr).text();
  try {
    await child.stdout.cancel();
    child.stdin.write(lines("ping"));
    await child.stdin.flush();
    expect(await child.exited).toBe(0);
    expect(await errors).toBe("");
  } finally {
    if (child.exitCode === null) child.kill();
    await child.exited;
  }
});

test("EOF before initialization does not write any frames", async () => {
  const empty = () =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });
  let writes = 0;
  const send = async () => ++writes;
  await serveMcp(empty(), send);
  await serveLsp(empty(), send);
  await serveTypes(empty(), send);
  expect(writes).toBe(0);
});

test("type worker sees EOF during a stalled write and discards queued work", async () => {
  const blocked = Promise.withResolvers<number>();
  const started = Promise.withResolvers<void>();
  let writes = 0;
  async function* input() {
    yield Buffer.concat(
      [1, 2].map((id) => frame({ jsonrpc: "2.0", id, method: "initialize" })),
    );
    await started.promise;
  }
  try {
    await serveTypes(input(), () => {
      writes++;
      started.resolve();
      return blocked.promise;
    });
    expect(writes).toBe(1);
  } finally {
    blocked.resolve(1);
  }
});

test("an asynchronous LSP output failure releases the reader without a second error reply", async () => {
  for (const serve of [serveLsp, serveTypes]) {
    const bytes = frame({ jsonrpc: "2.0", id: 1, method: "initialize" });
    const input = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Buffer.concat([bytes, bytes]));
      },
    });
    let writes = 0;
    await serve(input, async () => {
      writes++;
      throw Object.assign(Error("closed"), { code: "EPIPE" });
    });
    expect(input.locked).toBe(false);
    expect(writes).toBe(1);
  }
});

test("closed writes reject and only unexpected transport errors reach stderr", async () => {
  const output = new PassThrough();
  output.destroy();
  await expect(writeChunk(output, "reply")).rejects.toMatchObject({
    code: "EPIPE",
  });
  const diagnostics: unknown[] = [];
  const log = spyOn(console, "error").mockImplementation((error) => {
    diagnostics.push(error);
  });
  try {
    for (const code of ["EPIPE", "ECONNRESET", "ERR_STREAM_DESTROYED"])
      reportTransportError(Object.assign(Error("disconnected"), { code }));
    const failure = Object.assign(Error("write failed"), { code: "EIO" });
    reportTransportError(failure);
    expect(diagnostics).toEqual([failure]);
  } finally {
    log.mockRestore();
  }
});

test("a failed output stops all buffered replies before initialization", async () => {
  let writes = 0;
  async function* input() {
    yield lines("ping", "ping");
  }
  await serveMcp(input(), async () => {
    writes++;
    throw Object.assign(Error("closed"), { code: "EPIPE" });
  });
  expect(writes).toBe(1);
});

test("backpressure preserves order across notifications, replies and parse errors", async () => {
  const blocked = Promise.withResolvers<number>();
  const notified = Promise.withResolvers<void>();
  const queued = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const sent: object[] = [];
  async function* input() {
    yield lines("events/stream");
    await notified.promise;
    yield Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping"}\nbad\n');
    queued.resolve();
    await done.promise;
  }
  const serving = serveMcp(input(), async (message) => {
    sent.push(message);
    if (sent.length === 1) {
      notified.resolve();
      return blocked.promise;
    }
    if (sent.length === 3) done.resolve();
    return 1;
  });
  await queued.promise;
  const before = sent.length;
  blocked.resolve(1);
  await serving;
  expect(before).toBe(1);
  expect(sent).toMatchObject([
    { method: "notifications/events/active" },
    { id: 2, result: {} },
    { id: null, error: { code: -32700 } },
  ]);
});

test("output loss releases an open input during event delivery", async () => {
  const input = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(lines("events/stream"));
    },
  });
  const sent: object[] = [];
  await serveMcp(input, async (message) => {
    sent.push(message);
    throw Object.assign(Error("closed"), { code: "EPIPE" });
  });
  expect(sent).toMatchObject([{ method: "notifications/events/active" }]);
  expect(input.locked).toBe(false);
});

test.each(["ping", "events/stream"])(
  "input EOF drops queued frames while %s is blocked",
  async (method) => {
    const blocked = Promise.withResolvers<number>();
    const started = Promise.withResolvers<void>();
    const sent: object[] = [];
    async function* input() {
      yield lines(method, method);
      await started.promise;
    }
    try {
      await serveMcp(input(), async (message) => {
        sent.push(message);
        started.resolve();
        return blocked.promise;
      });
    } finally {
      blocked.resolve(1);
    }
    expect(sent).toHaveLength(1);
  },
);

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
