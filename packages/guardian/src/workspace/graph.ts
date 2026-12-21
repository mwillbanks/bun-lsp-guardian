import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isBuiltin } from "node:module";
import { resolver } from "./resolver";
import {
  createInventory,
  includeGenerated,
  isCode,
  isConfig,
  outside,
  type Snapshot,
} from "./inventory";

export interface Graph {
  edges: Map<string, string[]>;
  uncertain: Set<string>;
}
export interface ChangeSet {
  changes: string[];
  previous?: Graph;
  next: Graph;
  tests: string[];
}
export function affected({ changes, previous, next, tests }: ChangeSet) {
  const config = changes.find(isConfig);
  if (config)
    return { ids: tests, reason: "configuration or shared setup: " + config };
  const consumers = new Set(changes);
  function expand(queue: Set<string>) {
    for (const id of queue)
      for (const graph of [previous, next])
        for (const consumer of graph?.edges.get(id) ?? [])
          if (!consumers.has(consumer)) {
            consumers.add(consumer);
            queue.add(consumer);
          }
  }
  expand(consumers);
  const fallback = new Set<string>();
  if (changes.length)
    for (const graph of [previous, next])
      for (const id of graph?.uncertain ?? [])
        if (!consumers.has(id)) {
          consumers.add(id);
          fallback.add(id);
        }
  expand(fallback);
  const ids = tests.filter((id) => consumers.has(id));
  const extra = ids.filter((id) => fallback.has(id)).length;
  return {
    ids,
    reason: extra
      ? "reverse dependencies + conservative fallback for uncertain imports: " +
        extra
      : "reverse dependencies",
  };
}

