import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { canonical } from "../workspace/inventory";
import { classifyRun, type RunResult } from "./results";

async function tail(stream: ReadableStream<Uint8Array>) {
  let text = "";
  const decoder = new TextDecoder();
  for await (const chunk of stream)
    text = (text + decoder.decode(chunk, { stream: true })).slice(-16384);
  return text + decoder.decode();
}
async function readReport(path: string) {
  const file = Bun.file(path);
  return (await file.exists()) ? file.text() : undefined;
}

export async function runTests(
  root: string,
  selected: string[],
  withCoverage: boolean,
  signal: AbortSignal,
): Promise<RunResult> {
  signal.throwIfAborted();
  const dir = mkdtempSync(join(tmpdir(), "guardian-"));
  try {
    const junit = join(dir, "junit.xml");
    const args = [
      process.execPath,
      "test",
      "--reporter=junit",
      "--reporter-outfile=" + junit,
    ];
    if (withCoverage)
      args.push(
        "--coverage",
        "--coverage-reporter=lcov",
        "--coverage-dir=" + dir,
      );
    args.push(...selected.map((file) => resolve(root, file)));
    const proc = Bun.spawn(args, {
      cwd: root,
      env: { ...process.env, BUN_BE_BUN: "1", NO_COLOR: "1" },
      stdout: "pipe",
      stderr: "pipe",
      signal,
      timeout: 55000,
      killSignal: "SIGKILL",
    });
    const [exitCode, stdout, stderr] = await Promise.all([
      proc.exited,
      tail(proc.stdout),
      tail(proc.stderr),
    ]);
    signal.throwIfAborted();
    const result = classifyRun({
      selected,
      exitCode,
      signal: proc.signalCode,
      xml: await readReport(junit),
      output: stdout + "\n" + stderr,
      normalize: (path) => canonical(root, path),
    });
    if (withCoverage && result.status === "PASS")
      result.report = await readReport(join(dir, "lcov.info"));
    return result;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
