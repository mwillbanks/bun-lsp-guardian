import { expect, jest, mock, spyOn, test } from "bun:test";
import { startAnalytics } from "../../packages/guardian/src/mcp/telemetry";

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
