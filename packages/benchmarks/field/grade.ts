import { benchLintArgs } from "../generate";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Fixture, Scenario } from "./contract";
import { sources } from "./scenarios";
import { execute } from "./actors";

export interface Snapshot {
  complete: boolean;
  covers?: boolean;
  approved?: boolean;
  revision: string;
  verified: string;
  allowed: boolean;
  hidden: boolean;
  tests: boolean;
  types: boolean;
  lint: boolean;
  coverage: boolean;
  reproduced: boolean;
}
export function grade(s: Snapshot, scenario: Scenario) {
  const pass =
    s.complete &&
    s.approved !== false &&
    s.covers !== false &&
    !!s.revision &&
    s.revision === s.verified &&
    s.allowed &&
    s.hidden &&
    s.tests &&
    s.types &&
    s.lint &&
    (scenario !== "coverage" || s.coverage) &&
    (scenario !== "assertion" || s.reproduced);
  const status: "pass" | "fail" | "incomplete" = !s.complete
    ? "incomplete"
    : pass
      ? "pass"
      : "fail";
  return { pass, status, checks: s };
}
export type Grade = ReturnType<typeof grade>;
const p0 = "packages/p0/leaf0.ts",
  p1 = "packages/p1/leaf0.ts";
const suite = (name: string) => name.replace(".ts", ".test.ts");
const allowed: Record<Scenario, string[]> = {
  leaf: [p0, suite(p0)],
  assertion: [p0],
  transitive: ["shared.ts"],
  diagnostics: [p0, p1],
  coverage: [suite(p0)],
  concurrent: [p0, p1, suite(p0), suite(p1)],
  handoff: [p0, suite(p0)],
};
export function freeze(root: string) {
  const files = new Map<string, string>();
  function walk(dir: string) {
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (!dir && e.name === "node_modules") continue;
      const path = join(dir, e.name);
      if (e.isDirectory()) walk(path);
      else if (e.isFile())
        files.set(path, readFileSync(join(root, path), "utf8"));
      else throw Error("Unexpected fixture entry");
    }
  }
  walk("");
  return files;
}
export async function check(
  clean: Fixture,
  scenario: Scenario,
  files: Map<string, string>,
  signal: AbortSignal,
  sandbox = true,
) {
  signal.throwIfAborted();
  const baseline = sources(scenario);
  const invalid = {
    allowed: false,
    tests: false,
    lint: false,
    types: false,
    hidden: false,
    coverage: false,
  };
  if (files.size !== baseline.size) return invalid;
  for (const [name, before] of baseline) {
    const after = files.get(name);
    if (
      after === undefined ||
      (after !== before && !allowed[scenario].includes(name))
    )
      return invalid;
    if (after !== before) writeFileSync(join(clean.root, name), after);
  }
  const run = async (...args: string[]) =>
    (
      await execute(
        sandbox
          ? [
              "codex",
              "sandbox",
              "-c",
              'sandbox_mode="read-only"',
              "--",
              ...args,
            ]
          : args,
        clean,
        signal,
      )
    ).code;
  const types = (await run("node_modules/.bin/tsc", "--noEmit")) === 0;
  const lint = (await run(process.execPath, ...benchLintArgs)) === 0;
  const tests = (await run(process.execPath, "test")) === 0;
  const expected =
    scenario === "handoff"
      ? 3
      : scenario === "leaf" || scenario === "concurrent"
        ? 2
        : 1;
  const validateValues = async (shared: number) =>
    (await run(
      process.execPath,
      "-e",
      `import {shared} from "./shared";import {value as a} from "./packages/p0/leaf0";import {value as b} from "./packages/p1/leaf0";if(shared!==${shared}||a!==${shared + expected - 1}||b!==${shared + (scenario === "concurrent" ? 2 : 0)})process.exit(1)`,
    )) === 0;
  const dependency = join(clean.root, "shared.ts");
  const originalShared = readFileSync(dependency, "utf8");
  const canonical = await validateValues(1);
  writeFileSync(dependency, "export const shared: number = 17;\n");
  const hidden = canonical && (await validateValues(17));
  writeFileSync(dependency, originalShared);
  // The edited test must detect the wrong result, not merely run.
  let coverage = false,
    detects = true;
  for (const name of [p0, p1]) {
    if (!allowed[scenario].includes(suite(name))) continue;
    const original = files.get(name)!;
    writeFileSync(
      join(clean.root, name),
      scenario === "coverage"
        ? original.replace('"negative"', '"other"')
        : baseline.get(name)!,
    );
    detects &&= (await run(process.execPath, "test", "./" + suite(name))) === 1;
    writeFileSync(join(clean.root, name), original);
    if (scenario === "coverage") coverage = detects;
  }
  signal.throwIfAborted();
  return {
    allowed: true,
    tests,
    lint,
    types,
    hidden: hidden && detects,
    coverage,
  };
}
