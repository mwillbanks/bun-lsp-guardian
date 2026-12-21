import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  IsolationError,
  scriptedDriver,
  scriptedTurn,
  type Driver,
} from "../../packages/benchmarks/field/actors";
import {
  fieldPlan,
  planPairs,
  prepareSession,
  validateSessions,
} from "../../packages/benchmarks/field/schedule";
import { createEffectiveInventory } from "../../packages/guardian/src/workspace/graph";
import {
  runSession,
  simulate,
  type Attempt,
} from "../../packages/benchmarks/field/session";
import {
  evidenceScope,
  requestScopeHash,
} from "../../packages/benchmarks/field/cohorts";
import { setupObserver } from "../../packages/benchmarks/field/observe";
import { sources } from "../../packages/benchmarks/field/scenarios";

test("field plan persists paired session identities and rejects invalid or mismatched inputs", async () => {
  const output = mkdtempSync(join(tmpdir(), "field-plan-"));
  try {
    expect(() => fieldPlan(["plan", "--phase", "bad"], output)).toThrow(
      "Expected field plan",
    );
    expect(() => planPairs("full", NaN)).toThrow("Invalid seed");
    await expect(simulate(["simulate", "--phase", "full"])).rejects.toThrow(
      "requires pilot",
    );
    expect(() =>
      validateSessions([
        { key: "one", build: "same", cache: join(output, "absent") },
      ]),
    ).toThrow("Missing cache");
    const args = ["plan", "--phase", "full", "--seed", "19"];
    const revision = spawnSync("git", ["rev-parse", "HEAD"], {
      cwd: import.meta.dir,
      encoding: "utf8",
    });
    // Pre-push hooks run the checkout-index snapshot without Git metadata.
    if (revision.status !== 0) {
      expect(revision.error).toBeUndefined();
      expect(() => fieldPlan(args, output)).toThrow("Missing revision");
      return;
    }
    const summary = fieldPlan(args, output);
    expect(summary).toMatchObject({
      phase: "full",
      seed: 19,
      pairs: 70,
      sessions: 140,
      roleAssignments: 560,
    });
    const manifest = JSON.parse(
      readFileSync(join(output, summary.runId, "manifest.json"), "utf8"),
    );
    expect(manifest.flags).toEqual(args.slice(1));
    expect(manifest.revision).toBe(revision.stdout.trim());
    expect(manifest.host).toMatch(/^[a-f0-9]{64}$/);
    expect(manifest.pairs).toHaveLength(summary.pairs);
    expect(manifest.sessions).toHaveLength(summary.sessions);
    expect(
      new Set(manifest.sessions.map((s: { cache: string }) => s.cache)).size,
    ).toBe(summary.sessions);
    expect(
      new Set(manifest.sessions.map((s: { build: string }) => s.build)).size,
    ).toBe(1);
    expect(() =>
      prepareSession({ ...manifest.pairs[0], digest: "different" }, "guardian"),
    ).toThrow("Fixture or build mismatch");
  } finally {
    rmSync(output, { force: true, recursive: true });
  }
}, 30000);

test("simulation grades a scripted coverage handoff and stops after the other arm violates isolation", async () => {
  // Seed 10 schedules coverage first, Guardian then CLI.
  let closed = false,
    root = "";
  const prompts: string[] = [];
  const attempts: Attempt[] = [];
  const monitored: Driver = {
    async setup(fixture) {
      root = fixture.root;
      writeFileSync(join(root, "AGENTS.md"), "Offline fixture");
      return async () => {
        closed = true;
      };
    },
    async turn(task) {
      prompts.push(task.prompt);
      task.progress?.("step");
      const result = await scriptedDriver.turn(task);
      task.progress?.("finish", {
        input: 4,
        output: 1,
        cachedInput: 0,
        cacheWriteInput: 0,
        reasoning: 0,
      });
      task.progress?.("cleanup");
      task.progress?.("boundary");
      return result;
    },
  };
  const isolated: Driver = {
    async turn() {
      throw new IsolationError("private");
    },
  };
  await expect(
    simulate(
      ["simulate", "--phase", "pilot", "--seed", "10"],
      async (spec, driver) => {
        expect(driver).toBe(scriptedDriver);
        const attempt = await runSession(
          spec,
          spec.arm === "guardian" ? monitored : isolated,
          "scripted",
        );
        attempts.push(attempt);
        return attempt;
      },
    ),
  ).rejects.toThrow("Control failed: pilot-coverage-10-1-cli");
  expect(attempts).toHaveLength(2);
  const attempt = attempts[0]!;
  expect(attempts[1]?.roles).toMatchObject([
    { role: "editor", reason: "isolation" },
  ]);
  expect(attempt.grade).toMatchObject({
    status: "pass",
    checks: { covers: true, coverage: true, hidden: true, approved: true },
  });
  expect(attempt.confirmationMs).not.toBeNull();
  expect(attempt.timing?.firstEvidenceMs).not.toBeNull();
  expect(attempt.roles.map((r) => r.receipts.length)).toEqual([0, 1, 2, 3]);
  expect(attempt.roles[2]?.fallback).toBe(true);
  expect(attempt.roles[3]?.progress).toMatchObject({
    completedSteps: 1,
    phase: "boundary",
    observedUsage: { input: 4 },
  });
  expect(prompts.at(-1)).toContain("verifier: verifier complete");
  expect(closed).toBe(true);
  expect(existsSync(root)).toBe(false);
}, 90000);

