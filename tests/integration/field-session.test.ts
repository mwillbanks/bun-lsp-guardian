import { expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  execute,
  IsolationError,
  scriptedDriver,
  scriptedTurn,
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
  let gradeStopped = false;
  let stoppedOnCancellation = false;
  const deadline = spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
    if (ms !== sessionMs) return new AbortController().signal;
    if (++sessionDeadlines === 1) return agent.signal;
    queueMicrotask(() => {
      agent.abort();
      if (scenario === "caller cancels grading") caller.abort();
      if (scenario === "grade expires") grader.abort();
      stoppedOnCancellation = gradeStopped;
    });
    return grader.signal;
  });
  // Keep a real verifier test process for revision-bound evidence.
  // Stub only the independent grader's external commands.
  const pid = 42;
  const realSpawn = Bun.spawn;
  const realKill = process.kill;
  let grading = false;
  let gradeStarted = false;
  const spawn = spyOn(Bun, "spawn").mockImplementation(((
    ...args: unknown[]
  ) => {
    if (!grading) return Reflect.apply(realSpawn, Bun, args);
    gradeStarted = true;
    const command = args[0];
    const code =
      Array.isArray(command) && command.includes("./packages/p0/leaf0.test.ts")
        ? 1
        : 0;
    return {
      pid,
      exitCode: code,
      exited: Promise.resolve(code),
      stdout: new ReadableStream({ start: (stream) => stream.close() }),
    };
  }) as typeof Bun.spawn);
  const kill = spyOn(process, "kill").mockImplementation((target, signal) => {
    if (!grading || target !== -pid) return realKill(target, signal);
    gradeStopped = true;
    return true;
  });
  try {
    const attempt = await runSession(
      { pair, arm: "cli", roleMs, sessionMs, signal: caller.signal },
      {
        async turn(task) {
          const result = await scriptedTurn(task, false);
          if (task.role === "verifier") {
            const run = await execute(
              ["bun", "test"],
              task.fixture,
              task.signal,
              task.observer.env,
            );
            expect(run.code).toBe(0);
          }
          if (task.role === "signoff") {
            grading = true;
            if (scenario === "agent expires before signoff") agent.abort();
          }
          return result;
        },
      },
      "scripted",
    );
    const lateSignoff = scenario === "agent expires before signoff";
    expect(sessionDeadlines).toBe(lateSignoff ? 1 : 2);
    expect(gradeStarted).toBe(!lateSignoff);
    expect(stoppedOnCancellation).toBe(!lateSignoff && status === "incomplete");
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
    kill.mockRestore();
    spawn.mockRestore();
    deadline.mockRestore();
  }
});
