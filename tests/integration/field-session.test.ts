import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  IsolationError,
  scriptedDriver,
} from "../../packages/benchmarks/field/actors";
import { runSession } from "../../packages/benchmarks/field/session";
import { planPairs } from "../../packages/benchmarks/field/schedule";
test("stop after the first out-of-project tool access", async () => {
  const pair = planPairs("pilot", 42).find((p) => p.scenario === "assertion")!;
  const attempt = await runSession(
    { pair, arm: "cli", roleMs: 10000, sessionMs: 20000 },
    {
      async turn() {
        throw new IsolationError("private");
      },
    },
  );
  expect(attempt.roles).toHaveLength(1);
  expect(attempt.roles[0]?.reason).toBe("isolation");
  expect(attempt.grade.status).toBe("incomplete");
  expect(JSON.stringify(attempt)).not.toContain("private");
});
test("record a crashed role and clean up its disposable fixture", async () => {
  const pair = planPairs("pilot", 42).find((p) => p.scenario === "assertion")!;
  let root = "";
  const attempt = await runSession(
    { pair, arm: "cli", roleMs: 10000, sessionMs: 20000 },
    {
      async turn(task) {
        root = task.fixture.root;
        if (task.role === "verifier") throw Error("scripted crash");
        return scriptedDriver.turn(task);
      },
    },
  );
  expect(attempt.grade.status).toBe("incomplete");
  expect(attempt.roles).toHaveLength(4);
  expect(existsSync(root)).toBe(false);
});
test("cancel active work without grading a stale handoff", async () => {
  const pair = planPairs("pilot", 42).find((p) => p.scenario === "coverage")!;
  const controller = new AbortController();
  const attempt = await runSession(
    {
      pair,
      arm: "cli",
      roleMs: 10000,
      sessionMs: 20000,
      signal: controller.signal,
    },
    {
      async turn(task) {
        controller.abort();
        return scriptedDriver.turn(task);
      },
    },
  );
  expect(attempt.grade.status).toBe("incomplete");
  expect(attempt.roles.map((r) => r.reason)).toEqual(Array(4).fill("deadline"));
  expect(attempt.confirmationMs).toBeNull();
});
