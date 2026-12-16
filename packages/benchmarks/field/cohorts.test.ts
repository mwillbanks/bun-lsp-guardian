import { test, expect } from "bun:test";
import { groupExecutions, type Execution } from "./ledger";
import { summarizeTeam } from "./cohorts";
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
    ledger: groupExecutions([]),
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
    confirmationMs: null,
  });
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
