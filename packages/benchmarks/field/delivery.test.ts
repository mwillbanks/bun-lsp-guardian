import { expect, test } from "bun:test";
import {
  recordDelivery,
  summarizeDeliveries,
  estimateTokens,
  type Delivery,
} from "./delivery";
import { readUsage } from "./usage";
import { redact } from "./redact";

const visible = "✓ failed 測試";
const event: Delivery = {
  recipient: "editor",
  turn: "1",
  deliveryId: "1",
  sourceEventId: "a",
  channel: "shell",
  category: "verification",
  text: visible,
  truncated: true,
};
test("count only visible excerpts per receiving context", () => {
  const receipt = recordDelivery(event);
  const unknown = recordDelivery({ ...event, text: null });
  expect(unknown.tokens).toBeNull();
  expect(summarizeDeliveries([unknown]).tokens).toBeNull();
  const counted = summarizeDeliveries([receipt, receipt]);
  expect(counted.truncated).toBe(estimateTokens(visible));
  const forwarded = recordDelivery({
    ...event,
    recipient: "lead",
    channel: "forward",
  });
  expect(summarizeDeliveries([receipt, forwarded]).deliveries).toBe(2);
  expect(
    summarizeDeliveries([
      receipt,
      recordDelivery({ ...event, deliveryId: "2" }),
    ]).tokens,
  ).toBe(2 * estimateTokens(visible));
  expect(JSON.stringify(receipt)).not.toContain(visible);
});
test("never persist arbitrary nested text", () => {
  expect(
    JSON.stringify(redact({ nested: [{ output: visible }, visible] })),
  ).not.toContain(visible);
});

test("distinguish unreported counters from zero and reject invalid usage", () => {
  const usage = { input_tokens: 2, cached_input_tokens: 1, output_tokens: 1 };
  expect(readUsage(usage)).toEqual({
    input: 2,
    cachedInput: 1,
    output: 1,
    cacheWriteInput: null,
    reasoning: null,
  });
  expect(readUsage({ ...usage, cache_write_input_tokens: -1 })).toBeNull();
  expect(readUsage({ ...usage, cached_input_tokens: 3 })).toBeNull();
});
test("exclude non-verification categories and invalidate mixed evidence", () => {
  for (const category of ["summary", "arguments", "skill", "other"] as const) {
    expect(
      summarizeDeliveries([recordDelivery({ ...event, category })]).tokens,
    ).toBe(0);
  }
  expect(
    summarizeDeliveries([recordDelivery({ ...event, category: "mixed" })])
      .tokens,
  ).toBeNull();
  expect(() =>
    summarizeDeliveries([
      recordDelivery(event),
      recordDelivery({ ...event, text: null }),
    ]),
  ).toThrow("Conflicting");
});
