// CI-only native controls. Keep this independent of Guardian's planner and parsers.
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { generate, type Size } from "./generate";
import { session, edit, target, type Action } from "./workloads";

export async function control(
  root: string,
  action: Action | "cold",
  incremental: boolean,
  total: number,
) {
  const report = mkdtempSync(join(tmpdir(), "baseline-"));
  const coverage = action === "coverage";
  const all =
    !coverage &&
    (!incremental || ["shared", "config", "full", "cold"].includes(action));
  const calls: string[][] = [];
  const usage: {
    command: string;
    cpuSeconds: number;
    maxProcessKiB: number;
  }[] = [];
  async function run(cmd: string[], expected = 0) {
    calls.push(cmd);
    const proc = Bun.spawn(cmd, {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 90000,
    });
    const [code, out, err] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const resources = proc.resourceUsage();
    assert.ok(resources, "Missing subprocess resource usage");
    usage.push({
      command: cmd[0],
      cpuSeconds: Number(resources.cpuTime.total) / 1_000_000,
      maxProcessKiB: resources.maxRSS / 1024,
    });
    assert.equal(code, expected, err.slice(-1000) + out.slice(-1000));
    return out + err;
  }
  try {
    const args = [
      process.execPath,
      "test",
      "--reporter=junit",
      "--reporter-outfile=" + join(report, "result.xml"),
    ];
    if (coverage)
      args.push(
        "--coverage",
        "--coverage-reporter=lcov",
        "--coverage-dir=" + report,
      );
    if (!all) args.push("./" + target.replace(".ts", ".test.ts"));
    const jobs = [run(args, action === "fail" ? 1 : 0)];
    if (!coverage) {
      jobs.push(
        run([
          join(root, "node_modules/.bin/oxlint"),
          "--format=json",
          "--ignore-pattern",
          "**/node_modules/**",
          ".",
        ]),
      );
      jobs.push(
        run([
          process.execPath,
          join(root, "node_modules/typescript/bin/tsc"),
          "--noEmit",
          "--pretty",
          "false",
          ...(incremental
            ? [
                "--incremental",
                "--tsBuildInfoFile",
                join(root, ".control.tsbuildinfo"),
              ]
            : []),
        ]),
      );
    }
    const settled = await Promise.allSettled(jobs);
    const output = settled.map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    });
    const xml = readFileSync(join(report, "result.xml"), "utf8");
    assert.equal((xml.match(/<testcase\b/g) ?? []).length, all ? total : 1);
    assert.equal(xml.includes("<failure"), action === "fail");
    if (coverage) {
      const text = readFileSync(join(report, "lcov.info"), "utf8");
      const block = text.split("end_of_record").find((b) => b.includes(target));
      assert.ok(
        block && /^DA:\d+,[1-9]/m.test(block) && !/^DA:\d+,0$/m.test(block),
      );
    } else assert.equal(JSON.parse(output[1]).diagnostics.length, 0);
    return {
      valid: true,
      resources: {
        measurement: "subprocess-rusage",
        cpuSeconds: usage.reduce((total, item) => total + item.cpuSeconds, 0),
        maxProcessKiB: Math.max(...usage.map((item) => item.maxProcessKiB)),
        processes: usage,
        limitations:
          "CPU is a direct-child lower bound; maxProcessKiB is a single-process maximum, not concurrent process-tree RSS. See https://bun.com/docs/runtime/child-process#resource-usage",
      },
      calls: calls.length,
      suites: all ? total : 1,
      bytes: Buffer.byteLength(output.join("")),
    };
  } finally {
    rmSync(report, { recursive: true, force: true });
  }
}

export async function runControl(
  size: Size,
  trial: number,
  incremental: boolean,
) {
  const f = generate(size);
  try {
    const actions: Action[] = [...session, "noop", "burst", "full"];
    for (const [step, action] of (["cold", ...actions] as const).entries()) {
      const start = performance.now();
      if (action !== "cold") edit(f, action, step);
      const evidence = await control(f.root, action, incremental, f.total);
      console.log(
        JSON.stringify({
          trial,
          step: step - 1,
          action,
          size,
          mode: incremental ? "targeted-cli" : "full-cli",
          ms: performance.now() - start,
          ...evidence,
        }),
      );
    }
  } finally {
    f.cleanup();
  }
}
