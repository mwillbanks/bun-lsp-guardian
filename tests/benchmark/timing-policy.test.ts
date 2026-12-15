import { expect, test } from "bun:test";
import { violations } from "./timing-policy";

test("unit tests and helpers use controlled time", async () => {
  const files = [...new Bun.Glob("tests/**/*.test.ts").scanSync(".")].filter(
    (path) => !/^tests\/(integration|e2e)\//.test(path),
  );
  expect(await violations(files)).toEqual([]);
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
    [...Object.keys(inputs), "sample.ts", "indirect.ts", "valid.ts"],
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
      "valid.ts": "new Date(0); const clock={now:()=>0}; clock.now();",
    },
  );
  const issues = (file: string) =>
    errors.filter((message) => message.startsWith(file + ":"));
  for (const path of Object.keys(inputs)) expect(issues(path)).toHaveLength(1);
  expect(issues("sample.ts")).toHaveLength(6);
  expect(issues("helper.ts")).toHaveLength(1);
  expect(issues("valid.ts")).toHaveLength(0);
});
