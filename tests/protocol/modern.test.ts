import { expect, test } from "bun:test";
import { createDispatcher } from "../../packages/guardian/src/mcp/dispatch";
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
