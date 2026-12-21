import { statSync } from "node:fs";
import { guardProcess, remaining } from "./deadline";

export const missingRuntime =
  "Guardian tests require Bun 1.5.0 or later on PATH";

// The compiled bridge is not a Bun CLI. Resolve the consumer's Bun separately.
export function bunTool(path = process.env.PATH) {
  try {
    const binary = Bun.which("bun", { PATH: path });
    if (binary && path) {
      const stat = statSync(binary, { bigint: true });
      return {
        binary,
        identity: [binary, stat.ino, stat.ctimeNs, stat.size].join(":"),
      };
    }
  } catch {
    // A replaced or inaccessible runtime must also invalidate cached evidence.
  }
  return undefined;
}

export function childEnvironment(source: NodeJS.ProcessEnv = process.env) {
  const env = { ...source };
  delete env.BUN_BE_BUN;
  return env;
}

export function supportedBun(version: string) {
  return (
    /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version) &&
    Bun.semver.satisfies(version, ">=1.5.0")
  );
}

// A version manager may leave its PATH shim unchanged when the selected
// Bun build changes. Probe it before both evidence lookup and the final fence.
export async function bunRuntime(signal: AbortSignal, deadline: number) {
  signal.throwIfAborted();
  const tool = bunTool();
  if (!tool) return;
  const timeout = remaining(deadline, 3000);
  try {
    const result = await guardProcess(
      Bun.spawn([tool.binary, "--revision"], {
        env: childEnvironment(),
        cwd: process.cwd(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      }),
      timeout,
      signal,
    );
    signal.throwIfAborted();
    const version = result.stdout.trim();
    if (!result.termination && !result.exitCode && supportedBun(version))
      return {
        ...tool,
        version,
        key: JSON.stringify([tool.identity, version]),
      };
  } catch {
    signal.throwIfAborted();
  }
}
