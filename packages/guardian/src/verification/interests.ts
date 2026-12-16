import { debounce } from "../workspace/watcher";

type Reply = Record<string, unknown>;
export type EvidenceSink = (result: Reply, files: string[]) => void;
export type EvidenceChange = { result: Reply; files: string[] };
export interface InterestFilter {
  patterns?: string[];
  exclusions?: string[];
  providers?: string[];
  transitions?: string[];
  coverage?: boolean;
  dependencies?: boolean;
}

function globs(patterns: string[] = []) {
  if (patterns.length > 64) throw Error("Too many patterns");
  return patterns.map((pattern) => {
    if (
      !pattern ||
      pattern.length > 512 ||
      /[\\:\0]|^\/|(^|\/)\.\.(\/|$)/.test(pattern)
    )
      throw Error("Expected a project-relative pattern");
    return new Bun.Glob(pattern);
  });
}

export function filterInterest(
  filter: InterestFilter,
  sink: EvidenceSink,
): EvidenceSink {
  const include = globs(filter.patterns);
  const exclude = globs(filter.exclusions);
  return (result: Reply, files: string[]) => {
    const control = ["gap", "invalidated"].includes(String(result.transition));
    if (
      !control &&
      filter.providers?.length &&
      !filter.providers.some((name) =>
        Object.hasOwn(result.providers ?? {}, name),
      )
    )
      return;
    if (!control && filter.coverage && !result.coverage) return;
    if (
      result.transition !== "gap" &&
      filter.transitions?.length &&
      !filter.transitions.includes(String(result.transition))
    )
      return;
    const candidates =
      filter.dependencies && Array.isArray(result.affectedFiles)
        ? [...new Set([...files, ...result.affectedFiles])]
        : files;
    const matched = candidates.filter(
      (file) =>
        (!include.length || include.some((g) => g.match(file))) &&
        !exclude.some((g) => g.match(file)),
    );
    if (!files.length || matched.length) sink(result, matched);
  };
}

// Only explicit active enrollments enqueue checks. Multiple matching listeners
// share a single debounce and queue request; passive observers never call prepare.
export class AutoChecks {
  private pending = new Map<string, Set<AbortSignal>>();
  private batch;
  private release = new Map<string, () => void>();
  constructor(
    private check: (files: string[], signal: AbortSignal) => Promise<unknown>,
    after?: Parameters<typeof debounce>[1],
  ) {
    this.batch = debounce(() => this.flush(), after);
  }

  enroll(interests: Interests, filter: InterestFilter, signal: AbortSignal) {
    const { patterns, exclusions, dependencies } = filter;
    const interest = interests.attachInterest(
      { patterns, exclusions, dependencies, transitions: ["invalidated"] },
      (result) => {
        const path = result.changedFile;
        if (typeof path !== "string") return;
        const subscribers = this.pending.get(path) ?? new Set<AbortSignal>();
        subscribers.add(signal);
        this.pending.set(path, subscribers);
        this.release.set(path, () => interests.claim(path));
        this.batch.schedule();
      },
      signal,
    );
    const leave = () => {
      interest.dispose();
      for (const [path, subscribers] of this.pending) {
        subscribers.delete(signal);
        if (!subscribers.size) {
          this.pending.delete(path);
          this.release.get(path)?.();
          this.release.delete(path);
        }
      }
      if (!this.pending.size) this.batch.cancel();
      signal.removeEventListener("abort", leave);
    };
    signal.addEventListener("abort", leave, { once: true });
    return leave;
  }

  private flush() {
    const files = [...this.pending.keys()].sort();
    const subscribers = new Set(
      [...this.pending.values()].flatMap((group) => [...group]),
    );
    this.pending.clear();
    for (const claim of this.release.values()) claim();
    this.release.clear();
    if (!files.length) return;
    const controller = new AbortController();
    const leave = () => {
      if ([...subscribers].every((signal) => signal.aborted))
        controller.abort();
    };
    for (const signal of subscribers)
      signal.addEventListener("abort", leave, { once: true });
    void this.check(files, controller.signal).finally(() => {
      for (const signal of subscribers)
        signal.removeEventListener("abort", leave);
    });
  }
}

