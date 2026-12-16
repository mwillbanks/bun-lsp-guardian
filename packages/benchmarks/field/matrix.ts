import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { scriptedDriver } from "./actors";
import { withBroker, withFinalization } from "./broker";
import { summarizeTeam } from "./cohorts";
import { grade } from "./grade";
import { createOpenCodeDriver } from "./opencode";
import { manifestFor, preflight, type PilotConfig } from "./pilot";
import { planPairs } from "./schedule";
import { runSession } from "./session";
import { summarizeAttempt } from "./validate";

const labels = ["A", "B", "C", "D"] as const;
type Label = (typeof labels)[number];
type Config = PilotConfig & { matrix: 3; candidate: string };

export function matrixPilot({ matrix, candidate, ...config }: Config) {
  if (
    matrix !== 3 ||
    config.roleMs > 115000 ||
    config.sessionMs > 480000 ||
    !!process.env.GUARDIAN_MATRIX_PREFIX ||
    config.maxRoles !== 112 ||
    config.seed !== 42 ||
    config.client !== "opencode" ||
    config.diagnostic ||
    config.scenarios !== undefined ||
    process.env.GUARDIAN_REUSE_PILOT ||
    !isAbsolute(candidate) ||
    candidate === config.guardian
  )
    throw Error("Invalid matrix pilot");
  const pilot = { ...config, maxRoles: 56 };
  preflight(pilot);
  return pilot;
}

export function rotation(seed: number, index: number) {
  const offset = (seed + index) % labels.length;
  return [...labels.slice(offset), ...labels.slice(0, offset)];
}

export const treatments = {
  A: { mode: "observe", lifecycle: "native" },
  B: { mode: "push", lifecycle: "baseline" },
  C: { mode: "project", lifecycle: "projection" },
  D: { mode: "managed", lifecycle: "finalize" },
} as const;
export function matrixPlan(args: string[]) {
  if (args.join(" ") !== "plan --phase pilot --seed 42")
    throw Error("Expected plan --phase pilot --seed 42");
  const pairs = planPairs("pilot", 42)
    .sort(
      (a, b) => Number(b.scenario === "leaf") - Number(a.scenario === "leaf"),
    )
    .map((p, i) => ({ ...p, labels: rotation(42, i) }));
  return {
    version: 3,
    treatments,
    pairs,
    sessions: pairs.length * 4,
    roleAssignments: pairs.length * 16,
  };
}
function driverFor(
  label: Label,
  config: Pick<Config, "guardian" | "candidate">,
  offline = false,
) {
  const guardian = label === "B" ? config.guardian : config.candidate;
  const driver = offline
    ? scriptedDriver
    : createOpenCodeDriver({
        guardian,
        plugin: join(import.meta.dir, "../../opencode-guardian"),
        mode: treatments[label].mode,
      });
  if (label === "A") return driver;
  if (label === "D") return withFinalization(driver, guardian);
  return withBroker(driver, guardian, config.guardian);
}

function save(file: string, value: unknown) {
  writeFileSync(file, JSON.stringify(value), { flag: "wx", mode: 0o600 });
}

type Row = ReturnType<typeof summarizeAttempt> & {
  label: Label;
  metrics: ReturnType<typeof summarizeTeam>;
};
export function attributable(row: Row) {
  return (
    row.consistent &&
    row.reconciled &&
    !row.counts.unknown &&
    !row.counts.aborted &&
    !row.metrics.dispatchUnknown &&
    row.roles
      .map((r) => r.role)
      .sort()
      .join() === "editor,reviewer,signoff,verifier" &&
    row.roles.every(
      (r) =>
        r.status === "complete" &&
        r.reason !== "isolation" &&
        !!r.usage &&
        !r.categories.mixed &&
        !r.recipientMismatch &&
        Object.values(r.channels).every((c) => !c.unknown && c.tokens !== null),
    )
  );
}

