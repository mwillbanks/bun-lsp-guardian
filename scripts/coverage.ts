import { realpathSync } from "node:fs";
import { resolve } from "node:path";

type RecordHits = {
  functions: number;
  called: number;
  lines: Map<number, boolean>;
};

function parse(record: string): RecordHits {
  const counts = [...record.matchAll(/^(FNF|FNH|LF|LH):(\d+)$/gm)];
  function count(label: string) {
    const matches = counts.filter((match) => match[1] === label);
    const value = Number(matches[0]?.[2]);
    if (matches.length !== 1 || !Number.isSafeInteger(value))
      throw Error("Invalid " + label);
    return value;
  }
  const functions = count("FNF");
  const called = count("FNH");
  const lines = new Map<number, boolean>();
  for (const [, key, hits] of record.matchAll(/^DA:(\d+),(\d+)$/gm)) {
    const line = Number(key);
    if (!Number.isSafeInteger(line) || !line || lines.has(line))
      throw Error("Invalid line");
    lines.set(line, Number(hits) > 0);
  }
  if (
    called > functions ||
    !lines.size ||
    lines.size !== count("LF") ||
    [...lines.values()].filter(Boolean).length !== count("LH")
  )
    throw Error("Incomplete LCOV");
  return { functions, called, lines };
}

export function qualify(sources: string[], reports: string[]) {
  const files = new Map<string, RecordHits>();
  const expected = new Set(sources.map((path) => realpathSync(path)));
  for (const report of reports) {
    const records = report
      .trim()
      .replaceAll("\r", "")
      .split(/^end_of_record$/m);
    if (records.pop()?.trim() || !records.length)
      throw Error("Missing or truncated LCOV report");
    for (const record of records) {
      const path = realpathSync(/^SF:(.+)$/m.exec(record)?.[1] ?? "");
      // Account for every file uploaded to Codecov, including tooling and fixtures.
      const current = parse(record);
      const old = files.get(path);
      if (old) {
        // Bun omits named FNDA. Never assume complementary function hits.
        current.called = Math.max(old.called, current.called);
        current.functions = Math.max(old.functions, current.functions);
        for (const [line, hit] of old.lines)
          current.lines.set(line, hit || !!current.lines.get(line));
      }
      files.set(path, current);
    }
  }
  function totals(paths: Iterable<string>) {
    let lines = 0,
      hit = 0,
      functions = 0,
      called = 0;
    for (const source of paths) {
      const record = files.get(source);
      if (!record) throw Error("Unmeasured runtime module: " + source);
      lines += record.lines.size;
      hit += [...record.lines.values()].filter(Boolean).length;
      functions += record.functions;
      called += record.called;
    }
    return { lines, hit, functions, called };
  }
  const { hit, lines, called, functions } = totals(expected);
  const summary = `Guardian: ${hit}/${lines} lines, ${called}/${functions} functions`;
  if (100 * hit <= 95 * lines || 100 * called <= 95 * functions)
    throw Error(summary + " must exceed 95% each");
  const project = totals(files.keys());
  const combined = `Project: ${project.hit}/${project.lines} lines`;
  if (100 * project.hit < 95 * project.lines)
    throw Error(combined + " must reach 95% across all LCOV inputs");
  return summary + "\n" + combined;
}

if (import.meta.main) {
  const root = resolve(import.meta.dir, "..");
  const runtime = resolve(root, "packages/guardian");
  const sources = [
    ...new Bun.Glob("**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}").scanSync({
      cwd: runtime,
      onlyFiles: true,
    }),
  ]
    .filter(
      (path) =>
        path !== "build.ts" &&
        // Generated npm bundles are exercised separately by pack-check.
        path !== "adapter/index.js" &&
        path !== "adapter/accept.js" &&
        !path.endsWith(".d.ts") &&
        !path.split("/").includes("node_modules"),
    )
    .map((path) => resolve(runtime, path));
  const directory = resolve(root, "coverage", crypto.randomUUID());
  const reports: string[] = [];
  // Keep transport tests in a separate process. Never run a suite in both.
  for (const [name, selection] of [
    ["main", "--path-ignore-patterns=**/tests/protocol/**"],
    ["protocol", "./tests/protocol"],
  ] as const) {
    const output = resolve(directory, name);
    const run = Bun.spawnSync(
      [
        process.execPath,
        "test",
        selection,
        "--coverage-reporter=lcov",
        "--coverage-dir",
        output,
      ],
      {
        cwd: root,
        stdout: "inherit",
        stderr: "inherit",
        env: { ...process.env, GUARDIAN_REFERENCE_CAPTURE: "1" },
      },
    );
    if (!run.success) throw Error("Coverage tests failed: " + name);
    reports.push(await Bun.file(resolve(output, "lcov.info")).text());
  }
  console.log(qualify(sources, reports));
}
