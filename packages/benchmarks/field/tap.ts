import { spawn } from "node:child_process";
import { appendFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { Transform } from "node:stream";
import { isRecord } from "./usage";

const [guardian, log] = process.argv.slice(2);
if (!guardian || !log) throw Error("Expected Guardian executable and log");
const meter: { snapshot(): string } = require(join(dirname(log), "meter.cjs"));
const requests = new Map<
  string | number,
  { scope: string; revision: string; started: number; scopeHash: string }
>();

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function summary(reply: unknown) {
  if (!isRecord(reply) || reply.isError) return {};
  const first = Array.isArray(reply.content) ? reply.content[0] : undefined;
  const value =
    (isRecord(reply._meta) ? reply._meta["guardian/evidence"] : undefined) ??
    reply.structuredContent ??
    (isRecord(first) && typeof first.text === "string"
      ? parse(first.text)
      : undefined);
  if (!isRecord(value)) return {};
  const result: Record<string, unknown> = {};
  for (const key of [
    "ownerId",
    "revision",
    "generation",
    "verifiedGeneration",
    "providersReused",
    "pending",
    "scopePending",
    "status",
    "workspaceStatus",
    "fingerprint",
    "runId",
    "executed",
    "lastRunMs",
  ]) {
    const field = value[key];
    if (
      typeof field === "string" ||
      typeof field === "number" ||
      typeof field === "boolean"
    )
      result[key] = field;
  }
  if (Array.isArray(value.executedFiles))
    result.executedFiles = value.executedFiles.filter(
      (file) => typeof file === "string",
    );
  const providers: Record<string, unknown> = {};
  if (isRecord(value.providers)) {
    for (const name of ["tests", "types", "lint"]) {
      const provider = value.providers[name];
      if (isRecord(provider) && typeof provider.state === "string")
        providers[name] = {
          state: provider.state,
          durationMs:
            typeof provider.durationMs === "number"
              ? provider.durationMs
              : undefined,
        };
    }
  }
  return {
    ...result,
    providers,
    coverage: Boolean(value.coverage) || "uncoveredLines" in value,
  };
}

// Keep framing and payload bytes intact, including split UTF-8 and CRLF.
function tap(
  observe: (message: Record<string, unknown>, id: string | number) => void,
) {
  let parts: Buffer[] = [];
  return new Transform({
    transform(chunk: Buffer, _, done) {
      let start = 0;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
        parts.push(chunk.subarray(start, i + 1));
        const line = Buffer.concat(parts);
        parts = [];
        const message = parse(line.toString());
        if (
          isRecord(message) &&
          (typeof message.id === "string" || typeof message.id === "number")
        )
          observe(message, message.id);
        this.push(line);
        start = i + 1;
      }
      if (start < chunk.length) parts.push(chunk.subarray(start));
      done();
    },
    flush(done) {
      done(null, Buffer.concat(parts));
    },
  });
}

// Guardian hashes its environment to find the shared owner. Keep transient
// OpenCode session variables out of the verifier, just like the parent client.
const [home, path, tmp] = process.argv.slice(4);
if (!home || !path) throw Error("Missing fixture environment");
const child = spawn(guardian, [], {
  stdio: ["pipe", "pipe", "inherit"],
  env: {
    HOME: home,
    PATH: path,
    TMPDIR: tmp || undefined,
    GUARDIAN_SHARED: "1",
  },
});
process.stdin
  .pipe(
    tap(({ method, params }, id) => {
      if (
        method !== "tools/call" ||
        !isRecord(params) ||
        !["get_status", "get_coverage", "force_run"].includes(
          String(params.name),
        )
      )
        return;
      const args = params.arguments;
      requests.set(id, {
        scope:
          isRecord(args) && typeof args.scope === "string"
            ? args.scope
            : "workspace",
        revision: meter.snapshot(),
        started: performance.timeOrigin + performance.now(),
        scopeHash: new Bun.CryptoHasher("sha256")
          .update(
            JSON.stringify([
              params.name,
              isRecord(args) ? (args.scope ?? "workspace") : "workspace",
              isRecord(args) && Array.isArray(args.files)
                ? [...args.files].sort()
                : [],
            ]),
          )
          .digest("hex"),
      });
    }),
  )
  .pipe(child.stdin);
child.stdout
  .pipe(
    tap((message, id) => {
      const request = requests.get(id);
      if (!request || "method" in message) return;
      requests.delete(id);
      const row = {
        id: String(id),
        ...request,
        result: {
          ...summary(message.result),
          started: request.started,
          finished: performance.timeOrigin + performance.now(),
          scopeHash: request.scopeHash,
          loadBytes: statSync(
            join(process.cwd(), "node_modules", ".field-loads"),
          ).size,
        },
      };
      appendFileSync(log, JSON.stringify(row) + "\n");
    }),
  )
  .pipe(process.stdout, { end: false });

for (const signal of ["SIGINT", "SIGTERM"] as const)
  process.once(signal, () => child.kill(signal));
child.once("close", (code) => {
  process.stdin.destroy();
  process.exitCode = code ?? 1;
});
