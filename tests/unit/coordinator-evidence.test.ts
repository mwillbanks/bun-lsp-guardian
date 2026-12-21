import { expect, test } from "bun:test";
import { Evidence } from "../../packages/guardian/src/verification/evidence";
import { Coordinator } from "../../packages/guardian/src/verification/coordinator";
import { Interests } from "../../packages/guardian/src/verification/interests";
import { EvidenceResources } from "../../packages/guardian/src/mcp/resources";
import type { RunResult } from "../../packages/guardian/src/test/results";
const result = (): RunResult => ({
  status: "PASS",
  outcomes: new Map([["a.test.ts", "passed"]]),
  failures: [],
  identities: [{ file: "a.test.ts", test: "a", failed: false }],
});
test("evidence is bounded and does not expose mutable cached outcomes", () => {
  const e = new Evidence(2, 1024);
  e.put("one", result());
  e.put("two", result());
  const first = e.get("one")!;
  first.outcomes.clear();
  first.identities![0].test = "mutated";
  e.put("three", result());
  expect(e.get("two")).toBeUndefined();
  expect(e.get("one")!.outcomes.get("a.test.ts")).toBe("passed");
  expect(e.get("one")!.identities![0].test).toBe("a");
  expect(e.get("three")!.status).toBe("PASS");
});
test("gated generation changes reject stale results and share only matching new work", async () => {
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  let revision = "one";
  const calls: string[][] = [];
  const tests = ["a.test.ts", "b.test.ts"];
  const c = new Coordinator(
    "/",
    {
      scan: () => ({
        fingerprint: revision,
        tests,
        files: new Map(tests.map((id) => [id, revision])),
      }),
      graph: () => ({ edges: new Map(), uncertain: new Set() }),
      clock: () => 0,
      execute: async (_root, ids) => {
        calls.push(ids);
        started.resolve();
        await release.promise;
        return {
          status: "PASS",
          outcomes: new Map(ids.map((id) => [id, "passed"])),
          failures: [],
        };
      },
    },
    { hermetic: true },
  );
  const check = (file: string) =>
    c.verify({ kind: "status", scope: "affected", files: [file] });
  const old = check(tests[0]);
  await started.promise;
  revision = "two";
  const current = c.prepare();
  const first = check(tests[0]),
    matching = check(tests[0]),
    disjoint = check(tests[1]);
  release.resolve();
  expect(await old).toMatchObject({
    status: "STALE",
    verifiedGeneration: null,
  });
  expect(await first).toMatchObject({
    generation: current.generation,
    executed: 1,
    pending: 1,
  });
  expect(await matching).toMatchObject({ reused: 1, executed: 0, pending: 1 });
  expect(await disjoint).toMatchObject({ executed: 1, pending: 0 });
  expect(calls).toEqual([[tests[0]], [tests[0]], [tests[1]]]);
  await c.close();
});

test("interest isolation and receipt retention never turn historical evidence into current results", () => {
  const interests = new Interests("fixture");
  const signal = new AbortController();
  const received: string[] = [];
  for (const name of ["one", "two", "other"])
    interests.attachInterest(
      { patterns: [name === "other" ? "b.ts" : "a.ts"] },
      () => received.push(name),
      signal.signal,
    );
  interests.invalidate("a.ts");
  expect(received).toEqual(["one", "two"]);
  signal.abort();
  const resources = new EvidenceResources();
  const original = {
    status: "FAIL",
    pending: 3,
    workspaceStatus: "FAIL",
    diagnostics: [{ code: 2345 }],
  };
  const saved = resources.save(original);
  const uri = saved.receiptUri!;
  expect(JSON.parse(resources.read(uri)!.contents[0].text)).toMatchObject({
    historical: true,
    pending: 3,
    status: "FAIL",
  });
  for (let i = 0; i < 16; i++) resources.save({ status: "PASS" });
  expect(resources.read(uri)).toBeUndefined();
  expect(resources.read(saved.diagnosticsUri!)).toBeUndefined();
});

test("incomplete coverage cannot populate evidence and reused results require a final runtime fence", async () => {
  let runs = 0;
  const file = "a.test.ts";
  const coordinator = new Coordinator(
    "/",
    {
      scan: () => ({
        fingerprint: "one",
        tests: [file],
        files: new Map([[file, "one"]]),
      }),
      graph: () => ({ edges: new Map(), uncertain: new Set() }),
      clock: () => 0,
      execute: async () => {
        runs++;
        return {
          ...result(),
          report:
            runs === 1 ? "SF:a.ts\nDA:1,1" : "SF:a.ts\nDA:1,1\nend_of_record",
        };
      },
    },
    { hermetic: true },
  );
  try {
    expect(await coordinator.verify({ kind: "coverage" })).toMatchObject({
      status: "ERROR",
      reason: "Incomplete coverage",
      pending: 1,
      verifiedGeneration: null,
    });
    expect(await coordinator.verify({ kind: "coverage" })).toMatchObject({
      status: "PASS",
      pending: 0,
    });
    const probes = ["before", "after"];
    expect(
      await coordinator.verify({
        kind: "status",
        probeRuntime: async () => probes.shift(),
      }),
    ).toMatchObject({ status: "STALE", verifiedGeneration: null });
    expect(probes).toHaveLength(0);
    expect(runs).toBe(2);
  } finally {
    await coordinator.close();
  }
});

test("evidence refuses reports beyond its byte budget", () => {
  const e = new Evidence(2, 64);
  const r = result();
  r.report = "x".repeat(128);
  e.put("large", r);
  expect(e.get("large")).toBeUndefined();
});
