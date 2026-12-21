import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { Coordinator } from "../../packages/guardian/src/verification/coordinator";
import type { RunResult } from "../../packages/guardian/src/test/results";

function fixture(importsTest = false, root = "/") {
  let revision = "v1";
  let files = new Map([
    ["a.ts", "a1"],
    ["a.test.ts", "t1"],
    ["b.ts", "b1"],
    ["b.test.ts", "t2"],
  ]);
  const calls: string[][] = [];
  const c = new Coordinator(
    root,
    {
      scan: () => ({
        fingerprint: revision,
        files: new Map(files),
        tests: [...files.keys()].filter((x) => x.endsWith(".test.ts")),
      }),
      graph: () => ({
        edges: new Map([
          ["a.ts", ["a.test.ts"]],
          ["b.ts", ["b.test.ts"]],
          ["a.test.ts", importsTest ? ["b.test.ts"] : []],
        ]),
        uncertain: new Set<string>(),
      }),
      clock: () => 0,
      execute: async (_root, ids, covered) => {
        calls.push(ids);
        return {
          status: "PASS",
          outcomes: new Map(ids.map((id) => [id, "passed"])),
          failures: [],
          report: covered
            ? "SF:a.ts\nDA:1,1\nend_of_record\nSF:b.ts\nDA:1,0\nend_of_record"
            : undefined,
        } as RunResult;
      },
    },
    { hermetic: true },
  );
  return {
    c,
    calls,
    change: (v: string, path?: string, value?: string) => {
      revision = v;
      if (path) {
        if (value === undefined) files.delete(path);
        else files.set(path, value);
      }
    },
  };
}

test("affected status preserves unrelated pending suites and exact rerun semantics", async () => {
  const { c, calls } = fixture();
  const one = await c.verify({
    kind: "status",
    scope: "affected",
    files: ["a.ts"],
  });
  expect(one.testSummary.selected).toBe(1);
  expect(one.workspaceStatus).toBe("UNVERIFIED");
  expect(one.pending).toBe(1);
  expect(
    (await c.verify({ kind: "status", scope: "affected", files: ["a.ts"] }))
      .executedFiles,
  ).toEqual([]);
  await c.verify({ kind: "status", scope: "affected", files: ["b.ts"] });
  expect((await c.verify({ kind: "status" })).executedFiles).toEqual([]);
  await c.verify({ kind: "run" });
  expect(calls).toEqual([
    ["a.test.ts"],
    ["b.test.ts"],
    ["a.test.ts", "b.test.ts"],
  ]);
  await c.close();
});

test("affected tests include consumers while explicit reruns stay exact", async () => {
  const { c, calls, change } = fixture(true);
  await c.verify({ kind: "status" });
  change("v2", "a.test.ts", "changed");
  await c.verify({ kind: "status", scope: "affected", files: ["a.test.ts"] });
  await c.verify({ kind: "run", files: ["a.test.ts"] });
  expect(calls).toEqual([
    ["a.test.ts", "b.test.ts"],
    ["a.test.ts", "b.test.ts"],
    ["a.test.ts"],
  ]);
  await c.close();
});

test("invalid affected scopes never expand into full test execution", async () => {
  const { c, calls } = fixture();
  for (const files of [undefined, [], ["missing.ts"], ["../escape.ts"]])
    expect(
      (await c.verify({ kind: "status", scope: "affected", files })).status,
    ).toBe("ERROR");
  expect(calls).toEqual([]);
  await c.close();
});

test("existing docs skip selection without masking missing or outside paths", async () => {
  const { c, calls } = fixture(false, resolve(import.meta.dir, "../.."));
  const check = (...files: string[]) =>
    c.verify({ kind: "status", scope: "affected", files });
  const skippedTargets = [{ file: "README.md", reason: "non-input" }];
  expect(await check("README.md")).toMatchObject({
    status: "ERROR",
    reason: "No applicable tests",
    selected: 0,
    pending: 2,
    workspaceStatus: "UNVERIFIED",
    verifiedGeneration: null,
    skippedTargets,
  });
  for (const path of ["READMEE.md", "../escape.ts", "dist/missing.js"])
    expect(await check("a.ts", path)).toMatchObject({
      status: "ERROR",
      selected: 0,
      executed: 0,
    });
  expect(await check("README.md", "a.ts")).toMatchObject({
    status: "PASS",
    selected: 1,
    pending: 1,
    skippedTargets,
  });
  expect(calls).toEqual([["a.test.ts"]]);
  await c.close();
});

test("saved deletion selects consumers from the previous graph", async () => {
  const { c, change } = fixture();
  await c.verify({ kind: "status" });
  change("v2", "a.ts");
  const x = await c.verify({
    kind: "status",
    scope: "affected",
    files: ["a.ts"],
  });
  expect(x.selectedFiles).toBeUndefined();
  expect(x.executedFiles).toEqual(["a.test.ts"]);
  expect(x.status).toBe("PASS");
  await c.close();
});

