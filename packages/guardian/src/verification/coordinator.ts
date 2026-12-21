import {
  canonical,
  snapshot,
  outside,
  skippedTarget,
  type Snapshot,
} from "../workspace/inventory";
import {
  affected,
  index,
  createEffectiveInventory,
  type Graph,
} from "../workspace/graph";
import { Evidence, evidenceKey } from "./evidence";
import { runTests } from "../test/runner";
import { missingRuntime } from "../runtime";
import { coverage } from "../test/coverage";
import type { Failure, Identity, Outcome, RunResult } from "../test/results";

const runtime = {
  scan: snapshot,
  graph: index,
  execute: runTests,
  clock: () => performance.now(),
};
export interface VerificationRequest {
  kind: "status" | "run" | "coverage";
  files?: string[];
  scope?: "affected";
  deadline?: number;
  preparedGeneration?: number;
  isCurrent?: () => boolean;
  admittedRuntime?: string;
  probeRuntime?: (
    signal: AbortSignal,
    deadline: number,
  ) => Promise<string | undefined>;
  signal?: AbortSignal;
}
export interface CoordinatorOptions {
  hermetic?: boolean;
  environment?: () => Record<string, string | undefined>;
}

export class Coordinator {
  private tail: Promise<void> = Promise.resolve();
  private disk?: Snapshot;
  private graph?: Graph;
  private volatileTests: string[] = [];
  private generation = 0;
  private epoch = 0;
  private runId = 0;
  private lastRunMs = 0;
  private costs = new Map<string, number>();
  private identities = new Map<string, Identity[]>();
  private outcomes = new Map<string, Outcome>();
  private failures = new Map<string, Failure[]>();
  private deleted = new Map<string, string[]>();
  private shutdown = new AbortController();
  private evidence = new Evidence();
  private environmentFingerprint?: string;
  private io: typeof runtime;
  private inventory?: ReturnType<typeof createEffectiveInventory>;
  constructor(
    private root: string,
    io?: typeof runtime,
    private options: CoordinatorOptions = {},
  ) {
    this.io = io ?? runtime;
    if (!io) this.inventory = createEffectiveInventory(root);
  }
  close() {
    this.shutdown.abort();
    return this.tail;
  }
  affectedFiles(file?: string) {
    if (!file || !this.graph || !this.disk) return;
    return affected({
      changes: [file],
      next: this.graph,
      tests: [...this.disk.files.keys()],
    }).ids;
  }
  tracksDependency(path: string) {
    const id = path.replaceAll("\\", "/");
    return !!this.inventory?.tracks(id) || !!this.disk?.links?.has(id);
  }
  invalidate(path?: string) {
    if (
      this.inventory &&
      !this.inventory.changedSinceScan(path, this.disk?.probes)
    )
      return false;
    this.epoch++;
    this.inventory?.invalidate(path);
    return true;
  }
  prepare() {
    return { generation: this.generationAfterReconcile(), disk: this.disk! };
  }
  private generationAfterReconcile() {
    this.reconcile();
    return this.generation;
  }
  verify(request: VerificationRequest) {
    const result = this.tail.then(() => this.perform(request));
    this.tail = result.then(
      () => {},
      () => {},
    );
    const signal = request.signal;
    if (!signal) return result;
    return new Promise<Awaited<typeof result>>((resolve, reject) => {
      const cancel = () => reject(signal.reason);
      if (signal.aborted) cancel();
      else signal.addEventListener("abort", cancel, { once: true });
      void result
        .then(resolve, reject)
        .finally(() => signal.removeEventListener("abort", cancel));
    });
  }
  reconcile(): Snapshot {
    const environmentFingerprint = evidenceKey(
      "",
      [],
      false,
      (this.options.environment ?? (() => process.env))(),
    );
    if (
      this.environmentFingerprint &&
      this.environmentFingerprint !== environmentFingerprint
    ) {
      this.identities.clear();
      this.outcomes.clear();
      this.failures.clear();
      this.generation++;
    }
    this.environmentFingerprint = environmentFingerprint;
    const resolved = this.inventory?.reconcile();
    const next = resolved?.disk ?? this.io.scan(this.root);
    if (this.disk && next.fingerprint === this.disk.fingerprint) {
      // Refresh metadata for delayed watcher events even on identical bytes.
      this.disk = next;
      return next;
    }
    const presentProbes = resolved?.presentProbes;
    const graph = resolved?.graph ?? this.io.graph(this.root, next);
    const old = this.disk?.files ?? new Map<string, string>();
    const changes = [...new Set([...old.keys(), ...next.files.keys()])].filter(
      (id) => old.get(id) !== next.files.get(id),
    );
    const redirected =
      JSON.stringify([...(this.disk?.links ?? [])]) !==
      JSON.stringify([...(next.links ?? [])]);
    const invalid = new Set(
      redirected
        ? next.tests
        : affected({
            changes,
            previous: this.graph,
            next: graph,
            tests: next.tests,
          }).ids,
    );
    for (const path of changes) {
      // A still-present asset can leave the graph when its last import is
      // removed. Only actual deletions retain the old consumer selection.
      if (!next.files.has(path) && !presentProbes?.has(path))
        this.deleted.set(
          path,
          affected({
            changes: [path],
            previous: this.graph,
            next: graph,
            tests: next.tests,
          }).ids,
        );
      else this.deleted.delete(path);
    }
    while (this.deleted.size > 1024)
      this.deleted.delete(this.deleted.keys().next().value!);
    for (const file of new Set([
      ...this.identities.keys(),
      ...this.outcomes.keys(),
      ...this.failures.keys(),
    ])) {
      if (invalid.has(file) || !next.files.has(file)) this.forget(file);
    }
    // Never reuse evidence for suites consuming inputs outside the fingerprint.
    const untracked = [...graph.edges.keys()].filter(
      (file) =>
        !next.files.has(file) && !file.split("/").includes("node_modules"),
    );
    this.volatileTests = untracked.length
      ? affected({ changes: untracked, next: graph, tests: next.tests }).ids
      : [];
    this.disk = next;
    for (const file of this.costs.keys())
      if (!next.files.has(file)) this.costs.delete(file);
    this.graph = graph;
    this.generation++;
    return next;
  }
  private forget(file: string) {
    this.identities.delete(file);
    this.outcomes.delete(file);
    this.failures.delete(file);
  }
  private async perform({
    kind,
    files,
    scope: requestedScope,
    preparedGeneration,
    deadline,
    isCurrent,
    admittedRuntime,
    probeRuntime,
    signal,
  }: VerificationRequest) {
    const cancel = signal
      ? AbortSignal.any([signal, this.shutdown.signal])
      : this.shutdown.signal;
    cancel.throwIfAborted();
    const approved = probeRuntime
      ? await probeRuntime(cancel, deadline ?? Infinity)
      : admittedRuntime;
    const disk =
      preparedGeneration === undefined
        ? this.reconcile()
        : (this.disk ?? this.reconcile());
    const generation = this.generation;
    const epoch = this.epoch;
    const normalize = (file: string) => canonical(this.root, file);
    const requested = [...new Set(files?.map(normalize))];
    const scope =
      requestedScope ?? (requested.length ? "targeted" : "workspace");
    const missing: string[] = [];
    const skippedTargets: { file: string; reason: string }[] = [];
    const targets: string[] = [];
    const invalid =
      requested.some(outside) || (requestedScope && !requested.length);
    if (!invalid) {
      for (const file of requested) {
        if (disk.files.has(file) || this.graph!.edges.has(file)) {
          targets.push(file);
          continue;
        }
        const reason = skippedTarget(this.root, file);
        if (reason) skippedTargets.push({ file, reason });
        else if (this.deleted.has(file)) targets.push(file);
        else missing.push(file);
      }
    }
    // Reject the whole request before expanding uncertain imports.
    if (missing.length) targets.length = 0;
    const sources = targets.filter((file) => !disk.tests.includes(file));
    const dependency = affected({
      changes: requestedScope && kind === "status" ? targets : sources,
      next: this.graph!,
      tests: disk.tests,
    });
    const dependencies = new Set([
      ...dependency.ids,
      ...sources.flatMap((path) => this.deleted.get(path) ?? []),
    ]);
    const selected = targets.length
      ? disk.tests.filter((id) => targets.includes(id) || dependencies.has(id))
      : scope === "workspace"
        ? disk.tests
        : [];
    for (const file of this.volatileTests) this.forget(file);
    const pending =
      kind === "status"
        ? selected.filter((file) => !this.outcomes.has(file))
        : selected;
    const reusedBefore =
      kind === "status" ? selected.length - pending.length : 0;
    let reason: string | undefined;
    let result: RunResult | undefined;
    let measures: ReturnType<typeof coverage> | undefined;
    let ran = false;
    let restored = false;
    let stale =
      preparedGeneration !== undefined && preparedGeneration !== generation;
    const hermetic =
      this.options.hermetic ?? process.env.GUARDIAN_HERMETIC === "1";
    if (probeRuntime && !approved) reason = missingRuntime;
    else if (invalid) reason = "Verification requires nonempty workspace paths";
    else if (missing.length) reason = "Unknown targets: " + missing.join(", ");
    else if (!targets.length && skippedTargets.length)
      reason = "No applicable tests";
    else if (!selected.length)
      reason = disk.tests.length ? "No affected tests" : "No discovered tests";
    const invalidRequest = !!reason;
    if (stale) reason = "Prepared workspace generation is stale";
    else if (!reason && pending.length) {
      const key =
        hermetic &&
        kind !== "run" &&
        !this.volatileTests.some((file) => pending.includes(file))
          ? evidenceKey(
              disk.fingerprint,
              pending,
              kind === "coverage",
              (this.options.environment ?? (() => process.env))(),
            )
          : undefined;
      if (key) {
        result = this.evidence.get(key);
        restored = !!result;
      }
      if (!result) {
        // A cancelled forced rerun must leave its selection unverified.
        if (kind === "run") this.evidence.invalidate(pending);
        for (const file of pending) this.forget(file);
        this.runId++;
        const start = this.io.clock();
        result = await this.io.execute(
          this.root,
          pending,
          kind === "coverage",
          cancel,
          { deadline, costs: this.costs, admittedRuntime: approved },
        );
        for (const batch of result.metrics ?? [])
          for (const [file, ms] of Object.entries(batch.fileMs))
            this.costs.set(file, ms);
        this.lastRunMs = Math.round((this.io.clock() - start) * 100) / 100;
        ran = true;
      }
      // A later stale fence must not resurrect older overlapping evidence.
      const unattributed = result.failures.some((failure) => !failure.file);
      if (unattributed) this.evidence.invalidate(pending);
      cancel.throwIfAborted();
      // Fence before storing outcomes, including restored coverage. The probe
      // itself may alter the workspace, so reconcile only after it finishes.
      const changed =
        probeRuntime &&
        approved !== (await probeRuntime(cancel, deadline ?? Infinity));
      cancel.throwIfAborted();
      this.reconcile();
      stale =
        result.runtimeChanged === true ||
        !!changed ||
        this.generation !== generation ||
        this.epoch !== epoch ||
        isCurrent?.() === false;
      reason = stale ? "Workspace changed during verification" : result.reason;
      if (!stale) {
        for (const file of pending) this.forget(file);
        if (kind === "coverage") {
          measures = coverage({ report: result.report, sources, normalize });
          if (!measures.complete && result.status === "PASS") {
            reason = "Incomplete coverage";
            result = {
              status: "ERROR",
              reason,
              failures: [],
              outcomes: new Map(),
              metrics: result.metrics,
            };
          }
        }
        for (const identity of result.status === "ERROR" || unattributed
          ? []
          : (result.identities ?? [])) {
          const items = this.identities.get(identity.file) ?? [];
          items.push(identity);
          this.identities.set(identity.file, items);
        }
        for (const file of pending) {
          const outcome = result.outcomes.get(file);
          if (!outcome || unattributed) continue;
          if (result.status === "ERROR" && outcome !== "skipped") continue;
          this.outcomes.set(file, outcome);
          if (outcome === "failed")
            this.failures.set(
              file,
              result.failures.filter((f) => f.file === file),
            );
        }

        if (
          key &&
          ran &&
          result.status !== "ERROR" &&
          !result.reason &&
          (!measures || (result.status === "PASS" && measures.complete)) &&
          pending.every(
            (file) =>
              result!.outcomes.has(file) &&
              result!.outcomes.get(file) !== "skipped",
          ) &&
          !unattributed
        )
          this.evidence.put(key, result);
      } else for (const file of pending) this.forget(file);
    } else if (!stale && !reason && probeRuntime) {
      const current = await probeRuntime(cancel, deadline ?? Infinity);
      cancel.throwIfAborted();
      this.reconcile();
      stale =
        current !== approved ||
        this.generation !== generation ||
        this.epoch !== epoch ||
        isCurrent?.() === false;
      if (stale) reason = "Workspace changed during verification";
    } else if (!stale && isCurrent?.() === false) {
      stale = true;
      reason = "Workspace changed during verification";
    }
    if (stale) for (const file of selected) this.forget(file);
    if (kind === "coverage") measures ??= coverage({ sources, normalize });
    if (measures && !measures.complete) reason ??= "Incomplete coverage";
    const allFailures = [...this.failures.values()].flat();
    const failingTests = stale
      ? []
      : (requestedScope
          ? allFailures.filter((f) => selected.includes(f.file))
          : allFailures
        ).concat(
          result?.failures.filter((f) => !this.failures.has(f.file)) ?? [],
        );
    const executedFiles = ran
      ? !stale && result?.observed
        ? result.observed.files
        : [...(result?.outcomes ?? [])]
            .filter(([, value]) => value !== "skipped")
            .map(([file]) => file)
      : [];
    const count = (outcome: Outcome) =>
      selected.filter((file) => this.outcomes.get(file) === outcome).length;
    const unverified = selected.filter(
      (file) => !this.outcomes.has(file),
    ).length;
    if (count("skipped"))
      reason ??= "One or more test files were entirely skipped";
    const status = stale
      ? "STALE"
      : invalidRequest && requestedScope
        ? "ERROR"
        : failingTests.length
          ? "FAIL"
          : reason || unverified
            ? "ERROR"
            : "PASS";
    const remaining = disk.tests.filter(
      (file) =>
        !this.outcomes.has(file) || this.outcomes.get(file) === "skipped",
    ).length;
    const workspaceStatus = stale
      ? "STALE"
      : allFailures.length
        ? "FAIL"
        : remaining
          ? "UNVERIFIED"
          : disk.tests.length
            ? "PASS"
            : "UNVERIFIED";
    return {
      status,
      reason,
      generation,
      verifiedGeneration:
        status === "PASS" ||
        (status === "FAIL" && !unverified && !count("skipped"))
          ? generation
          : null,
      scope,
      workspaceStatus,
      selected: selected.length,
      executed: executedFiles.length,
      reused: reusedBefore + (restored ? pending.length : 0),
      pending: remaining,
      ...(skippedTargets.length ? { skippedTargets } : {}),
      selectionReason:
        scope === "workspace"
          ? "workspace inventory"
          : !targets.length
            ? reason
            : sources.some((file) => this.deleted.has(file))
              ? "previous deletion edges + " + dependency.reason
              : dependency.reason,
      fingerprint: disk.fingerprint,
      runId: this.runId,
      lastRunMs: this.lastRunMs,
      ...(ran && result?.metrics && process.env.GUARDIAN_PROFILE === "1"
        ? { runnerMetrics: result.metrics }
        : {}),
      executedFiles,
      ...(process.env.GUARDIAN_EVIDENCE === "1" && !stale
        ? {
            selectedFiles: selected,
            identities: selected
              .flatMap((file) => this.identities.get(file) ?? [])
              .concat(ran ? (result?.observed?.identities ?? []) : []),
          }
        : {}),
      passingFiles: [...this.outcomes.values()].filter(
        (value) => value === "passed",
      ).length,
      failingTests,
      testSummary: {
        selected: selected.length,
        executed: executedFiles.length,
        passed: count("passed"),
        failed: count("failed"),
        skipped: count("skipped"),
        unverified,
      },
      ...measures,
    };
  }
}
