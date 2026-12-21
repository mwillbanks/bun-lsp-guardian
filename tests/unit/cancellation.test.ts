import { expect, test } from "bun:test";
import { VerificationQueue } from "../../packages/guardian/src/lsp/shared";

test("equivalent queued statuses protect work but obtain their own revision", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const gate = Promise.withResolvers<void>();
  let revision = 1;
  let now = 0;
  const queue = new VerificationQueue(
    async (method, _, signal) => {
      if (method === "details") return { historical: true };
      const prepared = revision;
      started.resolve(signal);
      await gate.promise;
      return { prepared };
    },
    undefined,
    () => now,
  );
  const owner = new AbortController();
  const subscriber = new AbortController();
  const first = queue.request(
    "bunTest/status",
    { files: ["a", "b"] },
    owner.signal,
  );
  const signal = await started.promise;
  revision++;
  const second = queue.request(
    "bunTest/status",
    { files: ["b", "a"] },
    subscriber.signal,
  );
  owner.abort();
  expect(signal.aborted).toBeFalse();
  expect(await queue.request("details", {}, subscriber.signal)).toEqual({
    historical: true,
  });
  await expect(first).rejects.toThrow();
  now = 17;
  gate.resolve();
  expect(await second).toEqual({ prepared: 2, queueMs: 17 });
});

for (const method of ["bunTest/run", "bunTest/status"]) {
  test(
    method + " aborts unobserved work and skips cancelled queued requests",
    async () => {
      const started = Promise.withResolvers<AbortSignal>();
      const gate = Promise.withResolvers<void>();
      let calls = 0;
      const queue = new VerificationQueue(async (_, __, signal) => {
        calls++;
        started.resolve(signal);
        await gate.promise;
        signal.throwIfAborted();
        return {};
      });
      const owner = new AbortController();
      const subscriber = new AbortController();
      const first = queue.request(method, {}, owner.signal);
      const signal = await started.promise;
      const second = queue.request(method, {}, subscriber.signal);
      owner.abort();
      expect(signal.aborted).toBe(method === "bunTest/run");
      subscriber.abort();
      expect(signal.aborted).toBeTrue();
      const outcomes = await Promise.allSettled([first, second]);
      expect(outcomes.map((r) => r.status)).toEqual(["rejected", "rejected"]);
      gate.resolve();
      await queue.tail;
      expect(calls).toBe(1);
    },
  );
}
