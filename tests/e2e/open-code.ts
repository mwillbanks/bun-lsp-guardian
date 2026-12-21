import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { createEffectiveInventory } from "../../packages/guardian/src/workspace/graph";
import { put } from "./consumer";

// A loopback-only canned completion exercises the real host's context hook,
// without invoking a model. Check actual delivery, not just plugin import.
export async function openCode(
  root: string,
  env: NodeJS.ProcessEnv,
  command: string,
  settings: Record<string, string>,
) {
  const home = settings.HOME;
  const plugin = resolve("packages/guardian/adapter/index.js");
  assert.ok(
    await Bun.file(plugin).exists(),
    "Build the packaged adapter first",
  );
  put(
    home,
    "plugin/package.json",
    JSON.stringify({
      name: "guardian-qa",
      version: "1.0.0",
      type: "module",
      exports: "./index.js",
    }),
  );
  put(home, "plugin/index.js", await Bun.file(plugin).text());
  put(root, "notes.md", "current");
  put(
    root,
    "dist/generated.ts",
    'import notes from "../notes.md" with { type: "text" }; export default notes;',
  );
  put(root, "consumer.ts", 'export { default } from "./dist/generated";');
  const mailbox = join(home, "receipt");
  const trace = join(home, "trace");
  put(
    home,
    "receipt",
    JSON.stringify({
      id: "abcdef0123456789",
      status: "PASS",
      roles: ["reviewer"],
      scope: "affected",
      selected: 1,
      revision: createEffectiveInventory(root).scan().fingerprint,
      workspaceStatus: "UNVERIFIED",
    }),
  );
  let delivered = false;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      assert.equal(new URL(req.url).pathname, "/v1/chat/completions");
      const body = await req.json();
      assert.equal(body.model, "probe");
      delivered = JSON.stringify(body.messages).includes(
        "PASS affected (1 suites)",
      );
      const data = {
        id: "chatcmpl-1",
        created: 1,
        model: "probe",
        object: "chat.completion.chunk",
        choices: [
          {
            index: 0,
            delta: { role: "assistant", content: "done" },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      };
      return new Response(
        "data: " + JSON.stringify(data) + "\n\ndata: [DONE]\n\n",
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  try {
    const config = {
      enabled_providers: ["fixture"],
      provider: {
        fixture: {
          npm: "@ai-sdk/openai-compatible",
          name: "Fixture",
          options: {
            baseURL: "http://127.0.0.1:" + server.port + "/v1",
            apiKey: "fixture",
          },
          models: {
            probe: { name: "Probe", limit: { context: 64000, output: 4096 } },
          },
        },
      },
      plugins: [
        {
          package: join(home, "plugin"),
          options: { trace, mailbox, role: "reviewer", mode: "push" },
        },
      ],
      share: "disabled",
      autoupdate: false,
      mcp: {
        guardian: { type: "local", command: [command], environment: settings },
      },
    };
    const app = Bun.spawn(
      [
        "opencode",
        "--standalone",
        "run",
        "--archived",
        "--format",
        "json",
        "-m",
        "fixture/probe",
        "--title",
        "Qualification",
        "acknowledge",
      ],
      {
        cwd: root,
        env: { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(config) },
        timeout: 20000,
        killSignal: "SIGKILL",
        stdin: "ignore",
        stderr: "ignore",
        stdout: "ignore",
      },
    );
    const code = await app.exited;
    assert.equal(code, 0, "OpenCode shutdown failed");
    assert.ok(
      (await Bun.file(trace).text()).includes('"injected":"abcdef0123456789"'),
    );
    assert.ok(delivered, "OpenCode failed to deliver the plugin receipt");
  } finally {
    await server.stop(true);
  }
}
