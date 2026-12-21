import { test, expect } from "bun:test";
import { groupExecutions, type Execution } from "./ledger";
import { requestScopeHash, summarizeTeam } from "./cohorts";
import { grade } from "./grade";
import type { Attempt } from "./session";
test("partial attempts preserve cost, not confirmation or zero-token claims", () => {
  const a: Attempt = {
    id: "a",
    pair: {
      scenario: "leaf",
      digest: "d",
      seed: 1,
      repetition: 1,
      order: ["cli", "guardian"],
      key: "s",
    },
    arm: "cli",
    roles: [
      {
        role: "editor",
        usage: null,
        status: "incomplete",
        receipts: [],
        fallback: false,
      },
    ],
    ledger: groupExecutions([
      {
        session: "s",
        role: "editor",
        requestId: "host-editor-affected",
        provider: "status",
        revision: "r",
        endRevision: "r",
        unit: requestScopeHash("get_status", "affected", ["a.ts"]),
        inputs: "",
        flags: "",
        start: 10,
        end: 47,
        outcome: "pass",
      },
    ]),
    grade: grade(
      {
        complete: false,
        revision: "r",
        verified: "",
        approved: false,
        reproduced: false,
        covers: false,
        allowed: false,
        hidden: false,
        tests: false,
        types: false,
        lint: false,
        coverage: false,
      },
      "leaf",
    ),
    agentMs: 30,
    graderMs: 2,
    verificationMs: 0,
    confirmationMs: null,
  };
  expect(summarizeTeam(a)).toMatchObject({
    dispatchUnknown: true,
    dispatchedTokens: null,
    wallMs: 32,
    transportMs: 37,
    requests: [{ durationMs: 37 }],
    confirmationMs: null,
  });
});
test("request identity sorts files and distinguishes tools, scopes, and file sets", () => {
  const hash = requestScopeHash("get_status", "affected", ["a.ts", "b.ts"]);
  expect(requestScopeHash("get_status", "affected", ["b.ts", "a.ts"])).toBe(
    hash,
  );
  expect(requestScopeHash("get_status", "affected", ["a.ts"])).not.toBe(hash);
  expect(
    requestScopeHash("get_status", "workspace", ["a.ts", "b.ts"]),
  ).not.toBe(hash);
  expect(
    requestScopeHash("get_coverage", "affected", ["a.ts", "b.ts"]),
  ).not.toBe(hash);
});
test("count cross-role retrievals, post-edit checks and observed owner changes separately", () => {
  const e: Execution = {
    session: "s",
    role: "editor",
    provider: "status",
    revision: "r",
    endRevision: "r",
    unit: "scope",
    inputs: "x",
    flags: "",
    start: 1,
    end: 2,
    outcome: "pass",
  };
  expect(
    groupExecutions([
      e,
      e,
      { ...e, role: "reviewer" },
      { ...e, revision: "s", endRevision: "s" },
      { ...e, provider: "owner", unit: "one" },
      { ...e, provider: "owner", unit: "two" },
    ]),
  ).toMatchObject({
    avoidableStatus: 1,
    crossRoleStatus: 1,
    postEditStatus: 1,
    ownerRestarts: 1,
  });
});
