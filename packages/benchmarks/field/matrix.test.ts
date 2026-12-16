import { expect, test } from "bun:test";
import { matrixPilot, rotation, timedOut } from "./matrix";

test("timeouts are preserved separately, never reused as measured successes", () => {
  const roles = ["editor", "reviewer", "verifier", "signoff"].map((role) =>
    role === "signoff"
      ? { role, status: "incomplete", reason: "deadline", usage: null }
      : { role, status: "complete", usage: { input: 12 } },
  );
  const row = {
    grade: "incomplete",
    consistent: true,
    reconciled: true,
    counts: { unknown: 0, aborted: 0 },
    metrics: { dispatchUnknown: true },
    roles,
  } as Parameters<typeof timedOut>[0];
  expect(timedOut(row)).toBe(true);
  expect(timedOut({ ...row, grade: "pass" })).toBe(false);
  expect(timedOut({ ...row, roles: row.roles.slice(1) })).toBe(false);
  expect(timedOut({ ...row, counts: { ...row.counts, unknown: 1 } })).toBe(
    false,
  );
});
test("rotate each label through all positions with one team per scenario", () => {
  const orders = Array.from({ length: 7 }, (_, index) => rotation(42, index));
  expect(orders.flat()).toHaveLength(28);
  for (const order of orders)
    expect([...order].sort()).toEqual(["A", "B", "C", "D"]);
  for (let i = 0; i < 4; i++)
    expect(new Set(orders.slice(0, 4).map((order) => order[i])).size).toBe(4);
});

test("reserve the expanded budget for the versioned OpenCode matrix", () => {
  const config = {
    matrix: 3,
    candidate: "/candidate",
    guardian: "/released",
    seed: 42,
    maxRoles: 112,
    client: "opencode",
    model: "gpt-6.3-astra",
    diagnostic: false,
    roleMs: 1,
    sessionMs: 4,
    quota: "10% used",
    runId: "test",
  } as const;
  expect(matrixPilot(config).maxRoles).toBe(56);
  for (const invalid of [
    { matrix: 2 },
    { roleMs: 115001 },
    { sessionMs: 480001 },
    { maxRoles: 56 },
    { maxRoles: 113 },
    { seed: 0 },
    { candidate: "relative" },
    { diagnostic: true },
    { client: undefined },
  ]) {
    expect(() =>
      matrixPilot({ ...config, ...invalid } as typeof config),
    ).toThrow();
  }
});
