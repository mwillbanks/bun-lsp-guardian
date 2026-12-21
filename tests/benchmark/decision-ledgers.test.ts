import { expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pair, Scenario } from "../../packages/benchmarks/field/contract";
import { summarizeTeam } from "../../packages/benchmarks/field/cohorts";
import { matrixReport } from "../../packages/benchmarks/field/decision";
import { recordDelivery } from "../../packages/benchmarks/field/delivery";
import { grade } from "../../packages/benchmarks/field/grade";
import {
  groupExecutions,
  type Execution,
} from "../../packages/benchmarks/field/ledger";
import {
  attributable,
  matrixPlan,
  runMatrix,
  simulateMatrix,
} from "../../packages/benchmarks/field/matrix";
import {
  manifestFor,
  pilotReport,
  preflight,
  runPilot,
  type PilotConfig,
} from "../../packages/benchmarks/field/pilot";
import * as schedule from "../../packages/benchmarks/field/schedule";
import * as session from "../../packages/benchmarks/field/session";
import * as studyIdentity from "../../packages/benchmarks/field/study-identity";
import { studyReport } from "../../packages/benchmarks/field/study-report";
import { study } from "../../packages/benchmarks/field/study";
import { recordStep } from "../../packages/benchmarks/field/timeline";
import { summarizeAttempt } from "../../packages/benchmarks/field/validate";

const scenarios: Scenario[] = [
  "assertion",
  "leaf",
  "transitive",
  "diagnostics",
  "concurrent",
  "coverage",
  "handoff",
];
function pairs(phase: "pilot" | "full", seed: number): Pair[] {
  return scenarios.flatMap((scenario, i) =>
    Array.from({ length: phase === "pilot" ? 1 : 10 }, (_, n): Pair => ({
      scenario,
      seed,
      repetition: n + 1,
      digest: "digest-" + scenario,
      key: [phase, scenario, seed, n + 1].join("-"),
      order: i % 2 ? ["guardian", "cli"] : ["cli", "guardian"],
    })),
  );
}

function attempt({
  pair,
  arm,
  id = pair.key + "-" + arm,
}: Pick<session.SessionSpec, "arm" | "pair" | "id">): session.Attempt {
  const event: Execution = {
    session: id,
    revision: "final",
    endRevision: "final",
    provider: "types",
    unit: "private-scope",
    inputs: "hash",
    flags: "",
    start: 1,
    end: 6,
    outcome: "pass",
    role: "verifier",
  };
  const ledger = groupExecutions([
    event,
    {
      ...event,
      provider: "status",
      requestId: "private-request",
      start: 6,
      end: 8,
    },
  ]);
  const roles = (["editor", "reviewer", "verifier", "signoff"] as const).map(
    (role, i): session.Attempt["roles"][number] => {
      const usage = {
        input: arm === "cli" ? 100 : 50,
        cachedInput: 10,
        cacheWriteInput: 5,
        output: 10,
        reasoning: 2,
      };
      const step = recordStep({
        arm,
        role,
        fixtureDigest: pair.digest,
        revision: i ? "final" : "initial",
        step: 1,
        startMs: i * 10,
        endMs: i * 10 + 9,
        usage,
      });
      step.deliveries = [
        "verification",
        "verification",
        "compound",
        "discovery",
        "skill",
      ].map((category, j) => ({
        category,
        tokens: j + 1,
        repeated: j === 1,
        durationMs: j + 2,
        toolCallId: role + j,
        deliveryId: role + j,
      }));
      return {
        role,
        status: "complete",
        usage,
        fallback: false,
        dispatchUnknown: false,
        timeline: [step],
        jsonlTokens: 20,
        lifecycle:
          arm === "guardian" && role === "signoff"
            ? { role, reason: "finalize", reused: false, success: true }
            : undefined,
        receipts: [
          recordDelivery({
            recipient: role,
            turn: role,
            sourceEventId: role,
            deliveryId: role + "0",
            channel: arm === "cli" ? "shell" : "mcp",
            text: "PASS",
            category: "verification",
            truncated: false,
          }),
        ],
      };
    },
  );
  return {
    id,
    pair,
    arm,
    roles,
    ledger,
    agentMs: arm === "cli" ? 200 : 100,
    graderMs: 20,
    confirmationMs: 2,
    verificationMs: ledger.verificationMs,
    grade: grade(
      {
        complete: true,
        revision: "final",
        verified: "final",
        allowed: true,
        hidden: true,
        tests: true,
        types: true,
        lint: true,
        coverage: true,
        reproduced: true,
      },
      pair.scenario,
    ),
  };
}

