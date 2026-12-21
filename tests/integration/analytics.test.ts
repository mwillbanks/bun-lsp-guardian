import { expect, test } from "bun:test";
import { openAnalyticsReader } from "../../packages/guardian/src/cli/analytics";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createDispatcher } from "../../packages/guardian/src/mcp/dispatch";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  serveShared,
  sharedVerifier,
  ownerEnvironment,
} from "../../packages/guardian/src/lsp/shared";
import {
  startAnalytics,
  startWriter,
  recorder,
} from "../../packages/guardian/src/mcp/telemetry";
test("concurrent standalone clients retain every session on first database open", async () => {
  const home = mkdtempSync(join(tmpdir(), "guardian-first-open-"));
  try {
    const writers = Array.from({ length: 6 }, () =>
      startAnalytics(true, home)!,
    );
    for (const writer of writers) writer.record("ping", "ok", 1);
    const drained = await Promise.all(writers.map((writer) => writer.close()));
    expect(drained).toEqual(writers.map(() => true));
    const db = openAnalyticsReader(
      join(home, ".guardian-analytics/events.sqlite"),
    );
    try {
      expect(db.query("PRAGMA journal_mode").get()).toEqual({
        journal_mode: "wal",
      });
      expect(
        db
          .query(
            "SELECT COUNT(DISTINCT session) sessions,COUNT(*) events,SUM(dropped) dropped FROM events",
          )
          .get(),
      ).toEqual({
        sessions: writers.length,
        events: writers.length,
        dropped: 0,
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test("optional worker bounds its queue and persists only normalized counters", async () => {
  expect(startAnalytics(false)).toBeUndefined();
  const home = mkdtempSync(join(tmpdir(), "guardian-analytics-"));
  try {
    const a = startAnalytics(true, home)!;
    a.record("private path", "secret", 1, 2, {
      executed: 4,
      reused: 2,
      text: "password",
    });
    for (let i = 0; i < 300; i++) a.record("ping", "ok", 1);
    expect(await a.close()).toBe(true);
    expect(await a.close()).toBe(true);
    a.record("ping", "ok", 1);
    const db = openAnalyticsReader(
      join(home, ".guardian-analytics/events.sqlite"),
    );
    try {
      expect(db.query("PRAGMA busy_timeout").get()).toEqual({ timeout: 2500 });
      expect(db.query("pragma journal_mode").get()).toEqual({
        journal_mode: "wal",
      });
      expect(
        db.query("select count(*) as n,sum(dropped) as lost from events").get(),
      ).toEqual({ n: 256, lost: 45 });
      expect(
        db
          .query(
            "select operation,outcome,executed,reused from events order by rowid limit 1",
          )
          .get(),
      ).toEqual({
        operation: "other",
        outcome: "other",
        executed: 4,
        reused: 2,
      });
    } finally {
      db.close();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test("one owner keeps session rows separate and drains only on owner shutdown", async () => {
  const home = mkdtempSync(join(tmpdir(), "guardian-analytics-sharing-"));
  const drained = Promise.withResolvers<boolean>();
  let writers = 0,
    shutdowns = 0;
  expect(ownerEnvironment({ GUARDIAN_TELEMETRY: "1" })).toEqual(
    ownerEnvironment({ GUARDIAN_TELEMETRY: "0" }),
  );
  const owner = await serveShared(
    home,
    async () => ({ status: "PASS" }),
    () => {},
    () => {},
    undefined,
    () => {
      writers++;
      const writer = startWriter(home)!;
      return {
        session: writer.session,
        close() {
          shutdowns++;
          const done = writer.close();
          drained.resolve(done);
          return done;
        },
      };
    },
  );
  if (!owner) throw Error("missing test owner");
  const a = sharedVerifier(home, []),
    b = sharedVerifier(home, []);
  try {
    const signal = AbortSignal.timeout(3000);
    await Promise.all([a.initialize(), b.initialize()]);
    expect(writers).toBe(0);
    recorder(a.analytics).record("get_status", "PASS", 1);
    recorder(b.analytics).record("tools/list", "ok", 2);
    await Promise.all([
      a.request("bunTest/status", {}, signal),
      b.request("bunTest/status", {}, signal),
    ]);
    expect(writers).toBe(1);
    a.close();
    recorder(b.analytics).record("ping", "ok", 3);
    expect(await b.request("bunTest/status", {}, signal)).toMatchObject({
      status: "PASS",
    });
    expect(shutdowns).toBe(0);
    b.close();
    await new Promise<void>((resolve) => owner.server.close(() => resolve()));
    expect(await drained.promise).toBe(true);
    expect(shutdowns).toBe(1);
    const db = openAnalyticsReader(
      join(home, ".guardian-analytics/events.sqlite"),
    );
    try {
      expect(
        db
          .query(
            "select count(*) as n,count(distinct session) as sessions,sum(dropped) as lost from events",
          )
          .get(),
      ).toEqual({ n: 3, sessions: 2, lost: 0 });
    } finally {
      db.close();
    }
  } finally {
    a.close();
    b.close();
    if (owner.server.listening) owner.server.close();
    rmSync(home, { recursive: true, force: true });
  }
});
test("a failed analytics launch leaves the owner's verification socket usable", async () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-writer-failure-"));
  const owner = await serveShared(
    root,
    async () => ({ status: "PASS" }),
    () => {},
    () => {},
    undefined,
    () => {
      throw Error("Worker unavailable");
    },
  );
  if (!owner) throw Error("missing test owner");
  const client = sharedVerifier(root, []);
  try {
    await client.initialize();
    recorder(client.analytics).record("ping", "ok", 0);
    expect(
      await client.request("bunTest/status", {}, AbortSignal.timeout(3000)),
    ).toMatchObject({ status: "PASS" });
  } finally {
    client.close();
    await new Promise<void>((resolve) => owner.server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
test("storage failure disables telemetry without rejecting verification", async () => {
  const home = mkdtempSync(join(tmpdir(), "guardian-storage-"));
  try {
    mkdirSync(join(home, ".guardian-analytics"), { mode: 0o700 });
    writeFileSync(
      join(home, ".guardian-analytics/events.sqlite"),
      "not a SQLite database",
    );
    const a = startAnalytics(true, home)!;
    const replies: object[] = [];
    const dispatcher = createDispatcher({
      analytics: a,
      initialize: () => undefined,
      compact: (value) => value,
      request: async () => ({ status: "PASS" }),
      send: async (message) => replies.push(message),
    });
    await dispatcher.dispatch(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "get_status" },
      }),
      true,
    );
    expect(replies).toMatchObject([
      { id: 1, result: { content: [{ text: '{"status":"PASS"}' }] } },
    ]);
    expect(await a.close()).toBe(false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
