import { readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  api,
  apiSource,
  branch,
  core,
  preload,
  put,
  shared,
  sharedSource,
  tests,
} from "./consumer";

const extra = "apps/api/new.test.ts";
const moved = "apps/api/renamed.test.ts";
const crash = 'throw new Error("before registration");\n';
const mismatch =
  'import { test, expect } from "bun:test";\ntest("added", () => expect(2).toBe(3));\n';
export const coreConsumers = tests.slice(0, 4);
export interface Scenario {
  name: string;
  mutate(root: string): void;
  affected?: string[];
  failed?: string[];
  provider?: "types" | "lint";
  coverage?: string;
  inventory?: number;
}
function edit(file: string, value: string) {
  return (root: string) => put(root, file, value);
}
export const scenarios: Scenario[] = [
  { name: "cold", mutate() {}, affected: tests },
  {
    name: "api",
    mutate: edit(api, apiSource.replace("= value;", "= value + 1;")),
    affected: [tests[0]],
    failed: [tests[0]],
  },
  { name: "repair", mutate: edit(api, apiSource), affected: [tests[0]] },
  {
    name: "core",
    mutate: edit(core, "export const value = 2;\n"),
    affected: coreConsumers,
    failed: coreConsumers,
  },
  {
    name: "restore-core",
    mutate: edit(core, "export const value = 1;\n"),
    affected: coreConsumers,
  },
  {
    name: "delete",
    mutate: (root) => rmSync(join(root, shared)),
    failed: [tests[0], tests[3]],
  },
  { name: "restore", mutate: edit(shared, sharedSource) },
  { name: "add", mutate: edit(extra, mismatch), failed: [extra] },
  {
    name: "rename",
    mutate: (root) => renameSync(join(root, extra), join(root, moved)),
    failed: [moved],
  },
  { name: "remove", mutate: (root) => rmSync(join(root, moved)) },
  { name: "crash", mutate: edit(extra, crash), failed: [extra] },
  { name: "recover", mutate: (root) => rmSync(join(root, extra)) },
  {
    name: "types",
    mutate: edit(api, apiSource + 'export const bad: number = "wrong";\n'),
    provider: "types",
  },
  {
    name: "lint",
    mutate: edit(api, apiSource + "debugger;\n"),
    provider: "lint",
  },
  {
    name: "warning",
    mutate: edit(api, apiSource + 'console.log("warning only");\n'),
  },
  { name: "clean", mutate: edit(api, apiSource) },
  {
    name: "preload",
    mutate: edit("setup.ts", preload + "// updated\n"),
    affected: tests,
  },
  {
    name: "resolver",
    mutate: (root) =>
      put(
        root,
        "tsconfig.json",
        readFileSync(join(root, "tsconfig.json"), "utf8") + "\n",
      ),
    affected: tests,
  },
  { name: "branch", mutate() {}, coverage: branch },
  {
    name: "covered",
    mutate: (root) =>
      put(
        root,
        tests[2],
        readFileSync(join(root, tests[2]), "utf8") +
          'test("other branch", () => expect(label(false)).toBe("no"));\n',
      ),
    coverage: branch,
  },
  {
    name: "two-crash",
    mutate(root) {
      for (const file of [tests[1], tests[3], tests[4]])
        rmSync(join(root, file));
      put(root, api, apiSource + crash);
    },
    failed: [tests[0]],
    inventory: 2,
  },
  {
    name: "two-mismatch",
    mutate: edit(api, apiSource.replace("= value;", "= value + 1;")),
    failed: [tests[0]],
    inventory: 2,
  },
  { name: "two-repair", mutate: edit(api, apiSource), inventory: 2 },
];
