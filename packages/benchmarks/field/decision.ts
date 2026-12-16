import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { astraShort, price } from "./cost";
import { grade } from "./grade";
import { attributable, matrixPlan, treatments, timedOut } from "./matrix";
import { forecast } from "./report";
import type { StepCost } from "./timeline";

type Row = Parameters<typeof attributable>[0];
type Label = Row["label"];
export function outputBounds(steps: StepCost[]) {
  const categories: Record<
    string,
    { first: number; repeat: number; calls: number }
  > = Object.create(null);
  for (const delivery of steps.flatMap((s) => s.deliveries)) {
    if (
      !Number.isSafeInteger(delivery.tokens) ||
      delivery.tokens < 0 ||
      typeof delivery.repeated !== "boolean"
    )
      throw Error("Invalid delivery");
    const bucket = (categories[delivery.category] ??= {
      first: 0,
      repeat: 0,
      calls: 0,
    });
    if (delivery.repeated) bucket.repeat += delivery.tokens;
    else {
      bucket.first += delivery.tokens;
      bucket.calls++;
    }
  }
  const tokens = (key: string) =>
    (categories[key]?.first ?? 0) + (categories[key]?.repeat ?? 0);
  const discovery = tokens("discovery");
  const lower =
    tokens("verification") + tokens("injected") + tokens("readback");
  const upper = lower + tokens("compound");
  return {
    categories,
    discovery,
    lower,
    upper,
    lowerDiscovery: lower + discovery,
    upperDiscovery: upper + discovery,
  };
}

function usage(steps: StepCost[], roles: Row["roles"] = []) {
  // Interruptions retain usage, never invented deliveries or dispatch evidence.
  const partial = roles.filter((r) => !r.usage && r.progress?.observedUsage);
  const recordedSteps = partial.reduce(
    (n, r) => n + r.progress!.completedSteps,
    steps.length,
  );
  let input = 0,
    cached = 0,
    writes = 0,
    generated = 0,
    reasoning = 0,
    usd = 0;
  for (const u of [
    ...steps.map((step) => step.usage),
    ...partial.map((r) => r.progress!.observedUsage),
  ]) {
    if (!u || u.cacheWriteInput == null || u.reasoning == null)
      throw Error("Missing usage");
    const cost = price(u, astraShort).usd;
    if (cost === null) throw Error("Invalid usage");
    input += u.input;
    cached += u.cachedInput;
    writes += u.cacheWriteInput;
    generated += u.output;
    reasoning += u.reasoning;
    usd += cost;
  }
  return {
    steps: recordedSteps,
    input,
    cached,
    writes,
    fresh: input - cached - writes,
    generated,
    reasoning,
    usd,
    ...outputBounds(steps),
  };
}

function session(row: Row) {
  const { metrics, roles, checks, pair } = row;
  if (
    !attributable(row) ||
    metrics.dispatchUnknown !== false ||
    metrics.wallMs !== row.agentMs + row.graderMs ||
    !Number.isFinite(metrics.wallMs) ||
    metrics.wallMs < 0 ||
    grade(
      { ...checks, revision: "final", verified: checks.current ? "final" : "" },
      pair.scenario,
    ).status !== row.grade ||
    (row.label === "D" &&
      !metrics.checkpoints.some((c) => c.lifecycle?.reason === "finalize"))
  )
    throw Error("Unattributed session: " + row.id);
  const byRole = roles.map((r) => {
    const steps = metrics.steps.filter((s) => s.role === r.role);
    const total = usage(steps);
    if (
      !steps.length ||
      steps.some(
        (s, i) =>
          s.arm !== row.arm ||
          s.fixtureDigest !== pair.digest ||
          s.step !== i + 1,
      ) ||
      r.unknown ||
      !r.usage ||
      total.input !== r.usage.input ||
      total.cached !== r.usage.cachedInput ||
      total.writes !== r.usage.cacheWriteInput ||
      total.generated !== r.usage.output ||
      total.reasoning !== r.usage.reasoning
    )
      throw Error("Unattributed role: " + row.id);
    return {
      role: r.role,
      fallback: r.fallback,
      firstEventMs: r.progress?.firstEventMs,
      boundaryStartMs: r.progress?.boundaryStartMs,
      cleanupStartMs: r.progress?.cleanupStartMs,
      ...total,
    };
  });
  const total = usage(metrics.steps);
  if (
    byRole.reduce((n, r) => n + r.steps, 0) !== total.steps ||
    total.upper !== metrics.dispatchedTokens
  )
    throw Error("Unreconciled steps: " + row.id);
  const { steps, requests, ...timing } = metrics;
  return {
    scenario: pair.scenario,
    label: row.label,
    grade: row.grade,
    checks,
    counts: row.counts,
    providers: row.providers,
    byRole,
    timing,
    wallMs: metrics.wallMs,
    agentMs: row.agentMs,
    ...total,
    revisions: Array.from(
      new Set(steps.map((s) => s.revision)),
      (revision) => ({
        revision,
        ...usage(steps.filter((s) => s.revision === revision)),
      }),
    ),
    requests,
  };
}

