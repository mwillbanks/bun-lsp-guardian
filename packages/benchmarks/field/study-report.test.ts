import { test, expect } from "bun:test";
import { compareSamples, studyReport } from "./study-report";
test("report matched ratios without dropping zero-baseline pairs from totals", () => {
  expect(
    compareSamples([
      [0, 3],
      [10, 5],
      [10, 20],
    ]),
  ).toEqual({
    native: 20,
    managed: 28,
    ratio: 1.4,
    medianPairedRatio: 1.25,
    managedWins: 1,
  });
  expect(compareSamples([]).medianPairedRatio).toBeNull();
  expect(() => studyReport("../")).toThrow("Invalid study ID");
});
