import { expect, test } from "bun:test";
import { serveMcp } from "../../packages/guardian/mcp-lsp-bridge";

async function exchange(...requests: object[]) {
  const replies: object[] = [];
  async function* input() {
    yield Buffer.from(
      requests
        .map((frame) => JSON.stringify({ jsonrpc: "2.0", ...frame }))
        .join("\n") + "\n",
    );
  }
  const shared = process.env.GUARDIAN_SHARED;
  delete process.env.GUARDIAN_SHARED;
  try {
    await serveMcp(
      input(),
      async (message) => replies.push(message),
      undefined,
      true,
    );
  } finally {
    if (shared !== undefined) process.env.GUARDIAN_SHARED = shared;
  }
  return replies;
}

for (const protocolVersion of [
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
])
  test("legacy handshake " + protocolVersion, async () => {
    const replies = await exchange(
      {
        method: "initialize",
        id: 1,
        params: {
          protocolVersion,
          capabilities: {},
          clientInfo: { name: "fixture", version: "1" },
        },
      },
      { method: "notifications/initialized" },
      { method: "tools/list", id: 2 },
      { method: "resources/list", id: 3 },
      { method: "resources/templates/list", id: 4 },
      { method: "resources/templates/list", id: 5, params: { cursor: "more" } },
      { method: "resources/templates/unknown", id: 6 },
      { method: "resources/subscribe", id: 7, params: { uri: "unknown" } },
      { method: "resources/unsubscribe", id: 8, params: { uri: "unknown" } },
    );
    expect(replies).toHaveLength(8);
    expect(replies[0]).toMatchObject({
      result: {
        protocolVersion,
        capabilities: { tools: {}, resources: { subscribe: true } },
      },
    });
    expect(replies[1]).toMatchObject({
      id: 2,
      result: { tools: expect.any(Array) },
    });
    expect(replies[2]).toMatchObject({
      id: 3,
      result: { resources: expect.any(Array) },
    });
    expect(replies[3]).toMatchObject({
      id: 4,
      result: { resourceTemplates: [] },
    });
    expect(replies[4]).toMatchObject({ id: 5, error: { code: -32602 } });
    expect(replies[5]).toMatchObject({ id: 6, error: { code: -32601 } });
    expect(replies[6]).toMatchObject({ id: 7, error: { code: -32602 } });
    expect(replies[7]).toMatchObject({ id: 8, error: { code: -32602 } });
  });
