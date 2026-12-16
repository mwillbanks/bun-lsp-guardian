import {
  canonical,
  snapshot,
  createInventory,
  ignored,
  includeGenerated,
  type Snapshot,
} from "../workspace/inventory";
import { affected, index, createIndex, type Graph } from "../workspace/graph";
import { Evidence, evidenceKey } from "./evidence";
import { runTests } from "../test/runner";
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
  preparedGeneration?: number;
  isCurrent?: () => boolean;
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
  private generated = new Set<string>();
  private generation = 0;
  private epoch = 0;
  private runId = 0;
  private lastRunMs = 0;
  private identities = new Map<string, Identity[]>();
  private outcomes = new Map<string, Outcome>();
  private failures = new Map<string, Failure[]>();
  private deleted = new Map<string, string[]>();
  private shutdown = new AbortController();
  private evidence = new Evidence();
  private environmentFingerprint?: string;
  private io: typeof runtime;
  private inventory?: ReturnType<typeof createInventory>;
  constructor(
    private root: string,
    io?: typeof runtime,
    private options: CoordinatorOptions = {},
  ) {
    if (io) this.io = io;
    else {
      const inventory = (this.inventory = createInventory(root));
      const graph = createIndex(root);
      this.io = {
        ...runtime,
        scan: () => inventory.scan(),
        graph: (_root, disk) => graph(disk),
      };
    }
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
  invalidate(path?: string) {
    if (this.inventory && !this.inventory.changedSinceScan(path)) return false;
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
    const base = this.io.scan(this.root);
    let next = includeGenerated(this.root, base, this.generated);
    if (this.disk && next.fingerprint === this.disk.fingerprint)
      return this.disk;
    // Rediscover from inventory roots after an edit. Detached subgraphs (including
    // cycles) must not affect revision identity. Missing probes remain until they
    // reappear, but contribute no bytes or graph roots of their own.
    const missingGenerated = [...this.generated].filter(
      (file) => !next.files.has(file),
    );
    const generated = new Set<string>();
    next = base;
    let graph = this.io.graph(this.root, next);
    // Each newly resolved module may itself import another excluded module.
    while (this.inventory) {
      const before = generated.size;
      for (const file of graph.edges.keys()) {
        if (
          ignored(file) &&
          !file.startsWith("../") &&
          !file.split("/").includes("node_modules")
        )
          generated.add(file);
      }
      if (generated.size === before) break;
      next = includeGenerated(this.root, base, generated);
      graph = this.io.graph(this.root, next);
    }
    this.generated = new Set([...generated, ...missingGenerated]);
    if (this.disk && next.fingerprint === this.disk.fingerprint)
      return this.disk;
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
      if (!next.files.has(path))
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
    isCurrent,
    signal,
  }: VerificationRequest) {
    const cancel = signal
      ? AbortSignal.any([signal, this.shutdown.signal])
      : this.shutdown.signal;
    cancel.throwIfAborted();
    const disk =
      preparedGeneration === undefined
        ? this.reconcile()
        : (this.disk ?? this.reconcile());
    const generation = this.generation;
    const epoch = this.epoch;
    const normalize = (file: string) => canonical(this.root, file);
    const targets = [...new Set(files?.map(normalize))];
    const scope = requestedScope ?? (targets.length ? "targeted" : "workspace");
    const sources = targets.filter((file) => !disk.tests.includes(file));
    const missing = targets.filter(
      (file) =>
        !disk.files.has(file) &&
        !this.deleted.has(file) &&
        !this.graph!.edges.has(file),
    );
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
      : requestedScope
        ? []
        : disk.tests;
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
    if (
      requestedScope &&
      (!targets.length ||
        targets.some((x) => x === ".." || x.startsWith("../")))
    )
      reason = "Affected scope requires nonempty workspace paths";
    else if (missing.length) reason = "Unknown targets: " + missing.join(", ");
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
        this.runId++;
        const start = this.io.clock();
        result = await this.io.execute(
          this.root,
          pending,
          kind === "coverage",
          cancel,
        );
        this.lastRunMs = Math.round((this.io.clock() - start) * 100) / 100;
        ran = true;
      }
      cancel.throwIfAborted();
      this.reconcile();
      stale =
        this.generation !== generation ||
        this.epoch !== epoch ||
        isCurrent?.() === false;
      reason = stale ? "Workspace changed during verification" : result.reason;
      if (!stale) {
        for (const file of pending) this.forget(file);
        for (const identity of result.identities ?? []) {
          const items = this.identities.get(identity.file) ?? [];
          items.push(identity);
          this.identities.set(identity.file, items);
        }
        for (const file of pending) {
          const outcome = result.outcomes.get(file);
          if (!outcome || result.failures.some((f) => !f.file)) continue;
          if (result.status === "ERROR" && outcome !== "skipped") continue;
          this.outcomes.set(file, outcome);
          if (outcome === "failed")
            this.failures.set(
              file,
              result.failures.filter((f) => f.file === file),
            );
        }
        if (kind === "coverage")
          measures = coverage({ report: result.report, sources, normalize });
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
          !result.failures.some((f) => !f.file)
        )
          this.evidence.put(key, result);
      } else for (const file of pending) this.forget(file);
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
      ? [...(result?.outcomes ?? [])]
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
        status === "PASS" || status === "FAIL" ? generation : null,
      scope,
      workspaceStatus,
      selected: selected.length,
      executed: executedFiles.length,
      reused: reusedBefore + (restored ? pending.length : 0),
      pending: remaining,
      selectionReason: targets.length
        ? dependency.reason
        : "workspace inventory",
      fingerprint: disk.fingerprint,
      runId: this.runId,
      lastRunMs: this.lastRunMs,
      executedFiles,
      ...(process.env.GUARDIAN_EVIDENCE === "1" && !stale
        ? {
            selectedFiles: selected,
            identities: selected.flatMap(
              (file) => this.identities.get(file) ?? [],
            ),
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
