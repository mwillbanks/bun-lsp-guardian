import assert from "node:assert/strict";
import { dirname, join, resolve, delimiter } from "node:path";
import {
  openAnalyticsReader,
  readAnalyticsEvents,
} from "../../guardian/src/cli/analytics";
import { openBroker } from "../../opencode-guardian/src/broker";
import { record } from "../../guardian/src/mcp/protocol";
import { scriptedDriver } from "./actors";
import { setupObserver } from "./observe";
import { planPairs, prepareSession } from "./schedule";

// Shared clients disconnect before the owner's asynchronous WAL commit.
async function committedOperations(path: string, requireTrace: boolean) {
  const deadline = AbortSignal.timeout(5000);
  for (;;) {
    deadline.throwIfAborted();
    if (await Bun.file(path).exists()) {
      const rows = readOperations(path, requireTrace);
      if (rows) return rows;
    }
    await Bun.sleep(10);
  }
}
function readOperations(path: string, requireTrace: boolean) {
  const db = openAnalyticsReader(path);
  try {
    if (
      !db
        .query(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='events'",
        )
        .get()
    )
      return;
    assert.equal(
      db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()
        ?.journal_mode,
      "wal",
    );
    const rows = readAnalyticsEvents(db);
    const envelopes = rows.filter((row) => row.operation === "tools/call");
    if (envelopes.length < 2) return;
    assert.equal(new Set(rows.map((r) => r.session)).size, 1);
    assert(
      rows.every((r) => r.dropped === 0 && Number.isFinite(r.ms) && r.ms >= 0),
    );
    const tools = rows.filter((r) => r.operation === "get_status");
    assert.equal(tools.length, 2);
    assert(tools.every((r) => r.outcome === "PASS"));
    if (requireTrace || envelopes.some((row) => row.call_key)) {
      assert.equal(new Set(envelopes.map((row) => row.call_key)).size, 2);
      for (const envelope of envelopes) {
        assert(envelope.call_key);
        assert.equal(envelope.client, "opencode");
        assert.equal(envelope.stage, "transport");
        const verdicts = tools.filter(
          (row) => row.call_key === envelope.call_key,
        );
        assert.equal(verdicts.length, 1);
        assert.equal(verdicts[0]?.stage, "verification");
        assert.equal(verdicts[0]?.client, envelope.client);
      }
    }
    return rows;
  } finally {
    db.close();
  }
}

export async function qualifyTelemetry(
  pair: ReturnType<typeof planPairs>[number],
  enabled: boolean,
  executable: string,
  requireTrace = true,
) {
  assert(pair.scenario === "coverage" || pair.scenario === "transitive");
  const fixture = prepareSession(pair, "guardian");
  try {
    const signal = AbortSignal.timeout(30000);
    const observer = setupObserver(fixture, "telemetry");
    await scriptedDriver.turn({
      fixture,
      arm: "guardian",
      scenario: pair.scenario,
      role: "editor",
      prompt: "",
      signal,
      observer,
    });
    const files = [
      pair.scenario === "coverage" ? "packages/p0/leaf0.test.ts" : "shared.ts",
    ];
    const started = performance.now();
    const broker = await openBroker(
      executable,
      fixture.root,
      {
        HOME: fixture.home,
        PATH: [
          join(fixture.root, "node_modules/.bin"),
          dirname(process.execPath),
          process.env.PATH,
        ].join(delimiter),
        GUARDIAN_SHARED: "1",
        GUARDIAN_TELEMETRY: enabled ? "1" : "0",
        TMPDIR: process.env.TMPDIR,
      },
      signal,
      () => {},
    );
    const setupMs = performance.now() - started;
    const calls = [];
    let coldExecuted: number | undefined;
    let owner: unknown,
      generation: unknown,
      revision: unknown,
      shutdownMs: number;
    try {
      for (const phase of ["cold", "warm"]) {
        const before = performance.now();
        const value = await broker.status(files, false, signal);
        const clientMs = performance.now() - before;
        assert.equal(value.status, "PASS");
        assert.equal(value.scope, "affected");
        assert(!value.scopePending);
        assert(Number.isSafeInteger(value.generation));
        assert.equal(value.generation, value.verifiedGeneration);
        assert(value.ownerId && value.revision && record(value.providers));
        for (const name of ["types", "lint", "tests"]) {
          const p: unknown = value.providers[name];
          assert(record(p), name);
          assert.equal(p.state, "PASS", name);
          assert.equal(p.generation, value.generation, name);
        }
        if (phase === "warm") {
          assert.equal(value.ownerId, owner);
          assert.equal(value.generation, generation);
          assert.equal(value.revision, revision);
          assert.equal(value.executed, 0);
          assert.equal(value.reused, coldExecuted);
        } else {
          assert(typeof value.executed === "number" && value.executed > 0);
          coldExecuted = value.executed;
          assert.equal(value.reused, 0);
        }
        owner = value.ownerId;
        generation = value.generation;
        revision = value.revision;
        calls.push({
          phase,
          clientMs,
          executed: value.executed,
          reused: value.reused,
          providers: value.providers,
        });
      }
    } finally {
      const before = performance.now();
      await broker.close();
      shutdownMs = performance.now() - before;
    }
    const path = join(fixture.home, ".guardian-analytics/events.sqlite");
    if (!enabled) assert.equal(await Bun.file(path).exists(), false);
    return {
      scenario: pair.scenario,
      enabled,
      setupMs,
      calls,
      shutdownMs,
      operations: enabled
        ? await committedOperations(path, requireTrace)
        : null,
    };
  } finally {
    fixture.cleanup();
  }
}

if (import.meta.main) {
  const executable = resolve(import.meta.dir, "../../../bin/mcp-lsp-bridge");
  const pairs = planPairs("pilot", 42);
  for (const scenario of ["coverage", "transitive"]) {
    const pair = pairs.find((p) => p.scenario === scenario)!;
    const baseline = process.argv[2];
    const modes = baseline ? ["off", "prior", "shared"] : ["off", "shared"];
    for (let trial = 0; trial < (baseline ? 6 : 3); trial++) {
      const order = trial >= 3 ? [...modes].reverse() : modes;
      for (let j = 0; j < order.length; j++) {
        const mode = order[(trial + j) % order.length]!;
        console.log(
          JSON.stringify({
            trial,
            mode,
            ...(await qualifyTelemetry(
              pair,
              mode !== "off",
              mode === "prior" ? resolve(baseline!) : executable,
              mode !== "prior",
            )),
          }),
        );
      }
    }
  }
}
