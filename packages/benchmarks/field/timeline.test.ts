import { test, expect } from "bun:test";
import { recordDelivery, estimateTokens } from "./delivery";
import { recordStep, reconcileDispatch, type ToolEvidence } from "./timeline";
import { shellCategory } from "./opencode";

const text = '{"status":"PASS"}\nExit code: 0';
function replay(role: "editor" | "reviewer" = "editor") {
  const receipt = recordDelivery({
    recipient: role,
    turn: role,
    deliveryId: "id",
    sourceEventId: "call",
    channel: "mcp",
    category: "verification",
    text,
    truncated: true,
  });
  const tools: ToolEvidence[] = [
    {
      receipt,
      sourceStep: 1,
      aliases: ["call", "part"],
      bytes: Buffer.byteLength(text),
      argumentsTokens: 2,
    },
  ];
  const item = {
    id: "part",
    digest: receipt.digest,
    bytes: Buffer.byteLength(text),
  };
  const rows = [
    { step: 1, items: [] },
    { step: 2, items: [item, item] },
    { step: 3, items: [item] },
  ];
  const steps = [1, 2, 3].map((step) =>
    recordStep({
      role,
      step,
      arm: "guardian",
      fixtureDigest: "fixture",
      revision: "r",
      startMs: step,
      endMs: step + 1,
      usage: {
        input: 100,
        cachedInput: 10,
        cacheWriteInput: 0,
        output: 5,
        reasoning: 1,
      },
    }),
  );
  return { rows, steps, tools };
}
test("deduplicate instrumentation, not later steps or recipients", () => {
  const ids = new Set<string>();
  for (const role of ["editor", "reviewer"] as const) {
    const { rows, steps, tools } = replay(role);
    const result = reconcileDispatch(rows, steps, tools);
    expect(result.dispatchUnknown).toBe(false);
    expect(result.receipts.map((r) => r.tokens)).toEqual([
      estimateTokens(text),
      estimateTokens(text),
    ]);
    for (const r of result.receipts) ids.add(r.deliveryId);
    expect(steps[2]?.deliveries[0]?.repeated).toBe(true);
    expect(JSON.stringify(steps)).not.toContain("PASS");
  }
  expect(ids.size).toBe(4);
});
test("reject unmapped, compacted, mismatched or unmetered dispatch", () => {
  for (const issue of ["missing", "digest", "usage", "compacted"]) {
    const { rows, steps, tools } = replay();
    if (issue === "missing") rows.pop();
    if (issue === "digest") rows[1]!.items[0]!.digest = "other";
    if (issue === "usage") steps[2]!.usage = null;
    if (issue === "compacted") Object.assign(rows[1]!, { compacted: true });
    expect(reconcileDispatch(rows, steps, tools).dispatchUnknown).toBe(true);
  }
});
test("measure projected text independently and keep compound blocks separate", () => {
  const { rows, steps, tools } = replay();
  tools[0]!.receipt.category = "mixed";
  Object.assign(rows[1]!.items[0]!, {
    digest: "a".repeat(64),
    tokens: 9,
    bytes: 40,
  });
  const r = reconcileDispatch(rows, steps, tools);
  expect(r.dispatchUnknown).toBe(false);
  expect(r.receipts.map((x) => [x.category, x.tokens])).toEqual([
    ["compound", 9],
    ["compound", 9],
  ]);
});
test("classify aliases and keep unknown checks unresolved", () => {
  expect(shellCategory("bun run check:types | head")).toBe("verification");
  expect(shellCategory("bun run intent load guardian")).toBe("skill");
  expect(shellCategory("custom-verify")).toBe("mixed");
});