test("prepared generation rejects observed ABA and never caches stale outcomes", async () => {
  const { c, calls, change } = fixture();
  const prepared = c.prepare();
  change("v2", "a.ts", "a2");
  c.prepare();
  change("v1", "a.ts", "a1");
  c.prepare();
  const x = await c.verify({
    kind: "status",
    preparedGeneration: prepared.generation,
  });
  expect(x.status).toBe("STALE");
  expect(x.verifiedGeneration).toBe(null);
  expect(calls).toEqual([]);
  await c.close();
});

test("hermetic coverage reuses complete exact-suite evidence and forced runs bypass", async () => {
  const { c, calls, change } = fixture();
  const request = { kind: "coverage", files: ["a.ts"] } as const;
  const one = await c.verify({ ...request, files: [...request.files] });
  const two = await c.verify({ ...request, files: [...request.files] });
  expect(two.executedFiles).toEqual([]);
  expect(two.uncoveredLines).toEqual(one.uncoveredLines);
  expect(two.reused).toBe(1);
  change("v2", "a.ts", "a2");
  await c.verify({ ...request, files: [...request.files] });
  change("v1", "a.ts", "a1");
  expect(
    (await c.verify({ ...request, files: [...request.files] })).executedFiles,
  ).toEqual([]);
  await c.verify({ kind: "run", files: ["a.ts"] });
  expect(calls.length).toBe(3);
  await c.close();
});

test("coverage without hermetic declaration executes each request", async () => {
  const f = fixture();
  // Fresh coordinators default to non-hermetic; explicit fixture declaration does not leak.
  const c = new Coordinator(
    "/",
    {
      scan: () => ({
        fingerprint: "v",
        files: new Map([["a.test.ts", "v"]]),
        tests: ["a.test.ts"],
      }),
      graph: () => ({ edges: new Map(), uncertain: new Set() }),
      clock: () => 0,
      execute: async () => {
        f.calls.push(["a.test.ts"]);
        return {
          status: "PASS",
          outcomes: new Map([["a.test.ts", "passed"]]),
          failures: [],
          report: "SF:a.ts\nDA:1,1\nend_of_record",
        };
      },
    },
    { hermetic: false },
  );
  await c.verify({ kind: "coverage" });
  await c.verify({ kind: "coverage" });
  expect(f.calls.length).toBe(2);
  await c.close();
  await f.c.close();
});

test("unrelated failures stay visible without failing an affected passing scope", async () => {
  let phase = 0;
  const c = new Coordinator("/", {
    scan: () => ({
      fingerprint: "v",
      files: new Map([
        ["a.test.ts", "a"],
        ["b.test.ts", "b"],
      ]),
      tests: ["a.test.ts", "b.test.ts"],
    }),
    graph: () => ({ edges: new Map(), uncertain: new Set() }),
    clock: () => 0,
    execute: async (_root, ids) => ({
      status: phase++ === 0 ? "FAIL" : "PASS",
      outcomes: new Map(
        ids.map((id) => [id, id === "b.test.ts" ? "failed" : "passed"]),
      ),
      failures: ids.includes("b.test.ts")
        ? [{ file: "b.test.ts", line: 1, test: "bad", message: "bad" }]
        : [],
    }),
  });
  const bad = await c.verify({
    kind: "status",
    scope: "affected",
    files: ["b.test.ts"],
  });
  expect(bad.status).toBe("FAIL");
  const good = await c.verify({
    kind: "status",
    scope: "affected",
    files: ["a.test.ts"],
  });
  expect(good.status).toBe("PASS");
  expect(good.workspaceStatus).toBe("FAIL");
  expect(good.failingTests).toEqual([]);
  expect((await c.verify({ kind: "status" })).status).toBe("FAIL");
  await c.close();
});

test("invalidated execution cannot publish or reuse evidence after observed ABA", async () => {
  const start = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  const c = new Coordinator(
    "/",
    {
      scan: () => ({
        fingerprint: "same",
        files: new Map([["a.test.ts", "v"]]),
        tests: ["a.test.ts"],
      }),
      graph: () => ({ edges: new Map(), uncertain: new Set() }),
      clock: () => 0,
      execute: async () => {
        calls++;
        start.resolve();
        await release.promise;
        return {
          status: "PASS",
          outcomes: new Map([["a.test.ts", "passed"]]),
          failures: [],
        };
      },
    },
    { hermetic: true },
  );
  const first = c.verify({ kind: "status" });
  await start.promise;
  c.invalidate("a.test.ts");
  release.resolve();
  expect((await first).status).toBe("STALE");
  expect((await c.verify({ kind: "status" })).status).toBe("PASS");
  expect(calls).toBe(2);
  await c.close();
});

