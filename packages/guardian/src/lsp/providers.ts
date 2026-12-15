import { existsSync, readFileSync, statSync } from "node:fs";
import { isConfig, snapshot } from "../workspace/inventory";
import { dirname, join, relative, resolve } from "node:path";
import { API } from "typescript/unstable/async";
import { frame, Frames } from "./client";

export interface Diagnostic {
  server: string;
  file: string;
  line: number;
  column?: number;
  code?: string | number;
  severity: "error" | "warning" | "info";
  message: string;
}

// The native API opens only explicitly requested projects, not a solution's references.
function projectConfigs(root: string) {
  const files = new Set([join(root, "tsconfig.json")]);
  for (const path of files) {
    const config = Bun.JSONC.parse(readFileSync(path, "utf8")) as {
      references?: { path: string }[];
    };
    for (const ref of config.references ?? []) {
      const file = resolve(dirname(path), ref.path);
      files.add(
        statSync(file).isDirectory() ? join(file, "tsconfig.json") : file,
      );
    }
  }
  return [...files];
}
let compiler: API | undefined;
let previous = new Map<string, string>();
export interface Revision {
  generation: number;
  token: string;
  fingerprint: string;
  base?: string;
  reset: boolean;
  changed: string[];
}
let applied: string | undefined;
let previousLinks: string | undefined;
async function typeDiagnostics(plan?: Revision) {
  const start = performance.now();
  const root = process.cwd();
  const workspace = plan ? undefined : snapshot(root);
  const disk = workspace?.files;
  const links = workspace
    ? JSON.stringify([...(workspace.links ?? [])])
    : undefined;
  const changed =
    plan?.changed ??
    [...disk!.keys()].filter((path) => previous.get(path) !== disk!.get(path));
  const reset =
    !compiler ||
    (plan
      ? plan.reset || !applied || plan.base !== applied
      : previousLinks !== links ||
        !previous.size ||
        previous.size !== disk!.size ||
        changed.some((path) => !previous.has(path))) ||
    changed.some(isConfig);
  const inventory = performance.now();
  // invalidateAll alone retains deleted root files in TS 7.0.2.
  if (reset && compiler) {
    await compiler.close();
    compiler = undefined;
  }
  if (!compiler) {
    // Bundle the API client, but resolve the native compiler from the consumer.
    const { default: getExePath } = await import(
      join(root, "node_modules/typescript/lib/getExePath.js")
    );
    compiler = new API({ cwd: root, tsserverPath: getExePath() });
  }
  const openProjects = projectConfigs(root);
  const configured = performance.now();
  const current = await compiler.updateSnapshot({
    openProjects,
    fileChanges: reset
      ? undefined
      : { changed: changed.map((p) => join(root, p)) },
  });
  try {
    const updated = performance.now();
    let reads = 0;
    const results: Diagnostic[] = [];
    const projects = current.getProjects();
    if (!projects.length) throw Error("No configured TypeScript project");
    for (const { program } of projects) {
      const groups = await Promise.all([
        program.getConfigFileParsingDiagnostics(),
        program.getProgramDiagnostics(),
        program.getGlobalDiagnostics(),
        program.getSyntacticDiagnostics(),
        program.getSemanticDiagnostics(),
      ]);
      for (const d of groups.flat()) {
        const read = performance.now();
        const source = d.fileName
          ? await program.getSourceFile(d.fileName)
          : undefined;
        reads += performance.now() - read;
        results.push({
          server: "typescript",
          file: d.fileName ? relative(root, d.fileName) : "tsconfig.json",
          line:
            source && d.pos >= 0
              ? source.getLineAndCharacterOfPosition(d.pos).line + 1
              : 1,
          column:
            source && d.pos >= 0
              ? source.getLineAndCharacterOfPosition(d.pos).character + 1
              : 1,
          code: d.code,
          severity: d.category === 1 ? "error" : "warning",
          message: d.text,
        });
      }
    }
    previous = disk ?? new Map();
    previousLinks = links;
    applied = plan?.token;
    if (!plan) return results;
    const end = performance.now();
    const bytes = JSON.stringify(results).length;
    return {
      diagnostics: results,
      metrics: {
        reset,
        changed: changed.length,
        inventoryMs: inventory - start,
        configAndStartupMs: configured - inventory,
        updateMs: updated - configured,
        sourceReadMs: reads,
        diagnosticsMs: end - updated - reads,
        serializationMs: performance.now() - end,
        characters: bytes,
      },
    };
  } finally {
    await current.dispose();
  }
}

