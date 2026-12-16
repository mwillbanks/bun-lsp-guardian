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
  await serveMcp(input(), async (message) => replies.push(message));
  return replies;
}

test("discovery advertises cache policy, server identity and supported versions", async () => {
  const params = {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  };
  const replies = await exchange(
    { id: 1, method: "server/discover", params },
    { id: 2, method: "tools/list", params },
  );
  expect(replies[0]).toMatchObject({
    result: {
      resultType: "complete",
      supportedVersions: ["2026-07-28", "2025-11-25", "2024-11-05"],
      capabilities: { tools: {} },
      ttlMs: expect.any(Number),
      cacheScope: "private",
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "mcp-lsp-bridge" },
      },
    },
  });
  expect(replies[1]).toMatchObject({
    result: {
      tools: expect.arrayContaining([
        expect.objectContaining({
          name: "get_status",
          outputSchema: expect.any(Object),
        }),
      ]),
      ttlMs: expect.any(Number),
      cacheScope: "private",
    },
  });
});
