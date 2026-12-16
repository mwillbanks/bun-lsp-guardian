import { expect, test } from "bun:test";
import {
  Workstream,
  resolveEvidence,
  type WorkEvidence,
  type WorkRequest,
} from "../../packages/guardian/src/verification/workstream";
import { ownerEnvironment } from "../../packages/guardian/src/lsp/shared";

test("owner launch ignores observer correlation but preserves verifier inputs", () => {
  const env = { PATH: "/bin", GUARDIAN_TYPES: "on", NODE_ENV: "test" };
  expect(
    ownerEnvironment({
      ...env,
      CODEX_THREAD_ID: "thread",
      OPENCODE_SESSION_ID: "session",
      OPENCODE_MESSAGE_ID: "message",
    }),
  ).toEqual(env);
  expect(ownerEnvironment({ ...env, GUARDIAN_TYPES: "off" })).not.toEqual(env);
});

test("owner exit and new coverage requirements cannot certify a pending close", async () => {
  const gate = Promise.withResolvers<void>();
  const { save, owner, finish, stream } = setup(async (req) => {
    await gate.promise;
    return { ...snapshot, ...req };
  });
  save();
  const pending = finish();
  owner.ownerId = "other";
  gate.resolve();
  expect((await pending).state).toBe("stale");
  expect((await stream.finalize({ ...options, coverage: true })).state).toBe(
    "stale",
  );
});

test("one waiter leaves without cancelling a sibling", async () => {
  const gate = Promise.withResolvers<void>();
  const { save, finish } = setup(async (req) => {
    await gate.promise;
    return { ...snapshot, ...req };
  });
  save();
  const a = new AbortController();
  const first = finish(a.signal);
  const sibling = finish();
  a.abort();
  gate.resolve();
  expect((await Promise.allSettled([first]))[0]?.status).toBe("rejected");
  expect((await sibling).state).toBe("current");
});

const options = {
  workspace: "/a",
  taskId: "task",
  participants: ["one", "two"],
  revision: "v1",
  scope: "affected" as const,
  gates: ["types", "tests"],
  coverage: false,
};
const ref = { ownerId: "owner", generation: 1, inputs: "config:deps:versions" };
const snapshot = {
  ...options,
  ...ref,
  files: ["a.ts", "b.ts"],
  tests: ["suite"],
  status: "PASS" as const,
  force: false,
};
function setup(
  run?: (req: WorkRequest, signal: AbortSignal) => Promise<WorkEvidence>,
) {
  const calls: WorkRequest[] = [];
  const owner = { ...ref };
  const stream = new Workstream(options, {
    current: () => owner,
    run: async (req, signal) => {
      calls.push(req);
      return run ? run(req, signal) : { ...snapshot, ...req, ...owner };
    },
  });
  const save = (path = "a.ts", role = "one") => stream.observe({ role, path });
  const finish = (signal?: AbortSignal) => stream.finalize(options, signal);
  return { calls, owner, stream, save, finish };
}

test("20 saves stay silent until one shared checkpoint and repeated close", async () => {
  const { calls, save, finish, stream } = setup();
  expect((await finish()).state).toBe("idle");
  for (let i = 0; i < 20; i++) save(i % 2 ? "a.ts" : "./b.ts");
  save("a.ts", "two");
  expect(calls).toHaveLength(0);
  expect(stream.files("two")).toEqual(["a.ts"]);
  const results = await Promise.all([finish(), finish()]);
  expect(results.map((r) => r.state)).toEqual(["current", "current"]);
  expect((await finish()).state).toBe("current");
  expect(calls.map((r) => r.files)).toEqual([["a.ts", "b.ts"]]);
  expect((await stream.finalize({ revision: "v2" })).state).toBe("stale");
  await stream.checkpoint("force");
  expect(calls).toHaveLength(2);
});

test("broader receipts require every gate, input, test and path", () => {
  const req = { ...snapshot, files: ["a.ts"] };
  expect(resolveEvidence(req, ref, snapshot)).toBe("current");
  for (const change of [
    { workspace: "/b" },
    { files: ["c.ts"] },
    { tests: ["other"] },
    { scope: "workspace" as const },
    { coverage: true },
    { gates: ["lint"] },
  ]) {
    expect(resolveEvidence({ ...req, ...change }, ref, snapshot)).not.toBe(
      "current",
    );
  }
  for (const change of [
    { ownerId: "restart" },
    { generation: 2 },
    { inputs: "new config" },
  ]) {
    expect(resolveEvidence(req, { ...ref, ...change }, snapshot)).toBe("stale");
  }
  expect(resolveEvidence(req, undefined, snapshot)).toBe("unavailable");
});

test("rename, generated output and deletion accumulate across early feedback", async () => {
  const { stream, save, finish, calls, owner } = setup();
  stream.observe({ path: "new.ts", previousPath: "old.ts", role: "one" });
  await stream.checkpoint("feedback");
  save("generated.ts");
  save("deleted.ts", "two");
  await finish();
  expect(calls[1]?.files).toEqual([
    "deleted.ts",
    "generated.ts",
    "new.ts",
    "old.ts",
  ]);
  owner.ownerId = "restart";
  await finish();
  expect(calls).toHaveLength(3);
});

test("save while checking fences the result and repeated failure needs no repair run", async () => {
  const gate = Promise.withResolvers<void>();
  const { save, finish, calls } = setup(async (req) => {
    await gate.promise;
    return { ...snapshot, ...req, status: "FAIL" };
  });
  save();
  const first = finish();
  save();
  gate.resolve();
  expect((await first).state).toBe("stale");
  expect((await finish()).state).toBe("failed");
  expect((await finish()).state).toBe("failed");
  expect(calls).toHaveLength(2);
});

test("only the last cancellation aborts provider work", async () => {
  const gate = Promise.withResolvers<void>();
  const signals: AbortSignal[] = [];
  const { save, finish } = setup(async (req, signal) => {
    signals.push(signal);
    await gate.promise;
    return { ...snapshot, ...req };
  });
  save();
  const a = new AbortController();
  const b = new AbortController();
  const one = finish(a.signal);
  const two = finish(b.signal);
  a.abort();
  expect(signals[0]?.aborted).toBe(false);
  b.abort();
  expect(signals[0]?.aborted).toBe(true);
  gate.resolve();
  expect((await Promise.allSettled([one, two])).map((r) => r.status)).toEqual([
    "rejected",
    "rejected",
  ]);
});
