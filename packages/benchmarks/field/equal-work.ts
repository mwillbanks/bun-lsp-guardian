import { benchLintArgs } from "../generate";
import { relative, resolve } from "node:path";
import { coverage } from "../../guardian/src/test/coverage";
import { execute, scriptedTurn, type Driver } from "./actors";
import { withFinalization } from "./broker";
import type { Pair, Arm } from "./contract";
import type { Execution } from "./ledger";
import { planPairs } from "./schedule";
import { sources } from "./scenarios";
import { isRecord } from "./usage";
import { runSession } from "./session";

// Group exactly as the field ledger does, without exposing workspace paths.
// Collapse high-fanout batches in the report but retain repeated suite keys.
function fingerprints(events: Execution[]) {
  return (["types", "lint", "tests"] as const).map((provider) => {
    const runs = events.filter(
      (e) => e.provider === provider && !e.testProcess,
    );
    const keys = new Map<string, number>();
    for (const e of runs) {
      if (
        !e.revision ||
        e.endRevision !== e.revision ||
        e.outcome === "unknown"
      )
        continue;
      const key = Bun.SHA256.hash(
        JSON.stringify([e.revision, provider, e.unit, e.inputs, e.flags]),
        "hex",
      );
      keys.set(key, (keys.get(key) ?? 0) + 1);
    }
    const repeated = [...keys].filter(([, count]) => count > 1);
    return {
      provider,
      executions: runs.length,
      unique: keys.size,
      duplicates: repeated.reduce((n, [, count]) => n + count - 1, 0),
      fingerprints: keys.size <= 10 ? [...keys] : repeated,
      setDigest: Bun.SHA256.hash(
        JSON.stringify([...keys.keys()].sort()),
        "hex",
      ),
      processMs: events
        .filter(
          (e) =>
            e.provider === provider && (provider !== "tests" || e.testProcess),
        )
        .map((e) => e.end - e.start),
    };
  });
}

export function completeNativeCoverage(report: string, root: string) {
  const files = new Set<string>();
  const lines = new Set<number>();
  const normalize = (path: string) => relative(root, resolve(root, path));
  // The shared reader merges shards. This control has exactly one process,
  // so repeated records or lines would make its evidence ambiguous.
  for (const row of report.split(/\r?\n/)) {
    if (row.startsWith("SF:")) {
      const file = normalize(row.slice(3));
      if (!file || files.has(file)) return false;
      files.add(file);
      lines.clear();
    } else if (row.startsWith("DA:")) {
      const line = Number(row.slice(3).split(",")[0]);
      if (!Number.isSafeInteger(line) || lines.has(line)) return false;
      lines.add(line);
    } else if (row === "end_of_record" && !lines.size) return false;
  }
  return completeFixtureCoverage(coverage({ report, normalize }));
}

export function completeFixtureCoverage(measured: {
  complete?: unknown;
  uncoveredLines?: unknown;
}) {
  const lines = measured.uncoveredLines;
  return (
    measured.complete === true &&
    isRecord(lines) &&
    Object.hasOwn(lines, "packages/p0/leaf0.ts") &&
    Object.hasOwn(lines, "shared.ts") &&
    Object.values(lines).every(
      (value) => Array.isArray(value) && value.length === 0,
    )
  );
}

function expectedSuites(scenario: Pair["scenario"], final: boolean) {
  if (scenario === "transitive")
    return new Set(
      [...sources(scenario).keys()].filter((file) => file.endsWith(".test.ts")),
    );
  const suites = new Set(["packages/p0/leaf0.test.ts"]);
  if (scenario === "concurrent" && final)
    suites.add("packages/p1/leaf0.test.ts");
  return suites;
}

export function verifiedCheckpoints(
  revisions: string[],
  events: Execution[],
  scenario: Pair["scenario"],
) {
  if (
    !revisions.length ||
    revisions.includes("") ||
    new Set(revisions).size !== revisions.length
  )
    return false;
  const remaining = new Map(
    revisions.map(
      (revision, index) =>
        [
          revision,
          expectedSuites(scenario, index === revisions.length - 1),
        ] as const,
    ),
  );
  const processes = new Map<string, string>();
  for (const e of events) {
    if (e.provider !== "tests" || !e.testProcess) continue;
    if (!e.processId || processes.has(e.processId)) return false;
    processes.set(e.processId, e.revision);
  }
  const loaded = new Set<string>();
  for (const e of events) {
    if (e.provider !== "tests" || e.testProcess) continue;
    if (
      !e.processId ||
      processes.get(e.processId) !== e.revision ||
      e.outcome !== "loaded" ||
      e.pending ||
      e.endRevision !== e.revision ||
      !remaining.get(e.revision)?.delete(e.unit)
    )
      return false;
    loaded.add(e.processId);
  }
  if (
    loaded.size !== processes.size ||
    [...remaining.values()].some((files) => files.size)
  )
    return false;
  const runs = events.filter(
    (e) =>
      e.provider === "types" ||
      e.provider === "lint" ||
      (e.provider === "tests" && e.testProcess),
  );
  return (
    runs.every(
      (e) =>
        !e.pending &&
        e.outcome === "pass" &&
        e.revision === e.endRevision &&
        revisions.includes(e.revision),
    ) &&
    revisions.every((revision) =>
      ["types", "lint", "tests"].every((provider) =>
        runs.some((e) => e.revision === revision && e.provider === provider),
      ),
    )
  );
}

