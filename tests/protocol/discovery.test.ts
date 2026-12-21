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
  await serveMcp(
    input(),
    async (message) => replies.push(message),
    undefined,
    true,
  );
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
    { id: 3, method: "resources/list", params },
    { id: 4, method: "resources/templates/list", params },
    { id: 5, method: "resources/subscribe", params },
  );
  expect(replies[0]).toMatchObject({
    result: {
      resultType: "complete",
      supportedVersions: [
        "2026-07-28",
        "2025-11-25",
        "2025-06-18",
        "2025-03-26",
        "2024-11-05",
      ],
      capabilities: {
        tools: {},
        resources: {},
        extensions: {
          "io.modelcontextprotocol/skills": { directoryRead: true },
          "io.modelcontextprotocol/events": {},
          "io.modelcontextprotocol/tasks": {},
        },
      },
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
  expect(replies[2]).toMatchObject({
    result: { resources: expect.any(Array) },
  });
  expect(replies[3]).toMatchObject({
    result: {
      resultType: "complete",
      resourceTemplates: [],
      ttlMs: expect.any(Number),
      cacheScope: "public",
      _meta: {
        "io.modelcontextprotocol/serverInfo": { name: "mcp-lsp-bridge" },
      },
    },
  });
  expect(replies[4]).toMatchObject({ error: { code: -32601 } });
});

test("negotiated extensions route advertised requests without starting work", async () => {
  const base = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const _meta = {
    ...base,
    "io.modelcontextprotocol/clientCapabilities": {
      extensions: {
        "io.modelcontextprotocol/skills": {},
        "io.modelcontextprotocol/events": {},
        "io.modelcontextprotocol/tasks": {},
      },
    },
  };
  const cases = [
    [
      "skills/list",
      {},
      { result: { skills: expect.any(Array), nextCursor: "skills/list:2" } },
    ],
    [
      "skills/list",
      { cursor: "skills/list:2" },
      { result: { skills: expect.any(Array) } },
    ],
    [
      "skills/list",
      { cursor: "resources/list:2" },
      { error: { code: -32602 } },
    ],
    [
      "skills/get",
      { uri: "skill://guardian/setup/SKILL.md" },
      { result: { skill: expect.any(Object) } },
    ],
    [
      "resources/directory/read",
      { uri: "skill://guardian" },
      { result: { resources: expect.any(Array) } },
    ],
    [
      "resources/read",
      { uri: "skill://guardian/setup/SKILL.md" },
      { result: { contents: expect.any(Array) } },
    ],
    [
      "resources/list",
      { cursor: "resources/list:2" },
      { result: { resources: expect.any(Array) } },
    ],
    ["tools/list", { cursor: "tools/list:2" }, { error: { code: -32602 } }],
    [
      "events/list",
      {},
      {
        result: {
          events: [
            expect.objectContaining({ name: "guardian.evidence.changed" }),
          ],
        },
      },
    ],
    ["events/list", { cursor: "events/list:2" }, { error: { code: -32602 } }],
    ["events/stream", { name: "unknown" }, { error: { code: -32023 } }],
    ["subscriptions/listen", {}, { error: { code: -32602 } }],
    ["tasks/get", { taskId: "expired" }, { error: { code: -32602 } }],
    ["tasks/cancel", { taskId: "expired" }, { error: { code: -32602 } }],
    ["tasks/update", { taskId: "expired" }, { error: { code: -32602 } }],
  ] as const;
  for (const [method, args, expected] of cases) {
    const replies = await exchange(
      { id: 1, method, params: { ...args, _meta } },
      { id: 2, method, params: { ...args, _meta: base } },
    );
    expect(replies[0]).toMatchObject(expected);
    if (/^(skills\/|resources\/directory|events\/|tasks\/)/u.test(method))
      expect(replies[1]).toMatchObject({ error: { code: -32601 } });
  }
});
