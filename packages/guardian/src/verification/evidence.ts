import { lintArgs } from "../lsp/lint";
import { bunTool } from "../runtime";
import type { RunResult } from "../test/results";

/** Process-local cache. Callers must declare all external inputs hermetic. */
export class Evidence {
  private entries = new Map<string, { result: RunResult; bytes: number }>();
  private bytes = 0;
  constructor(
    private maxEntries = 64,
    private maxBytes = 8 * 1024 * 1024,
  ) {}
  get(key: string) {
    const value = this.entries.get(key);
    if (!value) return;
    this.entries.delete(key);
    this.entries.set(key, value);
    return this.copy(value.result);
  }
  invalidate(files: string[]) {
    for (const [key, entry] of this.entries) {
      if (!files.some((file) => entry.result.outcomes.has(file))) continue;
      this.bytes -= entry.bytes;
      this.entries.delete(key);
    }
  }
  put(key: string, result: RunResult) {
    const bytes = Buffer.byteLength(
      JSON.stringify({ ...result, outcomes: [...result.outcomes] }),
    );
    if (bytes > this.maxBytes) return;
    const old = this.entries.get(key);
    if (old) this.bytes -= old.bytes;
    this.entries.delete(key);
    this.entries.set(key, { result: this.copy(result), bytes });
    this.bytes += bytes;
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      const first = this.entries.keys().next().value!;
      this.bytes -= this.entries.get(first)!.bytes;
      this.entries.delete(first);
    }
  }
  private copy(result: RunResult): RunResult {
    return {
      ...result,
      outcomes: new Map(result.outcomes),
      failures: result.failures.map((x) => ({ ...x })),
      identities: result.identities?.map((x) => ({ ...x })),
    };
  }
}
export function evidenceKey(
  fingerprint: string,
  suites: string[],
  covered: boolean,
  environment: Record<string, string | undefined>,
) {
  return Bun.SHA256.hash(
    JSON.stringify([
      fingerprint,
      [...suites].sort(),
      covered,
      Bun.version,
      lintArgs,
      process.execPath,
      bunTool(environment.PATH)?.identity,
      Object.entries(environment).sort(([a], [b]) => a.localeCompare(b)),
    ]),
    "hex",
  );
}
