// Explicit local-client qualification. No remote model calls or user credentials.
import { strict as assert } from "node:assert";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { compilation } from "../../packages/guardian/build-profile";
import {
  openAnalyticsReader,
  readAnalyticsEvents,
} from "../../packages/guardian/src/cli/analytics";
import { openCode } from "./open-code";
import { attempts } from "../protocol/acceptance";
import { api, createConsumer, put, tests } from "./consumer";

const { outfile, profile } = compilation(process.argv.slice(2));
const command = resolve(outfile);
assert.ok(await Bun.file(command).exists(), "Build the native profile first");

async function codex(root: string, env: NodeJS.ProcessEnv, home: string) {
  const app = Bun.spawn(["codex", "app-server", "--stdio"], {
    cwd: root,
    env,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "ignore",
    timeout: 45000,
    killSignal: "SIGKILL",
  });
  const lines = createInterface({ input: Readable.from(app.stdout) });
  const messages = lines[Symbol.asyncIterator]();
  let id = 0;
  function send(frame: object) {
    app.stdin.write(JSON.stringify(frame) + "\n");
    void app.stdin.flush();
  }
  async function rpc(method: string, params: object) {
    send({ method, params, id: ++id });
    while (true) {
      const line = await messages.next();
      assert.ok(!line.done, "Codex closed during " + method);
      const msg = JSON.parse(line.value);
      if (msg.id !== id) continue;
      assert.ok(!msg.error, method + " failed: " + msg.error?.message);
      return msg.result;
    }
  }
  try {
    await rpc("initialize", {
      clientInfo: { name: "guardian_qa", version: "1.0.0" },
      capabilities: { experimentalApi: true },
    });
    send({ method: "initialized" });
    const { thread } = await rpc("thread/start", {
      cwd: root,
      ephemeral: true,
      approvalPolicy: "never",
      sandbox: "read-only",
    });
    const status = await rpc("mcpServerStatus/list", { threadId: thread.id });
    const server = status.data.find(
      (s: { name: string }) => s.name === "guardian",
    );
    assert.ok(server?.tools.get_status, "Missing Guardian tools in Codex");
    async function call(tool: string, args: object) {
      const result = await rpc("mcpServer/tool/call", {
        threadId: thread.id,
        server: "guardian",
        tool,
        arguments: args,
      });
      assert.ok(!result.isError, tool);
      return result.structuredContent ?? JSON.parse(result.content[0].text);
    }
    const first = await call("get_status", {
      scope: "affected",
      files: [api],
      compact: true,
    });
    assert.equal(first.status, "PASS");
    assert.equal(first.workspaceStatus, "UNVERIFIED");
    const detail = await call("get_details", { id: first.id });
    assert.deepEqual(detail.executedFiles, [tests[0]]);
    assert.equal(detail.ownerId, first.ownerId);
    const final = await call("get_status", {});
    assert.equal(final.status, "PASS");
    assert.equal(final.pending, 0);
    assert.equal(final.verifiedGeneration, final.generation);
    for (const gate of ["types", "tests", "lint"])
      assert.equal(final.providers[gate].state, "PASS");
    // Codex can terminate its MCP subprocess immediately on stdin EOF.
    // Keep the thread alive until the writer commits all three tool replies.
    return await discovery(home, "codex");
  } finally {
    void app.stdin.end();
    lines.close();
    assert.equal(await app.exited, 0, "Codex shutdown failed");
  }
}

