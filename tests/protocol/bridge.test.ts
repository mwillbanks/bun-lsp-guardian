import { serveMcp } from "../../packages/guardian/mcp-lsp-bridge";
import { expect, test } from "bun:test";
import { frame, Frames } from "../../packages/guardian/src/lsp/client";
import {
  verdict,
  type Evidence,
} from "../../packages/guardian/src/lsp/providers";

test("split Unicode frames retain byte boundaries and arrival order", () => {
  const messages = [2, 1].map((id) => ({ jsonrpc: "2.0", id, result: "🧪" }));
  const bytes = Buffer.concat(messages.map(frame));
  for (let cut = 0; cut <= bytes.length; cut++) {
    const reader = new Frames();
    expect([
      ...reader.push(bytes.subarray(0, cut)),
      ...reader.push(bytes.subarray(cut)),
    ]).toEqual(messages);
  }
});

test("invalid or conflicting framing never completes a request", () => {
  for (const header of [
    "Content-Length: NaN",
    "Content-Length: -1",
    "Content-Length: 2\r\nContent-Length: 5",
    "Content-Length: 9999999999",
    "Content-Type: application/json",
    "Content-Length: 2",
  ]) {
    expect(() => [
      ...new Frames().push(Buffer.from(header + "\r\n\r\n{}")),
    ]).toThrow();
  }
});

function evidence(state: string, required = true): Evidence {
  return { state, required, diagnostics: [], generation: 3, durationMs: 0 };
}

test("required evidence fails closed with deterministic precedence", () => {
  const pass = evidence("PASS");
  expect(verdict([])).toBe("ERROR");
  expect(verdict([pass, evidence("DISABLED", false)])).toBe("PASS");
  expect(verdict([pass, evidence("DISABLED")])).toBe("ERROR");
  const states = ["FAIL", "ERROR", "UNAVAILABLE", "RUNNING", "STALE"];
  for (const [index, expected] of states.entries())
    expect(
      verdict([
        pass,
        ...states
          .slice(index)
          .reverse()
          .map((state) => evidence(state)),
      ]),
    ).toBe(expected);
});

test("MCP recovers after malformed input and preserves split UTF-8 request IDs", async () => {
  const bytes = Buffer.from(
    'bad json\n{"jsonrpc":"2.0","method":"ping","id":"🧪"}\n',
  );
  const cut = bytes.indexOf("🧪") + 1;
  async function* input() {
    yield bytes.subarray(0, cut);
    yield bytes.subarray(cut);
  }
  const replies: object[] = [];
  await serveMcp(input(), async (message) => replies.push(message));
  expect(replies).toEqual([
    {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    },
    { jsonrpc: "2.0", id: "🧪", result: {} },
  ]);
});
