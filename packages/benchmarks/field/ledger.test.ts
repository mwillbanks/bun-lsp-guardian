import { expect, test } from "bun:test";
import { groupExecutions, type Execution } from "./ledger";
const run: Execution = {
  session: "s",
  revision: "r",
  endRevision: "r",
  provider: "tests",
  unit: "a",
  inputs: "i",
  flags: "",
  processId: "1",
  start: 1,
  end: 4,
  outcome: "pass",
};
test("compare only shared units with identical semantics", () => {
  const other = { ...run, processId: "2" };
  const overlap = groupExecutions([run, { ...run, unit: "b" }, other]);
  expect(overlap.duplicateSuites).toBe(1);
  expect(overlap.overlaps).toBe(1);
  expect(
    groupExecutions([run, { ...other, flags: "coverage" }]).duplicates,
  ).toBe(0);
  expect(
    groupExecutions([run, { ...other, revision: "s", endRevision: "s" }])
      .duplicates,
  ).toBe(0);
  expect(groupExecutions([{ ...run, provider: "status" }]).starts).toBe(0);
  expect(groupExecutions([run, { ...other, endRevision: "s" }]).unknown).toBe(
    1,
  );
});
test("separate retries, interruptions and status reuse", () => {
  const lookup = {
    ...run,
    provider: "status" as const,
    role: "editor" as const,
  };
  const ledger = groupExecutions([
    lookup,
    lookup,
    { ...lookup, pending: true },
    { ...run, outcome: "fail" },
    { ...run, retry: true, outcome: "aborted" },
  ]);
  expect(ledger.avoidableStatus).toBe(1);
  expect(ledger.retries).toBe(1);
  expect(ledger.failures).toBe(1);
  expect(ledger.aborted).toBe(1);
});
