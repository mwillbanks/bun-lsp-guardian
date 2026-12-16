import { expect, test } from "bun:test";
import { mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  serveShared,
  sharedVerifier,
} from "../../packages/guardian/src/lsp/shared";
import { Interests } from "../../packages/guardian/src/verification/interests";

async function stream(
  verify: Parameters<typeof serveShared>[1],
  interests = new Interests(),
) {
  const entry = mkdtempSync(join(tmpdir(), "guardian-stream-"));
  const owner = await serveShared(
    entry,
    verify,
    () => {},
    () => {},
    interests,
  );
  if (!owner) throw Error("Expected a unique owner");
  const observer = sharedVerifier(entry, []);
  const client = sharedVerifier(entry, []);
  return {
    observer,
    client,
    async [Symbol.asyncDispose]() {
      observer.close();
      client.close();
      await new Promise<void>((resolve) => owner.server.close(() => resolve()));
      rmdirSync(entry);
    },
  };
}

test("passive peers receive one shared automatic check and can unsubscribe independently", async () => {
  let starts = 0;
  const interests = new Interests("owner", async () => {
    starts++;
  });
  const calls: unknown[] = [];
  await using pair = await stream(async (method, args) => {
    calls.push([method, args]);
    return { status: "PASS", generation: calls.length, scope: "affected" };
  }, interests);
  const passive = new AbortController();
  const active = new AbortController();
  const events: unknown[] = [];
  const pass = Promise.withResolvers<void>();
  await pair.observer.subscribe((event, files) => {
    events.push([event.transition, files, event.affectedFiles]);
    if (event.transition === "pass") pass.resolve();
  }, passive.signal);
  expect(starts).toBe(0);
  const filter = { patterns: ["app/*.ts"], dependencies: true };
  const peers: unknown[] = [];
  const received = Promise.withResolvers<void>();
  await pair.client.subscribe(
    (event) => {
      peers.push(event.transition);
      if (event.transition === "pass") received.resolve();
    },
    active.signal,
    filter,
  );
  await pair.client.subscribe(() => {}, active.signal, filter);
  expect(starts).toBe(1);
  interests.invalidate("lib.ts", ["app/main.ts"]);
  interests.invalidate("lib.ts", ["app/main.ts"]);
  await Promise.all([pass.promise, received.promise]);
  expect(calls).toEqual([
    ["bunTest/status", { files: ["lib.ts"], scope: "affected", compact: true }],
  ]);
  expect(events).toEqual([
    ["invalidated", ["lib.ts"], ["app/main.ts"]],
    ["pass", ["lib.ts"], ["app/main.ts"]],
  ]);
  active.abort();
  await pair.client.request(
    "bunTest/status",
    { files: ["other.ts"] },
    passive.signal,
  );
  expect(peers).toEqual(["invalidated", "pass"]);
  passive.abort();
});

test("cancel propagates to running work without dropping the shared channel", async () => {
  const started = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  await using pair = await stream(async (method, _, signal) => {
    if (method === "details") return { id: "retained" };
    signal.addEventListener("abort", () => cancelled.resolve(), { once: true });
    started.resolve();
    await cancelled.promise;
    return { status: "PASS" };
  });
  const request = new AbortController();
  const result = pair.client.request("bunTest/run", {}, request.signal);
  await started.promise;
  request.abort(Error("superseded"));
  await expect(result).rejects.toThrow("superseded");
  await cancelled.promise;
  expect(
    await pair.client.request("details", {}, new AbortController().signal),
  ).toEqual({ id: "retained" });
});

test("owner failure signals a gap without replay and permits a fresh connection", async () => {
  let attempts = 0;
  await using pair = await stream(async () => {
    if (++attempts === 1) throw Error("verification lost");
    return { status: "PASS" };
  });
  const controller = new AbortController();
  const events: unknown[] = [];
  await pair.client.subscribe(
    (event) => events.push(event.transition),
    controller.signal,
  );
  await expect(
    pair.client.request("bunTest/run", {}, controller.signal),
  ).rejects.toThrow("not replayed");
  expect(attempts).toBe(1);
  expect(events).toEqual(["gap"]);
  expect(
    await pair.client.request("bunTest/status", {}, controller.signal),
  ).toMatchObject({ status: "PASS" });
  controller.abort();
  pair.client.close();
  await expect(pair.client.initialize()).rejects.toThrow("client closed");
});
