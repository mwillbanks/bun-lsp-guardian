import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { Pair } from "./contract";
import { attributable, timedOut } from "./matrix";
import { forecast } from "./report";
import { astraShort } from "./cost";
import { outputBounds } from "./decision";
import { grade } from "./grade";
import { fullStudyRoot } from "./study-identity";
type Row = Parameters<typeof attributable>[0];

// Retain every attempted team; incomplete results never enter the paired comparison.
export function missingResult(row: Row) {
  return (
    row.grade === "incomplete" &&
    row.consistent &&
    row.reconciled &&
    !row.counts.unknown &&
    !row.counts.aborted &&
    row.metrics.dispatchUnknown &&
    row.roles
      .map((r) => r.role)
      .sort()
      .join() === "editor,reviewer,signoff,verifier" &&
    row.roles.some((r) => r.reason === "missing-result") &&
    row.roles.every(
      (r) =>
        !r.recipientMismatch &&
        !r.categories.mixed &&
        (r.reason === "missing-result"
          ? r.status === "incomplete" && !r.usage
          : r.status === "complete" &&
            !!r.usage &&
            !r.unknown &&
            r.reason !== "isolation"),
    )
  );
}

export function requireStudyRow(row: Row, pair: Pair, label: "A" | "D") {
  const id = pair.key + "-" + label;
  assert.deepEqual(row.pair, pair);
  if (
    row.label !== label ||
    row.id !== id ||
    row.arm !== (label === "A" ? "cli" : "guardian")
  )
    throw Error("Unexpected observation: " + id);
  if (!attributable(row) && !timedOut(row) && !missingResult(row))
    throw Error("Unattributed session: " + id);
}

export function compareSamples(samples: [number, number][]) {
  const totals = samples.reduce(
    ([a, d], [x, y]) => [a + x, d + y] as [number, number],
    [0, 0] as [number, number],
  );
  const ratios = samples
    .filter(([a]) => a > 0)
    .map(([a, d]) => d / a)
    .sort((a, b) => a - b);
  const mid = ratios.length >> 1;
  return {
    native: totals[0],
    managed: totals[1],
    ratio: totals[0] ? totals[1] / totals[0] : null,
    medianPairedRatio: ratios.length
      ? (ratios[mid]! + ratios[(ratios.length - 1) >> 1]!) / 2
      : null,
    managedWins: samples.filter(([a, d]) => d < a).length,
  };
}
function score(r: Row) {
  const m = r.metrics,
    b = outputBounds(m.steps),
    c = r.counts;
  const total = (
    key: "input" | "output" | "cachedInput" | "cacheWriteInput" | "reasoning",
  ) => r.roles.reduce((n, v) => n + (v.usage![key] ?? 0), 0);
  assert.equal(m.dispatchedTokens, b.upper);
  return {
    agentMs: r.agentMs,
    wallMs: m.wallMs,
    steps: m.steps.length,
    input: total("input"),
    cached: total("cachedInput"),
    fresh: total("input") - total("cachedInput") - total("cacheWriteInput"),
    generated: total("output"),
    verification: b.lower,
    upper: b.upper,
    discovery: b.discovery,
    combined: b.lowerDiscovery,
    combinedUpper: b.upperDiscovery,
    repeat: m.repeatedTokens ?? 0,
    duplicates: c.duplicates,
    duplicateSuites: c.duplicateSuites,
    owners: c.ownerStarts,
    restarts: c.ownerRestarts,
    status: c.statusLookups,
    avoidable: c.avoidableStatus,
    tests: c.testProcesses,
    types: c.compilerRuns,
    lint: c.linterRuns,
    fallback: r.roles.filter((x) => x.fallback).length,
  };
}
export function studyReport(id: string, root = fullStudyRoot()) {
  if (!/^full-[a-z0-9-]+$/.test(id)) throw Error("Invalid study ID");
  const dir = join(root, id);
  const read = (name: string) =>
    JSON.parse(readFileSync(join(dir, name + ".json"), "utf8"));
  const manifest = read("manifest");
  assert(
    manifest.version === 4 &&
      manifest.runId === id &&
      manifest.phase === "full" &&
      manifest.pairs.length === 70,
  );
  const pairs: Pair[] = manifest.pairs;
  assert.equal(new Set(pairs.map((p) => p.key)).size, 70);
  const rows: Row[] = [];
  const matches: {
    scenario: string;
    a: ReturnType<typeof score>;
    d: ReturnType<typeof score>;
  }[] = [];
  for (const pair of pairs) {
    const team: Row[] = [];
    for (const label of ["A", "D"] as const) {
      const key = pair.key + "-" + label;
      assert(/^full-[a-z]+-42-\d+-[AD]$/.test(key));
      if (!existsSync(join(dir, key + ".json"))) continue;
      const row: Row = read(key);
      requireStudyRow(row, pair, label);
      rows.push(row);
      if (row.grade === "pass") {
        assert(
          grade(
            {
              ...row.checks,
              revision: "final",
              verified: row.checks.current ? "final" : "",
            },
            pair.scenario,
          ).pass,
        );
        if (label === "D")
          assert(
            row.metrics.checkpoints.some(
              (c) => c.lifecycle?.reason === "finalize" && c.lifecycle.success,
            ),
          );
        team.push(row);
      }
    }
    if (team.length === 2)
      matches.push({
        scenario: pair.scenario,
        a: score(team[0]!),
        d: score(team[1]!),
      });
  }
  const cohorts = Object.fromEntries(
    [
      "all",
      "withoutDiagnostics",
      "withoutTransitive",
      "withoutBoth",
      ...new Set(pairs.map((p) => p.scenario)),
    ].map((key) => {
      const selected = matches.filter(
        ({ scenario: s }) =>
          key === "all" ||
          key === s ||
          (key === "withoutDiagnostics" && s !== "diagnostics") ||
          (key === "withoutTransitive" && s !== "transitive") ||
          (key === "withoutBoth" && s !== "transitive" && s !== "diagnostics"),
      );
      const keys = Object.keys(selected[0]?.a ?? {}) as (keyof ReturnType<
        typeof score
      >)[];
      return [
        key,
        {
          n: selected.length,
          ...Object.fromEntries(
            keys.map((k) => [
              k,
              compareSamples(selected.map(({ a, d }) => [a[k], d[k]])),
            ]),
          ),
        },
      ];
    }),
  );
  return {
    id,
    complete: rows.length === 140,
    attempts: rows.length,
    matched: matches.length,
    arms: ["A", "D"].map((label) => {
      const v = rows.filter((r) => r.label === label);
      return {
        label,
        attempts: v.length,
        passed: v.filter((r) => r.grade === "pass").length,
        seconds: v.reduce((n, r) => n + r.agentMs, 0) / 1000,
      };
    }),
    failures: rows
      .filter((r) => r.grade !== "pass")
      .map((r) => ({
        id: r.id,
        grade: r.grade,
        reasons: r.roles.map((v) => v.reason),
      })),
    cost: forecast(rows, [], astraShort),
    cohorts,
  };
}
if (import.meta.main)
  console.log(JSON.stringify(studyReport(process.argv[2] ?? "")));
