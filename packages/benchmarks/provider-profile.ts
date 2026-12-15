// Provider-only comparison. Excludes installation, session initialization and tests.
import { strict as assert } from "node:assert";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { Session } from "../guardian/src/lsp/client";
import { generate } from "./generate";
import { edit, target } from "./workloads";

// Qualify outside timed regions. The CLI only prints a start position, so
// use the known ASCII identifier span in this controlled assignment.
type Run = (
  name: string,
  ...args: string[]
) => Promise<{ code: number; out: string }>;
function typeRows(output: string) {
  return output
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const match =
        /^(.+?)\((\d+),(\d+)\): (error|warning) TS(\d+): (.*)$/.exec(line);
      assert.ok(match, line);
      const [, file, row, col, severity, code, message] = match;
      return JSON.stringify([
        file,
        Number(row),
        Number(col),
        "value".length,
        severity,
        "typescript(TS" + code + ")",
        message,
      ]);
    })
    .sort();
}
function lintRows(output: string) {
  return JSON.parse(output)
    .diagnostics.map(
      (d: {
        filename: string;
        labels: { span: { line: number; column: number; length: number } }[];
        severity: string;
        code: string;
        message: string;
      }) => {
        const span = d.labels[0].span;
        return JSON.stringify([
          d.filename,
          span.line,
          span.column,
          span.length,
          d.severity,
          d.code,
          d.message,
        ]);
      },
    )
    .sort();
}
async function qualifyBackend(
  root: string,
  bin: string,
  run: Run,
  write: ReturnType<typeof generate>["write"],
) {
  for (const failure of ["crash", "deadline", "cancel"]) {
    const stop = new AbortController();
    const child = Bun.spawn(
      [resolve(bin, "tsrs"), "--noEmit", "--pretty", "false"],
      {
        cwd: root,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        timeout: failure === "deadline" ? 1 : 60000,
        signal: stop.signal,
      },
    );
    if (failure === "crash") child.kill("SIGKILL");
    if (failure === "cancel") stop.abort();
    const code = await child.exited;
    assert.ok(
      child.signalCode || code !== 0,
      "interrupted backend reported success: " + failure,
    );
  }
  const flags = ["--format=json", "--ignore-pattern", "**/node_modules/**"];
  for (const bad of [true, false]) {
    write(
      target,
      "export const value: number = " + (bad ? '"bad"' : "1") + "; debugger;\n",
    );
    const control = await run("tsc", "--noEmit", "--pretty", "false");
    const candidate = await run("tsrs", "--noEmit", "--pretty", "false");
    const lint = await run("oxlint", ...flags, "--type-aware", ".");
    const fused = await run(
      "oxlint",
      ...flags,
      "--type-aware",
      "--type-check",
      ".",
    );
    assert.equal(control.code !== 0, bad);
    assert.equal(candidate.code !== 0, bad);
    assert.equal(lint.code, 0);
    assert.equal(fused.code !== 0, bad);
    const expected = typeRows(control.out);
    assert.equal(expected.length, bad ? 1 : 0);
    assert.deepEqual(typeRows(candidate.out), expected);
    const warnings = lintRows(lint.out);
    assert.equal(warnings.length, 1);
    assert.deepEqual(lintRows(fused.out), [...warnings, ...expected].sort());
  }
}

