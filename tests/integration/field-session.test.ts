import { expect, spyOn, test } from "bun:test";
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

test.each([
  ["agent expires during grading", "pass"],
  ["caller cancels grading", "incomplete"],
  ["grade expires", "incomplete"],
  ["agent expires before signoff", "incomplete"],
] as const)("%s", async (scenario, status) => {
  const pair = planPairs("pilot", 42).find((p) => p.scenario === "leaf")!;
  const caller = new AbortController();
  const agent = new AbortController();
  const grader = new AbortController();
  const sessionMs = 20_000;
  const roleMs = 10_000;
  let sessionDeadlines = 0;
  const deadline = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== sessionMs) return new AbortController().signal;
    if (++sessionDeadlines === 1) return agent.signal;
    queueMicrotask(() => {
      agent.abort();
      if (scenario === "caller cancels grading") caller.abort();
      if (scenario === "grade expires") grader.abort();
    });
    return grader.signal;
  });
  try {
    const attempt = await runSession(
      { pair, arm: "cli", roleMs, sessionMs, signal: caller.signal },
      {
        async turn(task) {
          const result = await scriptedDriver.turn(task);
          if (
            task.role === "signoff" &&
            scenario === "agent expires before signoff"
          )
            agent.abort();
          return result;
        },
      },
      "scripted",
    );
    const lateSignoff = scenario === "agent expires before signoff";
    expect(sessionDeadlines).toBe(lateSignoff ? 1 : 2);
    expect(agent.signal.aborted).toBe(true);
    expect(attempt.roles.at(-1)?.status).toBe(
      lateSignoff ? "incomplete" : "complete",
    );
    expect(attempt.grade.status).toBe(status);
    if (status === "pass") {
      expect(attempt.agentMs).toBe(attempt.timing?.leadMs ?? -1);
      expect(attempt.confirmationMs).toBe(attempt.agentMs + attempt.graderMs);
    } else {
      expect(attempt.confirmationMs).toBeNull();
    }
  } finally {
    deadline.mockRestore();
  }
});