// Short-lived hosts can exit before a shared owner's first WAL commit.
// Watch for the actual discovery row rather than sleeping or accepting an empty database.
async function discovery(home: string, host: string) {
  const dir = join(home, ".guardian-analytics");
  const path = join(dir, "events.sqlite");
  let observed: string[] = [];
  const ready = Promise.withResolvers<ReturnType<typeof readAnalyticsEvents>>();
  function inspect() {
    if (!existsSync(path)) return;
    try {
      const db = openAnalyticsReader(path);
      try {
        if (
          !db
            .query("SELECT 1 FROM sqlite_master WHERE name='event_context'")
            .get()
        )
          return;
        const rows = readAnalyticsEvents(db);
        observed = rows.map((row) => row.operation);
        if (
          rows.some((row) => row.operation === "tools/list") &&
          (host !== "codex" ||
            (observed.includes("resources/templates/list") &&
              observed.filter((operation) => operation === "tools/call")
                .length >= 3))
        )
          ready.resolve(rows);
      } finally {
        db.close();
      }
    } catch (error) {
      ready.reject(error);
    }
  }
  const monitor = setInterval(inspect, 50);
  const deadline = setTimeout(
    () =>
      ready.reject(Error("Incomplete host telemetry: " + observed.join(", "))),
    5000,
  );
  try {
    inspect();
    return await ready.promise;
  } finally {
    clearInterval(monitor);
    clearTimeout(deadline);
  }
}

const root = await createConsumer();
try {
  for (const host of ["codex", "claude", "grok", "opencode"]) {
    if (!Bun.which(host)) {
      console.log(JSON.stringify({ host, profile, status: "unverified" }));
      continue;
    }
    const home = mkdtempSync(join(tmpdir(), "guardian-host-"));
    try {
      mkdirSync(join(home, ".guardian-analytics"), { mode: 0o700 });
      const env = {
        XDG_CONFIG_HOME: join(home, ".config"),
        PATH: process.env.PATH,
        HOME: home,
        USERPROFILE: home,
        CODEX_HOME: join(home, ".codex"),
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        OPENCODE_DISABLE_AUTOUPDATE: "1",
        OPENCODE_DISABLE_MODELS_FETCH: "1",
        NO_COLOR: "1",
        CI: "1",
      };
      const run = (...args: string[]) => {
        const result = Bun.spawnSync([host, ...args], {
          cwd: root,
          env,
          timeout: 30000,
          killSignal: "SIGKILL",
        });
        assert.equal(
          result.exitCode,
          0,
          host + " " + result.stderr.toString().slice(-500),
        );
        return result.stdout.toString() + result.stderr.toString();
      };
      const version = run("--version")
        .trim()
        .match(/\d+\.\d+\.\d+/)?.[0];
      assert.ok(version);
      const settings = {
        GUARDIAN_SHARED: host === "grok" ? "1" : "0",
        GUARDIAN_TELEMETRY: "1",
        HOME: home,
      };
      const registration = { command, args: [], env: settings };
      let committed: ReturnType<typeof readAnalyticsEvents> | undefined;
      if (host === "codex" || host === "grok") {
        put(
          home,
          "." + host + "/config.toml",
          Bun.TOML.stringify({
            mcp_servers: { guardian: { ...registration, cwd: root } },
          }),
        );
        if (host === "codex") committed = await codex(root, env, home);
        else assert.match(run("mcp", "list-tools", "guardian"), /get_status/);
      } else if (host === "claude") {
        put(
          home,
          ".claude.json",
          JSON.stringify({
            projects: { [root]: { hasTrustDialogAccepted: true } },
            mcpServers: { guardian: { type: "stdio", ...registration } },
          }),
        );
        assert.match(run("mcp", "get", "guardian"), /Connected/);
      } else {
        await openCode(root, env, command, settings);
      }
      const events = committed ?? (await discovery(home, host));
      const operations = attempts(events);
      const protocols = [...new Set(events.map((e) => e.protocol))];
      console.log(
        JSON.stringify({
          host,
          version,
          profile,
          protocols,
          operations,
          ...(host === "opencode" ? { plugin: "delivered" } : {}),
        }),
      );
      assert.ok(
        operations.some(
          (o) =>
            o.operation === "initialize" || o.operation === "server/discover",
        ),
      );
      if (host === "codex") {
        assert.equal(
          operations.find((o) => o.operation === "get_status")?.attempted,
          2,
        );
        assert.equal(
          operations.find((o) => o.operation === "get_details")?.attempted,
          1,
        );
      }
      assert.ok(operations.every((o) => o.failed === 0 && o.client === host));
      assert.ok(
        events.every(
          (e) =>
            e.dropped === 0 &&
            e.build === "compiled" &&
            e.protocol !== "unknown",
        ),
      );
    } catch (error) {
      process.exitCode = 1;
      console.error(host, error);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