test("hermetic cache keys include environment, preload, exact suites and coverage mode", async () => {
  let revision = "v1",
    env = "one",
    calls = 0;
  let files = new Map([
    ["a.test.ts", "a"],
    ["b.test.ts", "b"],
    ["setup.ts", "s1"],
  ]);
  const c = new Coordinator(
    "/",
    {
      scan: () => ({
        fingerprint: revision,
        files: new Map(files),
        tests: ["a.test.ts", "b.test.ts"],
      }),
      graph: () => ({ edges: new Map(), uncertain: new Set() }),
      clock: () => 0,
      execute: async (_root, ids, covered) => {
        calls++;
        return {
          status: "PASS",
          outcomes: new Map(ids.map((id) => [id, "passed"])),
          failures: [],
          report: covered ? "SF:a.ts\nDA:1,1\nend_of_record" : undefined,
        };
      },
    },
    { hermetic: true, environment: () => ({ FIXTURE: env }) },
  );
  await c.verify({ kind: "coverage", files: ["a.test.ts"] });
  await c.verify({ kind: "coverage", files: ["a.test.ts"] });
  expect(calls).toBe(1);
  env = "two";
  await c.verify({ kind: "coverage", files: ["a.test.ts"] });
  expect(calls).toBe(2);
  revision = "v2";
  files.set("setup.ts", "s2");
  await c.verify({ kind: "coverage", files: ["a.test.ts"] });
  expect(calls).toBe(3);
  await c.verify({ kind: "coverage", files: ["a.test.ts", "b.test.ts"] });
  expect(calls).toBe(4);
  // A normal test outcome is not instrumentation evidence.
  await c.verify({ kind: "run", files: ["b.test.ts"] });
  await c.verify({ kind: "coverage", files: ["b.test.ts"] });
  expect(calls).toBe(6);
  await c.close();
});

test("cancelled and failed coverage never become successful instrumentation evidence", async () => {
  let calls = 0;
  const start = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const c = new Coordinator(
    "/",
    {
      scan: () => ({
        fingerprint: "v",
        files: new Map([["a.test.ts", "a"]]),
        tests: ["a.test.ts"],
      }),
      graph: () => ({ edges: new Map(), uncertain: new Set() }),
      clock: () => 0,
      execute: async () => {
        const number = ++calls;
        if (number === 1) {
          start.resolve();
          await release.promise;
        }
        return {
          status: number === 2 ? "FAIL" : "PASS",
          outcomes: new Map([
            ["a.test.ts", number === 2 ? "failed" : "passed"],
          ]),
          failures:
            number === 2
              ? [{ file: "a.test.ts", test: "bad", line: 1, message: "bad" }]
              : [],
          report: "SF:a.ts\nDA:1,1\nend_of_record",
        };
      },
    },
    { hermetic: true },
  );
  const abort = new AbortController();
  const first = c.verify({ kind: "coverage", signal: abort.signal });
  await start.promise;
  abort.abort();
  await expect(first).rejects.toThrow();
  release.resolve();
  expect((await c.verify({ kind: "coverage" })).status).toBe("FAIL");
  expect((await c.verify({ kind: "coverage" })).status).toBe("PASS");
  expect(calls).toBe(3);
  await c.close();
});

test("identical queued hermetic coverage executes only one subprocess", async () => {
  const start = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let calls = 0;
  const c = new Coordinator(
    "/",
    {
      scan: () => ({
        fingerprint: "v",
        files: new Map([["a.test.ts", "a"]]),
        tests: ["a.test.ts"],
      }),
      graph: () => ({ edges: new Map(), uncertain: new Set() }),
      clock: () => 0,
      execute: async () => {
        calls++;
        start.resolve();
        await release.promise;
        return {
          status: "PASS",
          outcomes: new Map([["a.test.ts", "passed"]]),
          failures: [],
          report: "SF:a.ts\nDA:1,1\nend_of_record",
        };
      },
    },
    { hermetic: true },
  );
  const first = c.verify({ kind: "coverage" });
  await start.promise;
  const second = c.verify({ kind: "coverage" });
  release.resolve();
  expect((await first).status).toBe("PASS");
  expect((await second).reused).toBe(1);
  expect(calls).toBe(1);
  await c.close();
});

test("attributed test failures retain FAIL when runner also reports a reason", async () => {
  const c = new Coordinator("/", {
    scan: () => ({
      fingerprint: "v",
      files: new Map([["a.test.ts", "a"]]),
      tests: ["a.test.ts"],
    }),
    graph: () => ({ edges: new Map(), uncertain: new Set() }),
    clock: () => 0,
    execute: async () => ({
      status: "FAIL",
      reason: "Incomplete JUnit report",
      outcomes: new Map([["a.test.ts", "failed"]]),
      failures: [{ file: "a.test.ts", line: 1, test: "bad", message: "bad" }],
    }),
  });
  expect(
    (
      await c.verify({
        kind: "status",
        scope: "affected",
        files: ["a.test.ts"],
      })
    ).status,
  ).toBe("FAIL");
  await c.close();
});
