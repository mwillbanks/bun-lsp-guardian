import {
  analytics,
  openAnalyticsReader,
} from "../../packages/guardian/src/cli/analytics";
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveMcp } from "../../packages/guardian/mcp-lsp-bridge";
import { modernVersion } from "../../packages/guardian/src/mcp/protocol";
import { openBroker } from "../../packages/opencode-guardian/src/broker";

test("bridge negotiates skills and streams connection-local verification receipts", async () => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "guardian-stream-"));
  const settings = {
    GUARDIAN_SHARED: "0",
    HOME: dir,
    GUARDIAN_TELEMETRY: "1",
    GUARDIAN_TYPES: "off",
    GUARDIAN_LINT: "off",
  };
  const previous = { ...process.env };
  try {
    process.chdir(dir);
    Object.assign(process.env, settings);
    writeFileSync(
      "subject.test.ts",
      'import { test, expect } from "bun:test"; test("value", () => expect(1).toBe(1));',
    );
    let id = 0;
    let response = Promise.withResolvers<any>();
    const acknowledged = Promise.withResolvers<object>();
    const skills = { "io.modelcontextprotocol/skills": {} };
    function frame(method: string, params: object, requestId?: number) {
      return Buffer.from(
        JSON.stringify({ jsonrpc: "2.0", method, params, id: requestId }) +
          "\n",
      );
    }
    function modern(params: object, extensions = {}) {
      return {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": modernVersion,
          "io.modelcontextprotocol/clientCapabilities": { extensions },
        },
      };
    }
    async function* request(method: string, params: object) {
      response = Promise.withResolvers<any>();
      yield frame(method, params, ++id);
      const reply = await response.promise;
      expect(reply.id).toBe(id);
      return reply;
    }
    async function* input() {
      for (const method of ["skills/list", "events/list"]) {
        expect((yield* request(method, modern({}))).error.code).toBe(-32601);
      }
      expect(
        (yield* request("skills/list", modern({ cursor: "invalid" }, skills)))
          .error.code,
      ).toBe(-32602);
      const page = (yield* request("skills/list", modern({}, skills))).result;
      expect(page.skills).toHaveLength(2);
      expect(
        (yield* request(
          "resources/read",
          modern({ uri: page.skills[0].uri }, skills),
        )).result.contents[0].text,
      ).toContain("---");
      yield* request("initialize", { protocolVersion: "2025-11-25" });
      const first = (yield* request("tools/call", {
        name: "get_status",
        arguments: { brief: true },
      })).result._meta["guardian/evidence"];
      expect(first.status).toBe("PASS");
      const uri = first.receiptUri;
      expect(uri).toStartWith("guardian://receipt/");
      const receipt = (yield* request("resources/read", modern({ uri })))
        .result;
      expect(receipt.cacheScope).toBe("private");
      expect(JSON.parse(receipt.contents[0].text)).toMatchObject({
        status: "PASS",
        diagnosticsUri: first.diagnosticsUri,
      });
      expect(
        (yield* request("resources/subscribe", { uri: first.diagnosticsUri }))
          .error.code,
      ).toBe(-32602);
      expect((yield* request("resources/subscribe", { uri })).result).toEqual(
        {},
      );
      const second = (yield* request(
        "tools/call",
        modern({
          name: "get_status",
          arguments: { brief: true, baseline: uri },
        }),
      )).result._meta["guardian/evidence"];
      expect(second).toMatchObject({ status: "PASS", added: [], cleared: [] });
      expect(second.receiptUri).not.toBe(uri);
      expect((yield* request("resources/unsubscribe", { uri })).result).toEqual(
        {},
      );
      const listener = ++id;
      yield frame(
        "subscriptions/listen",
        modern({ notifications: { resourceSubscriptions: [uri] } }),
        listener,
      );
      expect(await acknowledged.promise).toMatchObject({
        params: { notifications: { resourceSubscriptions: [uri] } },
      });
      yield frame("notifications/cancelled", { requestId: listener });
      expect((yield* request("ping", {})).result).toEqual({});
    }
    await serveMcp(input(), async (message) => {
      if ("id" in message) response.resolve(message);
      if (
        "method" in message &&
        message.method === "notifications/subscriptions/acknowledged"
      )
        acknowledged.resolve(message);
      return 1;
    });
    const db = openAnalyticsReader(
      join(dir, ".guardian-analytics/events.sqlite"),
    );
    try {
      expect(
        db
          .query(
            "select count(*) as n from events where operation='get_status' and outcome='PASS'",
          )
          .get(),
      ).toEqual({ n: 2 });
      expect(
        db
          .query(
            "select count(*) as n from events where operation='notifications/subscriptions/acknowledged'",
          )
          .get(),
      ).toEqual({ n: 1 });
    } finally {
      db.close();
    }
  } finally {
    process.chdir(cwd);
    for (const key of Object.keys(settings)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    rmSync(dir, { recursive: true, force: true });
  }
});

