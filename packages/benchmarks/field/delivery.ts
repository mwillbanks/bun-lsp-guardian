import { createHash } from "node:crypto";
import { countTokens } from "gpt-tokenizer/encoding/o200k_base";
import { isRecord, readUsage, type Usage } from "./usage";

export type Category =
  | "verification"
  | "arguments"
  | "summary"
  | "skill"
  | "other"
  | "mixed"
  | "compound";
export interface Delivery {
  recipient: string;
  turn: string;
  sourceEventId: string;
  deliveryId: string;
  channel: "shell" | "mcp" | "forward";
  category: Category;
  text: string | null;
  truncated: boolean;
}
export interface Receipt extends Omit<Delivery, "text"> {
  visibility: "visible" | "unknown";
  tokens: number | null;
  tokenizer: string;
  digest: string | null;
}
export type TokenCounter = ((text: string) => number) & { id: string };
export const estimateTokens: TokenCounter = Object.assign(
  (text: string) => countTokens(text, { disallowedSpecial: new Set<string>() }),
  { id: "gpt-tokenizer@4.1.2/o200k_base estimate, not billing" },
);
export function recordDelivery(
  event: Delivery,
  count: TokenCounter = estimateTokens,
): Receipt {
  const {
    recipient,
    turn,
    sourceEventId,
    deliveryId,
    channel,
    category,
    text,
    truncated,
  } = event;
  return {
    recipient,
    turn,
    sourceEventId,
    deliveryId,
    channel,
    category,
    truncated,
    visibility: text === null ? "unknown" : "visible",
    tokens: text === null ? null : count(text),
    tokenizer: count.id,
    digest:
      text === null ? null : createHash("sha256").update(text).digest("hex"),
  };
}

export function summarizeDeliveries(receipts: readonly Receipt[]) {
  const seen = new Map<string, Receipt>();
  let tokens = 0,
    truncated = 0,
    unknown = 0,
    deliveries = 0;
  for (const receipt of receipts) {
    const key = JSON.stringify([
      receipt.recipient,
      receipt.turn,
      receipt.deliveryId,
    ]);
    const prior = seen.get(key);
    if (prior) {
      if (JSON.stringify(prior) !== JSON.stringify(receipt))
        throw new Error("Conflicting delivery evidence");
      continue;
    }
    seen.set(key, receipt);
    if (receipt.category === "mixed") {
      unknown++;
      continue;
    }
    if (receipt.category !== "verification") continue;
    deliveries++;
    if (receipt.tokens === null) {
      unknown++;
      continue;
    }
    tokens += receipt.tokens;
    if (receipt.truncated) truncated += receipt.tokens;
  }
  return {
    deliveries,
    tokens: unknown ? null : tokens,
    truncated: unknown ? null : truncated,
    unknown,
  };
}

interface Context {
  recipient: string;
  turn: string;
  classify: (item: Record<string, unknown>) => Category;
  delivered?: (
    item: Record<string, unknown>,
    raw: unknown,
  ) => { text: string; truncated: boolean; deliveryId?: string } | null;
}

// One exec turn per context. Tool events prove execution, not delivery.
export function observeCodex(
  events: readonly unknown[],
  context: Context,
): { receipts: Receipt[]; usage: Usage | null } {
  const receipts: Receipt[] = [];
  let usage: Usage | null = null;
  let completed = false;
  let started = false;
  for (const event of events) {
    if (!isRecord(event)) throw new Error("Invalid client event");
    if (event.type === "turn.started") {
      if (started || completed || receipts.length)
        throw new Error("Expected a single client turn");
      started = true;
    }
    if (event.type === "turn.completed") {
      if (completed) throw new Error("Expected a single client turn");
      completed = true;
      usage = readUsage(event.usage);
      continue;
    }
    if (event.type !== "item.completed") continue;
    if (completed) throw new Error("Completed item after turn completion");
    const item = event.item;
    if (!isRecord(item)) throw new Error("Missing completed item");
    if (item.type !== "command_execution" && item.type !== "mcp_tool_call")
      continue;
    if (typeof item.id !== "string" || !item.id)
      throw new Error("Missing client call ID");
    const shell = item.type === "command_execution";
    const evidence = context.delivered?.(
      item,
      shell ? item.aggregated_output : item.result,
    );
    receipts.push(
      recordDelivery({
        recipient: context.recipient,
        turn: context.turn,
        sourceEventId: item.id,
        deliveryId: evidence?.deliveryId ?? item.id,
        channel: shell ? "shell" : "mcp",
        category: context.classify(item),
        text: evidence?.text ?? null,
        truncated: evidence?.truncated ?? false,
      }),
    );
  }
  return { receipts, usage };
}
