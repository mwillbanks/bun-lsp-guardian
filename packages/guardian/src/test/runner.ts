import { guardProcess, now, remaining } from "../deadline";
import { bunRuntime, childEnvironment, missingRuntime } from "../runtime";
import { coverage } from "./coverage";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical } from "../workspace/inventory";
import { classifyRun, type RunnerMetrics, type RunResult } from "./results";

async function readReport(path: string) {
  const file = Bun.file(path);
  return (await file.exists()) ? file.text() : undefined;
}

// Leave room for environment strings, pointer tables and launch overhead.
// Windows limits the quoted UTF-16 command line separately from the environment.
function capacity() {
  if (process.platform === "win32") return 30_000;
  const limit = process.platform === "darwin" ? 256 * 1024 : 128 * 1024;
  return (
    limit -
    Object.entries(process.env).reduce(
      (sum, [key, value]) => sum + Buffer.byteLength(key + "=" + value) + 9,
      4096,
    )
  );
}
// Bun treats bare names as filters. Explicit paths relative to the child cwd
// select exactly one file without repeating the checkout prefix for every test.
function testPath(file: string) {
  return "./" + file;
}

function argumentCost(arg: string) {
  return process.platform === "win32"
    ? arg.length * 2 + 3
    : Buffer.byteLength(arg) + 9;
}

export function planBatches(
  selected: string[],
  size: (file: string) => number,
  available: number,
  costs: ReadonlyMap<string, number>,
  single: boolean,
) {
  if (!selected.length) throw Error("Empty test selection");
  if (new Set(selected).size !== selected.length)
    throw Error("Duplicate test file");
  const batches: string[][] = [];
  let batch: string[] = [];
  let bytes = 0,
    ms = 0;
  for (const file of selected) {
    const cost = costs.get(file) ?? 0;
    const length = size(file);
    if (length > available) throw Error("Test path exceeds argv capacity");
    if (
      batch.length &&
      (bytes + length > available || (!single && ms + cost > 10_000))
    ) {
      if (single)
        throw Error(
          "Test selection exceeds argv capacity for a single process",
        );
      batches.push(batch);
      batch = [];
      bytes = ms = 0;
    }
    batch.push(file);
    bytes += length;
    ms += cost;
  }
  batches.push(batch);
  return batches;
}

function argumentsFor(binary: string, dir: string, withCoverage: boolean) {
  const junit = join(dir, "junit.xml");
  const args = [
    binary,
    "test",
    "--reporter=junit",
    "--reporter-outfile=" + junit,
  ];
  if (withCoverage)
    args.push(
      "--coverage",
      "--coverage-reporter=lcov",
      "--coverage-dir=" + dir,
    );
  return args;
}

