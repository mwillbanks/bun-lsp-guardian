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
    await serveMcp(input(), async (message) => replies.push(message));
  } finally {
    if (shared !== undefined) process.env.GUARDIAN_SHARED = shared;
  }
  return replies;
}

for (const protocolVersion of ["2024-11-05", "2025-11-25"])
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
      { method: "ping", id: 2 },
    );
    expect(replies).toHaveLength(2);
    expect(replies[0]).toMatchObject({
      result: { protocolVersion, capabilities: { tools: {} } },
    });
    expect(replies[1]).toEqual({ jsonrpc: "2.0", id: 2, result: {} });
  });
