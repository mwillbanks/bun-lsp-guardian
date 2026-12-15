import { savings, sum } from "./compare";
export function isConstrainedRepair(
  proposal: unknown,
  expected: string,
): proposal is string {
  if (typeof proposal !== "string" || proposal.length > 128000) return false;
  const normalize = (value: string) =>
    value
      .replace(/["']123["']/g, '"123"')
      .replace(/["']no["']/g, '"no"')
      .replace(/["']false branch["']/g, '"false branch"')
      .replace(/\s+/g, "");
  return normalize(proposal) === normalize(expected);
}
export const tasks = [
  "assertion",
  "transitive",
  "types",
  "coverage",
  "repair",
] as const;
export interface AgentScore {
  mode: "guardian" | "cli";
  task: string;
  trial: string;
  cohort: string;
  kind: "agent" | "replay" | "constrained-model-patch";
  elapsedMs: number;
  actorElapsedMs?: number;
  setupMs?: number;
  shutdownMs?: number;
  firstDiagnosisMs?: number | null;
  passed: boolean;
  events: { ms: number; bytes: number; calls: number }[];
  actorEvents?: Record<string, unknown>[];
}
export function pairSchedule(pairs = 10, seed = 42) {
  if (!Number.isSafeInteger(pairs) || pairs < 1)
    throw Error("Invalid pair count");
  const result: {
    mode: "guardian" | "cli";
    task: string;
    trial: string;
    cohort: string;
  }[] = [];
  for (let i = 0; i < pairs; i++)
    for (const task of tasks)
      for (const cohort of ["cold", "persistent"]) {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const modes: ("guardian" | "cli")[] =
          (seed >>> 16) & 1 ? ["guardian", "cli"] : ["cli", "guardian"];
        for (const mode of modes)
          result.push({ mode, task, trial: String(i), cohort });
      }
  return result;
}
export function summarizeAgents(scores: AgentScore[]) {
  if (!scores.length) throw Error("No agent observations");
  const kinds = new Set(scores.map((s) => s.kind));
  if (kinds.size !== 1)
    throw Error("Do not combine replay and actual agent observations");
  const keys = new Set<string>();
  for (const s of scores) {
    const key = [s.task, s.trial, s.cohort, s.mode].join("/");
    if (keys.has(key)) throw Error("Duplicate observation " + key);
    keys.add(key);
    if (!Number.isFinite(s.elapsedMs) || s.elapsedMs <= 0)
      throw Error("Invalid elapsed time");
  }
  const taskMs = (s: AgentScore) => s.actorElapsedMs ?? s.elapsedMs;
  return tasks
    .flatMap((task) =>
      ["cold", "persistent"].map((cohort) => {
        const rows = scores.filter(
          (s) => s.task === task && s.cohort === cohort,
        );
        const ids = [...new Set(rows.map((s) => s.trial))].sort();
        if (!ids.length) return null;
        const pairs = ids.map((id) => {
          const a = rows.filter((s) => s.trial === id && s.mode === "cli"),
            b = rows.filter((s) => s.trial === id && s.mode === "guardian");
          if (a.length !== 1 || b.length !== 1)
            throw Error("Unpaired agent observations");
          return [a[0], b[0]] as const;
        });
        const interval = savings(
          pairs.map((p) => taskMs(p[0])),
          pairs.map((p) => taskMs(p[1])),
        );
        const identity = (s: AgentScore) =>
          s.actorEvents?.find((e) => e.event === "actor");
        const identities = pairs.flatMap((p) => p.map(identity));
        const matchedActor =
          identities.every(
            (e) => e && typeof e.model === "string" && e.budget !== undefined,
          ) &&
          new Set(identities.map((e) => JSON.stringify([e?.model, e?.budget])))
            .size === 1;
        const quality = pairs.map((p) => p.filter((s) => s.passed).length);
        const noQualityDecline =
          pairs.filter((p) => p[1].passed).length >=
          pairs.filter((p) => p[0].passed).length;
        const qualified =
          scores[0].kind === "agent" &&
          pairs.length >= 10 &&
          matchedActor &&
          noQualityDecline &&
          quality.every((n) => n === 2) &&
          interval.low > 0;
        return {
          task,
          cohort,
          kind: scores[0].kind,
          pairs: pairs.length,
          interval,
          matchedActor,
          noQualityDecline,
          qualified,
          verdict: qualified ? "measured-agent-speedup" : "not-qualified",
          measures: (["cli", "guardian"] as const).map((mode) => {
            const selected = rows.filter((s) => s.mode === mode);
            return {
              mode,
              passed: selected.filter((s) => s.passed).length,
              elapsedMs: sum(selected.map(taskMs)),
              setupMs: sum(selected.map((s) => s.setupMs ?? 0)),
              sessionMs: sum(selected.map((s) => s.elapsedMs)),
              providerWaitMs: sum(
                selected.flatMap((s) => s.events.map((e) => e.ms)),
              ),
              bytes: sum(selected.flatMap((s) => s.events.map((e) => e.bytes))),
              subprocessesOrRequests: sum(
                selected.flatMap((s) => s.events.map((e) => e.calls)),
              ),
              agentTurns: selected.every((s) =>
                s.actorEvents?.some((e) => e.event === "turn"),
              )
                ? sum(
                    selected.map(
                      (s) =>
                        s.actorEvents!.filter(
                          (e) => e.event === "turn" && e.phase === "start",
                        ).length,
                    ),
                  )
                : null,
            };
          }),
        };
      }),
    )
    .filter((s) => s !== null);
}
if (import.meta.main) {
  const input = process.argv[2];
  if (input === "--schedule")
    console.log(
      JSON.stringify(pairSchedule(Number(process.argv[3] ?? 10)), null, 2),
    );
  else {
    const scores: AgentScore[] = [];
    for (const path of process.argv.slice(2))
      scores.push(JSON.parse(await Bun.file(path).text()));
    console.log(JSON.stringify(summarizeAgents(scores), null, 2));
  }
}
