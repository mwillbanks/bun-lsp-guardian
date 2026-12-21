// Native qualification is a real-process gate. Never launch this from the MCP server.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { compilerArgs } from "../../packages/guardian/build";
import { compilation } from "../../packages/guardian/build-profile";

const [target, asset, packageFile] = process.argv.slice(2);
assert.equal(target, "bun-" + process.platform + "-" + process.arch);
assert.equal(
  asset,
  (process.platform === "linux" ? "linux-glibc" : "darwin") +
    "-" +
    process.arch,
);
assert.ok(
  packageFile && (await Bun.file(packageFile).exists()),
  "Supply the qualified npm tarball",
);
const reports = join("bin", "profiles", asset);
function run(command: string[]) {
  const result = Bun.spawnSync(command, {
    timeout: 180_000,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
  });
  assert.equal(result.exitCode, 0, result.stderr.toString().slice(-4096));
  return { stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

type Finding = { rank: number; file: string; line: number; reason: string };
let findings: Finding[] = [];
const results: Record<string, Record<string, number>> = {};
for (const profile of ["bytecode", "aot-untrimmed", "aot"]) {
  const plan = compilation(["--profile", profile, "--target", target]);
  const args = await compilerArgs(plan);
  if (profile === "aot") {
    const explain = (format: string) =>
      run([
        process.execPath,
        ...args.slice(0, -4),
        "--explain=" + format,
        ...args.slice(-4),
      ]);
    const records = explain("json")
      .stdout.split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line));
    findings = records.filter(
      (row) =>
        row.file?.startsWith("packages/guardian/") &&
        Number.isInteger(row.rank),
    );
    assert.ok(findings.length);
    await Bun.write(join(reports, "explain.json"), JSON.stringify(records));
    const trim = explain("trim");
    assert.match(trim.stderr, /trim/);
    await Bun.write(join(reports, "trim.txt"), trim.stdout + trim.stderr);
  } else run([process.execPath, ...args]);
  const archive = join(
    "bin",
    "guardian-" +
      (profile === "bytecode" ? "" : profile + "-") +
      asset +
      ".tar.gz",
  );
  run(["tar", "-czf", archive, "-C", "bin", plan.name]);
  const report = join(reports, profile + ".json");
  run([
    process.execPath,
    join(import.meta.dir, "distribution.ts"),
    "bin",
    profile,
    archive,
    report,
    packageFile,
  ]);
  results[profile] = await Bun.file(report).json();
}
assert.ok(
  results.aot.bytes < results["aot-untrimmed"].bytes,
  "Trim did not reduce executable size",
);
const stages = {
  startupMs: /mcp-lsp-bridge|mcp\/dispatch/,
  discoveryMs: /mcp\/(dispatch|protocol|capabilities)/,
  coldMs: /workspace\/|test\/|lsp\/providers/,
  warmMs: /verification\/|workspace\/inventory/,
  fanoutMs: /lsp\/(shared|client)|mcp\/dispatch/,
};
// Compiler ranks identify investigation sites, not measured function durations.
const comparison = Object.entries(stages)
  .map(([stage, paths]) => ({
    stage,
    deltaMs: results.aot[stage] - results.bytecode[stage],
    candidates: findings
      .filter((f) => paths.test(f.file))
      .sort((a, b) => a.rank - b.rank)
      .slice(0, 5)
      .map(({ rank, file, line, reason }) => ({ rank, file, line, reason })),
  }))
  .sort((a, b) => b.deltaMs - a.deltaMs);
for (const result of Object.values(results))
  assert.equal(result.reused, results.bytecode.reused);
const summary = { target, bun: Bun.version, results, comparison };
await Bun.write(
  join(reports, "comparison.json"),
  JSON.stringify(summary, null, 2),
);
console.error(JSON.stringify(results));
