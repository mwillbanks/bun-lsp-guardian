import { expect, test } from "bun:test";
import { createDispatcher } from "../../packages/guardian/src/mcp/dispatch";
import { serveMcp } from "../../packages/guardian/mcp-lsp-bridge";
import {
  modernVersion,
  supportedVersions,
} from "../../packages/guardian/src/mcp/protocol";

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

test("a duplicate never replaces its in-flight cancellation target", async () => {
  const replies: object[] = [];
  const pending = Promise.withResolvers<Record<string, unknown>>();
  const signals: AbortSignal[] = [];
  const { dispatch, stop } = createDispatcher({
    initialize: () => undefined,
    send: async (message) => replies.push(message),
    compact: (value) => value,
    request: (_method, _args, signal) => {
      signals.push(signal);
      return pending.promise;
    },
  });
  const call = JSON.stringify({
    jsonrpc: "2.0",
    method: "tools/call",
    id: 7,
    params: {
      name: "get_status",
      _meta: {
        "io.modelcontextprotocol/protocolVersion": "2026-07-28",
        "io.modelcontextprotocol/clientCapabilities": {},
      },
    },
  });
  try {
    await dispatch(call);
    await dispatch(call);
    await dispatch(JSON.stringify({ jsonrpc: "2.0", id: 8, method: "ping" }));
    await dispatch(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: 7 },
      }),
    );
    expect(signals).toHaveLength(1);
    expect(signals[0].aborted).toBe(true);
    expect(replies).toMatchObject([
      { id: 7, error: { code: -32600 } },
      { id: 8, result: {} },
    ]);
  } finally {
    pending.resolve({});
    stop();
  }
});