function interrupt(
  a: session.Attempt,
  reason: "deadline" | "missing-result" | "isolation",
) {
  const lead = a.roles[3]!;
  lead.progress = {
    completedSteps: 1,
    elapsedMs: 7,
    phase: "stream",
    observedUsage: lead.usage!,
  };
  lead.status = "incomplete";
  lead.reason = reason;
  lead.usage = null;
  lead.timeline = [];
  lead.lifecycle = undefined;
  a.grade = grade({ ...a.grade.checks, complete: false }, a.pair.scenario);
  return a;
}

const bin = join(import.meta.dir, "../../bin");
const field = join(bin, "benchmarks/field");
function write(path: string, data: unknown) {
  writeFileSync(path, JSON.stringify(data), { mode: 0o600 });
}

function evidence(full = false) {
  const runId = (full ? "full-" : "pilot-") + crypto.randomUUID();
  const dir = join(field, runId);
  return {
    runId,
    dir,
    path: (file: string) => join(dir, file),
    [Symbol.dispose]() {
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

const plan = ["plan", "--phase", "pilot", "--seed", "42"];
function config(runId: string): PilotConfig {
  return {
    runId,
    model: "gpt-6.3-astra",
    client: "opencode",
    diagnostic: false,
    maxRoles: 56,
    roleMs: 30000,
    sessionMs: 120000,
    seed: 42,
    quota: "10% used",
    guardian: import.meta.path,
  };
}
function matrixConfig(runId: string) {
  return {
    ...config(runId),
    maxRoles: 112,
    matrix: 3 as const,
    candidate: join(import.meta.dir, "../../package.json"),
  };
}

// Replace only the external process and session boundaries. Keep the file
// formats, instrumentation hashes, grades, ledgers and report calculations real.
function offline() {
  const fixture = mkdtempSync(join(tmpdir(), "guardian-adapter-"));
  const bundle = join(fixture, "index.js");
  write(join(fixture, "package.json"), { exports: { ".": "./index.js" } });
  writeFileSync(bundle, "export default 'original';");
  const matrixRoot = spyOn(studyIdentity, "matrixPluginRoot").mockReturnValue(
    fixture,
  );
  const keys = [
    "CODEX_HOME",
    "GUARDIAN_CONTINUE_PILOT",
    "GUARDIAN_REUSE_PILOT",
    "GUARDIAN_MATRIX_PREFIX",
    "GUARDIAN_REVIEWED_RUNNER",
    "GUARDIAN_REVIEWED_TIMEOUT",
  ];
  const original = keys.map((k) => [k, process.env[k]] as const);
  for (const key of keys) delete process.env[key];
  const commands = new Map([
    ["git rev-parse HEAD", "fixture-revision"],
    ["opencode --version", "opencode v2.5.1"],
    [
      "opencode --standalone auth list --format json",
      '[{"id":"openai","connections":[{"method":"oauth"}]}]',
    ],
    ["codex login status", "Logged in using ChatGPT"],
    ["codex --version", "codex-cli 1.2.3"],
  ]);
  const spawn = spyOn(Bun, "spawnSync").mockImplementation((args: unknown) => {
    if (!Array.isArray(args)) throw Error("Unexpected command form");
    const output = commands.get(args.join(" "));
    return {
      success: output !== undefined,
      stdout: Buffer.from(output ?? ""),
      stderr: Buffer.alloc(0),
    } as ReturnType<typeof Bun.spawnSync>;
  });
  const scheduleSpy = spyOn(schedule, "planPairs").mockImplementation(pairs);
  const run = spyOn(session, "runSession").mockImplementation(async (spec) =>
    attempt(spec),
  );
  return {
    bundle,
    fixture,
    commands,
    run,
    scheduleSpy,
    [Symbol.dispose]() {
      matrixRoot.mockRestore();
      rmSync(fixture, { recursive: true, force: true });
      run.mockRestore();
      scheduleSpy.mockRestore();
      spawn.mockRestore();
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    },
  };
}

test("team metrics reconcile steps, redact request identifiers and preserve unknown dispatch", () => {
  const a = attempt({ pair: pairs("pilot", 42)[0]!, arm: "guardian" });
  a.roles[0]!.receipts.push({
    ...a.roles[0]!.receipts[0]!,
    category: "summary",
    tokens: 8,
  });
  const metrics = summarizeTeam(a);
  expect(metrics).toMatchObject({
    dispatchUnknown: false,
    providerMs: 5,
    transportMs: 2,
    wallMs: 120,
    stepMs: 36,
    discoveryMs: 20,
    skillMs: 24,
    summaryTokens: 8,
    jsonlTokens: 80,
    dispatchedTokens: 24,
    repeatedTokens: 8,
  });
  expect(metrics.requests).toEqual([
    {
      role: "verifier",
      revision: "final",
      durationMs: 2,
      requestId: Bun.SHA256.hash("private-request", "hex"),
      scopeHash: Bun.SHA256.hash("private-scope", "hex"),
    },
  ]);
  const step = a.roles[0]!.timeline![0]!;
  step.deliveries[3]!.durationMs = null;
  expect(summarizeTeam(a)).toMatchObject({ discoveryMs: null, skillMs: 24 });
  for (const change of [
    { usage: null },
    { usage: { ...step.usage!, input: 99 } },
    { role: "signoff" },
    { step: 2 },
    { fixtureDigest: "other" },
    { arm: "cli" },
  ]) {
    const copy = structuredClone(a);
    Object.assign(copy.roles[0]!.timeline![0]!, change);
    expect(summarizeTeam(copy)).toMatchObject({
      dispatchUnknown: true,
      dispatchedTokens: null,
      repeatedTokens: null,
      skillMs: null,
    });
  }
});

test("pilot validates subscription evidence and rejects personal diagnostic settings", () => {
  using host = offline();
  using files = evidence();
  const pilot = config(files.runId);
  expect(() =>
    preflight({ ...pilot, maxRoles: 8, scenarios: ["leaf"] }),
  ).not.toThrow();
  for (const selected of [["not-a-scenario"], ["leaf", "leaf"]])
    expect(() =>
      preflight({
        ...pilot,
        maxRoles: selected.length * 8,
        scenarios: selected,
      }),
    ).toThrow("limits");
  host.commands.set("opencode --version", "opencode v2.5.2");
  expect(() => manifestFor(pilot)).toThrow("Recalibrate");
  host.commands.set("opencode --version", "opencode v2.5.1");
  host.commands.set("opencode --standalone auth list --format json", "[]");
  expect(() => manifestFor(pilot)).toThrow("Expected OpenAI subscription");
  host.commands.delete("opencode --version");
  expect(() => manifestFor(pilot)).toThrow("prerequisite unavailable");
  const codex = { ...pilot, client: undefined, maxRoles: 8 };
  expect(() => manifestFor(codex)).toThrow("diagnostic canary only");
  const diagnostic = { ...codex, diagnostic: true };
  expect(() => manifestFor(diagnostic)).toThrow("CODEX_HOME");
  process.env.CODEX_HOME = files.dir;
  mkdirSync(files.path("skills/.system"), { recursive: true, mode: 0o700 });
  expect(manifestFor(diagnostic)).toMatchObject({
    clientBuild: "codex-cli 1.2.3",
    revision: "fixture-revision",
    pairs: [{ scenario: "leaf" }],
  });
  host.commands.set("codex login status", "Not logged in");
  expect(() => manifestFor(diagnostic)).toThrow(
    "ChatGPT subscription required",
  );
  host.commands.set("codex login status", "Logged in using ChatGPT");
  host.commands.set("codex --version", "unknown");
  expect(() => manifestFor(diagnostic)).toThrow("Unknown Codex version");
  write(files.path("config.toml"), {});
  expect(() => manifestFor(diagnostic)).toThrow("CODEX_HOME");
});

test("pilot resumes after canary, reuses only compatible measured pairs and writes a private report", async () => {
  using host = offline();
  using source = evidence();
  using copy = evidence();
  using incompatible = evidence();
  const pilot = config(source.runId);
  const first = await runPilot(pilot);
  expect(first).toMatchObject({ attempts: 2, observed: 8, ready: false });
  expect(first.blockers).toContain("missing attempts");
  process.env.GUARDIAN_CONTINUE_PILOT = source.runId;
  expect(await runPilot(pilot)).toMatchObject({
    attempts: 14,
    observed: 56,
    contexts: 56,
    ready: true,
    eligible: false,
    blockers: [],
  });
  expect(host.run).toHaveBeenCalledTimes(14);
  expect(readFileSync(source.path("pilot.md"), "utf8")).toContain(
    "## pilot-leaf-42-1-guardian",
  );
  expect(readdirSync(source.dir).some((name) => name.endsWith(".tmp"))).toBe(
    false,
  );
  await expect(runPilot({ ...pilot, quota: "11% used" })).rejects.toThrow(
    "configuration or instrumentation",
  );
  process.env.GUARDIAN_REUSE_PILOT = source.runId;
  process.env.GUARDIAN_CONTINUE_PILOT = copy.runId;
  expect(await runPilot(config(copy.runId))).toMatchObject({
    ready: true,
    attempts: 14,
  });
  expect(host.run).toHaveBeenCalledTimes(14);
  await expect(
    runPilot({ ...config(incompatible.runId), seed: 7 }),
  ).rejects.toThrow("Incompatible pilot measurements");
  chmodSync(copy.dir, 0o755);
  expect(() => pilotReport(copy.runId)).toThrow("private pilot directory");
});

test("pilot stops on incomplete usage and excludes that pair when resuming a new run", async () => {
  using host = offline();
  using source = evidence();
  using retry = evidence();
  process.env.GUARDIAN_CONTINUE_PILOT = source.runId;
  host.run.mockImplementationOnce(async (spec) =>
    interrupt(attempt(spec), "deadline"),
  );
  const blocked = await runPilot(config(source.runId));
  expect(blocked).toMatchObject({
    attempts: 2,
    observed: 7,
    canContinue: false,
  });
  expect(blocked.blockers).toContain("incomplete context");
  process.env.GUARDIAN_REUSE_PILOT = source.runId;
  const retried = await runPilot(config(retry.runId));
  expect(retried).toMatchObject({ attempts: 2, observed: 8 });
  expect(host.run).toHaveBeenCalledTimes(4);
});

test("interrupted pilots never replay a started session or advance past isolation", async () => {
  using host = offline();
  using failed = evidence();
  using isolated = evidence();
  host.run.mockRejectedValueOnce(Error("interrupted"));
  const pilot = config(failed.runId);
  for (let i = 0; i < 2; i++) {
    const decision = await runPilot(pilot);
    expect(decision.blockers).toContain("interrupted or failed session");
    expect(decision.attempts).toBe(0);
  }
  expect(host.run).toHaveBeenCalledTimes(1);
  host.run.mockImplementationOnce(async (spec) =>
    interrupt(attempt(spec), "isolation"),
  );
  const diagnostic = {
    ...config(isolated.runId),
    client: undefined,
    diagnostic: true,
    maxRoles: 8,
  };
  process.env.CODEX_HOME = failed.dir;
  expect(await runPilot(diagnostic)).toMatchObject({
    attempts: 1,
    ready: false,
  });
  expect(readFileSync(isolated.path("pilot.md"), "utf8")).toContain(
    "Diagnostic only",
  );
  expect(host.run).toHaveBeenCalledTimes(2);
});

test("matrix canary resumes reviewed timeouts without imputing usage or replaying sessions", async () => {
  using host = offline();
  using files = evidence();
  const config = matrixConfig(files.runId);
  const schedule = matrixPlan(plan);
  expect(schedule).toMatchObject({ sessions: 28, roleAssignments: 112 });
  expect(schedule.pairs[0]!.scenario).toBe("leaf");
  expect(() => matrixPlan(["plan"])).toThrow("Expected plan");
  expect(await runMatrix(config)).toEqual({ completed: 4, canary: true });
  expect(() => matrixReport(files.runId)).toThrow(
    "Invalid or incomplete matrix",
  );
  process.env.GUARDIAN_CONTINUE_PILOT = files.runId;
  const timeout = "pilot-assertion-42-1-D";
  host.run.mockImplementation(async (spec) => {
    const result = attempt(spec);
    if (spec.id === timeout) return interrupt(result, "deadline");
    if (spec.id === "pilot-transitive-42-1-A")
      result.grade = grade(
        { ...result.grade.checks, hidden: false },
        "transitive",
      );
    return result;
  });
  expect(await runMatrix(config)).toEqual({ completed: 5, blocked: timeout });
  process.env.GUARDIAN_REVIEWED_TIMEOUT = timeout;
  process.env.GUARDIAN_REVIEWED_RUNNER = "reviewed-runner";
  expect(await runMatrix(config)).toEqual({ completed: 28 });
  expect(host.run).toHaveBeenCalledTimes(28);
  const receipt = readdirSync(files.dir).find((name) =>
    name.endsWith(".resume"),
  )!;
  expect(JSON.parse(readFileSync(files.path(receipt), "utf8"))).toMatchObject({
    previous: "reviewed-runner",
    reviewedTimeout: timeout,
  });
  const report = matrixReport(files.runId);
  expect(report.sessions).toHaveLength(27);
  expect(report.timeouts).toMatchObject([
    {
      id: timeout,
      unknownRoles: ["signoff"],
      totalUsage: null,
      knownUsage: { steps: 4, input: 200, upper: 18 },
    },
  ]);
  expect(report.totals.find((t) => t.label === "D")).toMatchObject({
    passed: 6,
    totalUsage: null,
    observedUsage: { input: 1400, steps: 28 },
  });
  expect(report.totals.find((t) => t.label === "A")).toMatchObject({
    passed: 6,
    totalUsage: { input: 2800, fresh: 2380 },
  });
  expect(report.sessions.find((s) => s.label === "D")).toMatchObject({
    lower: 12,
    upper: 24,
    discovery: 16,
    upperDiscovery: 40,
    revisions: [
      { revision: "initial", input: 50 },
      { revision: "final", input: 150 },
    ],
  });
  expect(report.excludedScenarios["D/A"].none).toMatchObject({
    attributable: { input: { applicable: 6, median: 0.5 } },
    matched: { input: { applicable: 5, aggregate: 0.5 } },
  });
  expect(
    report.excludedScenarios["D/A"]["diagnostics+transitive"].matched.scenarios,
  ).toHaveLength(4);
  expect(report.full).toMatchObject({
    sessions: 140,
    roles: 560,
    forecast: null,
  });
});

test("the matrix canary rejects changed or missing adapter bundles before continuation", async () => {
  using host = offline();
  using files = evidence();
  const pilot = matrixConfig(files.runId);
  expect(await runMatrix(pilot)).toEqual({ completed: 4, canary: true });
  expect(await runMatrix(pilot)).toEqual({ completed: 4, canary: true });
  const manifest = files.path("matrix.json");
  const original = readFileSync(manifest, "utf8");
  process.env.GUARDIAN_CONTINUE_PILOT = files.runId;
  process.env.GUARDIAN_REVIEWED_RUNNER = "reviewed-runner";
  writeFileSync(host.bundle, "export default 'changed';");
  await expect(runMatrix(pilot)).rejects.toThrow("use a new run ID");
  unlinkSync(host.bundle);
  await expect(runMatrix(pilot)).rejects.toThrow(
    "build the opencode-guardian package",
  );
  expect(host.run).toHaveBeenCalledTimes(4);
  expect(readFileSync(manifest, "utf8")).toBe(original);
});

test("the full study validates retained rows and staged bundles before launching another team", async () => {
  using host = offline();
  using _log = spyOn(console, "log").mockImplementation(() => {});
  const runId = "full-" + crypto.randomUUID();
  const root = host.fixture;
  const directory = join(root, runId);
  const bundle = join(root, "plugin/index.js");
  const quota = "10% used of Pro 10080min window";
  using _studyRoot = spyOn(studyIdentity, "fullStudyRoot").mockReturnValue(
    root,
  );
  const resume = () => study(runId, quota);
  host.scheduleSpy.mockImplementation((phase, seed) =>
    pairs(phase, seed).slice(0, 1),
  );
  mkdirSync(join(root, "plugin"));
  writeFileSync(bundle, "export default 'original';");
  writeFileSync(join(root, "mcp-lsp-bridge"), "fixture guardian");
  await resume();
  await resume();
  const manifest = join(directory, "manifest.json");
  const original = readFileSync(manifest, "utf8");
  unlinkSync(join(directory, "full-assertion-42-1-A.json"));
  unlinkSync(join(directory, "full-assertion-42-1-A.started"));
  const retained = join(directory, "full-assertion-42-1-D.json");
  const row = JSON.parse(readFileSync(retained, "utf8"));
  for (const change of [
    { id: "other" },
    { label: "A" },
    { arm: "cli" },
    { pair: { ...row.pair, seed: 0 } },
    { reconciled: false },
  ]) {
    write(retained, { ...row, ...change });
    await expect(resume()).rejects.toThrow();
    expect(host.run).toHaveBeenCalledTimes(2);
    expect(readdirSync(directory)).not.toContain(
      "full-assertion-42-1-A.started",
    );
  }
  write(retained, row);

  host.run.mockImplementationOnce(async (spec) =>
    interrupt(attempt(spec), "isolation"),
  );
  const rejected = () => study(runId + "-isolated", quota);
  await expect(rejected()).rejects.toThrow("Unattributed session");
  await expect(rejected()).rejects.toThrow("Unattributed session");
  expect(host.run).toHaveBeenCalledTimes(3);
  writeFileSync(bundle, "export default 'changed';");
  await expect(resume()).rejects.toThrow("use a new run ID");
  unlinkSync(bundle);
  await expect(resume()).rejects.toThrow(
    "restore the staged full-study plugin",
  );
  expect(host.run).toHaveBeenCalledTimes(3);
  expect(readFileSync(manifest, "utf8")).toBe(original);

  unlinkSync(manifest);
  writeFileSync(bundle, "export default 'replacement';");
  const remaining = readdirSync(directory).sort();
  await expect(resume()).rejects.toThrow("Missing manifest");
  expect(readdirSync(directory).sort()).toEqual(remaining);
  expect(JSON.parse(readFileSync(retained, "utf8"))).toEqual(row);
  expect(host.run).toHaveBeenCalledTimes(3);
});

test("matrix rejects tampered, stale or unreconciled measurements", async () => {
  using host = offline();
  using files = evidence();
  process.env.GUARDIAN_CONTINUE_PILOT = files.runId;
  const config = matrixConfig(files.runId);
  expect(await runMatrix(config)).toEqual({ completed: 28 });
  expect(host.run).toHaveBeenCalledTimes(28);
  expect(
    matrixReport(files.runId).full.forecast?.sequentialMinutes,
  ).toBeCloseTo((70 * 340) / 60000);
  const file = files.path("pilot-leaf-42-1-D.json");
  const row: Parameters<typeof attributable>[0] = JSON.parse(
    readFileSync(file, "utf8"),
  );
  function rejects(message: string, change: (r: typeof row) => void) {
    const copy = structuredClone(row);
    change(copy);
    write(file, copy);
    expect(() => matrixReport(files.runId)).toThrow(message);
  }
  const failed = files.path("pilot-assertion-42-1-D.json");
  const pass = readFileSync(failed, "utf8");
  const contradiction: typeof row = JSON.parse(pass);
  contradiction.grade = "fail";
  contradiction.checks.lint = false;
  write(failed, contradiction);
  expect(await runMatrix(config)).toEqual({
    completed: 5,
    blocked: contradiction.id,
  });
  expect(host.run).toHaveBeenCalledTimes(28);
  writeFileSync(failed, pass);
  rejects("Unexpected observation", (r) => {
    r.arm = "cli";
  });
  rejects("Unattributed session", (r) => {
    r.metrics.wallMs++;
  });
  rejects("Unattributed session", (r) => {
    r.checks.current = false;
  });
  rejects("Unattributed session", (r) => {
    r.metrics.checkpoints = [];
  });
  rejects("Unattributed role", (r) => {
    r.roles[0]!.usage!.input++;
  });
  rejects("Unattributed role", (r) => {
    r.metrics.steps[0]!.fixtureDigest = "stale";
  });
  rejects("Missing usage", (r) => {
    r.metrics.steps[0]!.usage = null;
  });
  rejects("Invalid usage", (r) => {
    r.metrics.steps[0]!.usage!.cachedInput = 999;
  });
  rejects("Invalid delivery", (r) => {
    r.metrics.steps[0]!.deliveries[0]!.tokens = -1;
  });
  rejects("Unreconciled steps", (r) => {
    r.metrics.dispatchedTokens = 0;
  });
  write(file, row);
  chmodSync(file, 0o644);
  expect(() => matrixReport(files.runId)).toThrow("private evidence");
  chmodSync(files.dir, 0o755);
  expect(() => matrixReport(files.runId)).toThrow("private directory");
  await expect(runMatrix(config)).rejects.toThrow("private matrix directory");
});

test("matrix never restarts interrupted work and rejects identical baseline binaries", async () => {
  using host = offline();
  using files = evidence();
  using duplicate = evidence();
  const config = matrixConfig(files.runId);
  host.run.mockRejectedValueOnce(Error("lost session"));
  await expect(runMatrix(config)).rejects.toThrow("lost session");
  await expect(runMatrix(config)).rejects.toThrow("Interrupted session");
  const mirror = duplicate.path("baseline");
  mkdirSync(duplicate.dir, { recursive: true, mode: 0o700 });
  writeFileSync(mirror, readFileSync(config.guardian));
  using equal = evidence();
  await expect(
    runMatrix({ ...matrixConfig(equal.runId), candidate: mirror }),
  ).rejects.toThrow("distinct baseline");
  expect(host.run).toHaveBeenCalledTimes(1);
});

test("scripted matrix checks every arm and stops when managed finalization is absent", async () => {
  using host = offline();
  using log = spyOn(console, "log").mockImplementation(() => {});
  await expect(
    simulateMatrix(["--phase", "full", "--seed", "42"]),
  ).rejects.toThrow("Expected pilot");
  await simulateMatrix(plan);
  const rows = log.mock.calls.map(([line]) => {
    const { id, roles, grade } = JSON.parse(line);
    return { id, roles, grade: { pass: grade.pass, status: grade.status } };
  });
  expect(rows).toEqual(
    matrixPlan(plan).pairs.flatMap((pair) =>
      pair.labels.map((label) => ({
        id: pair.key + "-" + label,
        roles: 4,
        grade: { pass: true, status: "pass" },
      })),
    ),
  );
  host.run.mockImplementation(async (spec) => {
    const result = attempt(spec);
    result.roles[3]!.lifecycle = undefined;
    return result;
  });
  await expect(simulateMatrix(plan)).rejects.toThrow(
    "Control failed: pilot-leaf-42-1-D",
  );
});

test("full studies count incomplete teams without admitting them into matched cohorts", () => {
  using files = evidence(true);
  mkdirSync(files.dir, { recursive: true, mode: 0o700 });
  const schedule = pairs("full", 42);
  write(files.path("manifest.json"), {
    version: 4,
    runId: files.runId,
    phase: "full",
    pairs: schedule,
  });
  expect(studyReport(files.runId, field)).toMatchObject({
    attempts: 0,
    matched: 0,
    complete: false,
  });
  for (const [index, pair] of schedule.entries()) {
    for (const label of ["A", "D"] as const) {
      const id = pair.key + "-" + label;
      const result = attempt({
        id,
        pair,
        arm: label === "A" ? "cli" : "guardian",
      });
      if (index === 8 && label === "D") interrupt(result, "missing-result");
      if (index === 9 && label === "A") interrupt(result, "deadline");
      write(files.path(id + ".json"), {
        label,
        ...summarizeAttempt(result),
        metrics: summarizeTeam(result),
      });
    }
  }
  const report = studyReport(files.runId, field);
  expect(report).toMatchObject({
    complete: true,
    attempts: 140,
    matched: 68,
    arms: [
      { label: "A", attempts: 70, passed: 69, seconds: 14 },
      { label: "D", attempts: 70, passed: 69, seconds: 7 },
    ],
    cost: { pilotUsd: null, missing: ["usage"] },
    cohorts: {
      all: {
        n: 68,
        input: { native: 27200, managed: 13600, ratio: 0.5, managedWins: 68 },
        verification: { native: 816, managed: 816, ratio: 1 },
        combinedUpper: { native: 2720, managed: 2720 },
      },
      withoutDiagnostics: { n: 58 },
      withoutTransitive: { n: 58 },
      withoutBoth: { n: 48 },
      assertion: { n: 8 },
      leaf: { n: 10 },
    },
  });
  expect(report.failures.map((f) => f.reasons[3])).toEqual([
    "missing-result",
    "deadline",
  ]);
  const file = files.path("full-assertion-42-1-D.json");
  const original = JSON.parse(readFileSync(file, "utf8"));
  for (const change of [
    { metrics: { ...original.metrics, checkpoints: [] } },
    { metrics: { ...original.metrics, dispatchedTokens: 0 } },
    { checks: { ...original.checks, current: false } },
    { pair: schedule[1] },
    { label: "A" },
    { reconciled: false },
  ]) {
    write(file, { ...original, ...change });
    expect(() => studyReport(files.runId, field)).toThrow();
  }
});
