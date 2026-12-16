import { test, expect } from "bun:test";
import { compareSamples, missingResult, studyReport } from "./study-report";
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

test("preserve an unanswered role without admitting isolation or mixed traffic", () => {
  const roles = ["editor", "reviewer", "verifier", "signoff"].map((role) => ({
    role,
    categories: { mixed: 0 },
    ...(role === "reviewer"
      ? { status: "incomplete", reason: "missing-result", usage: null }
      : { status: "complete", usage: { input: 20 } }),
  }));
  const row = {
    grade: "incomplete",
    consistent: true,
    reconciled: true,
    counts: { unknown: 0, aborted: 0 },
    metrics: { dispatchUnknown: true },
    roles,
  } as unknown as Parameters<typeof missingResult>[0];
  expect(missingResult(row)).toBe(true);
  expect(missingResult({ ...row, grade: "pass" })).toBe(false);
  expect(missingResult({ ...row, roles: row.roles.slice(1) })).toBe(false);
  row.roles[0]!.categories.mixed = 1;
  expect(missingResult(row)).toBe(false);
  row.roles[0]!.categories.mixed = 0;
  row.roles[1]!.reason = "isolation";
  expect(missingResult(row)).toBe(false);
});
