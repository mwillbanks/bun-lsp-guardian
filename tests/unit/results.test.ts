import { expect, test } from "bun:test";
import { classifyRun } from "../../packages/guardian/src/test/results";

const selected = ["a.test.ts", "b.test.ts"];
const xml =
  '<testsuites><testsuite file="a.test.ts"><testcase name="same"/></testsuite><testsuite file="b.test.ts"><testsuite><testcase name="same"><failure>雪&#10;second</failure></testcase></testsuite></testsuite></testsuites>';

test("nested duplicate names retain the correct failure and line breaks", () => {
  const result = classifyRun({ selected, xml, exitCode: 1 });
  expect(result.failures).toEqual([
    { file: selected[1], line: 0, test: "same", message: "雪\nsecond" },
  ]);
  expect(result.outcomes.get(selected[0])).toBe("passed");
});

test("missing, malformed, skipped and partial evidence cannot pass", () => {
  for (const report of [
    undefined,
    "",
    "<testsuites>",
    "<testsuite/>",
    '<testsuite file="a.test.ts"><testcase/></testsuite>',
    xml.replace(/<failure>.*<\/failure>/, "<skipped/>"),
  ]) {
    for (const exitCode of [0, 1])
      expect(classifyRun({ selected, xml: report, exitCode }).status).not.toBe(
        "PASS",
      );
  }
});

test("an all-skipped file is not evidence of execution", () => {
  const result = classifyRun({
    selected: ["a.test.ts"],
    xml: '<testsuite file="a.test.ts"><testcase><skipped/></testcase></testsuite>',
    exitCode: 0,
  });
  expect(result.outcomes.get("a.test.ts")).toBe("skipped");
  expect(result.status).toBe("ERROR");
});

test("signal and import or hook failure survive a passing sibling", () => {
  const report =
    '<testsuite file="a.test.ts"><testcase name="ok"/></testsuite>';
  for (const output of ["SyntaxError", "beforeAll failed", "module crashed"]) {
    const result = classifyRun({ selected, xml: report, exitCode: 1, output });
    expect(result.status).toBe("FAIL");
    expect(result.failures[0].message).toContain(output);
    expect(result.outcomes.has("b.test.ts")).toBe(false);
  }
  expect(
    classifyRun({ selected, xml: report, exitCode: 0, signal: "SIGTERM" })
      .status,
  ).toBe("ERROR");
});