export async function replay(
  pair: Pair,
  arm: Arm,
  guardian: string,
  splitEdits = false,
) {
  const { scenario } = pair;
  const waits: { tool: string; ms: number }[] = [];
  const toolWait = (tool: string, ms: number) => waits.push({ tool, ms });
  const edits: Driver = {
    async turn(task) {
      // Start with an intermediate p0 value. The second edit corrects p0
      // and updates p1, so both suites require evidence on the final revision.
      if (scenario === "concurrent") {
        if (task.role === "editor") {
          const first = await scriptedTurn(
            { ...task, scenario: "handoff", role: "verifier" },
            false,
          );
          return { ...first, role: task.role, message: "Intermediate edit" };
        }
        if (task.role === "reviewer")
          await scriptedTurn({ ...task, role: "editor" }, false);
      }
      return scriptedTurn(task, false);
    },
  };
  let measured = scenario !== "coverage" || arm !== "guardian";
  const revisions: string[] = [];
  const checkpoint = (role: Parameters<Driver["turn"]>[0]["role"]) =>
    role === "editor"
      ? scenario !== "concurrent" || splitEdits
      : (role === "reviewer" && scenario === "concurrent") ||
        (role === "verifier" && scenario === "handoff");
  const observed: Driver = {
    async turn(task) {
      const result = await edits.turn(task);
      if (checkpoint(task.role)) revisions.push(task.observer.snapshot());
      return result;
    },
  };
  const driver =
    arm === "guardian"
      ? withFinalization(observed, guardian, {
          splitEdits,
          toolWait,
          coverage(value) {
            measured = completeFixtureCoverage(value);
            if (!measured) throw Error("Incomplete managed coverage");
          },
        })
      : observed;
  const edited = Promise.withResolvers<void>();
  let cleanupMs = 0;
  const controlled: Driver = {
    async setup(f, arm, signal) {
      const close = await driver.setup?.(f, arm, signal);
      return async () => {
        const start = performance.now();
        await close?.();
        cleanupMs = performance.now() - start;
      };
    },
    async turn(task) {
      const { role, fixture, signal, observer } = task;
      if (scenario === "concurrent" && role === "reviewer")
        await edited.promise;
      try {
        const result = await driver.turn(task);
        if (arm === "cli" && checkpoint(role)) {
          task.progress?.("boundary");
          const suites =
            scenario === "transitive" ? [] : ["./packages/p0/leaf0.test.ts"];
          if (scenario === "concurrent" && role === "reviewer")
            suites.push("./packages/p1/leaf0.test.ts");
          for (const args of [
            ["node_modules/.bin/tsc", "--noEmit"],
            ["bun", ...benchLintArgs],
            [
              "bun",
              "test",
              ...(scenario === "coverage"
                ? [
                    "--coverage",
                    "--coverage-reporter=lcov",
                    "--coverage-dir=" + fixture.cache,
                  ]
                : []),
              ...suites,
            ],
          ]) {
            const start = performance.now();
            const { code } = await execute(args, fixture, signal, observer.env);
            toolWait(
              args[0] === "bun" ? "bun " + args[1] : args[0]!,
              performance.now() - start,
            );
            if (code !== 0) throw Error("Native check failed");
            if (
              args[0] === "bun" &&
              args[1] === "test" &&
              scenario === "coverage" &&
              !completeNativeCoverage(
                await Bun.file(resolve(fixture.cache, "lcov.info")).text(),
                fixture.root,
              )
            )
              throw Error("Incomplete native coverage");
          }
        }
        return result;
      } finally {
        if (role === "editor") edited.resolve();
      }
    },
  };
  const a = await runSession(
    { pair, arm, sessionMs: 120000, roleMs: 60000 },
    controlled,
    "scripted",
  );
  const required = scenario === "handoff" || splitEdits ? 2 : 1;
  const { unknown, testProcesses, ownerStarts, ownerRestarts } = a.ledger;
  const accepted =
    a.grade.pass &&
    unknown === 0 &&
    revisions.length === required &&
    measured &&
    verifiedCheckpoints(revisions, a.ledger.events, scenario) &&
    ownerStarts === (arm === "guardian" ? 1 : 0) &&
    ownerRestarts === 0 &&
    a.roles.every((r) => r.lifecycle?.success !== false && !r.fallback);
  return {
    experiment: "controlled",
    scenario,
    arm,
    splitEdits,
    accepted,
    revisions,
    grade: a.grade,
    agentMs: a.agentMs,
    graderMs: a.graderMs,
    timing: a.timing,
    cleanupMs,
    waits,
    verificationMs: a.verificationMs,
    duplicates: a.ledger.duplicates,
    unknown,
    ownerStarts,
    ownerRestarts,
    testProcesses,
    providers: fingerprints(a.ledger.events),
    boundaries: a.roles.map(({ role, lifecycle, progress, reason }) => ({
      role,
      reason,
      reused: lifecycle?.reused,
      success: lifecycle?.success,
      ms:
        progress?.boundaryStartMs !== undefined &&
        progress.totalMs !== undefined
          ? progress.totalMs - progress.boundaryStartMs
          : null,
    })),
  };
}

if (import.meta.main) {
  const guardian = resolve(import.meta.dir, "../../../bin/mcp-lsp-bridge");
  const pairs = planPairs("pilot", 42);
  for (const scenario of ["coverage", "transitive", "handoff", "concurrent"]) {
    const pair = pairs.find((p) => p.scenario === scenario)!;
    for (const split of scenario === "concurrent" ? [true, false] : [false])
      for (const arm of pair.order) {
        const result = await replay(pair, arm, guardian, split);
        console.log(JSON.stringify(result));
        if (!result.accepted) process.exitCode = 1;
      }
  }
}