test("concurrent workers see separate prompts and failed owner cleanup prevents signoff", async () => {
  const pair = planPairs("pilot", 7).find((p) => p.scenario === "concurrent")!;
  const prompts = new Map<string, string>();
  const attempt = await runSession(
    { pair, arm: "guardian", sessionMs: 30000, roleMs: 15000 },
    {
      async setup() {
        return async () => {
          throw Error("disconnected");
        };
      },
      async turn(task) {
        prompts.set(task.role, task.prompt);
        return scriptedTurn(task, false);
      },
    },
    "scripted",
  );
  expect(prompts.get("reviewer")).toContain("Change p1");
  expect(prompts.get("reviewer")).not.toContain("editor: editor complete");
  expect(prompts.get("verifier")).toContain("editor: editor complete");
  expect(prompts.get("verifier")).toContain("reviewer: reviewer complete");
  expect(attempt.roles).toHaveLength(4);
  expect(attempt.grade.status).toBe("incomplete");
  expect(attempt.confirmationMs).toBeNull();
}, 60000);

test("scripted edits correct diagnostics, dependencies and the superseding handoff without running providers", async () => {
  const pair = planPairs("pilot", 8).find((p) => p.scenario === "coverage")!;
  const fixture = prepareSession(pair, "cli");
  try {
    const observer = setupObserver(fixture, pair.key);
    const task: Parameters<Driver["turn"]>[0] = {
      fixture,
      observer,
      role: "editor",
      signal: AbortSignal.timeout(15000),
      scenario: "diagnostics",
      arm: "cli",
      prompt: "",
    };
    const p0 = "packages/p0/leaf0.ts",
      p1 = "packages/p1/leaf0.ts";
    const read = (file: string) =>
      readFileSync(join(fixture.root, file), "utf8");
    const diagnostics = sources("diagnostics");
    for (const file of [p0, p1])
      writeFileSync(join(fixture.root, file), diagnostics.get(file)!);
    await scriptedTurn(task, false);
    expect(read(p0)).toContain("value: number");
    expect(read(p1)).not.toContain("debugger;");
    writeFileSync(
      join(fixture.root, "shared.ts"),
      "export const shared: number = 0;",
    );
    await scriptedTurn({ ...task, scenario: "transitive" }, false);
    expect(read("shared.ts")).toContain("= 1;");
    await scriptedTurn(
      { ...task, scenario: "handoff", role: "verifier" },
      false,
    );
    expect(read(p0)).toContain("shared + 2;");
    expect(read("packages/p0/leaf0.test.ts")).toContain("toBe(3)");
    expect(observer.collect().starts).toBe(0);
  } finally {
    fixture.cleanup();
  }
}, 30000);

