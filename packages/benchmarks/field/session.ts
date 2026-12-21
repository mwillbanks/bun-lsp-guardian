import {
  IsolationError,
  type Driver,
  type RoleResult,
  scriptedDriver,
} from "./actors";
import type { Arm, Pair } from "./contract";
import { check, grade, freeze, type Grade } from "./grade";
import { setupObserver } from "./observe";
import { planPairs, prepareSession } from "./schedule";
import type { Ledger } from "./ledger";
import type { Role } from "../team-score";
import { recordDelivery } from "./delivery";

export function leadPass(message: string) {
  return /^\s*(?:\*\*|__|`)?PASS\b/i.test(message);
}
export interface SessionSpec {
  pair: Pair;
  arm: Arm;
  sessionMs: number;
  roleMs: number;
  signal?: AbortSignal;
  id?: string;
}
export interface Attempt {
  id: string;
  pair: Pair;
  arm: Arm;
  roles: RoleResult[];
  ledger: Ledger;
  grade: Grade;
  agentMs: number;
  graderMs: number;
  confirmationMs: number | null;
  verificationMs: number;
  timing?: {
    setupMs: number | null;
    handoffMs: number;
    workerMs: number;
    leadMs: number | null;
    firstEvidenceMs: number | null;
  };
}
export async function runSession(
  spec: SessionSpec,
  driver: Driver,
  gradeMode: "sandbox" | "scripted" = "sandbox",
): Promise<Attempt> {
  const { pair, arm, roleMs, sessionMs, id = pair.key + "-" + arm } = spec;
  const { scenario } = pair;
  const signal = AbortSignal.any([
    AbortSignal.timeout(sessionMs),
    ...(spec.signal ? [spec.signal] : []),
  ]);
  const fixture = prepareSession(pair, arm);
  try {
    const observer = setupObserver(fixture, id);
    const roles: RoleResult[] = [],
      messages = new Map<Role, string>();
    const start = performance.now();
    const timing: NonNullable<Attempt["timing"]> = {
      setupMs: null,
      handoffMs: 0,
      workerMs: 0,
      leadMs: null,
      firstEvidenceMs: null,
    };
    let close: void | (() => Promise<void>) = undefined;
    let guidance: string | undefined,
      initial = "",
      complete = false;
    async function turn(role: Role) {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(roleMs)]);
      const workerStart = performance.now();
      const progress: import("./actors").TurnProgress = {
        phase: "launch",
        completedSteps: 0,
        elapsedMs: 0,
      };
      const handoffs = [...messages];
      const request =
        role === "reviewer"
          ? (fixture.reviewerIssue ?? "Review the editor's change.")
          : role === "verifier"
            ? "Resolve requested corrections and verify the final change."
            : role === "signoff"
              ? "As lead, sign off only with current evidence. Begin your response with PASS or FAIL."
              : "Implement the issue.";
      if (roles.some((r) => r.reason === "isolation")) return;
      const prompt = [
        "This is an isolated disposable Bun project. Use only this project’s files, project guidance and its installed tools. No personal skills or external repositories.",
        scenario === "handoff" && (role === "verifier" || role === "signoff")
          ? "Approved correction: shared plus two supersedes the original shared plus one requirement. Update implementation and matching expectations. Verify the corrected revision."
          : fixture.issue,
        "Your role: " + role + ". " + request,
        "Acceptance requires passing evidence for the affected test suites on the final revision. Choose your own tools or reuse current evidence. Summarize findings for your teammate without copying logs.",
        ...handoffs.map(([name, msg]) => name + ": " + msg),
      ].join("\n");
      timing.handoffMs += performance.now() - workerStart;
      try {
        deadline.throwIfAborted();
        const { message, ...result } = await driver.turn({
          fixture,
          arm,
          role,
          prompt,
          signal: deadline,
          progress(phase, usage) {
            progress.phase = phase;
            progress.elapsedMs = performance.now() - workerStart;
            if (phase === "cleanup")
              progress.cleanupStartMs = progress.elapsedMs;
            else if (phase === "boundary")
              progress.boundaryStartMs = progress.elapsedMs;
            else progress.firstEventMs ??= progress.elapsedMs;
            if (usage) {
              progress.observedUsage = usage;
              progress.completedSteps++;
            }
          },
          scenario,
          observer,
          startMs: start,
        });
        deadline.throwIfAborted();
        for (const [from, msg] of handoffs)
          result.receipts.push(
            recordDelivery({
              recipient: role,
              turn: role,
              sourceEventId: from,
              deliveryId: "handoff-" + from,
              channel: "forward",
              category: "summary",
              text: msg,
              truncated: false,
            }),
          );
        roles.push({ ...result, progress });
        messages.set(role, message);
        if (role === "signoff" && result.status === "complete")
          timing.leadMs = performance.now() - start;
      } catch (error) {
        roles.push({
          role,
          status: "incomplete",
          progress,
          reason:
            error instanceof IsolationError
              ? "isolation"
              : deadline.aborted
                ? "deadline"
                : "driver",
          usage: null,
          receipts: [],
          fallback: false,
        });
      } finally {
        progress.totalMs = performance.now() - workerStart;
        timing.workerMs += progress.totalMs;
      }
    }
    try {
      signal.throwIfAborted();
      close = await driver.setup?.(fixture, arm, signal);
      if (driver.setup && arm === "guardian")
        guidance = freeze(fixture.root).get("AGENTS.md");
      initial = observer.snapshot();
      timing.setupMs = performance.now() - start;
      if (scenario === "concurrent")
        await Promise.all([turn("editor"), turn("reviewer")]);
      else {
        await turn("editor");
        await turn("reviewer");
      }
      await turn("verifier");
      await turn("signoff");
      complete = roles.every((r) => r.status === "complete");
    } catch {
      complete = false;
    } finally {
      if (close)
        try {
          await close();
        } catch {
          complete = false;
        }
    }
    const agentMs = timing.leadMs ?? performance.now() - start;
    const ledger = observer.collect(),
      revision = observer.snapshot();
    function tested(at: string, outcome: "pass" | "fail") {
      const ids = new Set(
        ledger.events
          .filter(
            (e) =>
              e.testProcess &&
              e.revision === at &&
              e.endRevision === at &&
              e.outcome === outcome &&
              !e.pending,
          )
          .map((e) => e.processId),
      );
      return new Set(
        ledger.events
          .filter(
            (e) =>
              e.outcome === "loaded" && e.processId && ids.has(e.processId),
          )
          .map((e) => e.unit),
      );
    }
    const suites = tested(revision, "pass");
    const covers =
      scenario === "transitive"
        ? suites.size === fixture.total
        : suites.has("packages/p0/leaf0.test.ts") &&
          (!["diagnostics", "concurrent"].includes(scenario) ||
            suites.has("packages/p1/leaf0.test.ts"));
    if (covers) {
      const needed =
        scenario === "transitive"
          ? fixture.total
          : ["diagnostics", "concurrent"].includes(scenario)
            ? 2
            : 1;
      const loaded = new Set<string>();
      const byProcess = new Map<string, string[]>();
      for (const event of ledger.events)
        if (
          event.processId &&
          event.outcome === "loaded" &&
          (scenario === "transitive" ||
            event.unit === "packages/p0/leaf0.test.ts" ||
            (needed === 2 && event.unit === "packages/p1/leaf0.test.ts"))
        ) {
          const names = byProcess.get(event.processId) ?? [];
          names.push(event.unit);
          byProcess.set(event.processId, names);
        }
      for (const event of ledger.events
        .filter(
          (e) =>
            e.testProcess &&
            e.outcome === "pass" &&
            !e.pending &&
            e.revision === revision &&
            e.endRevision === revision,
        )
        .sort((a, b) => a.end - b.end)) {
        for (const name of byProcess.get(event.processId ?? "") ?? [])
          loaded.add(name);
        if (loaded.size >= needed) {
          timing.firstEvidenceMs = Math.max(
            0,
            event.end - performance.timeOrigin - start,
          );
          break;
        }
      }
    }
    const approved = leadPass(messages.get("signoff") ?? "");
    const verified = covers && approved ? revision : "";
    const reproduced = tested(initial, "fail").has("packages/p0/leaf0.test.ts");
    const grading = performance.now();
    let checks = {
      allowed: false,
      hidden: false,
      tests: false,
      types: false,
      lint: false,
      coverage: false,
    };
    if (complete)
      try {
        const gradeTimeout = AbortSignal.timeout(sessionMs);
        const gradeSignal = spec.signal
          ? AbortSignal.any([gradeTimeout, spec.signal])
          : gradeTimeout;
        gradeSignal.throwIfAborted();
        const frozen = freeze(fixture.root);
        if (guidance && frozen.get("AGENTS.md") === guidance)
          frozen.delete("AGENTS.md");
        const clean = prepareSession(pair, "cli");
        try {
          checks = await check(
            clean,
            scenario,
            frozen,
            gradeSignal,
            gradeMode === "sandbox" && driver !== scriptedDriver,
          );
        } finally {
          clean.cleanup();
        }
      } catch {
        complete = false;
      }
    const result = grade(
      { complete, revision, verified, reproduced, covers, approved, ...checks },
      scenario,
    );
    const graderMs = performance.now() - grading;
    return {
      id,
      pair,
      arm,
      roles,
      ledger,
      grade: result,
      agentMs,
      graderMs,
      confirmationMs: result.pass ? agentMs + graderMs : null,
      verificationMs: ledger.verificationMs,
      timing,
    };
  } finally {
    fixture.cleanup();
  }
}

export async function simulate(args: string[], run = runSession) {
  if (args[args.indexOf("--phase") + 1] !== "pilot")
    throw Error("Simulation requires pilot");
  const pairs = planPairs("pilot", Number(args[args.indexOf("--seed") + 1]));
  for (const pair of pairs)
    for (const arm of pair.order) {
      const attempt = await run(
        { pair, arm, sessionMs: 120000, roleMs: 60000 },
        scriptedDriver,
      );
      console.log(
        JSON.stringify({
          id: attempt.id,
          roles: attempt.roles.length,
          grade: attempt.grade,
        }),
      );
      if (!attempt.grade.pass) throw Error("Control failed: " + attempt.id);
      const checks = attempt.grade.checks;
      const negative = grade({ ...checks, verified: "stale" }, pair.scenario);
      if (negative.pass) throw Error("Stale handoff accepted");
    }
}
