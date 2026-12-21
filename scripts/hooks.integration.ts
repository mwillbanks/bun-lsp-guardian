import { strict as assert } from "node:assert";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

const cwd = mkdtempSync(join(tmpdir(), "guardian-hook-test-"));
const path = (file: string) => join(cwd, file);
function run(args: string[], pass = true, input = "") {
  const result = Bun.spawnSync(args, {
    cwd,
    stdin: Buffer.from(input),
    env: { ...process.env, CI: "1", GIT_TERMINAL_PROMPT: "0" },
  });
  const log = result.stdout.toString() + result.stderr.toString();
  assert.equal(result.success, pass, args.join(" ") + "\n" + log);
  return log.trim();
}
const git = (...args: string[]) => run(["git", ...args]);
try {
  git("init", "-b", "main");
  git("config", "user.name", "Fixture");
  git("config", "user.email", "fixture@example.invalid");
  git("config", "commit.gpgsign", "false");
  mkdirSync(path("scripts"));
  mkdirSync(path("tests"));
  const workspace = "packages/opencode-guardian";
  mkdirSync(path(workspace), { recursive: true });
  writeFileSync(path(workspace + "/package.json"), '{"name":"fixture"}');
  writeFileSync(
    path(workspace + "/index.ts"),
    'export { value } from "fixture-isolated/encoding";',
  );
  for (const file of [
    "hk.pkl",
    "scripts/hooks.ts",
    "commitlint.config.mjs",
    ".vale.ini",
    ".gitignore",
  ])
    copyFileSync(file, path(file));
  symlinkSync(resolve("node_modules"), path("node_modules"), "dir");
  mkdirSync(path(".vale/styles/config/vocabularies/Guardian"), {
    recursive: true,
  });
  const vocabulary = ".vale/styles/config/vocabularies/Guardian/accept.txt";
  copyFileSync(vocabulary, path(vocabulary));
  writeFileSync(
    path("package.json"),
    JSON.stringify({
      private: true,
      scripts: { lint: "bun lint --no-script packages tests scripts" },
    }),
  );
  const lintPath = "packages/with spaces.ts";
  writeFileSync(path(lintPath), "export const clean = 1;\n");
  const config = ".oxlintrc.json";
  const rules = (severity: string) =>
    JSON.stringify({ rules: { "no-debugger": severity } });
  writeFileSync(path(config), rules("error"));
  writeFileSync(path("tsconfig.json"), '{ "include": ["sample.ts"] }\n');
  writeFileSync(path("sample.ts"), "export const x = 1;\n");
  writeFileSync(
    path("tests/sample.test.ts"),
    'import { test, expect } from "bun:test";\nimport { value } from "../packages/opencode-guardian";\ntest("isolated workspace dependency", () => expect(value).toBe(42));\n',
  );
  writeFileSync(path("unrelated.ts"), "const badFormatting=1;");
  git("add", ".", ":(exclude)node_modules");
  git("commit", "-m", "test: create fixture");
  const dependency = path(workspace + "/node_modules/fixture-isolated");
  mkdirSync(dependency, { recursive: true });
  writeFileSync(join(dependency, "encoding.js"), "export const value = 42;");
  symlinkSync(resolve("packages/guardian"), path("packages/guardian"), "dir");
  const base = git("rev-parse", "HEAD");
  for (const style of [
    "Std",
    "config/scripts",
    "Google",
    "A11y",
    "Readme",
    "Contributing",
    "Welcoming",
    "Tutorial",
    "Reference",
    "HowTo",
    "Explanation",
  ]) {
    const dir = join(".vale/styles", style);
    symlinkSync(resolve(dir), path(dir), "dir");
  }
  git("remote", "add", "origin", cwd);
  run(["hk", "install"]);
  writeFileSync(path("sample.ts"), "export const x = 2;\n");
  writeFileSync(path("sample.md"), "# Sample\n");
  git("add", "sample.ts", "sample.md");
  const unstaged = "export const x = ;\n";
  writeFileSync(path("sample.ts"), unstaged);
  writeFileSync(path(lintPath), "debugger;\n");
  git("add", lintPath);
  writeFileSync(path(lintPath), "export const clean = 1;\n");
  assert.match(
    run(["bun", "scripts/hooks.ts", "staged"], false),
    /no-debugger/,
  );
  git("add", lintPath);
  writeFileSync(path(lintPath), "debugger;\n");
  const before = git("write-tree");
  assert.match(
    run(["git", "commit", "-m", "not conventional"], false),
    /type-empty/,
  );
  assert.equal(git("write-tree"), before);
  git("commit", "-m", "test: validate staged content");
  assert.equal(readFileSync(path("sample.ts"), "utf8"), unstaged);
  assert.equal(git("show", "HEAD:sample.ts"), "export const x = 2;");
  const report = JSON.parse(
    readFileSync(path(".revet/sarif/secrets.sarif"), "utf8"),
  );
  assert.equal(report.version, "2.1.0");
  assert.ok(report.runs.length);
  const head = git("rev-parse", "HEAD");
  const range = (a: string, b: string, pass = true) =>
    run(["bun", "scripts/hooks.ts", "range", a, b], pass);
  assert.match(range(base, head), /isolated workspace dependency/);
  range(head, head);
  range("unknown", head, false);
  assert.match(range("origin/HEAD", head), /1 pass/);
  run(["bun", "scripts/hooks.ts", "code", "origin/HEAD", head]);
  const push = [
    "hk",
    "run",
    "pre-push",
    "--from-hook",
    "--profile",
    "security",
    "origin",
    "fixture",
  ];
  const line = (from: string, branch: string) =>
    "refs/heads/" +
    branch +
    " " +
    head +
    " refs/heads/" +
    branch +
    " " +
    from +
    "\n";
  assert.match(run(push, true, line(base, "main")), /affected-tests/);
  assert.equal(
    JSON.parse(readFileSync(path(".revet/sarif/code.sarif"), "utf8")).version,
    "2.1.0",
  );
  run(push, true, line("0".repeat(40), "new"));
  assert.match(
    run(push, false, line(base, "main") + line(base, "other")),
    /multiple|several|range/i,
  );
  const synthetic = "ghp_" + "Abc123def45G".repeat(3);
  writeFileSync(path("sample.md"), "token = " + synthetic + "\n");
  git("add", "sample.md");
  const rejected = run(["hk", "run", "pre-commit", "--step", "secrets"], false);
  const sarif = readFileSync(path(".revet/sarif/secrets.sarif"), "utf8");
  assert.ok(!rejected.includes(synthetic) && !sarif.includes(synthetic));
  assert.ok(
    JSON.parse(sarif).runs.some(
      (r: { results: unknown[] }) => r.results.length > 0,
    ),
  );
  writeFileSync(path("sample.md"), "# Sample\n");
  git("add", "sample.md");
  // The outgoing commit, not the working tree, supplies both inputs and config.
  writeFileSync(path(config), rules("warn"));
  git("add", lintPath, config);
  git("commit", "--no-verify", "-m", "test: permit debugger warning");
  range(head, "HEAD");
  writeFileSync(path(config), rules("error"));
  git("add", config);
  git("commit", "--no-verify", "-m", "test: change only lint configuration");
  writeFileSync(path(config), rules("warn"));
  assert.match(range("HEAD~1", "HEAD", false), /no-debugger/);
  assert.match(range("origin/HEAD", "HEAD", false), /no-debugger/);
  git("rm", lintPath);
  git("mv", "sample.md", "renamed.md");
  git("rm", "--cached", "sample.ts");
  git(
    "-c",
    "core.hooksPath=/dev/null",
    "commit",
    "--no-verify",
    "-m",
    "test: exercise deletion and rename",
  );
  range(head, "HEAD");
  git("rm", "tests/sample.test.ts");
  git("commit", "--no-verify", "-m", "test: remove discovery");
  range(head, "HEAD", false);
  const previous = git("rev-parse", "HEAD");
  mkdirSync(path("packages/benchmarks"));
  writeFileSync(
    path("packages/benchmarks/example.test.ts"),
    'import { test } from "bun:test";test("colocated failure",()=>{throw Error("BENCHMARK_SENTINEL")});',
  );
  git("add", "packages/benchmarks");
  git("commit", "--no-verify", "-m", "test: add benchmark");
  assert.match(range(previous, "HEAD", false), /BENCHMARK_SENTINEL/);
  assert.match(range(head, "HEAD", false), /BENCHMARK_SENTINEL/);
  mkdirSync(path("tests/utils"), { recursive: true });
  writeFileSync(path("tests/utils/value.ts"), "export const value=1;");
  writeFileSync(
    path("tests/value.test.ts"),
    'import { test,expect } from "bun:test";import {value} from "./utils/value";test("reverse consumer",()=>expect(value).toBe(2));',
  );
  git("add", "tests");
  git("commit", "--no-verify", "-m", "test: add reverse consumer");
  writeFileSync(path("tests/utils/value.ts"), "export const value=2;");
  git("add", "tests");
  git("commit", "--no-verify", "-m", "test: change value");
  assert.match(range("HEAD~1", "HEAD"), /reverse consumer/);
} finally {
  rmSync(cwd, { recursive: true, force: true });
}
