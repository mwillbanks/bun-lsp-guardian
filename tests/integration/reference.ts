// Independent CI entrypoint. No Guardian modules or result parsers.
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { strict as assert } from "node:assert";
import { benchLintArgs } from "../../packages/benchmarks/generate";
import { createConsumer } from "../e2e/consumer";
import { scenarios, type Scenario } from "../e2e/scenarios";

export function revision(root: string) {
  const hash = createHash("sha256");
  const paths = [
    ...new Bun.Glob("**/*").scanSync({ cwd: root, dot: true, onlyFiles: true }),
  ]
    .filter(
      (name) =>
        !name.split("/").includes("node_modules") && name !== "bun.lock",
    )
    .sort();
  for (const path of paths)
    hash
      .update(path)
      .update("\0")
      .update(readFileSync(join(root, path)))
      .update("\0");
  return hash.digest("hex");
}

function native(root: string, command: string[], accepted = [0, 1]) {
  const result = Bun.spawnSync(command, { cwd: root, timeout: 60_000 });
  const stderr = result.stderr.toString();
  const stdout = result.stdout.toString();
  assert.ok(
    !result.signalCode &&
      result.exitCode !== null &&
      accepted.includes(result.exitCode),
    JSON.stringify({ command, stderr, stdout }),
  );
  return { exit: result.exitCode, stderr, stdout };
}

export function referenceTests(
  root: string,
  dir: string,
  selection: string[],
  withCoverage: boolean,
) {
  const report = join(dir, "report.xml");
  const run = native(root, [
    process.execPath,
    "test",
    "--reporter=junit",
    "--reporter-outfile=" + report,
    ...(withCoverage
      ? ["--coverage", "--coverage-reporter=lcov", "--coverage-dir=" + dir]
      : []),
    ...selection.map((file) => "./" + file),
  ]);
  const junit = existsSync(report) ? readFileSync(report, "utf8") : "";
  assert.match(junit, /<testcase\b/);
  // The controlled fixture has flat suites and simple ASCII test names.
  const identities = Array.from(
    junit.matchAll(/<testsuite\b([^>]*)>([\s\S]*?)<\/testsuite>/g),
  ).flatMap((suite) => {
    const path =
      /\bfile="([^"]+)"/.exec(suite[1])?.[1] ??
      /\bname="([^"]+)"/.exec(suite[1])?.[1];
    assert.ok(path, suite[1]);
    const file = path.startsWith("/")
      ? relative(root, path)
      : path.replace(/^\.\//, "");
    return Array.from(
      suite[2].matchAll(/<testcase\b([^>]*?)(?:\/>|>([\s\S]*?)<\/testcase>)/g),
      (item) => {
        const test = /\bname="([^"]+)"/.exec(item[1])?.[1];
        assert.ok(test, item[1]);
        return {
          file,
          test,
          failed: /<(?:failure|error)\b/.test(item[2] ?? ""),
        };
      },
    );
  });
  assert.ok(identities.length, junit);

  return { run, junit, identities };
}

export function check(root: string, scenario: Scenario) {
  const dir = mkdtempSync(join(tmpdir(), "reference "));
  try {
    const files = [...new Bun.Glob("**/*.test.ts").scanSync({ cwd: root })]
      .filter((f) => !f.includes("node_modules/"))
      .sort();
    const selection = scenario.coverage
      ? ["packages/core/index.test.ts"]
      : files;
    const { run, junit, identities } = referenceTests(
      root,
      dir,
      selection,
      !!scenario.coverage,
    );
    assert.equal(
      run.exit,
      scenario.failed ? 1 : 0,
      JSON.stringify({ scenario, run }),
    );

    if (!scenario.failed)
      assert.deepEqual(
        [...new Set(identities.map((test) => test.file))].sort(),
        selection,
        junit,
      );
    const lint = native(root, [process.execPath, ...benchLintArgs]);
    const types = native(
      root,
      [
        process.execPath,
        join(root, "node_modules/typescript/bin/tsc"),
        "--noEmit",
        "--pretty",
        "false",
      ],
      [0, 1, 2],
    );
    const diagnostics: {
      server: string;
      file: string;
      line: number;
      column: number;
      code: string | number;
      message: string;
      severity: string;
    }[] = [];
    const report = JSON.parse(lint.stdout);
    assert.ok(report.number_of_files > 0 && report.number_of_rules > 0);
    for (const diagnostic of report.diagnostics) {
      diagnostics.push({
        server: "lint",
        file: diagnostic.filename.replace(/^\.\//, ""),
        line: diagnostic.labels[0].span.line,
        column: diagnostic.labels[0].span.column,
        code: diagnostic.code,
        message: diagnostic.message,
        severity: diagnostic.severity,
      });
    }
    for (const match of types.stdout.matchAll(
      /^(.+?)\((\d+),(\d+)\): error TS(\d+): (.*)$/gm,
    )) {
      diagnostics.push({
        server: "types",
        file: match[1],
        line: Number(match[2]),
        column: Number(match[3]),
        code: Number(match[4]),
        message: match[5],
        severity: "error",
      });
    }
    for (const [server, result] of Object.entries({ types, lint })) {
      const failed = diagnostics.some(
        (d) => d.server === server && d.severity === "error",
      );
      assert.equal(
        result.exit !== 0,
        failed,
        JSON.stringify({ scenario, server, result }),
      );
      if (scenario.name !== "delete")
        assert.equal(
          failed,
          scenario.provider === server,
          JSON.stringify({ scenario, server, result }),
        );
    }
    const lines: number[] = [];
    let lcov = "";
    if (scenario.coverage) {
      lcov = readFileSync(join(dir, "lcov.info"), "utf8");
      const record = lcov.split("end_of_record").find((block) => {
        const path = /^SF:(.+)$/m.exec(block)?.[1];
        return (
          path &&
          (path.startsWith("/")
            ? relative(root, path)
            : path.replace(/^\.\//, "")) === scenario.coverage
        );
      });
      assert.ok(record && record.includes("DA:"), lcov);
      for (const match of record.matchAll(/^DA:(\d+),0(?:,.*)?$/gm))
        lines.push(Number(match[1]));
      assert.equal(lines.includes(5), scenario.name === "branch", lcov);
    }
    return {
      revision: revision(root),
      name: scenario.name,
      files,
      selection,
      identities,
      diagnostics,
      lines,
      status: run.exit || lint.exit || types.exit ? "FAIL" : "PASS",
      raw: { run, junit, lint, types, lcov },
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
export type Evidence = ReturnType<typeof check>;
export async function reference() {
  const root = await createConsumer();
  try {
    return scenarios.map((scenario) => {
      scenario.mutate(root);
      return check(root, scenario);
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  const manifest = JSON.stringify(await reference());
  if (process.argv[2] === "--save")
    await Bun.write("bin/reference.json", manifest);
  else console.log(manifest);
}
