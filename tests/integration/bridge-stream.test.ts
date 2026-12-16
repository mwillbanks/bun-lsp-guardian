import { openAnalyticsReader } from "../../packages/guardian/src/cli/analytics";
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serveMcp } from "../../packages/guardian/mcp-lsp-bridge";
import { modernVersion } from "../../packages/guardian/src/mcp/protocol";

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
