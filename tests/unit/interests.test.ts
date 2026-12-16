import { expect, test } from "bun:test";
import {
  AutoChecks,
  Interests,
  filterInterest,
} from "../../packages/guardian/src/verification/interests";
import { VerificationQueue } from "../../packages/guardian/src/lsp/shared";

test("passive observers share one pull and detach independently", async () => {
  const owner = new Interests("owner");
  const one = new AbortController();
  const two = new AbortController();
  const a: unknown[] = [];
  const b: unknown[] = [];
  let checks = 0;
  const queue = new VerificationQueue(async () => {
    checks++;
    return {
      status: "PASS",
      generation: 1,
      revision: "a",
      diagnostics: ["private"],
    };
  }, owner);
  await queue.subscribe((result) => a.push(result), one.signal);
  await queue.subscribe((result) => b.push(result), two.signal);
  expect(checks).toBe(0);
  await queue.request("bunTest/status", { files: ["src/a.ts"] }, two.signal);
  expect(checks).toBe(1);
  expect(a).toEqual(b);
  expect(a[0]).not.toHaveProperty("diagnostics");
  one.abort();
  owner.invalidate("src/a.ts");
  owner.invalidate("src/a.ts");
  expect(a).toHaveLength(1);
  expect(b).toHaveLength(2);
  two.abort();
  owner.invalidate("src/b.ts");
  expect(b).toHaveLength(2);
});

test("material changes suppress repeated passes and fence late generations", () => {
  const interests = new Interests("owner");
  const changes: unknown[] = [];
  const controller = new AbortController();
  interests.attachInterest(
    {},
    () => {
      throw Error("broken consumer");
    },
    controller.signal,
  );
  const listener = interests.attachInterest(
    {},
    (result) => changes.push(result.transition),
    controller.signal,
  );
  function check(status: string, generation: number) {
    interests.publish({ files: ["src/a.ts"], result: { status, generation } });
  }
  check("PASS", 1);
  check("PASS", 1);
  check("FAIL", 2);
  check("PASS", 1);
  check("UNAVAILABLE", 3);
  check("PASS", 4);
  listener.dispose();
  check("FAIL", 5);
  controller.abort();
  expect(changes).toEqual(["pass", "failure", "unavailable", "resolution"]);
});

test("active overlapping filters coalesce saves and retain remaining consumers", async () => {
  const owner = new Interests("owner");
  const first = new AbortController();
  const second = new AbortController();
  const scheduled = new Set<() => void>();
  const started: string[][] = [];
  const gate = Promise.withResolvers<void>();
  let running: AbortSignal | undefined;
  const auto = new AutoChecks(
    (files, signal) => {
      started.push(files);
      running = signal;
      return gate.promise;
    },
    (callback) => {
      scheduled.add(callback);
      return () => scheduled.delete(callback);
    },
  );
  auto.enroll(owner, { patterns: ["src/**"] }, first.signal);
  auto.enroll(owner, { patterns: ["**/*.ts"] }, second.signal);
  owner.invalidate("docs/a.md");
  expect(scheduled.size).toBe(0);
  owner.invalidate("src/a.ts");
  owner.invalidate("src/b.ts");
  expect(scheduled.size).toBe(1);
  for (const callback of scheduled) callback();
  scheduled.clear();
  expect(started).toEqual([["src/a.ts", "src/b.ts"]]);
  first.abort();
  expect(running?.aborted).toBe(false);
  owner.invalidate("src/a.ts");
  expect(scheduled.size).toBe(1);
  second.abort();
  expect(scheduled.size).toBe(0);
  expect(running?.aborted).toBe(true);
  gate.resolve();
  await gate.promise;
});

test("dependency filters include indirect consumers without excluded paths", () => {
  const owner = new Interests("owner");
  const controller = new AbortController();
  const seen: string[][] = [];
  owner.attachInterest(
    {
      patterns: ["cart/**"],
      exclusions: ["cart/generated/**"],
      dependencies: true,
    },
    (_, files) => seen.push(files),
    controller.signal,
  );
  owner.invalidate("common.ts", ["cart/component.ts", "cart/generated/a.ts"]);
  owner.invalidate("other.ts");
  controller.abort();
  expect(seen).toEqual([["cart/component.ts"]]);
  for (const pattern of [
    "/outside",
    "../outside",
    "src/../outside",
    "C:\\outside",
  ])
    expect(() => filterInterest({ patterns: [pattern] }, () => {})).toThrow();
});