// A timed-out role has no attributable totals. Keep its row and never replay it.
export function timedOut(row: Row) {
  return (
    row.grade === "incomplete" &&
    row.consistent &&
    row.reconciled &&
    !row.counts.unknown &&
    !row.counts.aborted &&
    row.metrics.dispatchUnknown &&
    row.roles
      .map((r) => r.role)
      .sort()
      .join() === "editor,reviewer,signoff,verifier" &&
    row.roles.some((r) => r.reason === "deadline") &&
    row.roles.every((r) =>
      r.reason === "deadline"
        ? r.status === "incomplete" && !r.usage
        : r.status === "complete" && !!r.usage && !r.unknown,
    )
  );
}
export async function runMatrix(config: Config) {
  const base = manifestFor(matrixPilot(config));
  const pairs = base.pairs.map((pair, index) => ({
    ...pair,
    labels: rotation(config.seed, index),
  }));
  const manifest = {
    ...base,
    version: 3,
    matrix: 3,
    treatments,
    adapterDigest: Bun.SHA256.hash(
      readFileSync(
        join(import.meta.dir, "../../opencode-guardian/src/catalog.ts"),
      ),
      "hex",
    ),
    maxRoles: 112,
    pairs,
    reasoning: "low",
    lockDigest: Bun.SHA256.hash(
      readFileSync(join(import.meta.dir, "../../../bun.lock")),
      "hex",
    ),
    candidateDigest: createHash("sha256")
      .update(readFileSync(config.candidate))
      .digest("hex"),
  };
  const dir = join(
    import.meta.dir,
    "../../../bin/benchmarks/field",
    config.runId,
  );
  const file = join(dir, "matrix.json");
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    save(file, manifest);
  }
  const stat = lstatSync(dir);
  if (
    !stat.isDirectory() ||
    stat.mode & 0o077 ||
    ![
      JSON.stringify(manifest),
      ...(process.env.GUARDIAN_REVIEWED_RUNNER
        ? [
            JSON.stringify({
              ...manifest,
              instrumentation: {
                ...base.instrumentation,
                matrix: process.env.GUARDIAN_REVIEWED_RUNNER,
              },
            }),
          ]
        : []),
    ].includes(readFileSync(file, "utf8"))
  )
    throw Error("Private matrix manifest mismatch");
  if (process.env.GUARDIAN_REVIEWED_RUNNER) {
    const receipt = join(
      dir,
      "runner-" + base.instrumentation.matrix + ".resume",
    );
    if (!existsSync(receipt))
      save(receipt, {
        previous: process.env.GUARDIAN_REVIEWED_RUNNER,
        current: base.instrumentation.matrix,
        reviewedTimeout: process.env.GUARDIAN_REVIEWED_TIMEOUT,
      });
  }
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGTERM", cancel);
  process.on("SIGINT", cancel);
  let completed = 0;
  try {
    for (const pair of pairs) {
      for (const label of pair.labels) {
        const id = pair.key + "-" + label;
        const path = join(dir, id + ".json");
        const arm = label === "A" ? "cli" : "guardian";
        if (!existsSync(path)) {
          if (existsSync(path + ".started"))
            throw Error("Interrupted session: " + id);
          if (!completed && manifest.candidateDigest === base.guardianDigest)
            throw Error("Expected distinct baseline and candidate");
          controller.signal.throwIfAborted();
          save(path + ".started", id);
          const result = await runSession(
            {
              pair,
              id,
              arm,
              roleMs: config.roleMs,
              sessionMs: config.sessionMs,
              signal: controller.signal,
            },
            driverFor(label, config),
          );
          save(path, {
            label,
            ...summarizeAttempt(result),
            metrics: summarizeTeam(result),
          });
        }
        const row: Row = JSON.parse(readFileSync(path, "utf8"));
        completed++;
        if (
          pair.scenario !== "leaf" &&
          row.id === id &&
          row.label === label &&
          row.arm === arm &&
          JSON.stringify(row.pair) === JSON.stringify(pair) &&
          process.env.GUARDIAN_REVIEWED_TIMEOUT?.split(",").includes(id) &&
          timedOut(row)
        )
          continue;
        if (
          (row.grade !== "pass" &&
            (pair.scenario === "leaf" ||
              row.metrics.checkpoints.some(
                (c) =>
                  c.lifecycle?.reason === "finalize" &&
                  c.lifecycle.success &&
                  (!row.checks.current ||
                    !row.checks.tests ||
                    !row.checks.types ||
                    !row.checks.lint),
              ))) ||
          row.id !== id ||
          row.label !== label ||
          row.arm !== arm ||
          JSON.stringify(row.pair) !== JSON.stringify(pair) ||
          !attributable(row) ||
          (label === "D" &&
            !row.metrics.checkpoints.some(
              (c) => c.lifecycle?.reason === "finalize",
            ))
        )
          return { completed, blocked: id };
      }
      if (
        pair.scenario === "leaf" &&
        process.env.GUARDIAN_CONTINUE_PILOT !== config.runId
      )
        return { completed, canary: true };
    }
    return { completed };
  } finally {
    process.off("SIGTERM", cancel);
    process.off("SIGINT", cancel);
  }
}

export async function simulateMatrix(args: string[]) {
  const seed = Number(args[args.indexOf("--seed") + 1]);
  if (
    args[args.indexOf("--phase") + 1] !== "pilot" ||
    !Number.isSafeInteger(seed)
  )
    throw Error("Expected pilot phase and seed");
  const pairs = planPairs("pilot", seed).sort(
    (a, b) => Number(b.scenario === "leaf") - Number(a.scenario === "leaf"),
  );
  for (const [index, pair] of pairs.entries()) {
    for (const label of rotation(seed, index)) {
      const id = pair.key + "-" + label;
      const result = await runSession(
        {
          pair,
          id,
          arm: label === "A" ? "cli" : "guardian",
          sessionMs: 120000,
          roleMs: 60000,
        },
        driverFor(
          label,
          {
            guardian: join(
              import.meta.dir,
              "../../../bin/workstream-base/mcp-lsp-bridge",
            ),
            candidate: join(import.meta.dir, "../../../bin/mcp-lsp-bridge"),
          },
          true,
        ),
      );
      console.log(
        JSON.stringify({ id, roles: result.roles.length, grade: result.grade }),
      );
      if (
        (label === "D" &&
          !result.roles.some(
            (r) => r.lifecycle?.reason === "finalize" && r.lifecycle.success,
          )) ||
        !result.grade.pass ||
        result.roles.length !== 4 ||
        grade({ ...result.grade.checks, verified: "stale" }, pair.scenario).pass
      )
        throw Error("Control failed: " + id);
    }
  }
}
