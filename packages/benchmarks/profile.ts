import { strict as assert } from "node:assert";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { generate } from "./generate";
import { edit, session, target, type Action } from "./workloads";
import { control } from "./controls";
import { connect } from "../../tests/integration/mcp-client";
import { Coordinator } from "../guardian/src/verification/coordinator";
import { createInventory } from "../guardian/src/workspace/inventory";
import { createIndex } from "../guardian/src/workspace/graph";
import { runTests } from "../guardian/src/test/runner";

// No provider changes: use the production bridge's timers and independent,
// instrumented coordinator runs. Never sum samples from different runs.
const now = () => performance.now();
const rounds = Number(process.argv[2] ?? 3);
assert(Number.isSafeInteger(rounds) && rounds > 0);
const actions: (Action | "cold")[] = [
  "cold",
  ...session,
  "noop",
  "burst",
  "full",
];
const rows: Record<string, unknown>[] = [];
for (let trial = 0; trial < rounds; trial++) {
  for (const mode of trial % 2 ? ["cli", "native"] : ["native", "cli"]) {
    const fixture = generate("large");
    let client: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      for (const [step, action] of actions.entries()) {
        const start = now();
        if (action !== "cold") edit(fixture, action, step);
        if (mode === "cli") {
          const evidence = await control(
            fixture.root,
            action,
            true,
            fixture.total,
          );
          rows.push({
            trial,
            step,
            mode,
            action,
            wall: now() - start,
            ...evidence,
          });
          continue;
        }
        client ??= await connect(
          fixture.root,
          [resolve(import.meta.dir, "../../bin/mcp-lsp-bridge")],
          {
            ...process.env,
            GUARDIAN_PROFILE: "1",
          },
        );
        const reply =
          action === "coverage"
            ? await client.call("get_coverage", { files: [target] })
            : await client.call(action === "full" ? "force_run" : "get_status");
        const wall = now() - start;
        assert.equal(reply.status, action === "fail" ? "FAIL" : "PASS");
        assert.equal(reply.verifiedGeneration, reply.generation);
        const suites = reply.executedFiles.length;
        assert.equal(
          suites,
          ["cold", "full", "shared", "config"].includes(action)
            ? fixture.total
            : action === "noop"
              ? 0
              : 1,
        );
        if (action === "coverage")
          assert.deepEqual(reply.uncoveredLines[target], []);
        const duration = (name: string) =>
          Number((reply.providers[name] as { durationMs?: number }).durationMs);
        const tests = action === "coverage" ? wall : duration("tests");
        const types = ["coverage", "noop"].includes(action)
          ? 0
          : duration("types");
        const lint = ["coverage", "noop"].includes(action)
          ? 0
          : duration("lint");
        const runner = suites ? Number(reply.lastRunMs) : 0;
        const timing = reply.timing as
          { prepare: number; checks: number; fence: number } | undefined;
        const providerMetrics = (name: string) =>
          (reply.providers?.[name] as { metrics?: unknown } | undefined)
            ?.metrics;
        rows.push({
          trial,
          step,
          mode,
          action,
          wall,
          suites,
          tests,
          runner,
          otherTest: tests - runner,
          types,
          lint,
          ...timing,
          typeMetrics: providerMetrics("types"),
          lintMetrics: providerMetrics("lint"),
          residual: timing
            ? wall - timing.prepare - timing.checks - timing.fence
            : undefined,
          bytes: Buffer.byteLength(JSON.stringify(reply)),
        });
      }
    } finally {
      try {
        await client?.close();
      } finally {
        fixture.cleanup();
      }
    }
  }
}
for (const size of ["medium", "large"] as const) {
  const fixture = generate(size);
  let scan = 0,
    graph = 0,
    runner = 0,
    scans = 0,
    builds = 0;
  const root = realpathSync(fixture.root);
  const inventory = createInventory(root);
  const build = createIndex(root);
  const coordinator = new Coordinator(root, {
    clock: now,
    scan() {
      const start = now();
      const result = inventory.scan();
      scan += now() - start;
      scans++;
      return result;
    },
    graph(_root, disk) {
      const start = now();
      const result = build(disk);
      graph += now() - start;
      builds++;
      return result;
    },
    async execute(...args) {
      const start = now();
      const result = await runTests(...args);
      runner += now() - start;
      return result;
    },
  });
  try {
    let seq = 0;
    for (const action of [
      "cold",
      "noop",
      "leaf",
      "leaf",
      "shared",
      "noop",
      "leaf",
      "leaf",
      "leaf",
      "shared",
    ] as const) {
      scan = graph = runner = scans = builds = 0;
      if (action !== "cold") edit(fixture, action, ++seq);
      const start = now();
      const before = { ...inventory.metrics, ...build.metrics };
      const result = await coordinator.verify({ kind: "status" });
      const wall = now() - start;
      assert.equal(result.status, "PASS", JSON.stringify(result).slice(-500));
      const after = { ...inventory.metrics, ...build.metrics };
      const delta = Object.fromEntries(
        Object.keys(after).map((k) => [
          k,
          after[k as keyof typeof after] - before[k as keyof typeof before],
        ]),
      );
      if (action === "leaf") {
        assert.equal(delta.parsed, 1);
        assert.equal(delta.rebuilds, 0);
      }
      if (action === "noop") assert.equal(delta.parsed, 0);
      rows.push({
        delta,
        mode: "coordinator",
        size,
        action,
        scans,
        builds,
        scan,
        graph,
        runner,
        wall,
        suites: result.executedFiles.length,
      });
    }
  } finally {
    await coordinator.close();
    fixture.cleanup();
  }
}
console.log(
  JSON.stringify({
    bun: Bun.version,
    platform: process.platform,
    arch: process.arch,
    rounds,
    rows,
  }),
);
