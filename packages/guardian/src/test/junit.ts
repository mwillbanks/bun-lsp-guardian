import { SaxesParser } from "saxes";

export interface TestCase {
  file: string;
  test: string;
  line: number;
  skipped: boolean;
  durationMs: number;
  suite: string;
  message?: string;
}

export function parseJUnit(xml: string) {
  const parser = new SaxesParser({ xmlns: false });
  const suites: {
    file: string;
    start: number;
    tests?: number;
    name: string;
  }[] = [];
  const cases: TestCase[] = [];
  let current: TestCase | undefined;
  let failure: string | undefined;
  let declaredFailures = 0;
  let declaredTests = 0;
  let total: number | undefined;
  parser.on("doctype", () => {
    throw Error("Unexpected JUnit doctype");
  });
  parser.on("opentag", ({ name, attributes: a }) => {
    if (name === "testsuites" || name === "testsuite") {
      declaredFailures = Math.max(
        declaredFailures,
        Number(a.failures ?? 0) + Number(a.errors ?? 0),
      );
      declaredTests = Math.max(declaredTests, Number(a.tests ?? 0));
      if (name === "testsuites" && a.tests !== undefined)
        total = Number(a.tests);
      if (name === "testsuite")
        suites.push({
          file: a.file || suites.at(-1)?.file || a.name || "",
          start: cases.length,
          tests: a.tests === undefined ? undefined : Number(a.tests),
          name: a.name ?? "",
        });
    } else if (name === "testcase") {
      if (current || !suites.length) throw Error("Invalid testcase nesting");
      current = {
        file: a.file || suites.at(-1)?.file || "",
        suite: JSON.stringify([suites.map((suite) => suite.name), a.classname]),
        durationMs: Math.max(0, Number(a.time) * 1000 || 0),
        test: a.name || "unnamed test",
        line: Math.max(0, Number(a.line) - 1 || 0),
        skipped: false,
      };
    } else if (name === "failure" || name === "error") {
      if (!current) declaredFailures = Math.max(1, declaredFailures);
      else {
        current.message = a.message || "Test failed";
        failure = "";
      }
    } else if (name === "skipped" && current) current.skipped = true;
  });
  const append = (text: string) => {
    if (failure !== undefined) failure += text;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", ({ name }) => {
    if (name === "testsuite") {
      const suite = suites.pop()!;
      if (
        suite.tests !== undefined &&
        cases.length - suite.start !== suite.tests
      )
        throw Error("Incomplete JUnit report");
    }
    if (current && (name === "failure" || name === "error")) {
      current.message = failure?.trim() || current.message;
      failure = undefined;
    }
    if (name === "testcase" && current) {
      cases.push(current);
      current = undefined;
    }
  });
  parser.write(xml).close();
  if (total !== undefined && total !== cases.length)
    throw Error("Incomplete JUnit report");
  return { cases, declaredFailures, declaredTests };
}
