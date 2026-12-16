import { createHash } from "node:crypto";
import type { Arm } from "./contract";
import type { Role } from "../team-score";
import type { Receipt } from "./delivery";
import { isRecord, type Usage } from "./usage";

export interface StepObservation {
  arm: Arm;
  fixtureDigest: string;
  role: Role;
  revision: string;
  step: number;
  startMs: number;
  endMs: number;
  usage: Usage | null;
}
export type StepCost = StepObservation & {
  provider: "openai";
  deliveries: {
    toolCallId: string;
    deliveryId: string;
    tokens: number;
    repeated: boolean;
    category: string;
    durationMs?: number | null;
  }[];
};
export function recordStep(step: StepObservation): StepCost {
  const {
    arm,
    fixtureDigest,
    role,
    revision,
    startMs,
    endMs,
    usage,
    step: index,
  } = step;
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs < 0 ||
    endMs < startMs ||
    !Number.isSafeInteger(index) ||
    index < 1
  )
    throw Error("Invalid step offsets");
  return {
    arm,
    fixtureDigest,
    role,
    revision,
    startMs,
    endMs,
    usage,
    step: index,
    provider: "openai",
    deliveries: [],
  };
}
export interface ToolEvidence {
  durationMs?: number | null;
  classification?: string;
  receipt: Receipt;
  bytes: number;
  sourceStep: number;
  aliases: string[];
  argumentsTokens: number;
}
const hash = (id: string) => createHash("sha256").update(id).digest("hex");
function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}
export function reconcileDispatch(
  rows: unknown[],
  steps: StepCost[],
  tools: ToolEvidence[],
) {
  const aliases = new Map<string, ToolEvidence>(),
    delivered = new Set<ToolEvidence>();
  const receipts: Receipt[] = [];
  let unknown = rows.length !== steps.length || !steps.length;
  for (const tool of tools)
    for (const alias of tool.aliases) {
      if (aliases.has(alias) && aliases.get(alias) !== tool) unknown = true;
      aliases.set(alias, tool);
      aliases.set(hash(alias), tool);
    }
  const sessions = new Set(rows.filter(isRecord).map((r) => r.session));
  if (sessions.size !== 1) unknown = true;
  for (const [index, step] of steps.entries()) {
    const row = rows[index];
    if (
      !step.usage ||
      !isRecord(row) ||
      row.step !== step.step ||
      !Array.isArray(row.items) ||
      row.compacted === true
    ) {
      unknown = true;
      continue;
    }
    if (row.unknown === true) unknown = true;
    const seen = new Set<ToolEvidence>();
    for (const item of row.items) {
      if (!isRecord(item) || typeof item.id !== "string") {
        unknown = true;
        continue;
      }
      const tool = aliases.get(item.id);
      const measured =
        count(item.tokens) &&
        count(item.bytes) &&
        typeof item.digest === "string" &&
        /^[a-f0-9]{64}$/.test(item.digest);
      if (
        !tool ||
        tool.sourceStep >= step.step ||
        tool.receipt.recipient !== step.role ||
        (!measured &&
          (tool.receipt.digest !== item.digest ||
            tool.bytes !== item.bytes ||
            tool.receipt.tokens === null ||
            tool.receipt.category === "mixed"))
      ) {
        unknown = true;
        continue;
      }
      if (seen.has(tool)) continue;
      seen.add(tool);
      const repeated = delivered.has(tool);
      delivered.add(tool);
      const toolCallId = hash(tool.receipt.sourceEventId),
        deliveryId = hash(JSON.stringify([step.role, step.step, toolCallId]));
      const category =
        tool.receipt.category === "mixed"
          ? "compound"
          : (tool.classification ?? tool.receipt.category);
      const tokens = measured ? Number(item.tokens) : tool.receipt.tokens!;
      receipts.push({
        ...tool.receipt,
        visibility: "visible",
        tokens,
        digest: String(item.digest),
        category: category === "compound" ? "compound" : tool.receipt.category,
        turn: String(step.step),
        deliveryId,
        sourceEventId: toolCallId,
      });
      step.deliveries.push(
        {
          toolCallId,
          deliveryId,
          tokens,
          repeated,
          durationMs: repeated ? 0 : (tool.durationMs ?? null),
          category,
        },
        {
          toolCallId,
          deliveryId: deliveryId + "-args",
          tokens: tool.argumentsTokens,
          repeated,
          category: "arguments",
        },
      );
    }
    if (tools.some((t) => t.sourceStep === step.step - 1 && !seen.has(t)))
      unknown = true;
    if (row.injected !== undefined) {
      if (
        typeof row.injected !== "string" ||
        !count(row.injectedTokens) ||
        !count(row.injectedBytes)
      ) {
        unknown = true;
        continue;
      }
      const id = hash(row.injected);
      step.deliveries.push({
        toolCallId: id,
        deliveryId: hash(id + ":" + step.step),
        tokens: row.injectedTokens,
        repeated: false,
        category: "injected",
      });
    }
  }
  return {
    receipts,
    dispatchUnknown: unknown || delivered.size !== tools.length,
  };
}
