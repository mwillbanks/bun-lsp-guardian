import { expect, test } from "bun:test";
import { delta, toolBlock, chooseDelivery } from "./delivery";
test("prefer only one lane", () => {
  expect(chooseDelivery(true, true)).toBe("events");
  expect(chooseDelivery(false, true)).toBe("resources");
  expect(chooseDelivery(false, false)).toBe("pull");
});
test("emit only validated, current, relevant receipts", () => {
  const change = {
    revision: "a".repeat(64),
    id: "a".repeat(16),
    status: "PASS",
    scope: "affected",
    selected: 2,
    workspaceStatus: "UNVERIFIED",
    roles: ["reviewer"],
  };
  expect(delta(change, "editor", change.revision)).toBeUndefined();
  expect(delta(change, "reviewer", "b".repeat(64))).toBeUndefined();
  expect(delta(change, "reviewer", change.revision, change.id)).toBeUndefined();
  expect(
    delta(
      { ...change, status: "PASS\nmalformed" },
      "reviewer",
      change.revision,
    ),
  ).toBeUndefined();
  for (const invalid of [
    { historical: true },
    { expired: true },
    { selected: 0 },
    { generation: 2, verifiedGeneration: 1 },
  ])
    expect(
      delta({ ...change, ...invalid }, "reviewer", change.revision),
    ).toBeUndefined();
  expect(
    delta({ ...change, pending: 17 }, "reviewer", change.revision)?.text,
  ).toContain("workspace partial; 17 pending");
  expect(
    delta(
      { ...change, workspaceStatus: "FAIL", pending: 0 },
      "reviewer",
      change.revision,
    )?.text,
  ).toContain("workspace failed; 0 pending");
});
test("count text blocks after projection, never hidden metadata", () => {
  const item = toolBlock("x", {
    type: "content",
    value: [
      { type: "text", text: "ok" },
      { type: "text", text: "Exit code: 1" },
    ],
  });
  expect(item?.bytes).toBe(15);
  const value = { error: "missing file", content: [] };
  expect(toolBlock("x", { type: "error", value })?.bytes).toBe(
    Buffer.byteLength(JSON.stringify(value)),
  );
  expect(toolBlock("x", { type: "image" })).toBeUndefined();
});
