import { test, expect } from "bun:test";
import { scheduleChecks } from "../../packages/guardian/src/lsp/scheduling";

test("independent checks overlap but never publish before both settle", async () => {
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  const pending = scheduleChecks(
    async () => {
      events.push("tests");
      await release.promise;
      return 1;
    },
    async () => {
      events.push("types");
      return 2;
    },
    false,
  );
  expect(events).toEqual(["tests", "types"]);
  release.resolve();
  expect(await pending).toEqual([1, 2]);
});
test("a failed test transport cannot leave late provider work crossing into a new request", async () => {
  const release = Promise.withResolvers<void>();
  const events: string[] = [];
  const pending = scheduleChecks(
    async () => {
      throw Error("lost");
    },
    async () => {
      await release.promise;
      events.push("settled");
    },
    false,
  ).catch((e) => events.push(e.message));
  release.resolve();
  await pending;
  expect(events).toEqual(["settled", "lost"]);
});
