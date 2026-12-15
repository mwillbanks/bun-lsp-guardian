import { SaxesParser } from "saxes";

export interface TestCase {
  file: string;
  test: string;
  line: number;
  skipped: boolean;
  message?: string;
}

export function parseJUnit(xml: string) {
  const parser = new SaxesParser({ xmlns: false });
  const suites: string[] = [];
  const cases: TestCase[] = [];
  let current: TestCase | undefined;
  let failure: string | undefined;
  let declaredFailures = 0;
  let declaredTests = 0;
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
      if (name === "testsuite")
        suites.push(a.file || suites.at(-1) || a.name || "");
    } else if (name === "testcase") {
      if (current || !suites.length) throw Error("Invalid testcase nesting");
      current = {
        file: a.file || suites.at(-1) || "",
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
    if (name === "testsuite") suites.pop();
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
  return { cases, declaredFailures, declaredTests };
}
