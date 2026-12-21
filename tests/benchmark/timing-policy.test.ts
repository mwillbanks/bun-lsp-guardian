import { expect, test } from "bun:test";
import { violations } from "./timing-policy";

test("unit tests and helpers use controlled time", async () => {
  expect(await violations()).toEqual([]);
});

test("reject timer aliases, indirect imports and wall clocks", async () => {
  const cases = [
    'import {sleep as pause} from "bun"; pause(1);',
    'const {setTimeout:pause}=require("timers/promises"); pause(1);',
    'import * as perf from "node:perf_hooks"; perf.performance.now();',
    'import {wait} from "./barrel"; wait();',
    'const {sleep}=await import("bun"); sleep(1);',
  ];
  const inputs = Object.fromEntries(
    cases.map((source, i) => ["case" + i + ".ts", source]),
  );
  const errors = await violations(
    [
      ...Object.keys(inputs),
      "sample.ts",
      "indirect.ts",
      "valid.ts",
      "apps/demo/tests/reversed.test.ts",
      "packages/demo/clock.test.ts",
    ],
    {
      ...inputs,
      "barrel.ts": 'export {setTimeout as wait} from "node:timers";',
      "sample.ts": `
    import {setTimeout as later} from "node:timers/promises";
    const {now:clock}=Date; const wait=Bun.sleep;
    later(1); clock(); wait(2); new Date(); performance.now(); process.hrtime.bigint();
    `,
      "indirect.ts": 'import {pause} from "./helper"; pause()',
      "helper.ts": "export const pause=()=>setTimeout(()=>{},1);",
      "valid.ts": `
        new Date(0); const clock={now:()=>0}; clock.now();
        function deterministic(setTimeout: () => void) { setTimeout(); }
        { const Date = {now:()=>0}; Date.now(); }
        function local() { function setInterval() {} setInterval(); }
      `,
      "apps/demo/tests/reversed.test.ts": `pause();
function local(pause: () => void) { pause(); }
import {later as pause} from "./barrel";
import "../../../packages/demo/support/clock";
import "../../../packages/demo/src/test/runner";`,
      "packages/demo/support/clock.ts": "Date.now();",
      "packages/demo/src/test/runner.ts": "Date.now();",
      "packages/demo/clock.test.ts": `import * as time from "./helpers";
const {later} = time;
later(1);
later.call(null, 1);
later.apply(null, [1]);
time.deferred();
time.destructured();`,
      "packages/demo/helpers.ts": `export * from "../../apps/demo/tests/barrel";
export {future as deferred, timeout as destructured} from "../../apps/demo/tests/barrel";`,
      "apps/demo/tests/barrel.ts": `export * from "../../../packages/demo/helpers";
import * as timers from "node:timers/promises";
const alias = timers;
export const later = alias.setTimeout.bind(alias);
export {future};
const future = setTimeout.bind(globalThis);
export const {setTimeout: timeout} = await import("node:timers/promises");`,
    },
  );
  const issues = (file: string) =>
    errors.filter((message) => message.startsWith(file + ":"));
  for (const path of Object.keys(inputs)) expect(issues(path)).toHaveLength(1);
  expect(issues("sample.ts")).toHaveLength(6);
  expect(issues("helper.ts")).toHaveLength(1);
  expect(issues("valid.ts")).toHaveLength(0);
  expect(issues("packages/demo/clock.test.ts")).toEqual([
    "packages/demo/clock.test.ts:3 timers.setTimeout",
    "packages/demo/clock.test.ts:4 timers.setTimeout",
    "packages/demo/clock.test.ts:5 timers.setTimeout",
    "packages/demo/clock.test.ts:6 setTimeout",
    "packages/demo/clock.test.ts:7 timers.setTimeout",
  ]);
  expect(issues("apps/demo/tests/barrel.ts")).toEqual([]);
  expect(issues("apps/demo/tests/reversed.test.ts")).toEqual([
    "apps/demo/tests/reversed.test.ts:1 timers.setTimeout",
  ]);
  expect(issues("packages/demo/support/clock.ts")).toEqual([
    "packages/demo/support/clock.ts:1 Date.now",
  ]);
  expect(issues("packages/demo/src/test/runner.ts")).toEqual([]);
});
