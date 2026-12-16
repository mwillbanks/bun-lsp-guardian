import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execute } from "../../packages/benchmarks/field/actors";
import { openCodeStream } from "../../packages/benchmarks/field/opencode";
test("aborting at child exit retains the last observed usage, not a pass", async () => {
  const root = mkdtempSync(join(tmpdir(), "guardian-abort-"));
  const cleanup = () => rmSync(root, { recursive: true, force: true });
  const controller = new AbortController();
  const signal = AbortSignal.any([
    AbortSignal.timeout(3000),
    controller.signal,
  ]);

  const totals: number[] = [];
  const stream = openCodeStream({
    role: "signoff",
    arm: "cli",
    observer: { snapshot: () => "current", status: () => {} },
    progress: (_, usage) => {
      if (usage) totals.push(usage.input);
    },
  });
  const events = [
    { type: "step_start", part: {} },
    {
      type: "step_finish",
      part: {
        id: "1",
        tokens: {
          input: 9,
          output: 4,
          reasoning: 0,
          cache: { read: 2, write: 0 },
        },
      },
    },
  ];
  try {
    const run = execute(
      [
        Bun.which("bun") ?? "bun",
        "-e",
        "for(const event of " +
          JSON.stringify(events) +
          ")console.log(JSON.stringify(event))",
      ],
      {
        root,
        home: root,
        cache: root,
        digest: "fixture",
        issue: "test",
        cleanup,
        total: 1,
      },
      signal,
      {},
      undefined,
      (line) => {
        stream.accept(JSON.parse(line));
        if (totals.length)
          controller.abort(new Error("controlled interruption"));
      },
    );
    await expect(run).rejects.toThrow("controlled interruption");
    expect(totals).toEqual([11]);
    expect(stream.finish(1).status).toBe("incomplete");
  } finally {
    cleanup();
  }
});