export async function serveTypes(
  input?: AsyncIterable<Uint8Array>,
  write = (value: Uint8Array) => Bun.write(Bun.stdout, value),
  lifecycle: Pick<NodeJS.Process, "once" | "exit"> | undefined = input
    ? undefined
    : process,
) {
  // A busy worker cannot read cancellation frames until the compiler responds.
  lifecycle?.once("SIGTERM", () => {
    const deadline = setTimeout(() => lifecycle.exit(1), 2000);
    void Promise.resolve(compiler?.close()).finally(() => {
      clearTimeout(deadline);
      lifecycle.exit(0);
    });
  });
  const frames = new Frames();
  for await (const chunk of input ?? Bun.stdin.stream()) {
    for (const { id, method, params } of frames.push(chunk)) {
      if (id === undefined) continue;
      try {
        const result =
          method === "initialize"
            ? { capabilities: {} }
            : await typeDiagnostics(params?.plan);
        await write(frame({ jsonrpc: "2.0", id, result }));
      } catch (error) {
        await compiler?.close().catch(() => {});
        compiler = undefined;
        previous.clear();
        await write(
          frame({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message: String(error) },
          }),
        );
      }
    }
  }
  await compiler?.close();
  compiler = undefined;
}

interface LintMessage {
  filename: string;
  labels?: { span?: { line?: number; column?: number } }[];
  code?: string;
  severity: string;
  message: string;
}

export const lintBinary = join(
  process.cwd(),
  "node_modules/.bin/oxlint" + (process.platform === "win32" ? ".cmd" : ""),
);
export async function lintDiagnostics(
  metrics?: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Diagnostic[]> {
  const binary = lintBinary;
  if (!existsSync(binary)) throw Error("Missing " + binary);
  const start = performance.now();
  const child = Bun.spawn(
    [binary, "--format=json", "--ignore-pattern", "**/node_modules/**", "."],
    {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      signal,
      killSignal: "SIGKILL",
      timeout: 60_000,
    },
  );
  if (metrics) metrics.spawnMs = performance.now() - start;
  const [stdout, stderr, exit] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (!stdout.trim())
    throw Error("Oxlint exit " + exit + ": " + stderr.slice(-2048));
  const report = JSON.parse(stdout);
  if (!Array.isArray(report.diagnostics) || !report.number_of_files)
    throw Error("No complete Oxlint report: " + stderr.slice(-2048));
  if (metrics) metrics.files = report.number_of_files;
  const diagnostics: Diagnostic[] = report.diagnostics.map(
    (d: LintMessage) => ({
      server: "oxlint",
      file: relative(process.cwd(), d.filename),
      line: d.labels?.[0]?.span?.line ?? 1,
      column: d.labels?.[0]?.span?.column ?? 1,
      severity: d.severity === "warning" ? "warning" : "error",
      code: d.code,
      message: d.message,
    }),
  );
  if (exit && !diagnostics.some((d) => d.severity === "error"))
    throw Error("Oxlint exit " + exit + ": " + stderr.slice(-2048));
  return diagnostics;
}

export interface Evidence {
  required: boolean;
  state: string;
  generation: number;
  durationMs: number;
  metrics?: Record<string, unknown>;
  reason?: string;
  diagnostics: Diagnostic[];
}

export async function check(
  enabled: boolean,
  generation: number,
  collect: () => Promise<Diagnostic[]>,
): Promise<Evidence> {
  const start = performance.now();
  if (!enabled)
    return {
      required: false,
      state: "DISABLED",
      generation,
      durationMs: 0,
      diagnostics: [],
    };
  try {
    const diagnostics = await collect();
    const state = diagnostics.some((d) => d.severity === "error")
      ? "FAIL"
      : "PASS";
    return {
      required: true,
      state,
      generation,
      durationMs: performance.now() - start,
      diagnostics,
    };
  } catch (error) {
    return {
      required: true,
      state: "UNAVAILABLE",
      generation,
      durationMs: performance.now() - start,
      diagnostics: [],
      reason: String(error),
    };
  }
}

export function verdict(providers: Evidence[]) {
  const required = providers.filter((p) => p.required);
  return (
    ["FAIL", "ERROR", "UNAVAILABLE", "RUNNING", "STALE"].find((state) =>
      required.some((p) => p.state === state),
    ) ??
    (required.length && required.every((p) => p.state === "PASS")
      ? "PASS"
      : "ERROR")
  );
}
