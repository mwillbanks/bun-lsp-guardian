import { expect, test } from "bun:test";
import { permitted, scope } from "./team-relay";
import { observe, proposal, summarizeRevision, type Call } from "./team-score";
import type { ToolResult } from "../../tests/integration/mcp-client";

test("restrict the relay to compact leaf checks and exact detail requests", () => {
  expect(permitted("get_status", { ...scope })).toEqual({
    name: "get_status",
    args: scope,
  });
  expect(permitted("get_details", { id: "a" }).args).toEqual({ id: "a" });
  for (const args of [
    {},
    { ...scope, files: ["other.ts"] },
    { ...scope, files: [...scope.files, "extra.ts"] },
    { ...scope, compact: false },
    { ...scope, extra: true },
  ])
    expect(() => permitted("get_status", args)).toThrow();
  expect(() => permitted("force_run", scope)).toThrow();
  expect(() => permitted("get_coverage", scope)).toThrow();
  expect(() => permitted("get_details", { id: "a", ...scope })).toThrow();
  expect(() => permitted("get_details", { id: "" })).toThrow();
});

const call: Call = {
  role: "verifier",
  tool: "get_status",
  atMs: 1,
  owner: "one",
  revision: "fixed",
  generation: 2,
  status: "PASS",
  queueMs: 0,
  executed: 1,
  reused: false,
};

test("accept only the correct repair and role-specific verdicts", () => {
  expect(proposal("editor", '{"status":"FAIL","addend":0}')).toBe(true);
  for (const text of [
    '{"status":"FAIL","addend":0.1}',
    '{"status":"PASS","addend":0}',
    "addend:0",
  ])
    expect(proposal("editor", text)).toBe(false);
  expect(
    proposal("reviewer", '{"status":"FAIL","expected":1,"actual":2}'),
  ).toBe(true);
  expect(
    proposal("reviewer", '{"status":"FAIL","expected":2,"actual":1}'),
  ).toBe(false);
  expect(proposal("signoff", '{"status":"FAIL"}')).toBe(false);
  expect(proposal("verifier", '{"status":"PASS"}')).toBe(true);
});

test("exclude historical detail fields from execution and queue counts", () => {
  const details = { ...call, role: "signoff", tool: "get_details" } as const;
  const repeated = {
    ...call,
    role: "signoff",
    reused: true,
    executed: 0,
  } as const;
  const row = summarizeRevision([call, details, repeated], ["suite"], "suite");
  expect(row).toMatchObject({
    valid: true,
    reported: 1,
    detailLookups: 1,
    providerReuse: 1,
    avoidableStatusCalls: 1,
    typeChecks: 1,
    lintChecks: 1,
    queueMs: [0, 0],
  });
});

test("independent ledger rejects missing, wrong and duplicate module loads or changed revisions", () => {
  for (const modules of [[], ["other"], ["suite", "suite"]])
    expect(summarizeRevision([call], modules, "suite").valid).toBe(false);
  const stale = { ...call, tool: "get_details", revision: "old" } as const;
  expect(summarizeRevision([call, stale], ["suite"], "suite").valid).toBe(
    false,
  );
  expect(
    summarizeRevision([call, { ...call, executed: 0 }], ["suite"], "suite")
      .valid,
  ).toBe(false);
});

test("reject stale, incomplete or unprofiled verification", () => {
  const result = {
    ...call,
    ownerId: call.owner,
    verifiedGeneration: 2,
    providersReused: false,
    providers: {
      tests: { state: "PASS" },
      lint: { state: "PASS" },
      types: { state: "PASS" },
    },
  } as unknown as ToolResult;
  expect(observe("verifier", "get_status", result, 1)).toMatchObject(call);
  for (const override of [
    { verifiedGeneration: 1 },
    { executed: -1 },
    { executed: 0.5 },
    { ownerId: "" },
    { queueMs: undefined },
    { status: "UNAVAILABLE" },
    {
      providers: {
        ...result.providers,
        types: { ...result.providers.types, state: "ERROR" },
      },
    },
  ])
    expect(() =>
      observe("verifier", "get_status", { ...result, ...override }, 1),
    ).toThrow();
});