// One instance per verification owner. Never retain diagnostics or full responses.
export class Interests {
  private sequence = 0;
  private listeners = new Set<EvidenceSink>();
  private latest = new Map<string, { signature: string; failed: boolean }>();
  private generation = -1;
  private dirty = new Set<string>();
  private ready?: Promise<void>;
  private affected = new Map<string, string[]>();
  constructor(
    private ownerId: string = crypto.randomUUID(),
    private start?: () => Promise<void>,
  ) {}

  async prepare() {
    this.ready ??= this.start?.().catch((error) => {
      this.ready = undefined;
      throw error;
    });
    await this.ready;
  }

  attachInterest(
    filter: InterestFilter,
    sink: EvidenceSink,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const listener = filterInterest(filter, sink);
    this.listeners.add(listener);
    const dispose = () => {
      this.listeners.delete(listener);
      signal.removeEventListener("abort", dispose);
      if (!this.listeners.size) {
        this.latest.clear();
        this.affected.clear();
        this.dirty.clear();
      }
    };
    signal.addEventListener("abort", dispose, { once: true });
    return { dispose, [Symbol.dispose]: dispose };
  }

  claim(file: string) {
    this.dirty.delete(file);
  }

  invalidate(file?: string, affectedFiles?: string[]) {
    if (!this.listeners.size) return;
    if (file && affectedFiles && this.affected.size < 256)
      this.affected.set(file, affectedFiles);
    if (this.dirty.has(file ?? "")) return;
    if (this.dirty.size >= 256) file = undefined;
    this.dirty.add(file ?? "");
    this.emit(
      {
        changedFile: file,
        affectedFiles,
        transition: "invalidated",
        status: "STALE",
        verifiedGeneration: null,
        revision: null,
        generation: this.generation,
      },
      file ? [file] : [],
    );
  }

  publish({ result, files }: EvidenceChange) {
    if (!this.listeners.size || typeof result.status !== "string") return;
    const {
      id,
      ownerId,
      revision,
      generation,
      verifiedGeneration,
      status,
      workspaceStatus,
      scope,
      selected,
      executed,
      providersReused,
      pending,
      reason,
      selectionReason,
    } = result;
    if (typeof generation === "number" && generation >= 0) {
      if (generation < this.generation) return;
      this.generation = generation;
    }
    const providers = Object.fromEntries(
      Object.entries(result.providers ?? {}).map(([name, p]) => [
        name,
        {
          state: p.state,
          required: p.required,
          reason: p.reason,
          generation: p.generation,
        },
      ]),
    );
    const coverage =
      result.coverageMode === true || result.uncoveredLines !== undefined;
    const paths = [...new Set(files)].sort();
    const scopeDigest = Bun.SHA256.hash(
      JSON.stringify([scope, paths, coverage]),
      "hex",
    );
    const prior = this.latest.get(scopeDigest);
    const signature = JSON.stringify([
      revision,
      generation,
      status,
      workspaceStatus,
      verifiedGeneration,
      pending,
      providers,
      reason,
    ]);
    if (prior?.signature === signature && !this.dirty.size) return;
    const failed = status === "FAIL" || (status !== "PASS" && !!prior?.failed);
    const transition =
      status === "PASS"
        ? prior?.failed
          ? "resolution"
          : "pass"
        : status === "FAIL"
          ? "failure"
          : status === "STALE"
            ? "stale"
            : "unavailable";
    this.dirty.clear();
    this.latest.delete(scopeDigest);
    if (this.latest.size >= 128)
      this.latest.delete(this.latest.keys().next().value!);
    this.latest.set(scopeDigest, { signature, failed });
    const affectedFiles = [
      ...new Set(paths.flatMap((file) => this.affected.get(file) ?? [])),
    ];
    for (const file of paths) this.affected.delete(file);
    this.emit(
      {
        affectedFiles,
        id,
        ownerId: ownerId ?? this.ownerId,
        revision,
        generation,
        verifiedGeneration,
        status,
        workspaceStatus,
        scope,
        selected,
        executed,
        providersReused,
        pending,
        providers,
        coverage,
        scopeDigest,
        transition,
        selectionReason,
      },
      paths,
    );
  }

  private emit(result: Reply, files: string[]) {
    const sequence = ++this.sequence;
    const event = {
      ownerId: this.ownerId,
      ...result,
      sequence,
      changeId: this.ownerId + ":" + sequence,
    };
    for (const listener of this.listeners) {
      try {
        listener(event, files);
      } catch {
        /* A broken subscriber cannot fail verification. */
      }
    }
  }
}