test("observer keeps interrupted runs and rejects loads without matched execution evidence", () => {
  const pair = planPairs("pilot", 13).find((p) => p.scenario === "coverage")!;
  const fixture = prepareSession(pair, "guardian");
  try {
    const observer = setupObserver(fixture, pair.key);
    const revision = observer.snapshot();
    const loads = join(fixture.root, "node_modules", ".field-loads");
    appendFileSync(loads, '[123,"untrusted.test.ts"]\n');
    observer.status(
      "editor",
      "1",
      "affected",
      {
        status: "FAIL",
        ownerId: "one",
        generation: 1,
        verifiedGeneration: 1,
        revision: "wrong",
        executed: 1,
        executedFiles: ["other.test.ts"],
        providers: { tests: { durationMs: 5, state: "FAIL" } },
      },
      revision,
    );
    appendFileSync(loads, '["unmatched","other.test.ts"]\n');
    appendFileSync(
      join(fixture.cache, "events"),
      JSON.stringify({
        processId: "native",
        provider: "lint",
        revision,
        start: 1,
        inputs: "",
        flags: "",
        unit: "workspace",
      }) + "\n",
    );
    const ledger = observer.collect();
    expect(ledger.aborted).toBe(1);
    expect(
      ledger.events.filter((e) => e.suiteId).map((e) => e.outcome),
    ).toEqual(["unknown", "unknown"]);
    expect(ledger.events.find((e) => e.testProcess)).toMatchObject({
      revision: "",
      outcome: "unknown",
    });
  } finally {
    fixture.cleanup();
  }
}, 30000);

test("observer correlates process loads at each byte boundary and counts reused compiler evidence once", () => {
  const pair = planPairs("pilot", 13).find((p) => p.scenario === "coverage")!;
  const fixture = prepareSession(pair, "guardian");
  try {
    const observer = setupObserver(fixture, pair.key);
    const snapshot = observer.snapshot();
    const loads = join(fixture.root, "node_modules", ".field-loads");
    const files = ["a.ts"];
    for (const [tool, expected] of [
      ["get_status", "affected"],
      ["get_coverage", "targeted"],
      ["force_run", "targeted"],
    ] as const) {
      const scope = evidenceScope(tool, undefined, files);
      expect(scope).toBe(expected);
      expect(evidenceScope(tool, undefined, [])).toBe("workspace");
      expect(evidenceScope(tool, "workspace", files)).toBe("workspace");
      const scopeHash = requestScopeHash(tool, undefined, files);
      expect(scopeHash).not.toBe(requestScopeHash(tool, scope, files));
      for (const [index, pending] of [
        false,
        false,
        true,
        false,
        false,
      ].entries()) {
        observer.status(
          "editor",
          tool + index,
          scope,
          {
            status: "PASS",
            pending: true,
            scopePending: pending,
            scope: index === 4 ? "workspace" : undefined,
            scopeHash,
            started: index,
            finished: index + 1,
          },
          snapshot,
        );
      }
    }
    expect(observer.collect().avoidableStatus).toBe(3);
    const first = '[101,"a.test.ts"]\n';
    appendFileSync(loads, first + '[102,"b.test.ts"]\n');
    const evidence = {
      status: "PASS",
      ownerId: "one",
      generation: 1,
      verifiedGeneration: 1,
      revision: createEffectiveInventory(fixture.root).scan().fingerprint,
      runId: "run",
      providersReused: false,
      executed: 1,
      started: 1,
      finished: 15,
      executedFiles: ["a.test.ts"],
      loadBytes: Buffer.byteLength(first),
      providers: {
        tests: { durationMs: 5, state: "PASS" },
        types: { durationMs: 7, state: "PASS" },
      },
    };
    observer.status("editor", "1", "affected", evidence, snapshot);
    observer.status("reviewer", "2", "affected", evidence, snapshot);
    observer.status(
      "verifier",
      "3",
      "targeted",
      {
        ...evidence,
        providers: undefined,
        loadBytes: undefined,
        executedFiles: ["b.test.ts"],
        uncoveredLines: {},
        lastRunMs: 4,
        status: "FAIL",
      },
      snapshot,
    );
    const ledger = observer.collect();
    expect(ledger).toMatchObject({
      compilerRuns: 1,
      testProcesses: 2,
      processFailures: 1,
      unknown: 0,
    });
    expect(ledger.events.filter((e) => e.testProcess)).toMatchObject([
      { processId: "101", start: 10, end: 15, outcome: "pass" },
      {
        processId: "102",
        start: 11,
        end: 15,
        outcome: "fail",
        flags: "coverage",
      },
    ]);
    expect(ledger.events.find((e) => e.provider === "types")).toMatchObject({
      start: 8,
      end: 15,
      outcome: "pass",
      revision: snapshot,
    });
  } finally {
    fixture.cleanup();
  }
}, 30000);
