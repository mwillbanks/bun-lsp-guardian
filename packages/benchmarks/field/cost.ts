import type { Usage } from "./usage";

export interface RateCard {
  model: string;
  source: string;
  date: string;
  tier: string;
  currency: "USD";
  unit: "million tokens";
  fresh: number;
  cached: number;
  write: number | null;
  output: number;
}
export const astraShort: RateCard = {
  model: "gpt-6.3-astra",
  source: "https://developers.openai.com/api/docs/models/gpt-6.3-astra",
  date: "2026-12-15",
  tier: "standard short",
  currency: "USD",
  unit: "million tokens",
  fresh: 8,
  cached: 0.4,
  write: 10,
  output: 40,
};
export type BillableUsage = Usage & { chargedUsd?: number | null };
function amount(n: number) {
  return Number.isFinite(n) && n >= 0;
}
function count(n: number) {
  return Number.isSafeInteger(n) && n >= 0;
}
export function price(usage: BillableUsage, rate: RateCard | null) {
  const { chargedUsd, input, cachedInput, cacheWriteInput, output, reasoning } =
    usage;
  if (chargedUsd != null)
    return { basis: "provider", usd: amount(chargedUsd) ? chargedUsd : null };
  if (
    !rate ||
    !rate.source ||
    !rate.date ||
    !rate.tier ||
    !rate.model ||
    ![rate.fresh, rate.cached, rate.output].every(amount) ||
    ![input, cachedInput, output].every(count) ||
    (reasoning !== null && (!count(reasoning) || reasoning > output)) ||
    (rate.write !== null &&
      (cacheWriteInput === null || !amount(rate.write))) ||
    (rate.write === null && cacheWriteInput)
  )
    return { basis: "unknown", usd: null };
  const writes = cacheWriteInput ?? 0;
  const fresh = input - cachedInput - writes;
  if (!count(writes) || fresh < 0) return { basis: "unknown", usd: null };
  const usd =
    (fresh * rate.fresh +
      cachedInput * rate.cached +
      writes * (rate.write ?? 0) +
      output * rate.output) /
    1_000_000;
  return { basis: "API-equivalent", usd: amount(usd) ? usd : null };
}

export interface Limits {
  ceilingUsd: number;
  maxTurns: number;
  usdPerTurn: number;
}
export function reserve(
  limits: Limits | null,
  spentUsd: number | null,
  activeTurns: number,
  workers: number,
) {
  if (
    !limits ||
    spentUsd === null ||
    !amount(spentUsd) ||
    !count(activeTurns) ||
    !count(workers) ||
    !workers
  )
    return false;
  const { ceilingUsd, maxTurns, usdPerTurn } = limits;
  return (
    count(maxTurns) &&
    maxTurns > 0 &&
    amount(usdPerTurn) &&
    usdPerTurn > 0 &&
    amount(ceilingUsd) &&
    spentUsd + (activeTurns + workers * maxTurns) * usdPerTurn <= ceilingUsd
  );
}
