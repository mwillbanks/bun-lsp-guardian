import { expect, test } from "bun:test";
import {
  estimateTokens,
  observeCodex,
  recordDelivery,
  summarizeDeliveries,
} from "../../packages/benchmarks/field/delivery";

const context = {
  recipient: "verifier",
  turn: "1",
  classify: () => "verification" as const,
};
const excerpt = "✓ sentinel 東京\nerror";
const tail = "not delivered".repeat(4000);
const events = [
  { type: "item.started", item: { type: "command_execution", id: "shell" } },
  {
    type: "item.completed",
    item: {
      type: "command_execution",
      id: "shell",
      aggregated_output: "\x1b[31m" + excerpt + "\x1b[0m" + tail,
    },
  },
  ...["compact", "details"].map((id) => ({
    type: "item.completed",
    item: {
      type: "mcp_tool_call",
      id,
      result: { content: [{ type: "text", text: id }] },
    },
  })),
  {
    type: "turn.completed",
    usage: {
      input_tokens: 100,
      cached_input_tokens: 40,
      cache_write_input_tokens: 7,
      output_tokens: 18,
      reasoning_output_tokens: 3,
    },
  },
];

test("raw exec logs do not prove delivery", () => {
  const { receipts, usage } = observeCodex(events, context);
  expect(usage).toEqual({
    input: 100,
    cachedInput: 40,
    cacheWriteInput: 7,
    output: 18,
    reasoning: 3,
  });
  expect(summarizeDeliveries(receipts)).toEqual({
    tokens: null,
    unknown: 3,
    deliveries: 3,
    truncated: null,
  });
});

test("replay matched delivery evidence independently from command and MCP payloads", () => {
  const delivered = new Map([
    ["shell", excerpt],
    ["compact", "compact"],
    ["details", "details"],
  ]);
  const { receipts } = observeCodex(events, {
    ...context,
    delivered(item, raw) {
      expect(raw).toEqual(item.aggregated_output ?? item.result);
      const text = delivered.get(String(item.id));
      return text ? { text, truncated: item.id === "shell" } : null;
    },
  });
  const forward = recordDelivery({
    recipient: "lead",
    turn: "2",
    channel: "forward",
    sourceEventId: "shell",
    deliveryId: "relay",
    category: "verification",
    text: excerpt,
    truncated: false,
  });
  expect(summarizeDeliveries([...receipts, forward, forward])).toEqual({
    deliveries: 4,
    tokens:
      2 * estimateTokens(excerpt) +
      estimateTokens("compact") +
      estimateTokens("details"),
    unknown: 0,
    truncated: estimateTokens(excerpt),
  });
  expect(JSON.stringify(receipts)).not.toContain("sentinel");
  expect(JSON.stringify(receipts)).not.toContain("not delivered");
});

test("explicit delivery IDs distinguish replay from redelivery of one source", () => {
  const shell = events[1];
  const { receipts } = observeCodex(
    ["a", "a", "b"].map((deliveryId) => ({
      ...shell,
      item: { ...shell?.item, deliveryId },
    })),
    {
      ...context,
      delivered: (item) => ({
        text: excerpt,
        truncated: true,
        deliveryId: String(item.deliveryId),
      }),
    },
  );
  expect(summarizeDeliveries(receipts).deliveries).toBe(2);
  expect(receipts.map((r) => r.sourceEventId)).toEqual([
    "shell",
    "shell",
    "shell",
  ]);
});
test("reject late items and repeated turns", () => {
  const start = { type: "turn.started" };
  expect(() => observeCodex([...events, events[1]], context)).toThrow(
    "after turn completion",
  );
  expect(() => observeCodex([start, start], context)).toThrow(
    "single client turn",
  );
  expect(() => observeCodex([...events, start], context)).toThrow(
    "single client turn",
  );
  expect(() =>
    observeCodex([...events, { type: "turn.completed" }], context),
  ).toThrow("single client turn");
});
