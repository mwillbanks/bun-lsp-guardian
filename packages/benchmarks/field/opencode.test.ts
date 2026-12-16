import { expect, test } from "bun:test";
import { leadPass } from "./session";
test("recognize a leading verdict, not a passing check in a rejection", () => {
  expect(leadPass("**PASS** — verified")).toBe(true);
  expect(leadPass("FAIL: only tests PASS")).toBe(false);
});
import { IsolationError } from "./actors";
import { estimateTokens } from "./delivery";
import { openCodeStream, shellCategory } from "./opencode";
test("separate verification pipelines from source reads", () => {
  expect(shellCategory("cat test:unit")).toBe("other");
  expect(shellCategory("echo tsc")).toBe("other");
  expect(shellCategory("cat file && bun test")).toBe("mixed");
  expect(shellCategory("bun test ./a.test.ts 2>&1 | tail -20")).toBe(
    "verification",
  );
});

function stream(arm: "cli" | "guardian" = "guardian") {
  const statuses: unknown[][] = [];
  return {
    ...openCodeStream({
      role: "editor",
      arm,
      observer: {
        snapshot: () => "revision",
        status: (...args) => {
          statuses.push(args);
        },
      },
    }),
    statuses,
  };
}
const start = { type: "step_start", part: {} };
const end = {
  type: "step_finish",
  part: {
    id: "finish",
    reason: "stop",
    tokens: {
      input: 30,
      output: 8,
      reasoning: 2,
      cache: { read: 20, write: 5 },
    },
  },
};
import { forecast } from "./report";
import { astraShort } from "./cost";
test("retain completed usage once without qualifying an interrupted step", () => {
  const snapshots: import("./usage").Usage[] = [];
  const stream = openCodeStream({
    role: "editor",
    arm: "cli",
    observer: { snapshot: () => "rev", status: () => {} },
    progress: (_, usage) => {
      if (usage) snapshots.push(usage);
    },
  });
  stream.accept(start);
  stream.accept(end);
  stream.accept(end);
  stream.accept(start);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]).toMatchObject({
    input: 55,
    output: 10,
    cachedInput: 20,
    cacheWriteInput: 5,
  });
  expect(stream.finish(1).usage).toBeNull();
  const result = forecast(
    [
      {
        arm: "cli",
        pair: { scenario: "leaf" },
        agentMs: 1,
        graderMs: 1,
        roles: [
          {
            status: "incomplete",
            usage: null,
            progress: { observedUsage: snapshots[0]! },
          },
        ],
      },
    ],
    [],
    astraShort,
  );
  expect(result.knownUsd).toBeCloseTo(0.000698, 8);
  expect(result.pilotUsd).toBeNull();
  expect(result.forecast).toBeNull();
});
const tool = (name: string) => ({
  type: "tool_use",
  part: {
    id: "call",
    tool: "execute",
    state: {
      status: "completed",
      output: "private raw result",
      metadata: {
        content: [{ type: "text", text: '{"status":"PASS"}' }],
        metadata: {
          truncated: true,
          toolCalls: [
            { tool: name, status: "completed", input: { scope: "affected" } },
          ],
        },
      },
    },
  },
});

test("counts delivered projections once and normalizes per-step usage", () => {
  const s = stream();
  s.accept(start);
  s.accept(tool("guardian.get_status"));
  s.accept(tool("guardian.get_status"));
  s.accept({
    ...end,
    part: { ...end.part, id: "first", reason: "tool-calls" },
  });
  s.accept(start);
  s.accept({ type: "text", part: { text: "PASS" } });
  s.accept(end);
  s.accept(end);
  const result = s.finish(0);
  expect(result.status).toBe("complete");
  expect(result.usage).toEqual({
    input: 110,
    cachedInput: 40,
    cacheWriteInput: 10,
    output: 20,
    reasoning: 4,
  });
  expect(result.receipts).toHaveLength(1);
  expect(result.receipts[0]).toMatchObject({
    category: "verification",
    truncated: true,
    tokens: estimateTokens('{"status":"PASS"}'),
  });
  expect(JSON.stringify(result)).not.toContain("private raw result");
  expect(s.statuses).toEqual([
    ["editor", "call", "affected", { status: "PASS" }, "revision"],
  ]);
});

test("counts the delivered exit status separately from raw stdout", () => {
  const s = stream("cli");
  s.accept(start);
  s.accept({
    type: "tool_use",
    part: {
      partID: "shell",
      tool: "shell",
      state: {
        status: "completed",
        input: { command: "bun test" },
        output: "failure",
        metadata: {
          content: [
            { type: "text", text: "failure" },
            { type: "text", text: "Exit code: 1" },
          ],
        },
      },
    },
  });
  s.accept(start);
  expect(s.finish(0).receipts[0]?.tokens).toBe(
    estimateTokens("failure\nExit code: 1"),
  );
});
test("keeps unacknowledged shell results and incomplete usage unknown", () => {
  const s = stream();
  s.accept(start);
  s.accept({
    type: "tool_use",
    part: {
      partID: "shell",
      tool: "shell",
      state: {
        input: { command: "bun test" },
        status: "completed",
        output: "result",
      },
    },
  });
  const result = s.finish(1);
  expect(result.usage).toBeNull();
  expect(result.fallback).toBe(true);
  expect(result.receipts[0]?.tokens).toBeNull();
});

test("distinguishes discovery and rejects foreign MCP calls", () => {
  const s = stream();
  s.accept(tool("search"));
  expect(s.finish(0).receipts[0]?.category).toBe("other");
  expect(() => stream().accept(tool("other.get_status"))).toThrow(
    IsolationError,
  );
  expect(() => stream("cli").accept(tool("guardian.get_status"))).toThrow(
    IsolationError,
  );
});
