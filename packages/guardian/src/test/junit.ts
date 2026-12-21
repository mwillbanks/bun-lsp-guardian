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
  const countNames = ["tests", "failures", "errors", "skipped"] as const;
  type CountName = (typeof countNames)[number];
  const parser = new SaxesParser({ xmlns: false });
  const groups: {
    element: string;
    file: string;
    name: string;
    counts: Partial<Record<CountName, number>>;
    start: Record<CountName, number>;
  }[] = [];
  const cases: TestCase[] = [];
  const suiteFailures: string[] = [];
  const synthetic: TestCase[] = [];
  const observed = { tests: 0, failures: 0, errors: 0, skipped: 0 };
  let current: TestCase | undefined;
  let bunUnhandledError = false;
  let caseFailures = new Set<CountName>();
  let diagnostic:
    { element: string; fallback: string; text: string } | undefined;
  let incomplete = false;

  parser.on("doctype", () => {
    throw Error("Unexpected JUnit doctype");
  });
  parser.on("opentag", ({ name, attributes: a }) => {
    if (diagnostic) throw Error("Invalid nested JUnit diagnostic");
    if (name === "testsuites" || name === "testsuite") {
      if (current) throw Error("Invalid testsuite nesting");
      const counts: Partial<Record<CountName, number>> = {};
      for (const key of countNames) {
        const raw = a[key];
        if (raw === undefined) continue;
        const value = Number(raw);
        if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value)) {
          incomplete = true;
          continue;
        }
        counts[key] = value;
      }
      groups.push({
        element: name,
        file:
          (name === "testsuite"
            ? a.file || groups.at(-1)?.file || a.name
            : groups.at(-1)?.file) || "",
        name: a.name ?? "",
        counts,
        start: { ...observed },
      });
    } else if (name === "testcase") {
      if (current || groups.at(-1)?.element !== "testsuite")
        throw Error("Invalid testcase nesting");
      current = {
        file: a.file || groups.at(-1)?.file || "",
        suite: JSON.stringify([
          groups
            .filter((group) => group.element === "testsuite")
            .map((group) => group.name),
          a.classname,
        ]),
        durationMs: Math.max(0, Number(a.time) * 1000 || 0),
        test: a.name || "unnamed test",
        line: Math.max(0, Number(a.line) - 1 || 0),
        skipped: false,
      };
      // Bun represents uncaught module and hook errors as synthetic testcases.
      // A real Bun testcase has a source line, even with no assertions.
      bunUnhandledError =
        a.name === "(unhandled error)" &&
        a.line === undefined &&
        a.assertions === "0" &&
        a.time !== undefined &&
        /^0(?:\.0+)?$/.test(a.time);
      caseFailures = new Set();
    } else if (name === "failure" || name === "error") {
      const key = name === "failure" ? "failures" : "errors";
      if (current) caseFailures.add(key);
      else observed[key]++;
      diagnostic = {
        element: name,
        fallback:
          a.message || (current ? "Test failed" : "JUnit suite failure"),
        text: "",
      };
    } else if (name === "skipped" && current) current.skipped = true;
  });
  const append = (text: string) => {
    if (diagnostic) diagnostic.text += text;
  };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.on("closetag", ({ name }) => {
    if (diagnostic?.element === name) {
      const message = diagnostic.text.trim() || diagnostic.fallback;
      if (current) current.message = message;
      else suiteFailures.push(message);
      diagnostic = undefined;
    }
    if (name === "testcase" && current) {
      observed.tests++;
      for (const key of caseFailures) observed[key]++;
      if (current.skipped) observed.skipped++;
      if (bunUnhandledError && current.message) {
        synthetic.push(current);
        suiteFailures.push(current.message);
      } else cases.push(current);
      current = undefined;
    }
    if (name === "testsuites" || name === "testsuite") {
      const { counts, start } = groups.pop()!;
      // Compare each subtotal with events in its subtree, not child declarations.
      for (const key of countNames)
        if (
          counts[key] !== undefined &&
          counts[key] !== observed[key] - start[key]
        )
          incomplete = true;
    }
  });
  parser.write(xml).close();
  return { cases, suiteFailures, synthetic, incomplete };
}
