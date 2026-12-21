import { expect, jest, mock, spyOn, test } from "bun:test";
import { createDispatcher } from "../../packages/guardian/src/mcp/dispatch";
import { createStreams } from "../../packages/guardian/src/mcp/subscriptions";
import {
  normalizeClient,
  recorder,
  startAnalytics,
  validRow,
  type AnalyticsRow,
} from "../../packages/guardian/src/mcp/telemetry";

function fixture(
  options: Partial<Parameters<typeof createDispatcher>[0]> = {},
) {
  const rows: AnalyticsRow[] = [];
  const dispatcher = createDispatcher({
    analytics: recorder((row) => rows.push(row)),
    send: async () => 1,
    initialize: () => undefined,
    request: async () => ({ status: "FAIL" }),
    compact: (value) => value,
    ...options,
  });
  const dispatch = (frame: object, serial = true) =>
    dispatcher.dispatch(JSON.stringify({ jsonrpc: "2.0", ...frame }), serial);
  return { ...dispatcher, rows, dispatch };
}

const legacyInitialize = {
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    clientInfo: { name: "codex-mcp-client", version: "not stored" },
  },
};
const toolCall = {
  id: "caller-controlled-request-id",
  method: "tools/call",
  params: { name: "get_status" },
};

test("correlates a successful envelope with a failed verification without storing the request ID", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1);
  try {
    const f = fixture();
    await f.dispatch(legacyInitialize);
    await f.dispatch(toolCall);
    const [initialize, inner, outer] = f.rows;
    expect(initialize?.[10]).toBe("codex");
    expect(inner?.slice(0, 2)).toEqual(["get_status", "FAIL"]);
    expect(outer?.slice(0, 2)).toEqual(["tools/call", "ok"]);
    expect(inner?.slice(10)).toEqual([
      "codex",
      null,
      expect.any(String),
      "verification",
      "verdict",
      "source",
      "2025-11-25",
    ]);
    expect(outer?.slice(10)).toEqual([
      "codex",
      null,
      inner?.[12] ?? null,
      "transport",
      "completed",
      "source",
      "2025-11-25",
    ]);
    expect(initialize?.[12]).not.toBe(inner?.[12]);
    expect(JSON.stringify(f.rows)).not.toContain(toolCall.id);
  } finally {
    clock.mockRestore();
  }
});

test.each(["ERROR", "RUNNING"])(
  "records %s as a verdict, not a verified result",
  async (status) => {
    const clock = spyOn(performance, "now").mockReturnValue(1);
    try {
      const f = fixture({
        request: async () => ({ status, generation: 1, verifiedGeneration: 1 }),
      });
      await f.dispatch(toolCall);
      expect(f.rows[0]?.slice(0, 2)).toEqual(["get_status", status]);
      expect(f.rows[0]?.slice(13, 15)).toEqual(["verification", "verdict"]);
    } finally {
      clock.mockRestore();
    }
  },
);

test("records a rejected frame and disconnected write separately from a verified outcome", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1);
  const delivered = mock(async (message: object) => {
    if ("result" in message && "id" in message && message.id === toolCall.id)
      throw Error("private socket path");
    return 1;
  });
  try {
    const f = fixture({ send: delivered });
    await f.dispatch(legacyInitialize);
    await f.dispatch({ id: 2, method: "tools/call", params: null });
    await f.dispatch(toolCall);
    expect(f.rows.map((row) => [row[0], row[1], row[13], row[14]])).toEqual([
      ["initialize", "ok", "discovery", "completed"],
      ["tools/call", "error", "transport", "invalid-params"],
      ["get_status", "FAIL", "verification", "verdict"],
      ["tools/call", "error", "transport", "disconnected"],
    ]);
    expect(JSON.stringify(f.rows)).not.toContain("private socket path");
  } finally {
    clock.mockRestore();
  }
});

