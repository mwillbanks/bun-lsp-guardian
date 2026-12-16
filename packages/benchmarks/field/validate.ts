import type { Pair } from "./contract";
import type { RateCard } from "./cost";
import { summarizeDeliveries } from "./delivery";
import { grade } from "./grade";
import { groupExecutions } from "./ledger";
import { forecast } from "./report";
import type { Attempt } from "./session";

export function summarizeAttempt(a: Attempt) {
  const { events, ...counts } = a.ledger;
  const roles = a.roles.map(
    ({
      role,
      status,
      usage,
      fallback,
      reason,
      receipts,
      dispatchUnknown,
      progress,
    }) => {
      const channels = Object.fromEntries(
        (["shell", "mcp", "forward"] as const).map((channel) => [
          channel,
          summarizeDeliveries(receipts.filter((r) => r.channel === channel)),
        ]),
      );
      const unknown =
        !!dispatchUnknown ||
        receipts.some(
          (r) =>
            r.visibility !== "visible" ||
            r.tokens === null ||
            r.category === "mixed" ||
            r.recipient !== role,
        );
      const categories = Object.fromEntries(
        (
          [
            "verification",
            "compound",
            "mixed",
            "summary",
            "other",
            "skill",
          ] as const
        ).map((c) => [c, receipts.filter((r) => r.category === c).length]),
      );
      return {
        role,
        status,
        usage,
        progress,
        fallback,
        reason,
        channels,
        unknown,
        categories,
        recipientMismatch: receipts.some((r) => r.recipient !== role),
      };
    },
  );
  const { events: filtered, ...recounted } = groupExecutions(events);
  const providers = Object.fromEntries(
    (["types", "tests", "lint"] as const).map((provider) => {
      const { starts, duplicates } = groupExecutions(
        filtered.filter((e) => e.provider === provider),
      );
      return [provider, { starts, duplicates }];
    }),
  );
  return {
    id: a.id,
    pair: a.pair,
    arm: a.arm,
    roles,
    counts,
    providers,
    reconciled:
      JSON.stringify(counts) === JSON.stringify(recounted) &&
      events.every((e) => e.session === a.id),
    checks: {
      ...a.grade.checks,
      revision: undefined,
      verified: undefined,
      current:
        !!a.grade.checks.revision &&
        a.grade.checks.verified === a.grade.checks.revision,
    },
    grade: a.grade.status,
    consistent:
      grade(a.grade.checks, a.pair.scenario).status === a.grade.status,
    agentMs: a.agentMs,
    graderMs: a.graderMs,
    verificationMs: a.verificationMs,
    confirmationMs: a.confirmationMs,
  };
}
export type Observation = ReturnType<typeof summarizeAttempt>;
interface Manifest {
  pairs: Pair[];
  diagnostic: boolean;
  rate: RateCard | null;
}
export function validatePilot(manifest: Manifest, attempts: Observation[]) {
  const blockers = new Set<string>();
  const expected = manifest.pairs.flatMap((pair) =>
    pair.order.map((arm) => ({ pair, arm })),
  );
  if (attempts.length !== expected.length) blockers.add("missing attempts");
  let contexts = 0,
    observed = 0;
  for (const [i, a] of attempts.entries()) {
    const target = expected[i];
    if (
      !target ||
      target.arm !== a.arm ||
      JSON.stringify(a.pair) !== JSON.stringify(target.pair) ||
      a.id !== a.pair.key + "-" + a.arm
    )
      blockers.add("unexpected attempt");
    if (
      !a.reconciled ||
      a.counts.unknown ||
      a.counts.aborted ||
      !a.counts.starts
    )
      blockers.add("ledger incomplete");
    if (!a.consistent || a.grade === "incomplete")
      blockers.add("incomplete grade");
    if (
      a.roles
        .map((r) => r.role)
        .sort()
        .join() !== "editor,reviewer,signoff,verifier"
    )
      blockers.add("missing roles");
    let deliveries = 0;
    for (const r of a.roles) {
      contexts++;
      if (r.status !== "complete" || !r.usage)
        blockers.add("incomplete context");
      // Only verification and mixed receipts affect this metric. A failed
      // source read is not an unknown verification result.
      if (
        Object.values(r.channels).some((c) => c.unknown || c.tokens === null) ||
        r.categories.mixed ||
        r.recipientMismatch
      )
        blockers.add("unknown delivery");
      else if (r.status === "complete" && r.usage) observed++;
      deliveries +=
        r.channels[a.arm === "cli" ? "shell" : "mcp"]?.deliveries ?? 0;
    }
    if (!deliveries) blockers.add("no verification delivery");
  }
  if (manifest.diagnostic) blockers.add("diagnostic only");
  const cost = forecast(
    attempts,
    manifest.pairs.flatMap((pair) => Array.from({ length: 10 }, () => pair)),
    manifest.rate,
  );
  if (cost.pilotUsd === null) blockers.add("unknown cost");
  const canContinue = !blockers.size;
  if (
    manifest.pairs
      .map((p) => p.scenario)
      .sort()
      .join() !==
    "assertion,concurrent,coverage,diagnostics,handoff,leaf,transitive"
  )
    blockers.add("seven pairs required");
  return {
    ...cost,
    forecast: blockers.size ? null : cost.forecast,
    contexts,
    observed,
    ready: !blockers.size,
    canContinue,
    eligible: false,
    blockers: [...blockers],
  };
}
export type Decision = ReturnType<typeof validatePilot>;
