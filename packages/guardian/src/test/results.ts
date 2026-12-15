import { parseJUnit } from "./junit";

export interface RunnerEvidence {
  selected: string[];
  exitCode: number | null;
  signal?: string | number | null;
  xml?: string;
  output?: string;
  normalize?: (path: string) => string;
}
export type Outcome = "passed" | "failed" | "skipped";
export interface Failure {
  file: string;
  line: number;
  test: string;
  message: string;
}
export interface Identity {
  file: string;
  test: string;
  failed: boolean;
}
export interface RunResult {
  identities?: Identity[];
  status: "FAIL" | "ERROR" | "PASS";
  outcomes: Map<string, Outcome>;
  failures: Failure[];
  reason?: string;
  report?: string;
}

export function classifyRun({
  selected,
  exitCode,
  signal,
  xml,
  output,
  normalize = (path) => path,
}: RunnerEvidence): RunResult {
  const outcomes = new Map<string, Outcome>();
  const failures: Failure[] = [];
  const identities: Identity[] | undefined =
    process.env.GUARDIAN_EVIDENCE === "1" ? [] : undefined;
  const expected = new Set(selected);
  let reason: string | undefined;
  let declaredFailure = false;
  try {
    if (!xml) throw Error("Missing JUnit report");
    const { cases, declaredFailures, declaredTests } = parseJUnit(xml);
    declaredFailure = declaredFailures > 0;
    if (declaredTests > cases.length) reason = "Incomplete JUnit report";
    for (const item of cases) {
      const file = normalize(item.file);
      if (item.message)
        failures.push({
          file: expected.has(file) ? file : "",
          line: item.line,
          test: item.test,
          message: item.message.slice(0, 8192),
        });
      if (!expected.has(file)) {
        reason = "Unattributed testcase: " + item.file;
        continue;
      }
      identities?.push({ file, test: item.test, failed: !!item.message });
      if (item.message) outcomes.set(file, "failed");
      else if (!item.skipped && outcomes.get(file) !== "failed")
        outcomes.set(file, "passed");
      else if (!outcomes.has(file)) outcomes.set(file, "skipped");
    }
  } catch (error) {
    reason = String(error);
  }
  if (signal || exitCode === null)
    return {
      status: "ERROR",
      reason: "Runner terminated: " + (signal || output),
      outcomes,
      failures,
    };
  if (exitCode || failures.length || declaredFailure) {
    if (!failures.length)
      failures.push({
        file: "",
        line: 0,
        test: "bun test",
        message: output?.slice(-8192) || reason || "Runner failure",
      });
    return { status: "FAIL", outcomes, failures, reason, identities };
  }
  if (
    !expected.size ||
    outcomes.size !== expected.size ||
    [...outcomes.values()].includes("skipped")
  )
    reason ??= "No executed tests for one or more selected files";
  return {
    status: reason ? "ERROR" : "PASS",
    outcomes,
    failures,
    reason,
    identities,
  };
}
