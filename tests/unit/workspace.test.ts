import { expect, test } from "bun:test";
import {
  createInventory,
  type InventoryIO,
  type Snapshot,
} from "../../packages/guardian/src/workspace/inventory";
import {
  affected,
  createIndex,
  index,
} from "../../packages/guardian/src/workspace/graph";
import { observeChanges } from "../../packages/guardian/src/workspace/watcher";

function memory() {
  const files = new Map<
    string,
    { text: string; version: bigint; inode: bigint }
  >();
  const put = (path: string, text: string, version = 1n, inode = 1n) =>
    files.set(path, { text, version, inode });
  const io: InventoryIO = {
    list(directory) {
      const prefix = directory ? directory + "/" : "";
      const entries = new Map<
        string,
        { name: string; directory: boolean; file: boolean }
      >();
      for (const path of files.keys())
        if (path.startsWith(prefix)) {
          const rest = path.slice(prefix.length);
          const [name] = rest.split("/");
          entries.set(name, {
            name,
            directory: rest.includes("/"),
            file: !rest.includes("/"),
          });
        }
      return [...entries.values()];
    },
    stat(path) {
      const f = files.get(path)!;
      return {
        dev: 1n,
        ino: f.inode,
        size: BigInt(f.text.length),
        mtimeNs: f.version,
        ctimeNs: f.version,
      };
    },
    read(path) {
      return new TextEncoder().encode(files.get(path)!.text);
    },
  };
  return { files, put, io };
}
test("inventory reconciles metadata and membership without rereading unchanged inputs", () => {
  const f = memory();
  f.put("a.ts", "aa");
  f.put("a.test.ts", "test");
  f.put("node_modules/no.ts", "ignored");
  const inventory = createInventory("/", f.io);
  const a = inventory.scan();
  expect(a.tests).toEqual(["a.test.ts"]);
  expect(a.files.size).toBe(2);
  expect(inventory.scan().fingerprint).toBe(a.fingerprint);
  expect(inventory.changedSinceScan("a.ts")).toBe(false);
  expect(inventory.metrics.reads).toBe(2);
  f.put("a.ts", "bb", 2n);
  expect(inventory.changedSinceScan("a.ts")).toBe(true);
  const b = inventory.scan();
  expect(b.fingerprint).not.toBe(a.fingerprint);
  expect(a.sources!.get("a.ts")).toBe("aa");
  f.put("a.ts", "cc", 2n, 2n);
  expect(inventory.scan().sources!.get("a.ts")).toBe("cc");
  f.files.delete("a.test.ts");
  expect(inventory.scan().tests).toEqual([]);
  f.put("a.test.ts", "new", 3n, 3n);
  expect(inventory.scan().tests).toEqual(["a.test.ts"]);
  inventory.invalidate("a.ts");
  const reads = inventory.metrics.reads;
  inventory.scan();
  expect(inventory.metrics.reads).toBe(reads + 1);
});
test("CLI inputs are discovered without scanning unrelated generated trees", () => {
  const f = memory();
  f.put("bin/cli.ts", "export {};");
  f.put("bin/tools/cli.ts", "export {};");
  f.put("pkg/bin/cli.ts", "export {};");
  f.put("bin/mcp-lsp-bridge", "binary");
  f.put("bin/benchmarks/results.json", "{}");
  f.put("pkg/dist/out.js", "generated");
  f.put("pkg/build/out.js", "generated");
  f.put("pkg/node_modules/a/index.js", "installed");
  const visited: string[] = [];
  const inventory = createInventory("/", {
    ...f.io,
    list: (path) => {
      visited.push(path);
      return f.io.list(path);
    },
  });
  expect([...inventory.scan().files.keys()]).toEqual([
    "bin/cli.ts",
    "bin/tools/cli.ts",
    "pkg/bin/cli.ts",
  ]);
  expect(visited).toEqual(["", "bin", "bin/tools", "pkg", "pkg/bin"]);
});

