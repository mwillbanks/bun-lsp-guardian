import { parseJUnit } from "./junit";

export type Termination = "external" | "timeout" | "cancelled";
export interface RunnerMetrics {
  argvBytes: number;
  peakRss: number;
  spawnMs: number;
  executionMs: number;
  parseMs: number;
  fileMs: Record<string, number>;
  termination?: Termination;
}
export interface RunnerEvidence {
  termination?: Termination;
  metrics?: RunnerMetrics;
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
  runtimeChanged?: true;
  metrics?: RunnerMetrics[];
  identities?: Identity[];
  // Current diagnostics only. Never use these observations as proof.
  observed?: { files: string[]; identities?: Identity[] };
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
  termination,
  metrics,
  xml,
  output,
  normalize = (path) => path,
}: RunnerEvidence): RunResult {
  const outcomes = new Map<string, Outcome>();
  const failures: Failure[] = [];
  const identities: Identity[] | undefined =
    process.env.GUARDIAN_EVIDENCE === "1" ? [] : undefined;
  const expected = new Set(selected);
  const seen = new Set<string>();
  function infrastructure(
    reason: string,
    diagnostics: Failure[] = [],
  ): RunResult {
    return {
      status: "ERROR",
      reason: reason.slice(0, 8192),
      outcomes: new Map(),
      failures: diagnostics,
    };
  }
  if (termination || signal || exitCode === null)
    return infrastructure(
      "Runner terminated: " +
        (termination ?? "external") +
        " " +
        (signal || output || ""),
    );
  if (exitCode !== 0 && exitCode !== 1)
    return infrastructure(
      "Runner exit " + exitCode + ": " + (output?.slice(-4096) ?? ""),
    );
  if (expected.size !== selected.length)
    return infrastructure("Duplicate test file");
  let reason: string | undefined;
  try {
    if (!xml) throw Error("Missing JUnit report");
    const { cases, suiteFailures, synthetic, incomplete } = parseJUnit(xml);
    for (const message of suiteFailures)
      failures.push({
        file: "",
        line: 0,
        test: "bun test",
        message: message.slice(0, 8192),
      });
    let duplicate: string | undefined;
    for (const item of cases) {
      const file = normalize(item.file);
      const identity = JSON.stringify([file, item.suite, item.test, item.line]);
      if (seen.has(identity))
        duplicate ??= "Duplicate JUnit testcase: " + item.test;
      seen.add(identity);
      if (metrics)
        metrics.fileMs[file] = (metrics.fileMs[file] ?? 0) + item.durationMs;
      if (item.message)
        failures.push({
          file: expected.has(file) ? file : "",
          line: item.line,
          test: item.test.slice(0, 1024),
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
    if (incomplete) {
      failures.push({
        file: "",
        line: 0,
        test: "bun test",
        message: "Incomplete JUnit report",
      });
      reason = "Incomplete JUnit report";
    }
    if (duplicate) return infrastructure(duplicate, failures);
    if (!reason && suiteFailures.length) {
      const files = new Set<string>();
      for (const [file, outcome] of outcomes)
        if (outcome !== "skipped") files.add(file);
      for (const item of synthetic) {
        const file = normalize(item.file);
        if (!expected.has(file)) continue;
        files.add(file);
        identities?.push({ file, test: item.test, failed: true });
      }
      return {
        status: "FAIL",
        outcomes: new Map(),
        failures,
        observed: { files: [...files], identities },
      };
    }
  } catch (error) {
    return infrastructure(
      String(error) + ": " + (output?.slice(-4096) ?? ""),
      failures,
    );
  }
  if (reason) return infrastructure(reason, failures);
  const missing = !expected.size || outcomes.size !== expected.size;
  const skipped = [...outcomes.values()].includes("skipped");
  if ((missing || skipped) && failures.length)
    return infrastructure(
      "Incomplete JUnit report: missing or skipped selected file; " +
        failures[0].message,
    );
  if (exitCode || failures.length) {
    // Import and hook failures may produce no attributable testcase.
    // Keep their diagnostic, but certify none of the sibling outcomes.
    if (!failures.length) {
      return {
        status: "FAIL",
        outcomes: new Map(),
        failures: [
          {
            file: "",
            line: 0,
            test: "bun test",
            message: output?.slice(-8192) || "Runner failure",
          },
        ],
      };
    }
    return { status: "FAIL", outcomes, failures, reason, identities };
  }
  if (missing)
    return infrastructure("Incomplete JUnit report: missing selected file");
  if (skipped) reason = "No executed tests for one or more selected files";
  return {
    status: reason ? "ERROR" : "PASS",
    outcomes,
    failures,
    reason,
    identities,
  };
}
