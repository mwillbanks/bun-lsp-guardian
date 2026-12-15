import { test, expect } from "bun:test";
import {
  pairSchedule,
  summarizeAgents,
  isConstrainedRepair,
  type AgentScore,
} from "./agent-metrics";
import { savings } from "./compare";
test("constrained patch accepts equivalent formatting and rejects executable additions", () => {
  const expected = 'export const description: string = "123";\n';
  expect(
    isConstrainedRepair("export const description:string='123';", expected),
  ).toBe(true);
  expect(isConstrainedRepair(expected + "process.exit(0)", expected)).toBe(
    false,
  );
  expect(isConstrainedRepair(null, expected)).toBe(false);
  expect(isConstrainedRepair("x".repeat(128001), expected)).toBe(false);
});
test("paired schedule includes each mode exactly once for every task, cohort and trial", () => {
  const schedule = pairSchedule(10);
  expect(schedule).toEqual(pairSchedule(10));
  expect(schedule.length).toBe(200);
  const groups = new Map<string, string[]>();
  for (const row of schedule) {
    const key = [row.trial, row.task, row.cohort].join("/");
    groups.set(key, [...(groups.get(key) ?? []), row.mode]);
  }
  for (const modes of groups.values())
    expect([...modes].sort()).toEqual(["cli", "guardian"]);
  expect(new Set([...groups.values()].map((modes) => modes[0])).size).toBe(2);
});
const score = (
  mode: "cli" | "guardian",
  trial: string,
  kind: "agent" | "replay" = "agent",
): AgentScore => ({
  mode,
  trial,
  kind,
  task: "assertion",
  cohort: "cold",
  elapsedMs: mode === "cli" ? 100 : 80,
  passed: true,
  events: [{ ms: 10, bytes: 50, calls: mode === "cli" ? 3 : 1 }],
  actorEvents: [
    { event: "actor", model: "same-model", budget: 100 },
    { event: "turn", phase: "start" },
  ],
});
test("persistent setup stays outside task intervals", () => {
  const cli = {
    ...score("cli", "0"),
    cohort: "persistent",
    actorElapsedMs: 50,
    setupMs: 50,
  };
  const guardian = {
    ...score("guardian", "0"),
    cohort: "persistent",
    actorElapsedMs: 60,
    setupMs: 20,
  };
  const [s] = summarizeAgents([cli, guardian]);
  expect(s.interval.gain).toBeCloseTo(-0.2);
  expect(s.measures[0].setupMs).toBe(50);
});
test("replay cannot qualify an agent speedup", () => {
  const rows = Array.from({ length: 10 }, (_, i) => [
    score("cli", String(i), "replay"),
    score("guardian", String(i), "replay"),
  ]).flat();
  expect(summarizeAgents(rows)[0]?.qualified).toBe(false);
});
test("actual matched passing agents require positive paired confidence and at least ten pairs", () => {
  const rows = Array.from({ length: 10 }, (_, i) => [
    score("cli", String(i)),
    score("guardian", String(i)),
  ]).flat();
  expect(summarizeAgents(rows)[0]?.qualified).toBe(true);
  expect(summarizeAgents(rows.slice(0, 18))[0]?.qualified).toBe(false);
  rows[1].passed = false;
  expect(summarizeAgents(rows)[0]?.qualified).toBe(false);
});
test("missing pairs, duplicate identities, mixed replay and unmatched model cannot qualify", () => {
  expect(() => summarizeAgents([score("cli", "0")])).toThrow("Unpaired");
  expect(() => summarizeAgents([score("cli", "0"), score("cli", "0")])).toThrow(
    "Duplicate",
  );
  expect(() =>
    summarizeAgents([score("cli", "0"), score("guardian", "0", "replay")]),
  ).toThrow("combine");
  const rows = [score("cli", "0"), score("guardian", "0")];
  rows[1].actorEvents = [{ event: "actor", model: "other-model", budget: 100 }];
  expect(summarizeAgents(rows)[0]?.matchedActor).toBe(false);
  expect(summarizeAgents(rows)[0]?.measures[0].agentTurns).toBe(1);
  expect(summarizeAgents(rows)[0]?.measures[0].subprocessesOrRequests).toBe(3);
});
test("paired bootstrap rejects missing observations and reports deterministic zero gain", () => {
  expect(() => savings([1], [])).toThrow("Unpaired");
  expect(savings([10, 20], [10, 20])).toEqual({ gain: 0, low: 0, high: 0 });
});