test("coarse timestamps never reuse a content digest", () => {
  const f = memory();
  f.put("a.ts", "aa", 1000000n);
  const inventory = createInventory("/", f.io);
  inventory.scan();
  f.put("a.ts", "bb", 1000000n);
  expect(inventory.scan().sources!.get("a.ts")).toBe("bb");
  expect(inventory.metrics.cacheHits).toBe(0);
});
function disk(sources: Record<string, string>): Snapshot {
  const entries = Object.entries(sources);
  return {
    fingerprint: JSON.stringify(entries),
    files: new Map(
      entries.map(([p, s]) => [p, Bun.SHA256.hash(s, "hex")] as const),
    ),
    tests: entries.map(([p]) => p).filter((p) => p.endsWith(".test.ts")),
    sources: new Map(entries),
  };
}
test("incremental graph parses only changed imports and keeps old reverse consumers immutable", () => {
  const incremental = createIndex("/");
  const build = Object.assign(
    (snapshot: Snapshot) => {
      const result = incremental(snapshot);
      expect([...result.edges].sort()).toEqual(
        [...index("/", snapshot).edges]
          .map(([path, ids]): [string, string[]] => [path, ids.sort()])
          .sort(),
      );
      expect([...result.uncertain].sort()).toEqual(
        [...index("/", snapshot).uncertain].sort(),
      );
      return result;
    },
    { metrics: incremental.metrics },
  );
  const a = disk({
    "a.ts": "export const x=1;",
    "b.ts": "export const x=2;",
    "x.test.ts": "import './a';",
    "y.test.ts": "import './b';",
  });
  const old = build(a);
  expect(build(a)).toBe(old);
  expect(build.metrics.parsed).toBe(4);
  const next = build(
    disk({ ...Object.fromEntries(a.sources!), "x.test.ts": "import './b';" }),
  );
  expect(build.metrics.parsed).toBe(5);
  expect(old.edges.get("a.ts")).toEqual(["x.test.ts"]);
  expect(next.edges.has("a.ts")).toBe(false);
  expect(
    affected({ changes: ["a.ts"], previous: old, next, tests: a.tests }).ids,
  ).toEqual(["x.test.ts"]);
  expect(affected({ changes: ["b.ts"], next, tests: a.tests }).ids).toEqual([
    "x.test.ts",
    "y.test.ts",
  ]);
});
test("membership and alias revisions revisit cached imports and unresolved candidates", () => {
  const build = createIndex("/");
  let sources = { "x.test.ts": "import './missing';" } as Record<
    string,
    string
  >;
  expect(build(disk(sources)).uncertain.has("x.test.ts")).toBe(true);
  sources = { ...sources, "missing.ts": "export {};" };
  expect(build(disk(sources)).uncertain.size).toBe(0);
  expect(build.metrics.parsed).toBe(2);
  sources = {
    ...sources,
    "tsconfig.json": '{"compilerOptions":{"paths":{"@core":["./missing.ts"]}}}',
    "x.test.ts": "import '@core';",
  };
  expect(build(disk(sources)).edges.get("missing.ts")).toEqual(["x.test.ts"]);
  sources = {
    ...sources,
    "other.ts": "export {};",
    "tsconfig.json": '{"compilerOptions":{"paths":{"@core":["./other.ts"]}}}',
  };
  const graph = build(disk(sources));
  expect(graph.edges.get("other.ts")).toEqual(["x.test.ts"]);
  expect(graph.edges.has("missing.ts")).toBe(false);
  delete sources["other.ts"];
  expect(build(disk(sources)).uncertain.has("x.test.ts")).toBe(true);
});
test("observed ABA transitions advance the fence without scheduling ignored output", () => {
  const paths: (string | undefined)[] = [];
  const events = observeChanges((path) => {
    paths.push(path);
  });
  events.notify("a.ts");
  events.notify("a.ts");
  events.notify("coverage/out.json");
  events.notify(".git/index");
  events.notify("result.log");
  expect(events.epoch).toBe(2);
  expect(paths).toEqual(["a.ts", "a.ts"]);
  events.notify();
  expect(events.epoch).toBe(3);
  expect(paths.at(-1)).toBeUndefined();
});

test("only tracked assets and generated outputs bypass watcher exclusions", () => {
  const f = memory();
  f.put("docs/setup.md", "instructions");
  f.put("docs/notes.md", "example");
  expect(createInventory("/", f.io).scan().files.size).toBe(0);
  const tracked = new Set(["dist/data.js", "docs/notes.md"]);
  const events = observeChanges(undefined, (file) => tracked.has(file));
  for (const file of ["dist/unused.js", "docs/setup.md", ...tracked])
    events.notify(file);
  expect(events.epoch).toBe(2);
});

