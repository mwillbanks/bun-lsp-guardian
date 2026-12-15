import { expect, test } from "bun:test";
import {
  quantile,
  savings,
  summarize,
} from "../../packages/benchmarks/compare";
import { session } from "../../packages/benchmarks/workloads";

test("paired independent controls require a valid observation for every action", () => {
  const records: object[] = [
    { metadata: { trials: 2, independent: true, size: "small" } },
  ];
  for (const mode of ["full-cli", "targeted-cli", "full", "source", "native"])
    for (const trial of [0, 1])
      for (const [i, action] of [
        "cold",
        ...session,
        "noop",
        "burst",
        "full",
      ].entries())
        records.push({
          trial,
          action,
          mode,
          ms: mode === "full-cli" ? 4 : mode === "targeted-cli" ? 2 : 1,
          step: i - 1,
          valid: true,
          bytes: 20,
          suites: 1,
        });
  const encode = () => records.map((r) => JSON.stringify(r)).join("\n");
  const result = summarize(encode());
  expect(result.summary.at(-1)?.vsTargeted?.gain).toBe(0.5);
  expect(result.summary.at(-1)?.vsFull.gain).toBe(0.75);
  expect(result.summary.at(-1)?.sessionMean).toBe(21);
  Object.assign(records[1], { trial: 1 });
  expect(() => summarize(encode())).toThrow();
});

test("paired savings retain slowdowns and exclude incomplete runs", () => {
  expect(savings([10, 20], [5, 10])).toEqual({
    gain: 0.5,
    low: 0.5,
    high: 0.5,
  });
  expect(savings([10], [15]).gain).toBe(-0.5);
  expect(() => savings([1], [])).toThrow();
  expect(() => summarize('{"metadata":{"trials":3}}')).toThrow();
  expect(quantile([3, 2, 1], 0.95)).toBe(3);
  expect(session).toHaveLength(20);
});
