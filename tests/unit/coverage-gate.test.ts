import { expect, test } from "bun:test";
import { qualify } from "../../scripts/coverage";

const source = import.meta.path;
function report(lines = 20, functions = 20) {
  const entries = Array.from(
    { length: 20 },
    (_, i) => "DA:" + (i + 1) + "," + Number(i < lines),
  );
  return [
    `SF:${source}`,
    "FNF:20",
    "FNH:" + functions,
    ...entries,
    "LF:20",
    "LH:" + lines,
    "end_of_record",
  ].join("\n");
}
test("project coverage counts non-runtime lines once and accepts exactly 95 percent", () => {
  const other = import.meta.dir + "/lcov.test.ts";
  const tool = (hits: number) => report(hits).replace(source, other);
  expect(() => qualify([source], [report(), tool(17)])).toThrow(
    "Project: 37/40",
  );
  expect(qualify([source], [report(), tool(17), tool(18)])).toContain(
    "Project: 38/40 lines",
  );
});

test("coverage rejects absent modules and incomplete evidence", () => {
  for (const data of [
    [],
    [""],
    [report().slice(0, -1)],
    [report().replace("FNF:20", "FNF:20\nFNF:20")],
    [report().replace("LF:20", "LF:19")],
  ])
    expect(() => qualify([source], data)).toThrow();
  expect(() =>
    qualify([source, import.meta.dir + "/lcov.test.ts"], [report()]),
  ).toThrow("Unmeasured");
});
test("both metrics must strictly exceed 95 percent without double counting", () => {
  expect(() => qualify([source], [report(19)])).toThrow("95%");
  expect(() => qualify([source], [report(20, 19), report(20, 19)])).toThrow(
    "95%",
  );
  expect(qualify([source], [report(19), report(20, 19)])).toContain(
    "20/20 lines, 20/20 functions",
  );
});
