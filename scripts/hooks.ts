import { affected, index } from "../packages/guardian/src/workspace/graph";
import {
  isCode,
  isConfig,
  snapshot,
} from "../packages/guardian/src/workspace/inventory";
import {
  existsSync,
  lstatSync,
  readdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

function run(cmd: string[], cwd = ".", env = process.env) {
  const child = Bun.spawnSync(cmd, {
    cwd,
    env,
    stdin: "ignore",
    stderr: "inherit",
  });
  if (!child.success) {
    process.stderr.write(child.stdout);
    throw new Error(cmd.join(" ") + " failed");
  }
  return child.stdout.toString();
}

// No filters means Bun must discover tests across the whole workspace.
function selection(root: string, paths: string[]) {
  if (
    paths.some((p) => !isCode(p) || isConfig(p) || !existsSync(join(root, p)))
  )
    return [];
  if (
    paths.every(
      (p) =>
        p.startsWith("packages/benchmarks/") ||
        p.startsWith("tests/benchmark/"),
    )
  )
    return ["./tests/benchmark", "./packages/benchmarks"];
  if (
    paths.some(
      (p) => !p.startsWith("packages/guardian/src/") && !p.startsWith("tests/"),
    )
  )
    return [];
  const disk = snapshot(root);
  const next = index(root, disk);
  // Uncertain imports add conservative consumers but cannot prove a direct mapping.
  const known = { edges: next.edges, uncertain: new Set<string>() };
  for (const p of paths) {
    if (
      !disk.files.has(p) ||
      next.uncertain.has(p) ||
      !affected({ changes: [p], next: known, tests: disk.tests }).ids.length
    )
      return [];
  }
  return affected({ changes: paths, next, tests: disk.tests }).ids.map(
    (p) => "./" + p,
  );
}

export function verify(mode: string, base?: string, head?: string) {
  const staged = mode === "staged";
  if (
    !staged &&
    ((mode !== "range" && mode !== "code") ||
      !base ||
      !head ||
      base.startsWith("-") ||
      head.startsWith("-"))
  )
    throw new Error("Expected staged or range/code BASE HEAD");
  const root = mkdtempSync(join(tmpdir(), "guardian-hooks-"));
  const cwd = join(root, "snapshot");
  try {
    const env = { ...process.env };
    let files: string[] = [];
    // hk supplies origin/HEAD even when the first push has no remote base.
    const initial =
      base === "origin/HEAD" &&
      !Bun.spawnSync([
        "git",
        "rev-parse",
        "--verify",
        "--quiet",
        "refs/remotes/origin/HEAD^{commit}",
      ]).success;
    if (!staged) {
      env.GIT_INDEX_FILE = join(root, "index");
      run(["git", "read-tree", head!], ".", env);
      if (!initial)
        files = run([
          "git",
          "diff",
          "--no-renames",
          "--name-only",
          "-z",
          base!,
          head!,
          "--",
        ])
          .split("\0")
          .filter(Boolean);
      if (!initial && !files.length && mode !== "code") return;
    }
    run(["git", "checkout-index", "--all", "--prefix=" + cwd + "/"], ".", env);
    // Mirror Bun's isolated installs for packages/* and apps/* without
    // traversing tracked symlinks or evaluating globs from the target commit.
    const dirs = ["."];
    const directory = (path: string) =>
      lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
    for (const parent of ["packages", "apps"]) {
      const tree = join(cwd, parent);
      if (!directory(tree) || !directory(parent)) continue;
      for (const child of readdirSync(tree, { withFileTypes: true })) {
        const dir = join(parent, child.name);
        if (child.isDirectory() && directory(dir)) dirs.push(dir);
      }
    }
    for (const dir of dirs) {
      const modules = join(dir, "node_modules");
      if (existsSync(modules))
        symlinkSync(resolve(modules), join(cwd, modules), "dir");
    }
    const childEnv = { ...process.env };
    for (const name of run(["git", "rev-parse", "--local-env-vars"])
      .trim()
      .split("\n"))
      delete childEnv[name];
    function check(...args: string[]) {
      process.stdout.write(run(args, cwd, childEnv));
    }
    // Lint the complete repository scope, including for deletions and config-only changes.
    if (mode !== "code") check("bun", "run", "lint");
    if (mode === "code") {
      childEnv.GIT_DIR = run(["git", "rev-parse", "--absolute-git-dir"]).trim();
      childEnv.GIT_WORK_TREE = cwd;
      childEnv.GIT_INDEX_FILE = env.GIT_INDEX_FILE;
      check(
        "bun",
        "run",
        "bun-revet-scanner",
        "scan",
        "--kind",
        "code",
        ...(initial ? [] : ["--changed", base!, "--changed-head", head!]),
        "--download-binaries",
        "--fail-on-findings",
        "--format",
        "sarif",
        "--output",
        resolve(".revet/sarif/code.sarif"),
      );
    } else if (staged) {
      const changed = run([
        "git",
        "diff",
        "--cached",
        "--diff-filter=ACMRT",
        "--name-only",
        "-z",
        "--",
      ])
        .split("\0")
        .filter(Boolean);
      const formatted = changed.filter((p) =>
        /\.(?:[cm]?[jt]sx?|jsonc?|ya?ml|mdx?|html?|css|scss|graphql|gql|vue|svelte|astro)$/i.test(
          p,
        ),
      );
      if (formatted.length)
        check(
          "bun",
          "fmt",
          "--no-script",
          "--check",
          ...formatted.map((p) => "./" + p),
        );
      check("bun", "check", "--no-script", "-p", ".");
      if (existsSync(join(cwd, "apps/docs/tsconfig.json")))
        check("bun", "check", "--no-script", "-p", "apps/docs");
      const docs = changed.filter((p) => /\.mdx?$/i.test(p));
      if (docs.length) {
        for (const style of [
          "config/scripts",
          "Std",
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
          if (existsSync(dir)) symlinkSync(resolve(dir), join(cwd, dir), "dir");
        }
        check("vale", ...docs.map((p) => "./" + p));
      }
    } else
      check("bun", "test", "--bail", ...(initial ? [] : selection(cwd, files)));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (import.meta.main) verify(Bun.argv[2]!, Bun.argv[3], Bun.argv[4]);
