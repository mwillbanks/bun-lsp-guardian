// Deterministic replay or constrained model patches, not autonomous agent productivity.
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { api, core, tests } from "../../tests/e2e/consumer";
import {
  pairSchedule,
  summarizeAgents,
  isConstrainedRepair,
  type AgentScore,
} from "./agent-metrics";
const scores: AgentScore[] = [];
const actor = process.argv.includes("--actor");
const kind = actor ? "constrained-model-patch" : "replay";
for (const entry of pairSchedule(Number(process.argv[2] ?? 1))) {
  if (process.argv.includes("--repair-only") && entry.task !== "repair")
    continue;
  const child = Bun.spawn(
    [
      process.execPath,
      resolve(import.meta.dir, "agent.ts"),
      entry.mode,
      entry.task,
      entry.trial,
      entry.cohort,
      kind,
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      timeout: actor ? 420000 : 120000,
    },
  );
  const errors = new Response(child.stderr).text();
  const lines = createInterface({ input: Readable.from(child.stdout) })[
    Symbol.asyncIterator
  ]();
  async function next() {
    const line = await lines.next();
    assert.ok(!line.done, "Unexpected replay EOF");
    return JSON.parse(line.value);
  }
  function send(value: string | object) {
    child.stdin.write(
      (typeof value === "string" ? value : JSON.stringify(value)) + "\n",
    );
    void child.stdin.flush();
  }
  try {
    const hello = await next();
    const root = hello.root as string;
    send({
      event: "actor",
      model: actor
        ? (process.env.GUARDIAN_BENCH_MODEL ?? null)
        : "deterministic-replay",
      budget: actor
        ? entry.task === "repair"
          ? "two-turn-no-tools"
          : "one-turn-no-tools"
        : 0,
    });
    if (!actor) send({ event: "turn", phase: "start" });
    send(entry.task === "coverage" ? "coverage" : "check");
    let initial = await next();
    if (!actor) send({ event: "turn", phase: "end" });
    const path =
      entry.task === "transitive"
        ? core
        : entry.task === "coverage"
          ? tests[2]
          : api;
    for (let step = 0; step < (entry.task === "repair" ? 2 : 1); step++) {
      const source = readFileSync(join(root, path), "utf8");
      const fixed =
        entry.task === "transitive"
          ? "export const value = 1;\n"
          : entry.task === "types" || step === 1
            ? source.replace(
                "description: string = 123",
                "description: string = '123'",
              )
            : entry.task === "coverage"
              ? source +
                '\ntest("false branch", () => expect(label(false)).toBe("no"));\n'
              : source.replace("= value + 1;", "= value;");
      let accepted = true;
      if (actor) {
        const objectives: Record<string, string> = {
          repair:
            step === 0
              ? "Fix only the incorrect answer calculation. Preserve description unchanged for the next step."
              : "Now correct description to the string 123. Leave the answer unchanged.",
          assertion:
            "Repair the incorrect value calculation. Preserve the original public answer binding.",
          transitive:
            "Repair the shared value so the existing dependent tests pass. Change only the permitted source.",
          types:
            "Fix the type error while preserving the exported description binding and its value as the string 123.",
          coverage:
            'Append exactly test("false branch", () => expect(label(false)).toBe("no")); after the existing tests. Preserve all existing source bytes.',
        };
        const prompt = JSON.stringify({
          instruction:
            "Solve this constrained code-repair task using only the supplied material. Do not call any tools, inspect files, or execute commands. Return only a JSON object with one string property source containing the entire repaired allowed file. Never modify tests except on the explicit coverage task.",
          objective: objectives[entry.task],
          allowedPath: path,
          source,
          branchSource: readFileSync(
            join(root, "packages/core/branch.ts"),
            "utf8",
          ),
          verification: initial,
        });
        send({ event: "turn", phase: "start" });
        const proc = Bun.spawn(
          [
            "codex",
            "exec",
            "--ephemeral",
            "--ignore-user-config",
            "--sandbox",
            "read-only",
            "--skip-git-repo-check",
            "--json",
            ...(process.env.GUARDIAN_BENCH_MODEL
              ? ["--model", process.env.GUARDIAN_BENCH_MODEL]
              : []),
            "-",
          ],
          {
            cwd: root,
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
            timeout: 180000,
          },
        );
        proc.stdin.write(prompt);
        void proc.stdin.end();
        const [code, out] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        send({ event: "turn", phase: "end" });
        try {
          const events = out
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line));
          const messages = events.filter(
            (e) =>
              e.type === "item.completed" && e.item?.type === "agent_message",
          );
          const usage = events.find((e) => e.type === "turn.completed")?.usage;
          if (usage) send({ event: "usage", ...usage });
          if (
            code !== 0 ||
            events.some(
              (e) =>
                e.type === "item.completed" &&
                ["command_execution", "mcp_tool_call", "web_search"].includes(
                  e.item?.type,
                ),
            )
          )
            throw Error("Actor failed or used tools");
          const proposal = JSON.parse(messages.at(-1)?.item.text ?? "");
          if (!isConstrainedRepair(proposal.source, fixed))
            throw Error("Actor patch exceeds constrained repair allowlist");
          // Execute the canonical trusted equivalent, never arbitrary generated code.
        } catch (error) {
          accepted = false;
          send({
            event: "edit",
            phase: "rejected",
            accepted: false,
            reason: String(error),
          });
        }
      }
      if (accepted) writeFileSync(join(root, path), fixed);
      send({ event: "edit", phase: "complete", accepted });
      if (!actor) send({ event: "turn", phase: "start" });
      send("check");
      initial = await next();
      if (!actor) send({ event: "turn", phase: "end" });
    }
    if (entry.task === "coverage") {
      send("coverage");
      await next();
      send("coverage");
      await next();
    }
    send("grade");
    const score = await next();
    assert.equal(score.kind, kind);
    if (!actor) assert.equal(score.passed, true, JSON.stringify(score));
    scores.push(score);
    void child.stdin.end();
    assert.equal(await child.exited, 0, await errors);
  } finally {
    if (child.exitCode === null) {
      child.kill();
      await child.exited;
    }
  }
}
console.log(JSON.stringify({ kind, summary: summarizeAgents(scores) }));