export async function runTests(
  root: string,
  selected: string[],
  withCoverage: boolean,
  signal: AbortSignal,
  {
    deadline = Infinity,
    costs = new Map(),
    admittedRuntime,
  }: {
    deadline?: number;
    costs?: ReadonlyMap<string, number>;
    admittedRuntime?: string;
  } = {},
): Promise<RunResult> {
  signal.throwIfAborted();
  const metrics: RunnerMetrics[] = [];
  const combined: RunResult = {
    status: "PASS",
    outcomes: new Map(),
    failures: [],
    metrics,
  };
  function finish(result: RunResult): RunResult {
    if (combined.failures.some((failure) => !failure.file)) {
      const files = new Set(combined.observed?.files);
      for (const [file, outcome] of combined.outcomes)
        if (outcome !== "skipped") files.add(file);
      result.observed = {
        files: [...files],
        identities: combined.identities,
      };
      result.outcomes.clear();
      result.identities = undefined;
    }
    return { ...result, failures: combined.failures, metrics };
  }
  const reports: string[] = [];
  try {
    const mode = process.env.GUARDIAN_TEST_BATCHES;
    const single =
      mode === "single" ||
      (mode !== "serial" && existsSync(join(root, "bunfig.toml")));
    const tool = await bunRuntime(signal, deadline);
    const mismatch = (): RunResult => ({
      status: "ERROR",
      runtimeChanged: true,
      reason: "Bun runtime changed before test execution",
      metrics,
      failures: combined.failures,
      outcomes: new Map(),
    });
    if (admittedRuntime !== undefined && tool?.key !== admittedRuntime)
      return mismatch();
    if (!tool) throw Error(missingRuntime);
    const fixed = argumentsFor(
      tool.binary,
      join(tmpdir(), "guardian-XXXXXX"),
      withCoverage,
    );
    const available =
      capacity() - fixed.reduce((n, arg) => n + argumentCost(arg), 0);
    const batches = planBatches(
      selected,
      (file) => argumentCost(testPath(file)),
      available,
      costs,
      single,
    );
    const end = Math.min(deadline - 1000, now() + 55_000);
    for (const [index, batch] of batches.entries()) {
      signal.throwIfAborted();
      if (index && (await bunRuntime(signal, end))?.key !== tool.key)
        return mismatch();
      const result = await runBatch(
        tool.binary,
        root,
        batch,
        withCoverage,
        signal,
        end,
      );
      signal.throwIfAborted();
      metrics.push(...(result.metrics ?? []));
      for (const failure of result.failures) combined.failures.push(failure);
      if (result.status === "ERROR") return finish(result);
      if (result.status === "FAIL") combined.status = "FAIL";
      for (const [file, outcome] of result.outcomes)
        combined.outcomes.set(file, outcome);
      if (result.observed) {
        combined.observed ??= { files: [] };
        for (const file of result.observed.files)
          combined.observed.files.push(file);
      }
      const identities = result.observed?.identities ?? result.identities;
      if (identities) {
        combined.identities ??= [];
        for (const item of identities) combined.identities.push(item);
      }
      if (result.report) reports.push(result.report);
    }
    if (withCoverage && combined.status === "PASS")
      combined.report = reports.join("\n");
    return finish(combined);
  } catch (error) {
    signal.throwIfAborted();
    return {
      status: "ERROR",
      reason: String(error).slice(0, 8192),
      outcomes: new Map(),
      failures: combined.failures,
      metrics,
    };
  }
}

async function runBatch(
  binary: string,
  root: string,
  selected: string[],
  withCoverage: boolean,
  signal: AbortSignal,
  end: number,
): Promise<RunResult> {
  signal.throwIfAborted();
  const dir = mkdtempSync(join(tmpdir(), "guardian-"));
  try {
    const junit = join(dir, "junit.xml");
    const args = argumentsFor(binary, dir, withCoverage);
    for (const file of selected) args.push(testPath(file));
    const timeout = remaining(end, 55000, now(), 0);
    const start = performance.now();
    const proc = Bun.spawn(args, {
      cwd: root,
      env: { ...childEnvironment(), NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const spawned = performance.now();
    const { exitCode, stdout, stderr, termination } = await guardProcess(
      proc,
      timeout,
      signal,
    );
    signal.throwIfAborted();
    const executed = performance.now();
    const metrics: RunnerMetrics = {
      termination,
      argvBytes: args.reduce((n, a) => n + Buffer.byteLength(a) + 1, 0),
      peakRss: proc.resourceUsage()?.maxRSS ?? 0,
      spawnMs: spawned - start,
      executionMs: executed - spawned,
      parseMs: 0,
      fileMs: Object.create(null) as Record<string, number>,
    };
    const result = classifyRun({
      metrics,
      selected,
      exitCode,
      signal: proc.signalCode,
      termination,
      xml: await readReport(junit),
      output: stdout + "\n" + stderr,
      normalize: (path) => canonical(root, path),
    });
    if (withCoverage && result.status === "PASS") {
      result.report = await readReport(join(dir, "lcov.info"));
      if (!coverage({ report: result.report }).complete) {
        result.status = "ERROR";
        result.reason = "Incomplete coverage";
        result.outcomes.clear();
        result.identities = undefined;
        result.report = undefined;
      }
    }
    metrics.parseMs = performance.now() - executed;
    result.metrics = [metrics];
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