test("delayed dependency events compare probe metadata before invalidation", () => {
  const f = memory();
  f.put("notes.md", "first");
  const inventory = createInventory("/", f.io);
  const probes = new Map([["notes.md", "1:1:5:1:1"]]);
  expect(inventory.changedSinceScan("notes.md", probes)).toBe(false);
  f.put("notes.md", "other", 2n);
  expect(inventory.changedSinceScan("notes.md", probes)).toBe(true);
});

test("late events already reconciled do not advance the fence", () => {
  const events = observeChanges(() => false);
  events.notify("a.ts");
  expect(events.epoch).toBe(0);
});

test("incremental graph matches fresh indexing across preloads, cycles and dynamic imports", () => {
  const build = createIndex("/");
  const base = {
    "a.ts": "import './b';",
    "b.ts": "import './a';",
    "x.test.ts": "import './a';",
    "y.test.ts": "export {};",
    "setup.ts": "export {};",
  } as Record<string, string>;
  for (const sources of [
    { ...base, "bunfig.toml": 'preload=["./setup.ts"]' },
    { ...base, "bunfig.toml": "preload=[]" },
    { ...base, "a.ts": "export {};" },
    { ...base, "b.ts": "import (globalThis.location.pathname);" },
    { ...base, "a.ts": "export const = ;" },
    { ...base },
  ]) {
    const snapshot = disk(sources),
      result = build(snapshot),
      fresh = index("/", snapshot);
    expect([...result.edges].sort()).toEqual(
      [...fresh.edges]
        .map(([p, ids]): [string, string[]] => [p, ids.sort()])
        .sort(),
    );
    expect([...result.uncertain].sort()).toEqual([...fresh.uncertain].sort());
  }
});

test("symlink redirects change fingerprints and invalidate cached graph resolution", () => {
  const f = memory();
  f.put("a.ts", "export const value=1;");
  f.put("b.ts", "export const value=1;");
  f.put("x.test.ts", "import './current';");
  let target = "a.ts";
  const io: InventoryIO = {
    ...f.io,
    list: (directory) => [
      ...f.io.list(directory),
      ...(directory
        ? []
        : [
            {
              name: "current.ts",
              directory: false,
              file: false,
              symbolic: true,
            },
          ]),
    ],
    link: () => ({ target, directory: false }),
  };
  const inventory = createInventory("/", io),
    build = createIndex("/");
  const a = inventory.scan(),
    previous = build(a);
  expect(a.links!.get("current.ts")).toBe("a.ts");
  expect(previous.edges.get("a.ts")).toEqual(["x.test.ts"]);
  expect(inventory.changedSinceScan("current.ts")).toBe(false);
  target = "b.ts";
  expect(inventory.changedSinceScan("current.ts")).toBe(true);
  const b = inventory.scan(),
    next = build(b);
  expect(b.fingerprint).not.toBe(a.fingerprint);
  expect(next.edges.get("b.ts")).toEqual(["x.test.ts"]);
  expect(previous.edges.get("a.ts")).toEqual(["x.test.ts"]);
});
test("external, ignored and missing symlink targets fail closed", () => {
  const f = memory();
  f.put("a.ts", "export {};");
  let target = "../outside.ts",
    directory = false;
  const io: InventoryIO = {
    ...f.io,
    list: (path) => [
      ...f.io.list(path),
      ...(path
        ? []
        : [
            { name: "alias.ts", directory: false, file: false, symbolic: true },
          ]),
    ],
    link: () => ({ target, directory }),
  };
  for (const value of [
    "../outside.ts",
    "missing.ts",
    "node_modules/hidden.ts",
  ]) {
    target = value;
    expect(() => createInventory("/", io).scan()).toThrow(/symlink input/);
  }
  target = "../outside";
  directory = true;
  expect(() => createInventory("/", io).scan()).toThrow(/symlink input/);
});

test("symlink identity distinguishes observed ABA from delayed directory events", () => {
  const f = memory();
  f.put("real/value.ts", "export {};");
  let identity = "initial";
  const io: InventoryIO = {
    ...f.io,
    list: (dir) => [
      ...f.io.list(dir),
      ...(dir
        ? []
        : [{ name: "current", directory: false, file: false, symbolic: true }]),
    ],
    link: () => ({ target: "real", directory: true, identity }),
  };
  const inventory = createInventory("/", io);
  inventory.scan();
  expect(inventory.changedSinceScan("current")).toBe(false);
  identity = "replaced";
  expect(inventory.changedSinceScan("current")).toBe(true);
  inventory.scan();
  expect(inventory.changedSinceScan("current")).toBe(false);
});