export function ratios(pairs: [number, number][]) {
  const values = pairs
    .flatMap(([a, b]) => (b === 0 ? [] : [a / b]))
    .sort((a, b) => a - b);
  const n = values.length;
  const denominator = pairs.reduce((sum, p) => sum + p[1], 0);
  return {
    applicable: n,
    aggregate: denominator
      ? pairs.reduce((sum, p) => sum + p[0], 0) / denominator
      : null,
    median: n
      ? (values[Math.floor((n - 1) / 2)]! + values[Math.floor(n / 2)]!) / 2
      : null,
    worst: values.at(-1) ?? null,
  };
}
type Session = ReturnType<typeof session>;
function compare(rows: Session[], a: Label, b: Label) {
  const pairs = rows
    .filter(
      (r) =>
        r.label === a &&
        rows.some(
          (other) => other.label === b && other.scenario === r.scenario,
        ),
    )
    .map(
      (r) =>
        [
          r,
          rows.find(
            (other) => other.label === b && other.scenario === r.scenario,
          )!,
        ] as const,
    );
  function summarize(group: typeof pairs) {
    return {
      scenarios: group.map(([r]) => r.scenario),
      ...Object.fromEntries(
        (
          [
            "wallMs",
            "agentMs",
            "input",
            "usd",
            "lower",
            "upper",
            "discovery",
            "lowerDiscovery",
            "upperDiscovery",
          ] as const
        ).map((key) => [
          key,
          ratios(group.map(([left, right]) => [left[key], right[key]])),
        ]),
      ),
    };
  }
  return [
    a + "/" + b,
    Object.fromEntries(
      [[], ["diagnostics"], ["transitive"], ["diagnostics", "transitive"]].map(
        (excluded) => {
          const group = pairs.filter(([r]) => !excluded.includes(r.scenario));
          return [
            excluded.join("+") || "none",
            {
              attributable: summarize(group),
              matched: summarize(
                group.filter(
                  ([l, r]) => l.grade === "pass" && r.grade === "pass",
                ),
              ),
            },
          ];
        },
      ),
    ),
  ];
}

export function matrixReport(runId: string) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,95}$/.test(runId))
    throw Error("Invalid run ID");
  const dir = join(import.meta.dir, "../../../bin/benchmarks/field", runId);
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.mode & 0o077)
    throw Error("Expected private directory");
  function read(name: string) {
    const path = join(dir, name + ".json");
    const info = lstatSync(path);
    if (!info.isFile() || info.mode & 0o077)
      throw Error("Expected private evidence");
    return JSON.parse(readFileSync(path, "utf8"));
  }
  const manifest = read("matrix");
  const { pairs } = matrixPlan(["plan", "--phase", "pilot", "--seed", "42"]);
  if (
    manifest.runId !== runId ||
    manifest.version !== 3 ||
    manifest.matrix !== 3 ||
    manifest.seed !== 42 ||
    manifest.maxRoles !== 112 ||
    manifest.guardianDigest === manifest.candidateDigest ||
    !isDeepStrictEqual(manifest.rate, astraShort) ||
    !isDeepStrictEqual(manifest.treatments, treatments) ||
    !isDeepStrictEqual(manifest.pairs, pairs) ||
    readdirSync(dir).filter((name) => name.endsWith(".json")).length !== 29
  )
    throw Error("Invalid or incomplete matrix");
  const observations = pairs.flatMap((pair) =>
    pair.labels.map((label) => {
      const id = pair.key + "-" + label;
      const row: Row = read(id);
      if (
        row.id !== id ||
        row.label !== label ||
        row.arm !== (label === "A" ? "cli" : "guardian") ||
        !isDeepStrictEqual(row.pair, pair)
      )
        throw Error("Unexpected observation: " + id);
      return row;
    }),
  );
  const timeouts = observations.filter(timedOut).map((r) => ({
    id: r.id,
    grade: r.grade,
    agentMs: r.agentMs,
    wallMs: r.metrics.wallMs,
    unknownRoles: r.roles
      .filter((u) => u.reason === "deadline")
      .map((u) => u.role),
    interrupted: r.roles
      .filter((u) => u.reason === "deadline")
      .map((u) => ({ role: u.role, progress: u.progress })),
    knownUsage: usage(r.metrics.steps, r.roles),
    totalUsage: null,
  }));
  const sessions = observations.filter((r) => !timedOut(r)).map(session);
  const totals = Object.keys(treatments).map((label) => {
    const rows = observations.filter((r) => r.label === label);
    return {
      label,
      passed: rows.filter((r) => r.grade === "pass").length,
      wallMs: rows.reduce((sum, r) => sum + r.metrics.wallMs, 0),
      agentMs: rows.reduce((sum, r) => sum + r.agentMs, 0),
      observedUsage: usage(
        rows.flatMap((r) => r.metrics.steps),
        rows.flatMap((r) => r.roles),
      ),
      totalUsage: rows.some(timedOut)
        ? null
        : usage(rows.flatMap((r) => r.metrics.steps)),
    };
  });
  return {
    runId,
    totals,
    timeouts,
    sessions,
    excludedScenarios: Object.fromEntries([
      compare(sessions, "D", "A"),
      compare(sessions, "D", "B"),
      compare(sessions, "C", "B"),
      compare(sessions, "D", "C"),
    ]),
    calibration: forecast(observations, [], astraShort),
    full: {
      arms: ["A", "D"],
      sessions: 140,
      roles: 560,
      ...forecast(
        observations.filter((r) => r.label === "A" || r.label === "D"),
        Array.from({ length: 10 }, () => pairs).flat(),
        astraShort,
      ),
    },
  };
}