test("version and capabilities are checked independently on every request", async () => {
  const params = (version: string) => ({
    _meta: {
      "io.modelcontextprotocol/protocolVersion": version,
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  });
  const replies = await exchange(
    { id: 1, method: "ping", params: params("2026-07-28") },
    { id: 2, method: "ping", params: params("2099-01-01") },
    { id: 3, method: "server/discover" },
    { id: false, method: "ping" },
    {
      id: 5,
      method: "ping",
      params: {
        _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" },
      },
    },
  );
  expect(replies[0]).toMatchObject({ result: { resultType: "complete" } });
  expect(replies[1]).toMatchObject({
    error: {
      code: -32022,
      data: {
        requested: "2099-01-01",
        supported: expect.arrayContaining(["2026-07-28"]),
      },
    },
  });
  expect(replies[2]).toMatchObject({ error: { code: -32602 } });
  expect(replies[3]).toMatchObject({ id: null, error: { code: -32600 } });
  expect(replies[4]).toMatchObject({ error: { code: -32602 } });
});

test("template pagination rejects every cursor and preserves method errors", async () => {
  const _meta = {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const replies = await exchange(
    { id: 1, method: "resources/list", params: { _meta } },
    ...["resources/list:2", "", null, 2].map((cursor, i) => ({
      id: i + 2,
      method: "resources/templates/list",
      params: { cursor, _meta },
    })),
    { id: 6, method: "resources/templates/unknown", params: { _meta } },
  );
  expect(replies[0]).toMatchObject({
    result: { resources: expect.any(Array) },
  });
  for (const reply of replies.slice(1, 5))
    expect(reply).toMatchObject({ error: { code: -32602 } });
  expect(replies[5]).toMatchObject({ error: { code: -32601 } });
});

for (const version of supportedVersions) {
  test("catalog and tool validation agree for " + version, async () => {
    const replies: object[] = [];
    const calls: object[] = [];
    const historical = { status: "FAIL", diagnostics: [] };
    const { dispatch, stop } = createDispatcher({
      initialize: () => undefined,
      send: async (message) => replies.push(message),
      compact: (value) => value,
      async request(method, args) {
        calls.push({ method, args });
        if (method === "details")
          return args.id === "fixture"
            ? { text: JSON.stringify(historical) }
            : {};
        return { status: "PASS" };
      },
    });
    const modern = version === modernVersion;
    const metadata = modern
      ? {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": modernVersion,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        }
      : {};
    async function ask(method: string, params = {}) {
      await dispatch(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: { ...params, ...metadata },
        }),
        true,
      );
      return replies.pop();
    }
    try {
      if (!modern) await ask("initialize", { protocolVersion: version });
      const list = await ask("tools/list");
      const path = {
        type: "string",
        minLength: 1,
        pattern: expect.any(String),
      };
      const files = { type: "array", items: path };
      expect(list).toMatchObject({
        result: {
          tools: [
            { name: "get_details", inputSchema: { required: ["id"] } },
            {
              name: "get_status",
              inputSchema: {
                properties: {
                  files: { ...files, minItems: 1 },
                  scope: { enum: ["affected"] },
                  brief: { type: "boolean" },
                  compact: { type: "boolean" },
                  baseline: { type: "string" },
                },
                allOf: [
                  {
                    anyOf: [
                      { properties: { scope: false, files: false } },
                      { required: ["scope", "files"] },
                    ],
                  },
                  {
                    anyOf: [
                      { properties: { baseline: false } },
                      {
                        required: ["brief"],
                        properties: { brief: { const: true } },
                      },
                    ],
                  },
                ],
              },
            },
            { name: "get_coverage", inputSchema: { properties: { files } } },
            { name: "force_run", inputSchema: { properties: { files } } },
          ],
        },
      });

      const passes = [
        [{ name: "get_status" }, "bunTest/status", {}],
        [
          {
            name: "get_status",
            arguments: { scope: "affected", files: ["a.ts"], compact: true },
          },
          "bunTest/status",
          { scope: "affected", files: ["a.ts"], compact: true },
        ],
        [
          {
            name: "get_status",
            arguments: { brief: true, baseline: "receipt" },
          },
          "bunTest/status",
          { brief: true, baseline: "receipt", compact: true },
        ],
        [{ name: "get_coverage" }, "bunTest/coverage", {}],
        [
          { name: "get_coverage", arguments: { files: ["a.ts"] } },
          "bunTest/coverage",
          { files: ["a.ts"] },
        ],
        [{ name: "force_run" }, "bunTest/run", {}],
        [
          { name: "force_run", arguments: { files: ["a.ts"] } },
          "bunTest/run",
          { files: ["a.ts"] },
        ],
      ] as const;
      for (const [params, method, args] of passes) {
        expect(await ask("tools/call", params)).toMatchObject({
          result: { content: [{ type: "text", text: '{"status":"PASS"}' }] },
        });
        expect(calls.pop()).toEqual({ method, args });
      }

      const error =
        version === "2024-11-05" || version === "2025-03-26"
          ? { error: { code: -32602 } }
          : { result: { isError: true } };
      for (const [name, args] of [
        ["get_status", { scope: "affected" }],
        ["get_status", { files: ["a.ts"] }],
        ["get_status", { scope: "affected", files: [] }],
        ["get_status", { scope: "affected", files: [" "] }],
        ["get_status", { scope: "affected", files: ["a\0b"] }],
        ["get_status", { baseline: "receipt", brief: false }],
        ["get_status", { brief: "true" }],
        ["get_status", { compact: 1 }],
        ["get_coverage", { files: [false] }],
        ["force_run", { files: [""] }],
        ["get_details", undefined],
      ] as const)
        expect(
          await ask("tools/call", { name, arguments: args }),
        ).toMatchObject(error);
      expect(calls).toEqual([]);

      expect(
        await ask("tools/call", {
          name: "get_details",
          arguments: { id: "fixture" },
        }),
      ).toMatchObject({
        result: {
          content: [{ type: "text", text: JSON.stringify(historical) }],
          ...("result" in error ? { structuredContent: historical } : {}),
        },
      });
      expect(
        await ask("tools/call", {
          name: "get_details",
          arguments: { id: "expired" },
        }),
      ).toMatchObject(error);
      expect(calls).toEqual([
        { method: "details", args: { id: "fixture" } },
        { method: "details", args: { id: "expired" } },
      ]);
    } finally {
      stop();
    }
  });
}
