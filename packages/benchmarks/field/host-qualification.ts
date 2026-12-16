// Offline release check. Each case gets a private host store and one attempt.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenCodeDriver } from "./opencode";
import { groupExecutions } from "./ledger";
import type { Usage } from "./usage";

const cases = [
  "launch",
  "midstep",
  "second-step",
  "cleanup",
  "complete",
] as const;

function response(first: boolean, usage: Usage) {
  // Request an actual, read-only host tool to force a second model dispatch.
  const delta = first
    ? {
        tool_calls: [
          {
            index: 0,
            id: "call_1",
            type: "function",
            function: {
              name: "glob",
              arguments: JSON.stringify({ pattern: "*.txt" }),
            },
          },
        ],
      }
    : { content: "done" };
  const chunks = [
    { delta: { role: "assistant", ...delta }, finish_reason: null },
    { delta: {}, finish_reason: first ? "tool_calls" : "stop" },
  ].map(
    (choice, index) =>
      "data: " +
      JSON.stringify({
        id: first ? "chatcmpl-1" : "chatcmpl-2",
        created: 1,
        model: "probe",
        object: "chat.completion.chunk",
        choices: [{ index: 0, ...choice }],
        usage: index
          ? {
              prompt_tokens: usage.input,
              completion_tokens: usage.output,
              total_tokens: usage.input + usage.output,
            }
          : undefined,
      }) +
      "\n\n",
  );
  return new Response(chunks.join("") + "data: [DONE]\n\n", {
    headers: { "Content-Type": "text/event-stream" },
  });
}

async function qualify(point: (typeof cases)[number]) {
  const controller = new AbortController();
  const stop = new Error("controlled host interruption");
  const provider: (Usage | null)[] = [];
  const client: Usage[] = [];
  let starts = 0;
  let firstEventMs: number | null = null;
  let cleanupStartMs: number | null = null;
  let phase = "launch";
  let invalid = false;
  function interruptPending() {
    // Wait for both the host start and the matching provider request, in either order.
    if (starts === provider.length && provider.at(-1) === null)
      controller.abort(stop);
  }
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    idleTimeout: 0,
    async fetch(request) {
      const body = await request.json();
      const step = provider.length + 1;
      if (
        new URL(request.url).pathname !== "/v1/chat/completions" ||
        body.model !== "probe" ||
        body.stream !== true ||
        step > 2 ||
        body.messages.some((m: { role: string }) => m.role === "tool") !==
          (step === 2)
      ) {
        invalid = true;
        return new Response("unexpected dispatch", { status: 400 });
      }
      if (point === "midstep" || (point === "second-step" && step === 2)) {
        provider.push(null);
        interruptPending();
        return new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(
                new TextEncoder().encode(
                  "data: " +
                    JSON.stringify({
                      id: "chatcmpl-pending",
                      object: "chat.completion.chunk",
                      created: 1,
                      model: "probe",
                      choices: [
                        {
                          index: 0,
                          delta: { role: "assistant", content: "pending" },
                          finish_reason: null,
                        },
                      ],
                    }) +
                    "\n\n",
                ),
              );
            },
          }),
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }
      const usage = {
        input: 100 + step,
        output: 10 + step,
        reasoning: 0,
        cachedInput: 0,
        cacheWriteInput: 0,
      };
      provider.push(usage);
      return response(step === 1, usage);
    },
  });
  const base = mkdtempSync(join(tmpdir(), "guardian-host-"));
  try {
    const root = join(base, "project"),
      home = join(base, "home"),
      cache = join(base, "cache");
    for (const dir of [root, home, cache]) mkdirSync(dir);
    const driver = createOpenCodeDriver({
      guardian: "",
      qualificationPort: server.port,
    });
    const started = performance.now();
    const turn = driver.turn({
      role: "signoff",
      scenario: "leaf",
      arm: "cli",
      fixture: {
        root,
        home,
        cache,
        digest: "qualification",
        issue: "fixture",
        total: 1,
        cleanup: () => {},
      },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
      observer: {
        snapshot: () => "fixture",
        status: () => {},
        collect: () => groupExecutions([]),
        env: { PATH: "" },
      },
      prompt: "Check for text files.",
      progress(event, usage) {
        phase = event;
        if (event === "cleanup") {
          cleanupStartMs = performance.now() - started;
          if (point === "cleanup") controller.abort(stop);
        } else firstEventMs ??= performance.now() - started;
        if (usage) client.push(usage);
        if (event === "step") {
          starts++;
          interruptPending();
        }
      },
    });
    // turn spawns synchronously before yielding to the stdout reader.
    if (point === "launch") controller.abort(stop);
    const result = await turn.catch((error: unknown) => {
      if (error !== stop) throw error;
      return null;
    });
    const expected = point === "launch" ? 0 : point === "midstep" ? 1 : 2;
    assert.equal(invalid, false);
    assert.equal(provider.length, expected);
    assert.equal(starts, expected);
    const finished = provider.filter((u): u is Usage => u !== null);
    assert.equal(
      finished.length,
      point === "complete" || point === "cleanup"
        ? 2
        : point === "second-step"
          ? 1
          : 0,
    );
    assert.equal(client.length, finished.length);
    let input = 0,
      output = 0;
    for (const [index, u] of finished.entries()) {
      input += u.input;
      output += u.output;
      assert.deepEqual(client[index], { ...u, input, output });
    }
    if (point === "complete") {
      assert.equal(result?.status, "complete");
      assert.deepEqual(result?.usage, client.at(-1));
    } else assert.equal(result, null);
    return {
      point,
      phase,
      firstEventMs,
      cleanupStartMs,
      totalMs: performance.now() - started,
      provider,
      observed: client.at(-1) ?? null,
      final: result?.usage ?? null,
    };
  } finally {
    server.stop(true);
    rmSync(base, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const cli = Bun.which("opencode");
  assert(cli, "OpenCode is required");
  const root = mkdtempSync(join(tmpdir(), "guardian-host-version-"));
  try {
    const version = Bun.spawnSync([cli, "--version"], {
      cwd: root,
      env: {
        HOME: root,
        TMPDIR: root,
        PATH: "/usr/bin:/bin",
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_CACHE_HOME: join(root, "cache"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_STATE_HOME: join(root, "state"),
        OPENCODE_DISABLE_MODELS_FETCH: "1",
      },
      timeout: 5000,
    });
    assert.equal(version.exitCode, 0);
    assert.equal(version.stdout.toString().trim(), "opencode v2.5.1");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  for (const point of cases) console.log(JSON.stringify(await qualify(point)));
}