const versions = {
  "@types/bun": "1.4.5",
  typescript: "7.0.2",
  oxlint: "1.98.0",
  tsrs: "7.1.0-rc.4",
};
const rows: Record<string, unknown>[] = [];
const traces = {
  leaf: ["cold", "leaf", "leaf", "leaf", "leaf", "invalid", "repair"],
  reset: ["cold", "config", "shared", "config", "shared", "invalid", "repair"],
} as const;
const modes = ["guardian", "tsrs-cli", "typed-guardian", "fused"] as const;
for (let trial = 0; trial < 4; trial++) {
  const f = generate("large", false);
  const root = realpathSync(f.root);
  const bin = resolve(root, "node_modules/.bin");
  async function run(name: string, ...args: string[]) {
    const p = Bun.spawn([resolve(bin, name), ...args], {
      cwd: root,
      env: { ...process.env, PATH: bin + ":" + process.env.PATH },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 60000,
    });
    const [code, out, err] = await Promise.all([
      p.exited,
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    assert.ok(!p.signalCode && !err.trim(), err.slice(0, 500));
    return { code, out };
  }
  try {
    f.write(
      "package.json",
      JSON.stringify({
        private: true,
        type: "module",
        workspaces: ["packages/*"],
        devDependencies: versions,
      }),
    );
    const install = Bun.spawnSync(
      [process.execPath, "install", "--ignore-scripts"],
      {
        cwd: root,
        timeout: 60000,
      },
    );
    assert.equal(install.exitCode, 0, install.stderr.toString());
    if (trial === 0) {
      // Hide only this fixture's backend, never a linked checkout.
      const { renameSync } = await import("node:fs");
      const backend = resolve(root, "node_modules/tsrs");
      renameSync(backend, backend + ".offline");
      try {
        const missing = Bun.spawnSync(
          [resolve(bin, "oxlint"), "--type-aware", "--type-check", "."],
          {
            cwd: root,
            env: { ...process.env, PATH: bin + ":" + process.env.PATH },
            timeout: 60000,
          },
        );
        assert.ok(!missing.signalCode && missing.exitCode !== 0);
        assert.match(
          missing.stderr.toString() + missing.stdout.toString(),
          /tsrs|tsgolint|type.aware/i,
        );
      } finally {
        renameSync(backend + ".offline", backend);
      }
      await qualifyBackend(root, bin, run, f.write);
      if (process.argv.includes("--qualify-only")) break;
    }
    for (const [trace, actions] of Object.entries(traces))
      for (const mode of [...modes.slice(trial), ...modes.slice(0, trial)]) {
        edit(f, "leaf", 0);
        edit(f, "shared", 0);
        edit(f, "config", 0);
        const types = mode.endsWith("guardian")
          ? new Session(
              [
                resolve(import.meta.dir, "../../bin/mcp-lsp-bridge"),
                "--guardian-types",
              ],
              root,
            )
          : undefined;
        try {
          await types?.initialize();
          let seq = 0;
          for (const action of actions) {
            if (action === "invalid")
              f.write(target, 'export const value: number = "bad";\n');
            else if (action !== "cold") edit(f, action, ++seq);
            const flags =
              mode === "fused"
                ? ["--type-aware", "--type-check"]
                : mode === "typed-guardian"
                  ? ["--type-aware"]
                  : [];
            const start = performance.now();
            const [lint, diagnostics, cli] = await Promise.all([
              run(
                "oxlint",
                "--format=json",
                "--ignore-pattern",
                "**/node_modules/**",
                ...flags,
                ".",
              ),
              types?.request<unknown[]>("guardian/check"),
              mode === "tsrs-cli"
                ? run("tsrs", "--noEmit", "--pretty", "false")
                : undefined,
            ]);
            const report = JSON.parse(lint.out);
            const ms = performance.now() - start;
            const bad = action === "invalid";
            assert.ok(report.number_of_files >= 4000);
            assert.equal(
              lint.code,
              bad && mode === "fused" ? 1 : 0,
              lint.out.slice(0, 400),
            );
            assert.equal(
              report.diagnostics.length,
              bad && mode === "fused" ? 1 : 0,
              lint.out.slice(0, 400),
            );
            if (diagnostics)
              assert.equal(
                diagnostics.length,
                bad ? 1 : 0,
                JSON.stringify(diagnostics).slice(0, 400),
              );
            if (cli) assert.equal(cli.code, bad ? 2 : 0, cli.out.slice(0, 400));
            if (bad)
              assert.match(
                JSON.stringify(diagnostics ?? cli?.out ?? report.diagnostics),
                /2322/,
              );
            rows.push({
              trace,
              trial,
              mode,
              action,
              ms,
              files: report.number_of_files,
            });
          }
        } finally {
          types?.close();
        }
      }
  } finally {
    f.cleanup();
  }
}
console.log(JSON.stringify({ versions, rows }));
