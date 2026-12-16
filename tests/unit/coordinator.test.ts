import { expect, test } from "bun:test";
import { Coordinator } from "../../packages/guardian/src/verification/coordinator";
import { debounce } from "../../packages/guardian/src/workspace/watcher";

test("a save during execution invalidates evidence without losing queued coverage", async () => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let revision = "1";
  const calls: boolean[] = [];
  const coordinator = new Coordinator("/", {
    scan: () => ({
      fingerprint: revision,
      files: new Map([["a.test.ts", revision]]),
      tests: ["a.test.ts"],
    }),
    graph: () => ({ edges: new Map(), uncertain: new Set() }),
    clock: () => 0,
    execute: async (_root, files, withCoverage) => {
      calls.push(withCoverage);
      started.resolve();
      await release.promise;
      return {
        status: "PASS",
        outcomes: new Map([[files[0], "passed"]]),
        failures: [],
        report: "SF:a.ts\nDA:1,1\nend_of_record",
      };
    },
  });
  const first = coordinator.verify({ kind: "status" });
  await started.promise;
  revision = "2";
  const second = coordinator.verify({ kind: "coverage" });
  release.resolve();
  expect((await first).status).toBe("STALE");
  expect((await second).status).toBe("PASS");
  expect((await coordinator.verify({ kind: "status" })).executedFiles).toEqual(
    [],
  );
  expect(calls).toEqual([false, true]);
  expect(coordinator.affectedFiles()).toBeUndefined();
  expect(coordinator.affectedFiles("a.test.ts")).toEqual(["a.test.ts"]);
  await coordinator.close();
});

test("queued cancellation does not cancel the active request or the next force", async () => {
  const start = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let calls = 0;
  const coordinator = new Coordinator("/", {
    scan: () => ({
      fingerprint: "v",
      files: new Map([["a.test.ts", "v"]]),
      tests: ["a.test.ts"],
    }),
    graph: () => ({ edges: new Map(), uncertain: new Set() }),
    clock: () => 0,
    execute: async () => {
      calls++;
      start.resolve();
      await gate.promise;
      return {
        status: "PASS",
        outcomes: new Map([["a.test.ts", "passed"]]),
        failures: [],
      };
    },
  });
  const first = coordinator.verify({ kind: "status" });
  await start.promise;
  const cancel = new AbortController();
  const second = coordinator.verify({
    kind: "coverage",
    signal: cancel.signal,
  });
  const third = coordinator.verify({ kind: "run" });
  cancel.abort();
  await expect(second).rejects.toThrow();
  gate.resolve();
  expect((await first).status).toBe("PASS");
  expect((await third).status).toBe("PASS");
  expect(calls).toBe(2);
  await coordinator.close();
  await expect(coordinator.verify({ kind: "status" })).rejects.toThrow();
});

test("debounce supersedes previous callbacks and cancels pending work", () => {
  let now = 0,
    count = 0;
  const queue = new Map<number, () => void>();
  const timer = debounce(
    () => {
      count++;
    },
    (callback, delay) => {
      const due = now + delay;
      queue.set(due, callback);
      return () => {
        queue.delete(due);
      };
    },
  );
  timer.schedule();
  now = 44;
  timer.schedule();
  expect([...queue.keys()]).toEqual([89]);
  now = 89;
  queue.get(now)!();
  queue.delete(now);
  expect(count).toBe(1);
  timer.schedule();
  timer.cancel();
  expect(queue.size).toBe(0);
});
