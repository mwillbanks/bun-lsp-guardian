import { expect, test } from "bun:test";
import { OwnerLifetime } from "../../packages/guardian/src/lsp/shared";

test("idle retirement keeps the listener until verification drains and respects a new handoff", async () => {
  const owner = new OwnerLifetime();
  const verification = Promise.withResolvers<void>();
  let closed = false;
  const close = () => {
    closed = true;
  };
  owner.connect();
  expect(owner.disconnect()).toBe(true);
  const retiring = owner.retire(verification.promise, close);
  expect(closed).toBe(false);
  owner.connect();
  expect(owner.disconnect()).toBe(true);
  verification.resolve();
  await retiring;
  expect(closed).toBe(false);

  const last = Promise.withResolvers<void>();
  const drained = owner.retire(last.promise, close);
  expect(closed).toBe(false);
  last.resolve();
  await drained;
  expect(closed).toBe(true);
});

test("a pinned client prevents retirement", async () => {
  const owner = new OwnerLifetime();
  owner.connect();
  owner.connect();
  expect(owner.disconnect()).toBe(false);
  await owner.retire(Promise.resolve(), () => {
    throw Error("closed while pinned");
  });
});
