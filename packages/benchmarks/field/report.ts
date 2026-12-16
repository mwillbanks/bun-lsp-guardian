import type { Arm, Pair } from "./contract";
import { astraShort, price, type BillableUsage, type RateCard } from "./cost";

interface CostAttempt {
  pair: Pick<Pair, "scenario">;
  arm: Arm;
  roles: readonly {
    usage: BillableUsage | null;
    progress?: { observedUsage?: BillableUsage };
    status: "complete" | "incomplete";
  }[];
  agentMs: number;
  graderMs: number;
}
export function forecast(
  attempts: readonly CostAttempt[],
  remaining: readonly Pick<Pair, "scenario">[],
  rate: RateCard | null = null,
  ceilingUsd: number | null = null,
) {
  const missing = new Set<string>();
  const scenarios = new Map<
    string,
    { usd: number; ms: number; arms: Set<Arm> }
  >();
  let knownUsd = 0,
    hostMs = 0,
    providerUsd = 0;
  for (const { pair, arm, roles, agentMs, graderMs } of attempts) {
    const totals = scenarios.get(pair.scenario) ?? {
      usd: 0,
      ms: 0,
      arms: new Set<Arm>(),
    };
    const elapsed = agentMs + graderMs;
    hostMs += elapsed;
    const baseline =
      roles.length === 4 &&
      !totals.arms.has(arm) &&
      roles.every((role) => role.status === "complete");
    if (roles.length !== 4) missing.add("role usage");
    if (baseline) {
      totals.ms += elapsed;
      totals.arms.add(arm);
    }
    for (const role of roles) {
      if (!role.usage) missing.add("usage");
      const usage = role.usage ?? role.progress?.observedUsage;
      if (!usage) continue;
      const cost = price(usage, rate);
      if (cost.usd === null) {
        missing.add(rate ? "usage or rate fields" : "rate");
        continue;
      }
      if (cost.basis === "provider") providerUsd += cost.usd;
      if (baseline) totals.usd += cost.usd;
      knownUsd += cost.usd;
    }
    scenarios.set(pair.scenario, totals);
  }
  const pilotUsd = attempts.length && !missing.size ? knownUsd : null;
  let baseUsd = 0,
    sequentialMs = 0;
  for (const { scenario } of remaining) {
    const totals = scenarios.get(scenario);
    if (!totals || totals.arms.size !== 2) {
      missing.add(scenario + " paired pilot");
      continue;
    }
    baseUsd += totals.usd;
    sequentialMs += totals.ms;
  }
  return {
    attempts: attempts.length,
    pilotUsd,
    knownUsd,
    providerUsd,
    apiEquivalentUsd: knownUsd - providerUsd,
    hostMinutes: hostMs / 60000,
    rate,
    ceilingUsd,
    missing: [...missing],
    forecast:
      remaining.length && !missing.size
        ? {
            baseUsd,
            retry10Usd: baseUsd * 1.1,
            retry25Usd: baseUsd * 1.25,
            sequentialMinutes: sequentialMs / 60000,
            variance: null,
          }
        : null,
  };
}

export function costControls() {
  const pair = { scenario: "leaf" } as const;
  const usage = {
    input: 100,
    cachedInput: 40,
    cacheWriteInput: 0,
    output: 0,
    reasoning: null,
  };
  const role = { usage, status: "complete" } as const;
  const cli: CostAttempt = {
    pair,
    arm: "cli",
    roles: [role, role, role, role],
    agentMs: 50000,
    graderMs: 10000,
  };
  const guardian: CostAttempt = { ...cli, arm: "guardian" };
  const remaining = Array.from({ length: 10 }, () => pair);
  const rate = {
    ...astraShort,
    model: "fixture",
    source: "hand calculation",
    fresh: 10,
    cached: 2,
    output: 20,
  };
  const estimate = (attempts: CostAttempt[]) =>
    forecast(attempts, remaining, rate, 1);
  return {
    complete: estimate([cli, guardian]),
    retry: estimate([cli, cli]),
    retried: estimate([cli, cli, guardian]),
    interrupted: estimate([
      cli,
      { ...guardian, roles: [{ usage: null, status: "incomplete" }] },
    ]),
  };
}
