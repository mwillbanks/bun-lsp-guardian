import { expect, test } from "bun:test";
import { Evidence } from "../../packages/guardian/src/verification/evidence";
import type { RunResult } from "../../packages/guardian/src/test/results";
const result = (): RunResult => ({
  status: "PASS",
  outcomes: new Map([["a.test.ts", "passed"]]),
  failures: [],
  identities: [{ file: "a.test.ts", test: "a", failed: false }],
});
test("evidence is bounded and does not expose mutable cached outcomes", () => {
  const e = new Evidence(2, 1024);
  e.put("one", result());
  e.put("two", result());
  const first = e.get("one")!;
  first.outcomes.clear();
  first.identities![0].test = "mutated";
  e.put("three", result());
  expect(e.get("two")).toBeUndefined();
  expect(e.get("one")!.outcomes.get("a.test.ts")).toBe("passed");
  expect(e.get("one")!.identities![0].test).toBe("a");
  expect(e.get("three")!.status).toBe("PASS");
});
test("evidence refuses reports beyond its byte budget", () => {
  const e = new Evidence(2, 64);
  const r = result();
  r.report = "x".repeat(128);
  e.put("large", r);
  expect(e.get("large")).toBeUndefined();
});
