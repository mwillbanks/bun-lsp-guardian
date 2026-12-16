import { posix } from "node:path";

export interface EvidenceRef {
  ownerId: string;
  generation: number;
  /** Digest of effective inputs, provider versions, configuration and selected suites. */
  inputs: string;
}
export interface WorkRequest {
  workspace: string;
  scope: "affected" | "workspace";
  files: string[];
  gates: string[];
  coverage: boolean;
  force: boolean;
  tests?: string[];
}
export type WorkEvidence = WorkRequest &
  EvidenceRef & {
    status: "PASS" | "FAIL" | "PENDING" | "UNAVAILABLE" | "UNKNOWN";
    tests: string[];
    detailId?: string;
  };
export type WorkOptions = Omit<WorkRequest, "files" | "force"> & {
  taskId: string;
  participants: string[];
  revision: string;
};
interface Provider {
  current(): EvidenceRef | undefined;
  run(request: WorkRequest, signal: AbortSignal): Promise<WorkEvidence>;
}
const states = {
  PASS: "current",
  FAIL: "failed",
  PENDING: "pending",
  UNAVAILABLE: "unavailable",
  UNKNOWN: "unknown",
} as const;

export function resolveEvidence(
  request: WorkRequest,
  ref: EvidenceRef | undefined,
  evidence?: WorkEvidence,
) {
  if (!ref?.ownerId || !ref.inputs || !Number.isSafeInteger(ref.generation))
    return "unavailable";
  if (!evidence) return "unknown";
  if (
    evidence.workspace !== request.workspace ||
    ref.ownerId !== evidence.ownerId ||
    ref.generation !== evidence.generation ||
    ref.inputs !== evidence.inputs
  )
    return "stale";
  if (
    (request.scope === "workspace" && evidence.scope !== "workspace") ||
    (request.coverage && !evidence.coverage) ||
    !request.gates.every((g) => evidence.gates.includes(g)) ||
    !request.files.every((f) => evidence.files.includes(f)) ||
    (request.tests ?? []).some((t) => !evidence.tests.includes(t))
  )
    return "unknown";
  return states[evidence.status] ?? "unknown";
}
type Outcome = {
  state: ReturnType<typeof resolveEvidence> | "idle";
  evidence?: WorkEvidence;
};
interface Flight {
  controller: AbortController;
  result: Promise<WorkEvidence>;
  waiters: number;
}
function canonical(value: string) {
  const path = posix.normalize(value.replaceAll("\\", "/"));
  if (
    !path ||
    path === "." ||
    path === ".." ||
    path.startsWith("../") ||
    path.startsWith("/") ||
    /^[a-z]:|\0/i.test(path)
  )
    throw Error("Expected workspace-relative file");
  return path;
}

export class Workstream {
  private readonly roles = new Map<string, Set<string>>();
  private readonly flights = new Map<string, Flight>();
  private readonly cache = new Map<string, WorkEvidence>();
  private epoch = 0;
  private readonly options: WorkOptions;
  constructor(
    options: WorkOptions,
    private readonly provider: Provider,
  ) {
    this.options = structuredClone(options);
    for (const role of options.participants) this.roles.set(role, new Set());
  }

  observe(change: { role: string; path: string; previousPath?: string }) {
    const files = this.roles.get(change.role);
    if (!files) throw Error("Unknown workstream participant");
    const paths = [
      change.path,
      ...(change.previousPath === undefined ? [] : [change.previousPath]),
    ].map(canonical);
    for (const path of paths) files.add(path);
    this.epoch++;
    this.cache.clear();
  }

  files(role?: string) {
    if (role !== undefined) return [...(this.roles.get(role) ?? [])].sort();
    return [
      ...new Set([...this.roles.values()].flatMap((paths) => [...paths])),
    ].sort();
  }

  finalize(
    requirements: Pick<WorkOptions, "revision"> & Partial<WorkOptions>,
    signal?: AbortSignal,
  ): Promise<Outcome> {
    const { revision, gates, coverage, scope, workspace, taskId, tests } =
      requirements;
    if (
      revision !== this.options.revision ||
      (workspace !== undefined && workspace !== this.options.workspace) ||
      (taskId !== undefined && taskId !== this.options.taskId) ||
      (coverage && !this.options.coverage) ||
      (scope === "workspace" && this.options.scope !== "workspace") ||
      gates?.some((g) => !this.options.gates.includes(g)) ||
      tests?.some((t) => !this.options.tests?.includes(t))
    )
      return Promise.resolve({ state: "stale" });
    return this.checkpoint("completion", this.options.scope, signal);
  }

  async checkpoint(
    reason: string,
    scope = this.options.scope,
    signal?: AbortSignal,
    role?: string,
  ): Promise<Outcome> {
    signal?.throwIfAborted();
    const files = this.files(role);
    if (!files.length && reason !== "force") return { state: "idle" };
    const { workspace, gates, coverage, tests } = this.options;
    const request: WorkRequest = {
      workspace,
      scope,
      gates: [...gates],
      coverage,
      files,
      force: reason === "force",
      ...(tests ? { tests: [...tests] } : {}),
    };
    if (request.force) {
      this.epoch++;
      this.cache.clear();
    }
    const epoch = this.epoch;
    const key = JSON.stringify([epoch, scope, files]);
    try {
      const observed = this.provider.current();
      const ref = observed ? { ...observed } : undefined;
      if (!request.force) {
        for (const candidate of [this.cache.get(key), ...this.cache.values()]) {
          const state = resolveEvidence(request, ref, candidate);
          if (
            candidate &&
            (state === "current" ||
              (candidate === this.cache.get(key) && state === "failed"))
          )
            return { state, evidence: structuredClone(candidate) };
        }
      }
      const flightKey = JSON.stringify([key, ref]);
      let flight = this.flights.get(flightKey);
      if (!flight || flight.controller.signal.aborted) {
        const controller = new AbortController();
        const result = this.provider.run(
          structuredClone(request),
          controller.signal,
        );
        const next = { controller, result, waiters: 0 };
        this.flights.set(flightKey, next);
        const clear = () => {
          if (this.flights.get(flightKey) === next)
            this.flights.delete(flightKey);
        };
        void result.then(clear, clear);
        flight = next;
      }
      const evidence = await this.wait(flight, signal);
      signal?.throwIfAborted();
      if (epoch !== this.epoch) return { state: "stale" };
      const current = this.provider.current();
      if (epoch !== this.epoch) return { state: "stale" };
      if (ref && current && ref.ownerId !== current.ownerId)
        return { state: "stale" };
      const state = resolveEvidence(request, current, evidence);
      if (state === "current" || state === "failed")
        this.cache.set(key, structuredClone(evidence));
      return { state, evidence };
    } catch {
      signal?.throwIfAborted();
      return { state: "unavailable" };
    }
  }

  private async wait(flight: Flight, signal?: AbortSignal) {
    flight.waiters++;
    const aborted = Promise.withResolvers<never>();
    const cancel = () => {
      aborted.reject(signal?.reason);
      if (--flight.waiters === 0) flight.controller.abort();
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await Promise.race([flight.result, aborted.promise]);
    } finally {
      signal?.removeEventListener("abort", cancel);
      if (!signal?.aborted) flight.waiters--;
    }
  }
}
