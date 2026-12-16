import { expect, test } from "bun:test";
import { symlinkSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  planPairs,
  prepareSession,
  checkTools,
  validateSessions,
} from "./schedule";
import { target } from "../workloads";

test("paired schedule balances order and isolates session writes", () => {
  const pilot = planPairs("pilot", 42);
  const full = planPairs("full", 42);
  expect(pilot).toHaveLength(7);
  expect(planPairs("pilot", 42)).toEqual(pilot);
  expect(full).toHaveLength(70);
  expect(new Set(full.map((pair) => pair.key)).size).toBe(70);
  expect(pilot.filter((pair) => pair.order[0] === "cli")).toHaveLength(4);
  for (const { scenario } of pilot)
    expect(
      full.filter(
        (pair) => pair.scenario === scenario && pair.order[0] === "cli",
      ),
    ).toHaveLength(5);
  const pair = pilot.find((pair) => pair.scenario === "assertion")!;
  const cli = prepareSession(pair, "cli");
  try {
    const guardian = prepareSession(pair, "guardian");
    try {
      expect(cli.digest).toBe(guardian.digest);
      expect(cli.cache).not.toBe(guardian.cache);
      const rows = [cli, guardian].map(({ cache, digest }, i) => ({
        key: String(i),
        build: digest,
        cache,
      }));
      validateSessions(rows);
      const alias = join(guardian.home, "alias");
      symlinkSync(cli.cache, alias, "dir");
      expect(() =>
        validateSessions([rows[0]!, { ...rows[1]!, cache: alias }]),
      ).toThrow("cache");
      for (const fixture of [cli, guardian])
        expect(
          checkTools(join(fixture.root, "node_modules/.bin")),
        ).toHaveLength(2);
      writeFileSync(join(cli.root, target), "changed");
      expect(readFileSync(join(guardian.root, target), "utf8")).not.toBe(
        "changed",
      );
    } finally {
      guardian.cleanup();
    }
  } finally {
    cli.cleanup();
  }
});

test("reject non-matched sessions before execution", () => {
  const cli = { key: "cli", build: "one", cache: "cli" };
  const guardian = { key: "guardian", build: "one", cache: "guardian" };
  expect(() => validateSessions([cli, cli])).toThrow("duplicate");
  expect(() => validateSessions([cli, { ...guardian, build: "two" }])).toThrow(
    "builds",
  );
  expect(() =>
    validateSessions([cli, { ...guardian, cache: "./cli" }]),
  ).toThrow("cache");
  expect(() => checkTools(join(import.meta.dir, "missing-bin"))).toThrow(
    "Missing tool",
  );
});
