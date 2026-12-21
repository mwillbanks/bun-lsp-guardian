import { readFileSync, realpathSync } from "node:fs";
import { relative, resolve } from "node:path";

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

const root = resolve(import.meta.dir, "..");

function inventory() {
  const guardian: string[] = [];
  const adapter: string[] = [];
  const tooling: string[] = [];
  const excluded: string[] = [];
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const glob = new Bun.Glob(
    "{packages,apps,scripts}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts}",
  );
  for (const path of [
    ...glob.scanSync({ cwd: root, onlyFiles: true }),
  ].sort()) {
    if (
      path.split("/").includes("node_modules") ||
      /\.(test|spec)\.[^.]+$|\/tests\//.test(path)
    )
      continue;
    if (
      /^packages\/(guardian\/adapter|opencode-guardian\/bin)\/|^apps\/docs\/(out|dist|build)\//.test(
        path,
      )
    ) {
      excluded.push("Generated: " + path);
      continue;
    }
    if (/\.d\.[cm]?ts$/.test(path)) {
      excluded.push("Declaration: " + path);
      continue;
    }
    const source = resolve(root, path);
    if (
      /\.[cm]?ts$/.test(path) &&
      !transpiler
        .transformSync(readFileSync(source, "utf8"))
        .replace(/^export\s*\{\s*\};?$/gm, "")
        .trim()
    ) {
      excluded.push("Non-executable: " + path);
      continue;
    }
    if (
      path.startsWith("packages/guardian/") &&
      path !== "packages/guardian/build.ts"
    )
      guardian.push(source);
    else if (path.startsWith("packages/opencode-guardian/src/"))
      adapter.push(source);
    else tooling.push(source);
  }
  if (!guardian.length || !adapter.length)
    throw Error("Empty runtime inventory");
  return { guardian, adapter, tooling, excluded };
}

export function qualify(
  sources: string[],
  reports: string[],
  adapter: string[] = [],
  tooling: string[] = [],
) {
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
  const missing = (paths: string[]) =>
    paths
      .filter((path) => !files.has(realpathSync(path)))
      .map((path) => relative(root, path));
  const absent = missing([...sources, ...adapter]);
  const omissions = missing(tooling);
  const project = totals(files.keys());
  const combined = `Project: ${project.hit}/${project.lines} lines across ${files.size} uploaded sources`;
  const report = [
    combined,
    ...omissions.map((path) => "Unmeasured tooling: " + path),
  ];
  if (absent.length)
    throw Error(
      [
        ...report,
        ...absent.map((path) => "Unmeasured runtime module: " + path),
      ].join("\n"),
    );
  function totals(paths: Iterable<string>) {
    let lines = 0,
      hit = 0,
      functions = 0,
      called = 0;
    for (const source of paths) {
      const record = files.get(source);
      if (!record) throw Error("Incomplete source inventory");
      lines += record.lines.size;
      hit += [...record.lines.values()].filter(Boolean).length;
      functions += record.functions;
      called += record.called;
    }
    return { lines, hit, functions, called };
  }
  const { hit, lines, called, functions } = totals(expected);
  const summary = `Guardian: ${hit}/${lines} lines, ${called}/${functions} functions`;
  report.unshift(summary);
  report.push(
    `Runtime evidence: ${expected.size} Guardian and ${adapter.length} OpenCode sources`,
  );
  const result = report.join("\n");
  if (100 * hit <= 95 * lines || 100 * called <= 95 * functions)
    throw Error(result + "\nGuardian lines and functions must exceed 95% each");
  if (100 * project.hit < 95 * project.lines)
    throw Error(result + "\nProject must reach 95% across all LCOV inputs");
  return result;
}

if (import.meta.main) {
  const inventoryPath = resolve(root, "coverage/inventory.txt");
  await Bun.write(inventoryPath, "INCOMPLETE: coverage not qualified\n");
  const { guardian, adapter, tooling, excluded } = inventory();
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
  let summary: string;
  try {
    summary = qualify(guardian, reports, adapter, tooling);
  } catch (error) {
    if (error instanceof Error && /^(Guardian|Project):/.test(error.message))
      await Bun.write(
        inventoryPath,
        [...excluded, error.message].join("\n") + "\n",
      );
    throw error;
  }
  const inventoryReport = [...excluded, summary].join("\n");
  await Bun.write(inventoryPath, inventoryReport + "\n");
  console.log(inventoryReport);
}