export function index(root: string, snapshot: Snapshot): Graph {
  const edges = new Map<string, string[]>();
  const uncertain = new Set<string>();
  const { lookup, preloads } = resolver(root, snapshot);
  for (const file of preloads) edges.set(file, [...snapshot.tests]);
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  for (const file of snapshot.files.keys()) {
    if (!isCode(file)) continue;
    const path = resolve(root, file);
    const source = snapshot.sources?.get(file) ?? readFileSync(path, "utf8");
    if (/\b(?:import|require)\s*\((?!\s*(?:"[^"]*"|'[^']*')\s*\))/.test(source))
      uncertain.add(file);
    const targets = new Set<string>();
    try {
      for (const { path: spec } of transpiler.scanImports(source)) {
        if (isBuiltin(spec) || spec.startsWith("bun:") || spec === "bun")
          continue;
        try {
          const target = lookup(path, spec, targets);
          if (!target) {
            uncertain.add(file);
            continue;
          }
          if (!snapshot.files.has(target)) {
            if (target.split("/").includes("node_modules")) continue;
            uncertain.add(file);
          }
          targets.add(target);
        } catch {
          uncertain.add(file);
        }
      }
    } catch {
      uncertain.add(file);
    }
    for (const target of targets) {
      const consumers = edges.get(target) ?? [];
      consumers.push(file);
      edges.set(target, consumers);
    }
  }
  return { edges, uncertain };
}

interface ParsedImports {
  digest: string;
  imports: string[];
  uncertain: boolean;
}
export function createIndex(root: string) {
  const parsed = new Map<string, ParsedImports>();
  const dependencies = new Map<string, string[]>();
  const metrics = { parsed: 0, resolved: 0, rebuilds: 0 };
  const transpiler = new Bun.Transpiler({ loader: "tsx" });
  let previous: Snapshot | undefined;
  let graph: Graph | undefined;
  let resolution: ReturnType<typeof resolver>;
  const build = (disk: Snapshot): Graph => {
    if (previous?.fingerprint === disk.fingerprint) return graph!;
    const changed = [
      ...new Set([...(previous?.files.keys() ?? []), ...disk.files.keys()]),
    ].filter((file) => previous?.files.get(file) !== disk.files.get(file));
    const reset =
      !previous ||
      JSON.stringify([...(previous.links ?? [])]) !==
        JSON.stringify([...(disk.links ?? [])]) ||
      changed.some(
        (file) =>
          isConfig(file) || !previous!.files.has(file) || !disk.files.has(file),
      );
    const uncertain = new Set(reset ? [] : graph?.uncertain);
    const edges = new Map<string, string[]>(reset ? [] : graph?.edges);
    if (reset) {
      resolution = resolver(root, disk);
      dependencies.clear();
      metrics.rebuilds++;
    }
    const updates = reset
      ? [...new Set([...parsed.keys(), ...disk.files.keys()])].filter(isCode)
      : changed.filter(isCode);
    const updated = new Set(updates);
    const writable = new Set<string>();
    const dirtyTargets = new Set(
      updates.flatMap((file) => dependencies.get(file) ?? []),
    );
    for (const target of dirtyTargets) {
      const consumers = (edges.get(target) ?? []).filter(
        (id) => !updated.has(id),
      );
      if (consumers.length) edges.set(target, consumers);
      else edges.delete(target);
      writable.add(target);
    }
    const append = (target: string, file: string) => {
      if (!writable.has(target)) {
        edges.set(target, [...(edges.get(target) ?? [])]);
        writable.add(target);
      }
      const consumers = edges.get(target) ?? [];
      consumers.push(file);
      edges.set(target, consumers);
    };
    for (const file of updates) {
      dependencies.delete(file);
      uncertain.delete(file);
      const digest = disk.files.get(file);
      if (digest === undefined) {
        parsed.delete(file);
        continue;
      }
      let imports = parsed.get(file);
      if (imports?.digest !== digest) {
        const source =
          disk.sources?.get(file) ?? readFileSync(resolve(root, file), "utf8");
        const dynamic =
          /\b(?:import|require)\s*\((?!\s*(?:"[^"]*"|'[^']*')\s*\))/.test(
            source,
          );
        metrics.parsed++;
        try {
          imports = {
            digest,
            imports: transpiler.scanImports(source).map((item) => item.path),
            uncertain: dynamic,
          };
        } catch {
          imports = { digest, imports: [], uncertain: true };
        }
        parsed.set(file, imports);
      }
      if (imports.uncertain) uncertain.add(file);
      const targets = new Set<string>();
      for (const spec of imports.imports) {
        if (isBuiltin(spec) || spec.startsWith("bun:") || spec === "bun")
          continue;
        metrics.resolved++;
        try {
          const target = resolution.lookup(resolve(root, file), spec, targets);
          if (!target) {
            uncertain.add(file);
            continue;
          }
          if (!disk.files.has(target)) {
            if (target.split("/").includes("node_modules")) continue;
            uncertain.add(file);
          }
          targets.add(target);
        } catch {
          uncertain.add(file);
        }
      }
      dependencies.set(file, [...targets]);
      for (const target of targets) append(target, file);
    }
    for (const file of resolution.preloads)
      edges.set(
        file,
        [...new Set([...(edges.get(file) ?? []), ...disk.tests])].sort(),
      );
    for (const target of writable) edges.get(target)?.sort();
    previous = disk;
    graph = { edges, uncertain };
    return graph;
  };
  return Object.assign(build, { metrics });
}

// The owner, acceptance adapter and receipt consumers must hash the same
// transitive inputs, including imported assets outside the base inventory.
export function createEffectiveInventory(root: string) {
  const inventory = createInventory(root);
  const build = createIndex(root);
  let tracked = new Set<string>();
  let previous: { disk: Snapshot; graph: Graph } | undefined;
  function reconcile() {
    const base = inventory.scan();
    let disk = includeGenerated(root, base, tracked);
    const presentProbes = disk.probes;
    if (previous && previous.disk.fingerprint === disk.fingerprint)
      return { disk, graph: previous.graph, presentProbes };

    // Rebuild from roots so detached cycles cannot affect the revision.
    // Retain absent probes to detect recreation without indexing missing files.
    const missing = [...tracked].filter((file) => !disk.files.has(file));
    const generated = new Set<string>();
    disk = base;
    let graph = build(disk);
    for (;;) {
      const before = generated.size;
      for (const file of graph.edges.keys()) {
        if (
          !base.files.has(file) &&
          !outside(file) &&
          !file
            .split("/")
            .some((part) => part === "node_modules" || part === ".git")
        )
          generated.add(file);
      }
      if (generated.size === before) break;
      disk = includeGenerated(root, base, generated);
      graph = build(disk);
    }
    tracked = new Set([...generated, ...missing]);
    previous = { disk, graph };
    return { disk, graph, presentProbes };
  }
  return {
    reconcile,
    scan: () => reconcile().disk,
    tracks: (file: string) => tracked.has(file),
    changedSinceScan: inventory.changedSinceScan,
    invalidate: inventory.invalidate,
  };
}
