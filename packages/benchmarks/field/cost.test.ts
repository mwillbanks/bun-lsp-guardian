import { expect, test } from "bun:test";
import { astraShort, price, reserve } from "./cost";
import { costControls, forecast } from "./report";

const usage = {
  input: 100,
  cachedInput: 40,
  cacheWriteInput: 0,
  output: 0,
  reasoning: null,
};
test("inclusive pricing separates writes and never bills reasoning twice", () => {
  expect(
    price(usage, { ...astraShort, fresh: 10, cached: 2, output: 20 }).usd,
  ).toBeCloseTo(0.00068, 9);
  expect(price(usage, null).usd).toBeNull();
  expect(price({ ...usage, cacheWriteInput: null }, astraShort).usd).toBeNull();
  expect(price({ ...usage, cacheWriteInput: 61 }, astraShort).usd).toBeNull();
  expect(
    price(
      { ...usage, cacheWriteInput: 10, output: 10, reasoning: 8 },
      astraShort,
    ).usd,
  ).toBeCloseTo(0.000916, 9);
  expect(price({ ...usage, chargedUsd: 0.2 }, null).usd).toBe(0.2);
});
test("retain retries and refuse incomplete projections", () => {
  const { retry, retried, complete, interrupted } = costControls();
  expect(retried.forecast).toEqual(complete.forecast);
  expect(retried.pilotUsd).toBeCloseTo(0.00816, 9);
  expect(retried.hostMinutes).toBe(3);
  expect(retry.attempts).toBe(2);
  expect(retry.forecast).toBeNull();
  expect(complete.forecast?.baseUsd).toBeCloseTo(0.0544, 8);
  expect(complete.forecast?.retry25Usd).toBeCloseTo(0.068, 8);
  expect(complete.forecast?.retry10Usd).toBeCloseTo(0.05984, 8);
  expect(interrupted.knownUsd).toBeGreaterThan(0);
  expect(interrupted.pilotUsd).toBeNull();
  expect(interrupted.forecast).toBeNull();
  expect(forecast([], []).forecast).toBeNull();
});
test("reserve all outstanding turns before admission", () => {
  const limits = { ceilingUsd: 10, maxTurns: 2, usdPerTurn: 1 };
  expect(reserve(limits, 1, 1, 4)).toBe(true);
  expect(reserve(limits, 1, 2, 4)).toBe(false);
  expect(reserve(limits, null, 0, 4)).toBe(false);
  expect(reserve(null, 0, 0, 4)).toBe(false);
  expect(reserve(limits, 0, -1, 4)).toBe(false);
});