test.each([
  ["malformed params", null],
  ["unregistered tool", { name: "unregistered" }],
] as const)(
  "persists rejection and EPIPE before the bridge closes: %s",
  async (_case, params) => {
    const dir = mkdtempSync(join(tmpdir(), "guardian-telemetry-epipe-"));
    const settings = {
      GUARDIAN_SHARED: "0",
      HOME: dir,
      GUARDIAN_TELEMETRY: "1",
    };
    const previous = { ...process.env };
    try {
      Object.assign(process.env, settings);
      const input = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            Buffer.from(
              JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "tools/call",
                params,
              }) + "\n",
            ),
          );
        },
      });
      await serveMcp(input, async () => {
        throw Object.assign(Error("test channel closed"), { code: "EPIPE" });
      });
      expect(analytics(dir, ["export"])).toMatchObject([
        { operation: "tools/call", outcome: "error", reason: "invalid-params" },
        { operation: "tools/call", outcome: "error", reason: "disconnected" },
      ]);
      expect(analytics(dir, [])).toMatchObject([
        { events: 2, requests: 1, disconnections: 1 },
      ]);
    } finally {
      for (const key of Object.keys(settings)) {
        if (previous[key] === undefined) delete process.env[key];
        else process.env[key] = previous[key];
      }
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test.each([
  "current",
  "historical",
  "cursor loop",
  "page limit",
  "disconnect",
  "ignores EOF",
] as const)(
  "OpenCode negotiates scoped tools without replay: %s",
  async (scenario) => {
    const scoped = scenario !== "historical";
    const dir = mkdtempSync(join(tmpdir(), "guardian-broker-"));
    const command = join(dir, "peer");
    const log = join(dir, "methods");
    const properties = scoped ? { files: {}, scope: {} } : { files: {} };
    const evidence = {
      scope: "affected",
      status: "PASS",
      executedFiles: ["a.ts"],
    };
    const result = scoped
      ? { structuredContent: evidence }
      : {
          structuredContent: { verdict: "PASS" },
          _meta: { "guardian/evidence": evidence },
        };
    try {
      writeFileSync(
        command,
        `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
if (${scenario === "ignores EOF"}) {
  process.on("SIGTERM", () => {});
  setTimeout(() => { appendFileSync(${JSON.stringify(log)}, "orphan\\n"); process.exit(1); }, 3500);
}
for await (const line of createInterface({input: process.stdin})) {
  const { method, params, id } = JSON.parse(line);
  appendFileSync(${JSON.stringify(log)}, method + "\\n");
  function send(frame) {
    console.log(JSON.stringify({jsonrpc:"2.0", ...frame}));
  }
  if (method === "server/discover") send({id, result: {capabilities: {
    tools: {}, extensions: {"io.modelcontextprotocol/events": {}},
  }}});
  if (method === "tools/list") {
    if (${scenario === "page limit"})
      send({id, result: {tools: [], nextCursor: String(Number(params.cursor ?? 0) + 1)}});
    else if (params.cursor === undefined || ${scenario === "cursor loop"})
      send({id, result: {tools: [], nextCursor: "page2"}});
    else if (params.cursor === "page2") send({id, result: {tools: [
      { name: "get_status", inputSchema: { properties: ${JSON.stringify(properties)} } },
    ]}});
    else send({id, error: {code: -32602, message: "Unexpected cursor"}});
  }
  if (method === "events/stream") send({
    method: "notifications/events/active",
    params: {_meta: {"io.modelcontextprotocol/subscriptionId": id}},
  });
  if (method === "tools/call") {
    if (${scenario === "disconnect"}) process.exit(0);
    const args = params.arguments;
    const valid = params.name === "get_status" &&
      Object.keys(args).length === ${scoped ? 2 : 1} &&
      args.scope === ${scoped ? '"affected"' : "undefined"};
    if (valid && JSON.stringify(args.files) === '["a.ts"]')
      send({id, result: ${JSON.stringify(result)}});
    else send({id, error: {code: -32603, message:
      valid && JSON.stringify(args.files) === '["failure.ts"]' ? "Provider failed" : "Unexpected call"
    }});
  }
}
`,
        { mode: 0o700 },
      );
      const signal = new AbortController().signal;
      const opening = openBroker(command, dir, process.env, signal, () => {});
      const methods = () => readFileSync(log, "utf8").trim().split("\n");
      if (scenario === "cursor loop") {
        await expect(opening).rejects.toThrow(
          "Invalid Guardian catalog cursor",
        );
        expect(methods()).toEqual([
          "server/discover",
          "tools/list",
          "tools/list",
        ]);
        return;
      }
      if (scenario === "page limit") {
        await expect(opening).rejects.toThrow(
          "Guardian tool catalog exceeded the page limit",
        );
        expect(methods()).toEqual([
          "server/discover",
          ...Array(64).fill("tools/list"),
        ]);
        return;
      }
      const broker = await opening;
      if (scenario === "disconnect") {
        try {
          await expect(
            broker.status(["a.ts"], false, signal),
          ).rejects.toThrow();
          expect(() => broker.assertConnected()).toThrow();
        } finally {
          await Promise.all([broker.close(), broker.close()]);
        }
        expect(
          methods().filter((method) => method === "tools/call"),
        ).toHaveLength(1);
        return;
      }
      try {
        await expect(broker.status(["a.ts"], true, signal)).rejects.toThrow(
          "Guardian does not offer scoped get_coverage",
        );
        expect(await broker.status(["a.ts"], false, signal)).toEqual(evidence);
        await expect(
          broker.status(["failure.ts"], false, signal),
        ).rejects.toThrow("Provider failed");
      } finally {
        await broker.close();
      }
      expect(methods()).toEqual([
        "server/discover",
        "tools/list",
        "tools/list",
        "events/stream",
        "tools/call",
        "tools/call",
        "notifications/cancelled",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
