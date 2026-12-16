import { expect, test } from "bun:test";
import { matrixReport, outputBounds, ratios } from "./decision";
import { recordStep } from "./timeline";

test("paired ratios omit undefined denominators but retain aggregate spend", () => {
  expect(
    ratios([
      [5, 0],
      [2, 4],
      [4, 2],
    ]),
  ).toEqual({ applicable: 2, aggregate: 11 / 6, median: 1.25, worst: 2 });
  expect(ratios([[0, 0]])).toEqual({
    applicable: 0,
    aggregate: null,
    median: null,
    worst: null,
  });
});
test("bound compound output without folding arguments or discovery into verification", () => {
  const step = recordStep({
    arm: "cli",
    role: "editor",
    revision: "r",
    fixtureDigest: "f",
    startMs: 0,
    endMs: 1,
    step: 1,
    usage: null,
  });
  step.deliveries = [
    "verification",
    "verification",
    "compound",
    "discovery",
    "arguments",
  ].map((category, i) => ({
    category,
    repeated: i === 1,
    tokens: i + 1,
    toolCallId: String(i),
    deliveryId: String(i),
  }));
  expect(outputBounds([step])).toMatchObject({
    lower: 3,
    upper: 6,
    lowerDiscovery: 7,
    upperDiscovery: 10,
    categories: { verification: { first: 1, repeat: 2, calls: 1 } },
  });
});
test("reject invalid matrix directory names", () => {
  expect(() => matrixReport("../private")).toThrow("Invalid run ID");
});
