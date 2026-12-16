import type { Role } from "../team-score";

export interface Execution {
  session: string;
  revision: string;
  endRevision: string;
  provider: "tests" | "types" | "lint" | "status" | "owner";
  unit: string;
  inputs: string;
  flags: string;
  processId?: string;
  requestId?: string;
  suiteId?: string;
  testProcess?: boolean;
  role?: Role;
  start: number;
  end: number;
  outcome: "loaded" | "pass" | "fail" | "aborted" | "unknown";
  pending?: boolean;
  freshnessReason?: boolean;
  retry?: boolean;
}
export type Ledger = ReturnType<typeof groupExecutions>;
export function groupExecutions(events: Execution[]) {
  let crossRoleStatus = 0,
    postEditStatus = 0,
    ownerRestarts = 0,
    compilerRuns = 0,
    linterRuns = 0,
    nativeOverlaps = 0,
    testProcesses = 0,
    processFailures = 0,
    starts = 0,
    completions = 0,
    failures = 0,
    aborted = 0,
    unknown = 0,
    duplicates = 0,
    duplicateSuites = 0,
    overlaps = 0,
    retries = 0,
    statusLookups = 0,
    avoidableStatus = 0,
    verificationMs = 0;
  const recent = new Map<string, Execution>(),
    owner = new Map<string, string>(),
    nativeEnds = new Map<string, number>();
  const owners = new Set<string>(),
    groups = new Map<string, number>(),
    status = new Map<string, string>();
  for (const e of [...events].sort((a, b) => a.start - b.start)) {
    if (e.provider === "owner") {
      if (owner.has(e.session) && owner.get(e.session) !== e.unit)
        ownerRestarts++;
      owner.set(e.session, e.unit);
      owners.add(JSON.stringify([e.session, e.unit]));
      continue;
    }
    const key = JSON.stringify([
      e.session,
      e.revision,
      e.provider,
      e.unit,
      e.inputs,
      e.flags,
    ]);
    const uncertain =
      e.endRevision !== e.revision || !e.revision || e.outcome === "unknown";
    if (e.provider === "status") {
      statusLookups++;
      const actor = JSON.stringify([e.session, e.role, e.unit]);
      const scope = JSON.stringify([e.session, e.unit]);
      const prior = recent.get(scope);
      if (e.pending || uncertain || !e.role) {
        status.delete(actor);
        recent.delete(scope);
      } else {
        if (prior && prior.revision !== e.revision) postEditStatus++;
        else if (
          prior &&
          prior.role !== e.role &&
          prior.inputs === e.inputs &&
          prior.flags === e.flags &&
          !e.freshnessReason
        )
          crossRoleStatus++;
        else if (!e.freshnessReason && status.get(actor) === key)
          avoidableStatus++;
        recent.set(scope, e);
        status.set(actor, key);
      }
      continue;
    }
    if (e.testProcess) {
      testProcesses++;
      if (e.outcome === "fail") {
        processFailures++;
        failures++;
      }
      if (e.outcome === "aborted") aborted++;
      if (uncertain) unknown++;
      continue;
    }
    if (e.provider === "types") compilerRuns++;
    if (e.provider === "lint") linterRuns++;
    starts++;
    if (e.retry) retries++;
    if (e.outcome === "aborted") aborted++;
    if (e.outcome === "fail") failures++;
    if (e.outcome === "pass" || e.outcome === "fail") completions++;
    if (uncertain) {
      unknown++;
      continue;
    }
    if (e.processId && !e.role) {
      const end = nativeEnds.get(key);
      if (end !== undefined && end > e.start) nativeOverlaps++;
      nativeEnds.set(key, Math.max(end ?? e.end, e.end));
    }
    const last = groups.get(key);
    if (last !== undefined) {
      duplicates++;
      if (e.provider === "tests") duplicateSuites++;
      if (last > e.start) overlaps++;
    }
    groups.set(key, Math.max(last ?? e.end, e.end));
  }
  const intervals = new Map<string, number>();
  for (const e of events) {
    if (e.provider === "status" || e.provider === "owner") continue;
    const key = JSON.stringify([e.session, e.processId, e.start, e.provider]);
    intervals.set(key, Math.max(intervals.get(key) ?? 0, e.end - e.start));
  }
  for (const duration of intervals.values()) verificationMs += duration;
  return {
    events,
    testProcesses,
    processFailures,
    starts,
    completions,
    failures,
    aborted,
    unknown,
    duplicates,
    duplicateSuites,
    overlaps,
    retries,
    statusLookups,
    avoidableStatus,
    crossRoleStatus,
    postEditStatus,
    ownerRestarts,
    compilerRuns,
    linterRuns,
    nativeOverlaps,
    ownerStarts: owners.size,
    verificationMs,
  };
}
