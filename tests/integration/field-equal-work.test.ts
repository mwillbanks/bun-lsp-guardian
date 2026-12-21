import { expect, test } from "bun:test";
import {
  replay,
  completeNativeCoverage,
  completeFixtureCoverage,
  verifiedCheckpoints,
} from "../../packages/benchmarks/field/equal-work";
import type { Execution } from "../../packages/benchmarks/field/ledger";
import { planPairs } from "../../packages/benchmarks/field/schedule";

test("native lint and test steps attribute waits and collect coverage only after tests", async () => {
  const pair = planPairs("pilot", 42).find((p) => p.scenario === "coverage")!;
  const result = await replay(pair, "cli", "");
  expect(result.accepted).toBe(true);
  expect(result.waits.map(({ tool }) => tool)).toEqual([
    "node_modules/.bin/tsc",
    "bun lint",
    "bun test",
  ]);
});

test("native coverage requires unique, measured, fully covered fixture sources", () => {
  const leaf = "SF:packages/p0/leaf0.ts\nDA:1,1\nend_of_record\n";
  const shared = "SF:shared.ts\nDA:1,1\nend_of_record\n";
  const valid = leaf + shared;
  expect(completeNativeCoverage(valid, "/fixture")).toBe(true);
  for (const report of [
    "",
    shared,
    leaf,
    valid.replace("DA:1,1", ""),
    valid.replace("DA:1,1", "DA:1,0"),
    valid.replace("DA:1,1", "DA:1,0\nDA:1,1"),
    valid + leaf.replace("SF:", "SF:./"),
    valid + "SF:other.ts\nDA:1,0\nend_of_record\n",
  ])
    expect(completeNativeCoverage(report, "/fixture")).toBe(false);
});

test("each intended revision needs a successful run of every provider", () => {
  const revisions = ["initial", "corrected"];
  const events: Execution[] = revisions.flatMap((revision) =>
    (["types", "lint", "tests"] as const).map((provider) => ({
      session: "fixture",
      revision,
      endRevision: revision,
      provider,
      testProcess: provider === "tests",
      processId: revision + provider,
      unit: "workspace",
      inputs: "",
      flags: "",
      start: 1,
      end: 2,
      outcome: "pass" as const,
    })),
  );
  const suite = (
    run: Execution,
    unit = "packages/p0/leaf0.test.ts",
  ): Execution => ({
    ...run,
    testProcess: false,
    unit,
    outcome: "loaded",
  });
  const first = suite(events[2]!);
  const last = suite(events[5]!);
  events.push(first, last);
  const handoff = (ids: string[], records: Execution[]) =>
    verifiedCheckpoints(ids, records, "handoff");
  const p1 = "packages/p1/leaf0.test.ts";
  const concurrent = [...events, suite(events[5]!, p1)];
  expect(verifiedCheckpoints(revisions, concurrent, "concurrent")).toBe(true);
  expect(verifiedCheckpoints(revisions, events, "concurrent")).toBe(false);
  expect(verifiedCheckpoints(revisions, concurrent, "handoff")).toBe(false);
  expect(verifiedCheckpoints(revisions, events, "transitive")).toBe(false);
  expect(
    verifiedCheckpoints(
      revisions,
      concurrent.filter((e) => e !== first),
      "concurrent",
    ),
  ).toBe(false);
  for (const invalid of [
    { unit: p1 },
    { processId: last.processId },
    { processId: "orphan" },
    { endRevision: "changed" },
    { pending: true },
  ])
    expect(
      verifiedCheckpoints(
        revisions,
        concurrent.map((e) => (e === first ? { ...e, ...invalid } : e)),
        "concurrent",
      ),
    ).toBe(false);
  expect(handoff(revisions, [...events, first])).toBe(false);
  expect(handoff(revisions, events)).toBe(true);
  expect(handoff(["initial", "initial"], events.slice(0, 3))).toBe(false);
  for (const index of [0, 1, 2]) {
    const missing = events.filter((_, i) => i !== index);
    expect(handoff(revisions, missing)).toBe(false);
    expect(handoff(revisions, [...missing, events[index + 3]!])).toBe(false);
    for (const invalid of [
      { outcome: "fail" },
      { outcome: "aborted" },
      { pending: true },
      { endRevision: "changed" },
    ] as const)
      expect(
        handoff(revisions, [...events, { ...events[index]!, ...invalid }]),
      ).toBe(false);
  }
});

test("managed coverage requires the same measured source pair as native coverage", () => {
  const leaf = { "packages/p0/leaf0.ts": [] };
  const shared = { "shared.ts": [] };
  const both = { ...leaf, ...shared };
  expect(
    completeFixtureCoverage({ complete: true, uncoveredLines: both }),
  ).toBe(true);
  expect(
    completeFixtureCoverage({ complete: false, uncoveredLines: both }),
  ).toBe(false);
  for (const uncoveredLines of [
    undefined,
    {},
    leaf,
    shared,
    { ...leaf, "shared.ts": [1] },
    { ...both, "other.ts": [1] },
    { ...shared, "packages/p0/leaf0.ts": null },
  ])
    expect(completeFixtureCoverage({ complete: true, uncoveredLines })).toBe(
      false,
    );
});
