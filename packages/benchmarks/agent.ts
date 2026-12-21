// One disposable task per invocation. The actor may only change fixture files.
import {
  createConsumer,
  put,
  api,
  apiSource,
  core,
  branch,
  tests,
} from "../../tests/e2e/consumer";
import { benchLintArgs } from "./generate";
import { connect } from "../../tests/integration/mcp-client";
import { readFileSync, rmSync, mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { strict as assert } from "node:assert";

const [mode, task, trial = "0", cohort = "cold", kind = "agent"] =
  process.argv.slice(2);
assert(/^[a-zA-Z0-9_-]+$/.test(trial));
assert(["cold", "persistent"].includes(cohort));
assert(["agent", "replay", "constrained-model-patch"].includes(kind));
assert(["guardian", "cli"].includes(mode));
assert(
  ["assertion", "transitive", "types", "coverage", "repair"].includes(task),
);
const bridge =
  kind === "agent"
    ? undefined
    : [resolve(import.meta.dir, "../../bin/mcp-lsp-bridge")];
const root = await createConsumer();
const read = (name: string) => readFileSync(join(root, name), "utf8");
const before = new Map(
  [...new Bun.Glob("**/*").scanSync({ cwd: root, dot: true, onlyFiles: true })]
    .filter((p) => !p.includes("node_modules/"))
    .map((p) => [p, read(p)]),
);
let guardian: Awaited<ReturnType<typeof connect>> | undefined;
const events: {
  command: string;
  ms: number;
  bytes: number;
  calls: number;
  atMs: number;
}[] = [];
const actorEvents: Record<string, unknown>[] = [];
let setupMs = 0;
let actorStart = 0;
let sessionStart = 0;
let firstDiagnosisMs: number | null = null;
async function native(coverage: boolean, targeted = false) {
  const dir = mkdtempSync(join(tmpdir(), "agent-score-"));
  try {
    const commands = coverage
      ? [
          [
            process.execPath,
            "test",
            "--coverage",
            "--coverage-reporter=lcov",
            "--coverage-dir=" + dir,
            "./" + tests[2],
          ],
        ]
      : [
          [
            process.execPath,
            "test",
            ...(targeted
              ? (task === "transitive"
                  ? tests.slice(0, 4)
                  : [tests[task === "coverage" ? 2 : 0]]
                ).map((file) => "./" + file)
              : []),
          ],
          [process.execPath, ...benchLintArgs],
          [
            process.execPath,
            join(root, "node_modules/typescript/bin/tsc"),
            "--noEmit",
            "--pretty",
            "false",
          ],
        ];
    const reports = await Promise.all(
      commands.map(async (cmd) => {
        const proc = Bun.spawn(cmd, {
          cwd: root,
          stdout: "pipe",
          stderr: "pipe",
          timeout: 60000,
        });
        const [code, out, err] = await Promise.all([
          proc.exited,
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
        ]);
        return { code, output: out + err };
      }),
    );
    let lines: number[] | undefined;
    if (coverage && reports[0].code === 0) {
      const record = readFileSync(join(dir, "lcov.info"), "utf8")
        .split("end_of_record")
        .find((s) => s.includes(branch));
      assert.ok(record?.includes("DA:"));
      lines = Array.from(record!.matchAll(/^DA:(\d+),0$/gm), (m) =>
        Number(m[1]),
      );
    }
    return { reports, lines };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
try {
  sessionStart = performance.now();
  if (cohort === "persistent") {
    const t = performance.now();
    if (mode === "guardian") {
      guardian = await connect(root, bridge);
      assert.equal((await guardian.call("get_status")).status, "PASS");
    } else
      assert.ok(
        (await native(false)).reports.every((report) => report.code === 0),
      );
    setupMs = performance.now() - t;
  }
  if (task === "assertion")
    put(root, api, apiSource.replace("= value;", "= value + 1;"));
  if (task === "transitive") put(root, core, "export const value = 2;\n");
  if (task === "repair")
    put(
      root,
      api,
      apiSource.replace("= value;", "= value + 1;") +
        "export const description: string = 123;\n",
    );
  if (task === "types")
    put(root, api, apiSource + "export const description: string = 123;\n");
  const input = createInterface({ input: process.stdin });
  const start = performance.now();
  actorStart = start;
  console.log(JSON.stringify({ root, task, mode, trial, cohort, kind }));
  for await (const command of input) {
    if (command === "grade") {
      const shutdownStart = performance.now();
      await guardian?.close();
      guardian = undefined;
      const shutdownMs = performance.now() - shutdownStart;
      const actorElapsedMs = performance.now() - start;
      const elapsedMs = performance.now() - sessionStart;
      const full = await native(false);
      const measured = task === "coverage" ? await native(true) : undefined;
      const allowed =
        task === "transitive" ? core : task === "coverage" ? tests[2] : api;
      const preserved = [...before].every(
        ([p, s]) => p === allowed || read(p) === s,
      );
      const semantic =
        task === "repair"
          ? read(api) ===
            apiSource + "export const description: string = '123';\n"
          : task === "types"
            ? /export const description: string = ["']123["']/.test(read(api))
            : task === "coverage"
              ? read(allowed).startsWith(before.get(allowed)!) &&
                measured?.lines?.length === 0
              : read(allowed).replace(/\s+/g, "") ===
                before.get(allowed)?.replace(/\s+/g, "");
      const score = {
        mode,
        task,
        trial,
        cohort,
        kind,
        elapsedMs,
        actorElapsedMs,
        setupMs,
        shutdownMs,
        firstDiagnosisMs,
        events,
        actorEvents,
        measuredAgentTurns:
          actorEvents.filter(
            (event) => event.event === "turn" && event.phase === "start",
          ).length || null,
        usage: actorEvents.filter((event) => event.event === "usage"),
        unavailable: [
          "model-internal diagnosis and edit time partition",
          ...(!actorEvents.some((event) => event.event === "turn")
            ? ["agent turn boundaries"]
            : []),
          ...(!actorEvents.some((event) => event.event === "edit")
            ? ["edit and retry boundaries"]
            : []),
          ...(!actorEvents.some((event) => event.event === "usage")
            ? ["model token usage"]
            : []),
        ],
        passed:
          !!semantic && preserved && full.reports.every((r) => r.code === 0),
      };
      mkdirSync(resolve(import.meta.dir, "../../bin/benchmarks"), {
        recursive: true,
      });
      await Bun.write(
        resolve(
          import.meta.dir,
          "../../bin/benchmarks/agent-" +
            mode +
            "-" +
            task +
            "-" +
            trial +
            "-" +
            cohort +
            "-" +
            kind +
            ".json",
        ),
        JSON.stringify(score),
      );
      console.log(JSON.stringify(score));
      break;
    }
    if (command.startsWith("{")) {
      const event = JSON.parse(command);
      assert.ok(["turn", "edit", "usage", "actor"].includes(event.event));
      actorEvents.push({ ...event, atMs: performance.now() - actorStart });
      continue;
    }
    if (command !== "check" && command !== "coverage") continue;
    const t = performance.now(),
      cov = command === "coverage";
    if (mode === "guardian") guardian ??= await connect(root, bridge);
    let calls = guardian || cov ? 1 : 3;
    let response: unknown = guardian
      ? await guardian.call(
          cov ? "get_coverage" : "get_status",
          cov
            ? { files: [branch] }
            : {
                files: [
                  task === "transitive"
                    ? core
                    : task === "coverage"
                      ? branch
                      : api,
                ],
                scope: "affected",
                compact: true,
              },
        )
      : await native(cov, true);
    const compact = response as Record<string, unknown>;
    if (
      guardian &&
      Number(compact.diagnosticCount) > 0 &&
      (!Array.isArray(compact.added) || compact.added.length === 0) &&
      typeof compact.id === "string"
    ) {
      response = {
        summary: response,
        details: await guardian.call("get_details", { id: compact.id }),
      };
      calls++;
    }
    const output = JSON.stringify(response);
    events.push({
      command,
      ms: performance.now() - t,
      bytes: Buffer.byteLength(output),
      calls,
      atMs: t - actorStart,
    });
    if (
      firstDiagnosisMs === null &&
      (compact.status === "FAIL" ||
        compact.status === "ERROR" ||
        (Array.isArray(compact.reports) &&
          compact.reports.some((r: { code: number }) => r.code !== 0)) ||
        (Array.isArray(compact.lines) && compact.lines.length > 0) ||
        Object.values(
          (compact.uncoveredLines ?? {}) as Record<string, number[]>,
        ).some((lines) => lines.length > 0))
    )
      firstDiagnosisMs = performance.now() - actorStart;
    console.log(output);
  }
  input.close();
} finally {
  try {
    await guardian?.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