test("attributes a stream acknowledgement and cancellation to the same request", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1);
  const streams = createStreams({
    start: () => undefined,
    accepts: () => true,
  });
  const acknowledged = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  const rows: AnalyticsRow[] = [];
  const f = fixture({
    analytics: recorder((row) => {
      rows.push(row);
      if (row[0] === "subscriptions/listen") cancelled.resolve();
    }),
    extension: streams.extension,
    send: async (message) => {
      if ("method" in message) acknowledged.resolve();
      return 1;
    },
  });
  try {
    await f.dispatch(
      {
        id: 1,
        method: "subscriptions/listen",
        params: {
          notifications: {},
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": {},
            "io.modelcontextprotocol/clientInfo": {
              name: "ChatGPT",
              version: "local",
            },
          },
        },
      },
      false,
    );
    await acknowledged.promise;
    await f.dispatch({
      method: "notifications/cancelled",
      params: { requestId: 1 },
    });
    await cancelled.promise;
    const [notice, control, request] = rows;
    expect(notice?.[0]).toBe("notifications/subscriptions/acknowledged");
    expect(control?.slice(0, 2)).toEqual([
      "notifications/cancelled",
      "cancelled",
    ]);
    expect(request?.slice(0, 2)).toEqual(["subscriptions/listen", "cancelled"]);
    expect(rows.map((row) => row[10])).toEqual([
      "chatgpt",
      "chatgpt",
      "chatgpt",
    ]);
    expect(new Set(rows.map((row) => row.at(12))).size).toBe(1);
  } finally {
    f.stop();
    streams.close();
    clock.mockRestore();
  }
});

test("normalizes only explicit client identities and rejects unconstrained events", () => {
  expect(
    [
      "Codex CLI",
      "OpenAI ChatGPT",
      "Claude Code",
      "Grok",
      "grok-shell-guardian",
      "grok-shell-custom",
      "OpenCode",
      "guardian-cli",
      "a-project-named-codex",
      undefined,
    ].map(normalizeClient),
  ).toEqual([
    "codex",
    "chatgpt",
    "claude",
    "grok",
    "grok",
    "unknown",
    "opencode",
    "guardian-cli",
    "unknown",
    "unknown",
  ]);
  const events: AnalyticsRow[] = [];
  recorder((row) => events.push(row)).record("ping", "ok", 1);
  const row = events[0]!;
  expect(validRow(row)).toBe(true);
  const missingCallKey = [...row];
  missingCallKey[12] = null;
  expect(validRow(missingCallKey)).toBe(false);
  for (const index of [10, 12, 13, 14, 15, 16]) {
    const invalid = [...row];
    invalid[index] = "private input";
    expect(validRow(invalid)).toBe(false);
  }
});

test("verification still returns a response when telemetry submission throws", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1);
  const send = mock(async (_message: object) => 1);
  try {
    const f = fixture({
      analytics: recorder(() => {
        throw Error("Worker unavailable");
      }),
      send,
      request: async () => ({ status: "PASS" }),
    });
    await f.dispatch(toolCall);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toMatchObject({
      result: { content: [{ text: '{"status":"PASS"}' }] },
    });
  } finally {
    clock.mockRestore();
  }
});

test("submits without acknowledgements and bounds stalled worker shutdown", async () => {
  const postMessage = mock((_message: unknown) => {});
  const terminate = mock(() => {});
  const worker = {
    postMessage,
    terminate,
    onmessage: (_event: { data: string }) => {},
  };
  const originalWorker = Object.getOwnPropertyDescriptor(globalThis, "Worker")!;
  Object.defineProperty(globalThis, "Worker", {
    configurable: true,
    value: function ControlledWorker() {
      return worker;
    },
  });
  const revoke = spyOn(URL, "revokeObjectURL");
  jest.useFakeTimers();
  try {
    expect(startAnalytics(false)).toBeUndefined();
    expect(postMessage).not.toHaveBeenCalled();
    const analytics = startAnalytics(true)!;
    for (let i = 0; i < 258; i++) analytics.record("ping", "ok", 1);
    await Promise.resolve();
    expect(postMessage).toHaveBeenCalledTimes(1);
    const [, credits, batch] = postMessage.mock.calls[0]![0] as [
      string,
      Int32Array,
      unknown[],
    ];
    expect(batch).toHaveLength(256);
    expect(Array.from(credits)).toEqual([256, 2]);
    Atomics.sub(credits, 0, 1);
    analytics.record("ping", "ok", 2);
    const closed = analytics.close();
    expect(analytics.close()).toBe(closed);
    await Promise.resolve();
    expect(postMessage).toHaveBeenCalledTimes(3);
    expect(postMessage).toHaveBeenLastCalledWith(null);
    jest.advanceTimersByTime(4999);
    expect(terminate).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(await closed).toBe(false);
    worker.onmessage({ data: "done" });
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
    revoke.mockRestore();
    Object.defineProperty(globalThis, "Worker", originalWorker);
  }
});
