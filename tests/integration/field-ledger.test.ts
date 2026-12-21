import { expect, test } from "bun:test";
import { join } from "node:path";
import { writeFileSync, statSync } from "node:fs";
import {
  planPairs,
  prepareSession,
} from "../../packages/benchmarks/field/schedule";
import { setupObserver } from "../../packages/benchmarks/field/observe";
import { benchLintArgs } from "../../packages/benchmarks/generate";
import { connect } from "./mcp-client";

test("completed affected suites count even with pending workspace coverage", async () => {
  const pair = planPairs("pilot", 42).find((p) => p.scenario === "coverage")!;
  const f = prepareSession(pair, "guardian");
  try {
    const observer = setupObserver(f, pair.key);
    const client = await connect(f.root, undefined, {
      ...process.env,
      ...observer.env,
      HOME: f.home,
    });
    try {
      const replies = [];
      for (const method of ["get_status", "get_coverage"]) {
        const before = observer.snapshot();
        const args = { files: ["packages/p0/leaf0.ts"] };
        const r = await client.call(
          method,
          method === "get_status"
            ? { ...args, scope: "affected", compact: true }
            : args,
        );
        expect(r.pending).toBeGreaterThan(0);
        replies.push({
          method,
          before,
          result: {
            ...r,
            loadBytes: statSync(join(f.root, "node_modules", ".field-loads"))
              .size,
          },
        });
      }
      for (const row of replies)
        observer.status(
          "editor",
          row.method,
          "affected",
          row.result,
          row.before,
        );
      const ledger = observer.collect();
      expect(ledger.unknown).toBe(0);
      expect(ledger.testProcesses).toBe(2);
      expect(
        ledger.events.filter(
          (e) => e.testProcess && e.outcome === "pass" && !e.pending,
        ),
      ).toHaveLength(2);
      expect(ledger.duplicateSuites).toBe(0);
    } finally {
      await client.close();
    }
  } finally {
    f.cleanup();
  }
}, 60000);
test("filtered loads, edits, failures, script children and native checks", async () => {
  const pair = planPairs("pilot", 42).find((p) => p.scenario === "assertion")!;
  const fixture = prepareSession(pair, "cli");
  try {
    const observer = setupObserver(fixture, pair.key);
    const run = (...cmd: string[]) =>
      Bun.spawnSync(cmd, {
        cwd: fixture.root,
        env: { ...process.env, ...observer.env },
        timeout: 20000,
      });
    expect(run("bun", "test").exitCode).toBe(1);
    expect(run("bun", "test", "./packages/p0/leaf0.test.ts").exitCode).toBe(1);
    expect(observer.collect().duplicateSuites).toBe(1);
    expect(
      run("bun", "test", "--coverage", "./packages/p0/leaf0.test.ts").exitCode,
    ).toBe(1);
    expect(observer.collect().duplicateSuites).toBe(1);
    writeFileSync(
      join(fixture.root, "packages/p0/leaf0.ts"),
      "export const value=1;",
    );
    expect(run("bun", "test", "./packages/p0/leaf0.test.ts").exitCode).toBe(0);
    expect(run("bun", "run", "tsc", "--noEmit").exitCode).toBe(0);
    expect(run("bun", ...benchLintArgs).exitCode).toBe(0);
    const ledger = observer.collect();
    expect(ledger.duplicateSuites).toBe(1);
    expect(ledger.starts).toBe(fixture.total + 5);
    expect(ledger.linterRuns).toBe(1);
    expect(ledger.failures).toBe(3);
    expect(ledger.processFailures).toBe(3);
    expect(
      ledger.events.filter((e) => e.suiteId && e.outcome === "fail"),
    ).toHaveLength(0);
    expect(
      run("bun", "test", "./absent.test.ts", "-t", "private-filter").exitCode,
    ).not.toBe(0);
    const noLoad = observer.collect();
    expect(noLoad.testProcesses).toBe(ledger.testProcesses + 1);
    expect(noLoad.starts).toBe(ledger.starts);
    expect(JSON.stringify(noLoad)).not.toContain("private-filter");
  } finally {
    fixture.cleanup();
  }
}, 60000);
test("Guardian reuses results and rechecks changed work", async () => {
  const pair = planPairs("pilot", 42).find((p) => p.scenario === "assertion")!;
  const fixture = prepareSession(pair, "guardian");
  try {
    const observer = setupObserver(fixture, pair.key);
    const client = await connect(fixture.root, undefined, {
      ...process.env,
      ...observer.env,
      HOME: fixture.home,
    });
    try {
      const lookup = async (id: string) => {
        const before = observer.snapshot();
        const result = await client.call("get_status");
        const evidence = { ...result };
        if (id === "1") delete evidence.fingerprint;
        observer.status("editor", id, "workspace", evidence, before);
        return result;
      };
      expect((await lookup("1")).status).toBe("FAIL");
      const cold = observer.collect();
      expect(cold.starts).toBe(fixture.total + 2);
      expect(cold.unknown).toBe(0);
      await lookup("2");
      expect(observer.collect().starts).toBe(cold.starts);
      writeFileSync(
        join(fixture.root, "packages/p0/leaf0.ts"),
        "export const value=1;",
      );
      expect((await lookup("3")).status).toBe("PASS");
      expect(observer.collect().starts).toBe(cold.starts + 3);
      const result = await client.call("force_run");
      observer.status(
        "editor",
        "4",
        "workspace",
        { ...result, fingerprint: "unconfirmed" },
        observer.snapshot(),
      );
      expect(observer.collect().unknown).toBeGreaterThan(0);
    } finally {
      await client.close();
    }
  } finally {
    fixture.cleanup();
  }
}, 60000);
