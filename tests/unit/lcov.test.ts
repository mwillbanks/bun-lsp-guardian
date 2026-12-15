import { expect, test } from "bun:test";
import { coverage } from "../../packages/guardian/src/test/coverage";

test("LCOV merges repeated records, filters sources and distinguishes unmeasured", () => {
  const report =
    "SF:a b.ts\nDA:2,0\nDA:1,0\nend_of_record\nSF:a b.ts\nDA:1,1\nend_of_record\nSF:other.ts\nDA:9,0\nend_of_record";
  const sources = ["a b.ts", "missing.ts"];
  expect(coverage({ report, sources })).toEqual({
    uncoveredLines: { "a b.ts": [2] },
    unmeasuredFiles: ["missing.ts"],
    complete: false,
  });
  expect(coverage({ sources }).uncoveredLines).toEqual({});
  expect(coverage({ report: "SF:a.ts\nDA:1,0" }).complete).toBe(false);
});
