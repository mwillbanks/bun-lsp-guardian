import { expect, test } from "bun:test";
import {
  createTasks,
  taskExtension,
} from "../../packages/guardian/src/mcp/tasks";
import {
  decodeRequest,
  modernVersion,
  type Fields,
  type RequestContext,
} from "../../packages/guardian/src/mcp/protocol";

function fixture() {
  let time = 0;
  const timers = new Map<number, () => void>();
  const tasks = createTasks({
    now: () => time,
    schedule(callback, delay) {
      timers.set(delay, callback);
      return () => {
        timers.delete(delay);
      };
    },
  });
  const work = Promise.withResolvers<Fields>();
  let signal: AbortSignal | undefined;
  const invoke = (ctx: RequestContext) => {
    signal = ctx.signal;
    return work.promise;
  };
  function request(method: string, params: Fields, optIn = true) {
    const extensions = { [taskExtension]: {} };
    const _meta = {
      "io.modelcontextprotocol/protocolVersion": modernVersion,
      "io.modelcontextprotocol/clientCapabilities": {
        extensions: optIn ? extensions : {},
      },
    };
    return decodeRequest(
      { method, id: 1, params: { ...params, _meta } },
      { extensions },
      new AbortController().signal,
    );
  }
  const call = request("tools/call", { name: "get_coverage" });
  async function start() {
    const response = tasks.handle(call, invoke);
    timers.get(500)?.();
    const result = await response;
    expect(result).toMatchObject({
      resultType: "task",
      status: "working",
      createdAt: "1970-01-01T00:00:00.000Z",
      ttlMs: 300000,
    });
    return { taskId: result?.taskId };
  }
  return {
    tasks,
    timers,
    invoke,
    call,
    request,
    start,
    work,
    aborted: () => signal?.aborted,
    advance: (ms: number) => {
      time += ms;
    },
  };
}

test("only negotiated slow broad work gets a handle", async () => {
  const { tasks, call, request, invoke, timers } = fixture();
  expect(
    await tasks.handle(
      request("tools/call", { name: "force_run" }, false),
      invoke,
    ),
  ).toBeUndefined();
  expect(
    await tasks.handle(request("tools/call", { name: "get_status" }), invoke),
  ).toBeUndefined();
  expect(
    await tasks.handle(
      request("tools/call", {
        name: "get_coverage",
        arguments: { files: ["a.ts"] },
      }),
      invoke,
    ),
  ).toBeUndefined();
  expect(await tasks.handle(call, async () => ({ content: [] }))).toEqual({
    content: [],
  });
  expect(timers.size).toBe(0);
});

test("reconnect within the owner retrieves terminal results until expiry", async () => {
  const { tasks, start, work, request, advance, timers, invoke } = fixture();
  const id = await start();
  const get = () => tasks.handle(request("tasks/get", id), invoke);
  expect(await get()).not.toHaveProperty("result");
  await expect(
    createTasks().handle(request("tasks/get", id), invoke),
  ).rejects.toThrow("Unknown");
  work.resolve({ content: [] });
  await work.promise;
  advance(299999);
  expect(await get()).toMatchObject({
    resultType: "complete",
    status: "completed",
    result: { resultType: "complete", content: [] },
  });
  await expect(
    tasks.handle(request("tasks/cancel", id), invoke),
  ).rejects.toThrow("finished");
  advance(1);
  await expect(get()).rejects.toThrow("expired");
  expect(timers.size).toBe(0);
});

test("cooperative cancel cannot be overwritten by late completion", async () => {
  const { tasks, start, work, request, invoke, aborted, timers } = fixture();
  const id = await start();
  await expect(
    tasks.handle(
      request("tasks/update", { ...id, inputResponses: {} }),
      invoke,
    ),
  ).rejects.toThrow("outstanding");
  expect(await tasks.handle(request("tasks/cancel", id), invoke)).toEqual({
    resultType: "complete",
  });
  expect(aborted()).toBe(true);
  work.resolve({});
  await work.promise;
  expect(await tasks.handle(request("tasks/get", id), invoke)).toMatchObject({
    status: "cancelled",
  });
  tasks.stop();
  expect(timers.size).toBe(0);
});

test("failed tasks retain a sanitized error", async () => {
  const { tasks, start, work, request, invoke, timers } = fixture();
  const id = await start();
  work.reject(new Error("private"));
  await work.promise.catch(() => undefined);
  expect(await tasks.handle(request("tasks/get", id), invoke)).toMatchObject({
    status: "failed",
    error: { code: -32603, message: "Verification failed" },
  });
  tasks.stop();
  expect(timers.size).toBe(0);
});
