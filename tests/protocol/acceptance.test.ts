import { expect, spyOn, test } from "bun:test";
import { createDispatcher } from "../../packages/guardian/src/mcp/dispatch";
import {
  recorder,
  type AnalyticsRow,
} from "../../packages/guardian/src/mcp/telemetry";
import { attempts } from "./acceptance";

test("host reports count operations once, exclude cancelled calls and preserve unknown attribution", () => {
  const call = {
    operation: "tools/call",
    outcome: "ok",
    stage: "execution",
    call_key: "one",
    client: "unknown",
  };
  expect(
    attempts([
      call,
      {
        ...call,
        operation: "get_status",
        outcome: "FAIL",
        stage: "verification",
      },
      {
        ...call,
        call_key: "two",
        operation: "resources/templates/list",
        stage: "discovery",
      },
      {
        ...call,
        call_key: "three",
        operation: "get_status",
        outcome: "cancelled",
      },
      { ...call, call_key: "three" },
      {
        ...call,
        call_key: "four",
        operation: "notifications/cancelled",
        stage: "notification",
      },
    ]),
  ).toEqual([
    { client: "unknown", operation: "get_status", attempted: 1, failed: 1 },
    {
      client: "unknown",
      operation: "resources/templates/list",
      attempted: 1,
      failed: 0,
    },
  ]);
});

test("a rejected notification records a disconnected operation, not a completed response", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1);
  try {
    const events: AnalyticsRow[] = [];
    const dispatcher = createDispatcher({
      analytics: recorder((row) => events.push(row)),
      initialize: () => undefined,
      compact: (value) => value,
      request: async () => ({}),
      async send() {
        throw Error("peer closed");
      },
      async extension(_, emit) {
        await emit({ method: "notifications/events/event" });
        return {};
      },
    });
    await dispatcher.dispatch(
      JSON.stringify({ jsonrpc: "2.0", method: "subscriptions/listen", id: 5 }),
      true,
    );
    expect(events.map((row) => [row[0], row[13], row[14]])).toContainEqual([
      "notifications/events/event",
      "notification",
      "disconnected",
    ]);
    expect(
      events.some(
        (row) =>
          row[0] === "subscriptions/listen" && row[14] === "disconnected",
      ),
    ).toBe(true);
    expect(events.every((row) => row[12] === events[0][12])).toBe(true);
  } finally {
    clock.mockRestore();
  }
});

test("cancellation interrupts execution without hiding the following successful call", async () => {
  const clock = spyOn(performance, "now").mockReturnValue(1);
  try {
    const events: AnalyticsRow[] = [];
    const replies: object[] = [];
    const started = Promise.withResolvers<void>();
    let calls = 0;
    const dispatcher = createDispatcher({
      analytics: recorder((row) => events.push(row)),
      initialize: () => undefined,
      compact: (value) => value,
      async request(_method, _args, signal) {
        if (++calls === 1) {
          started.resolve();
          await new Promise<void>((_, reject) =>
            signal.addEventListener("abort", () => reject(signal.reason), {
              once: true,
            }),
          );
        }
        return { status: "PASS", generation: 1, verifiedGeneration: 1 };
      },
      async send(message) {
        return replies.push(message);
      },
    });
    const status = (id: number) =>
      dispatcher.dispatch(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "get_status" },
        }),
        true,
      );
    const first = status(1);
    await started.promise;
    await dispatcher.dispatch(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 1 },
      }),
      true,
    );
    await first;
    await status(2);
    expect(replies).toMatchObject([{ id: 2 }]);
    expect(
      events
        .filter((row) => row[0] === "get_status")
        .map((row) => [row[1], row[14]]),
    ).toEqual([
      ["cancelled", "cancelled"],
      ["PASS", "verified"],
    ]);
    const rows = events.map((row) => ({
      operation: row[0],
      outcome: row[1],
      client: row[10],
      call_key: row[12],
      stage: row[13],
    }));
    expect(attempts(rows)).toEqual([
      { client: "unknown", operation: "get_status", attempted: 1, failed: 0 },
    ]);
  } finally {
    clock.mockRestore();
  }
});
