import { setTimeout as delay } from "node:timers/promises";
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
  private incarnation = 0;
  private ready?: Promise<void>;
  private watches = new Set<() => void>();
  private lifetime?: AbortController;
  private recovering = false;
  private affected = new Map<string, string[]>();
  private affectedOverflow = false;
  constructor(
    private ownerId: string = crypto.randomUUID(),
    private start?: (signal: AbortSignal) => Promise<void>,
  ) {}

  get epoch() {
    return this.incarnation;
  }

  async prepare(signal: AbortSignal) {
    signal.throwIfAborted();
    const leave = () => {
      signal.removeEventListener("abort", leave);
      this.watches.delete(leave);
      if (this.watches.size) return;
      this.lifetime?.abort();
      this.lifetime = undefined;
      this.ready = undefined;
    };
    this.watches.add(leave);
    signal.addEventListener("abort", leave, { once: true });
    this.lifetime ??= new AbortController();
    try {
      await this.ensureReady(this.lifetime.signal);
    } catch (error) {
      leave();
      throw error;
    }
  }

  private ensureReady(signal: AbortSignal) {
    if (!this.ready && this.start) {
      const ready = this.start(signal).catch((error) => {
        if (this.ready === ready) this.ready = undefined;
        throw error;
      });
      this.ready = ready;
    }
    return this.ready;
  }

  close() {
    for (const leave of this.watches) leave();
  }

  disconnect() {
    this.incarnation++;
    this.generation = -1;
    this.latest.clear();
    this.affected.clear();
    this.affectedOverflow = false;
    this.dirty.clear();
    this.ready = undefined;
    if (this.listeners.size)
      this.emit({ transition: "gap", status: "STALE" }, []);
    if (this.start && this.lifetime && !this.recovering) void this.recover();
  }

  private async recover() {
    this.recovering = true;
    try {
      // Let the closing session finish rejecting requests before restarting.
      await Promise.resolve();
      while (this.lifetime) {
        const { signal } = this.lifetime;
        const shared = this.ready;
        try {
          const attempt = shared ?? this.ensureReady(signal);
          await attempt;
          if (attempt === this.ready) return;
        } catch {
          // A joining client can start preparation first. Give existing watches
          // their own retry before backing off on recovery failures.
          if (!shared && !signal.aborted)
            await delay(2000, undefined, { signal }).catch(() => {});
        }
      }
    } finally {
      this.recovering = false;
    }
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
        this.affectedOverflow = false;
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
    if (file && affectedFiles) {
      if (this.affected.size < 256 || this.affected.has(file))
        this.affected.set(file, affectedFiles);
      else if (affectedFiles.length) this.affectedOverflow = true;
    }
    if (this.dirty.has(file ?? "")) return;
    // Bound duplicate suppression, not the paths delivered to subscribers.
    if (this.dirty.size < 256) this.dirty.add(file ?? "");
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
    // Untracked dependencies may belong to any later scope until reset.
    if (this.affectedOverflow && paths.some((file) => !this.affected.has(file)))
      this.emit(
        {
          ownerId: ownerId ?? this.ownerId,
          transition: "gap",
          status: "STALE",
        },
        [],
      );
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
