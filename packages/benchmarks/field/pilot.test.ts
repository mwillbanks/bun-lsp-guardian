import { expect, test } from "bun:test";
import { summarizeAttempt, validatePilot } from "./validate";
import { preflight } from "./pilot";
import type { Pair } from "./contract";

const pair: Pair = {
  key: "pilot-leaf-42-1",
  scenario: "leaf",
  seed: 42,
  repetition: 1,
  digest: "fixture",
  order: ["cli", "guardian"],
};
const config = {
  runId: "trial",
  seed: 42,
  guardian: "/bin/guardian",
  sessionMs: 120000,
  roleMs: 30000,
  maxRoles: 8,
  quota: "34% used",
  model: "gpt-6.3-astra",
  diagnostic: true,
} as const;

test("OpenCode accepts a bounded pilot, never a full run", () => {
  const pilot = {
    ...config,
    client: "opencode",
    diagnostic: false,
    maxRoles: 56,
  } as const;
  expect(() => preflight(pilot)).not.toThrow();
  expect(() => preflight({ ...pilot, maxRoles: 560 })).toThrow();
});
test("missing observations cannot authorize expansion or publication", () => {
  const incomplete = validatePilot(
    { pairs: [pair], diagnostic: true, rate: null },
    [],
  );
  expect(incomplete.ready).toBe(false);
  expect(incomplete.eligible).toBe(false);
  expect(incomplete.forecast).toBeNull();
  expect(incomplete.blockers).toContain("missing attempts");
});
test("bound subscription diagnostics and reject unsafe configuration", () => {
  expect(() => preflight(config)).not.toThrow();
  for (const change of [
    { runId: "../escape" },
    { maxRoles: 56 },
    { roleMs: 0 },
    { sessionMs: 1 },
    { quota: "" },
    { model: "unknown" },
    { apiKey: "not accepted" },
  ])
    expect(() =>
      preflight({ ...config, ...change } as Parameters<typeof preflight>[0]),
    ).toThrow();
});

import { grade } from "./grade";
import { groupExecutions } from "./ledger";
import { recordDelivery } from "./delivery";
import { astraShort } from "./cost";
test("failed grades do not block clean canaries, unknown receipts do", () => {
  const attempts = pair.order.map((arm) => {
    const id = pair.key + "-" + arm;
    const roles = (["editor", "reviewer", "verifier", "signoff"] as const).map(
      (role) => ({
        role,
        status: "complete" as const,
        usage: {
          input: 50,
          cachedInput: 0,
          cacheWriteInput: 0,
          output: 3,
          reasoning: 0,
        },
        fallback: false,
        receipts: [
          recordDelivery({
            recipient: role,
            turn: role,
            sourceEventId: "private-source",
            deliveryId: "private-id",
            category: "verification",
            channel: arm === "cli" ? "shell" : "mcp",
            text: "private payload",
            truncated: false,
          }),
        ],
      }),
    );
    return summarizeAttempt({
      id,
      pair,
      arm,
      roles,
      agentMs: 2,
      graderMs: 1,
      verificationMs: 1,
      confirmationMs: null,
      grade: grade(
        {
          complete: true,
          revision: "abc",
          verified: "abc",
          allowed: true,
          hidden: false,
          tests: true,
          types: true,
          lint: true,
          coverage: true,
          reproduced: true,
        },
        "leaf",
      ),
      ledger: groupExecutions([
        {
          session: id,
          revision: "abc",
          endRevision: "abc",
          provider: "types",
          unit: "unit",
          inputs: "hash",
          flags: "default",
          start: 1,
          end: 2,
          outcome: "pass",
          processId: "1",
          role: "verifier",
        },
      ]),
    });
  });
  const manifest = { pairs: [pair], diagnostic: false, rate: astraShort };
  expect(JSON.stringify(attempts)).not.toContain("private");
  expect(validatePilot(manifest, attempts).canContinue).toBe(true);
  expect(
    validatePilot({ ...manifest, rate: null }, attempts).forecast,
  ).toBeNull();
  attempts[0]!.roles[0]!.unknown = true;
  expect(validatePilot(manifest, attempts).canContinue).toBe(true);
  attempts[0]!.roles[0]!.channels.shell!.unknown = 1;
  expect(validatePilot(manifest, attempts).canContinue).toBe(false);
});
