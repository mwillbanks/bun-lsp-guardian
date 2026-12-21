import { readFileSync, statSync } from "node:fs";
import { lintArgs, parseLint } from "./lint";
import { type bunRuntime, childEnvironment } from "../runtime";
import { guardProcess, remaining } from "../deadline";
import { isConfig, snapshot } from "../workspace/inventory";
import { dirname, join, relative, resolve } from "node:path";
import { openCompiler } from "./compiler";
import { frame, Frames } from "./client";
import {
  orderedWriter,
  readInput,
  reportTransportError,
  watchOutput,
  writeChunk,
} from "../transport";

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
let compiler: Awaited<ReturnType<typeof openCompiler>> | undefined;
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
async function typeDiagnostics(
  plan: Revision | undefined,
  signal: AbortSignal,
) {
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
    const current = compiler;
    compiler = undefined;
    await current.close();
    signal.throwIfAborted();
  }
  compiler ??= await openCompiler(root, signal);
  const openProjects = projectConfigs(root);
  const configured = performance.now();
  const { current, retained } = await compiler.update(
    openProjects,
    reset ? undefined : changed.map((p) => join(root, p)),
  );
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
    if (!retained) await current.dispose();
  }
}

export async function serveTypes(
  input?: AsyncIterable<Uint8Array>,
  write?: (value: Uint8Array) => Promise<number>,
  lifecycle: Pick<NodeJS.Process, "once" | "exit"> | undefined = input
    ? undefined
    : process,
) {
  // Keep reading EOF while serializing access to the native compiler.
  let tail = Promise.resolve();
  const lifetime = new AbortController();
  const output = orderedWriter<Uint8Array>(
    write ?? ((value) => writeChunk(process.stdout, value)),
    fail,
  );
  function stop() {
    output.close();
    lifetime.abort();
  }
  function fail(error: unknown) {
    reportTransportError(error);
    stop();
  }
  const unwatch = write ? undefined : watchOutput(stop, fail);
  async function reset() {
    const current = compiler;
    compiler = undefined;
    previous.clear();
    await current?.close().catch(reportTransportError);
  }
  const terminate = () => {
    stop();
    const deadline = setTimeout(() => lifecycle?.exit(1), 2000);
    void reset().then(() => {
      clearTimeout(deadline);
      lifecycle?.exit(0);
    });
  };
  lifecycle?.once("SIGTERM", terminate);
  const frames = new Frames();
  try {
    for await (const chunk of readInput(
      input ?? Bun.stdin.stream(),
      lifetime.signal,
    )) {
      for (const { id, method, params } of frames.push(chunk)) {
        if (lifetime.signal.aborted) break;
        if (id === undefined) continue;
        tail = tail
          .then(async () => {
            if (lifetime.signal.aborted) return;
            let reply;
            try {
              const result =
                method === "initialize"
                  ? { capabilities: {} }
                  : await typeDiagnostics(params?.plan, lifetime.signal);
              reply = { result };
            } catch (error) {
              if (lifetime.signal.aborted) return;
              await reset();
              reply = { error: { code: -32603, message: String(error) } };
            }
            if (!lifetime.signal.aborted)
              await output.send(frame({ jsonrpc: "2.0", id, ...reply }));
          })
          .catch(fail);
      }
    }
  } finally {
    stop();
    unwatch?.();
    if (lifecycle === process) process.off("SIGTERM", terminate);
    await reset();
    await tail;
  }
}

export async function lintDiagnostics(
  runtime: Awaited<ReturnType<typeof bunRuntime>>,
  metrics?: Record<string, unknown>,
  signal?: AbortSignal,
  deadline = Infinity,
): Promise<Diagnostic[]> {
  signal?.throwIfAborted();
  if (!runtime) throw Error("Bun lint requires Bun 1.5.0 or later on PATH");
  const options = {
    env: childEnvironment(),
    cwd: process.cwd(),
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  } as const;
  const timeout = remaining(deadline, 60000);
  const start = performance.now();
  const child = Bun.spawn([runtime.binary, ...lintArgs], options);
  const spawned = performance.now();
  const limit = 16 * 1024 * 1024;
  const { stdout, stderr, exitCode, termination } = await guardProcess(
    child,
    timeout,
    signal,
    { stdoutLimit: limit + 1 },
  );
  if (metrics) {
    metrics.version = runtime.version;
    metrics.spawnMs = spawned - start;
    metrics.executionMs = performance.now() - spawned;
    metrics.peakRss = child.resourceUsage()?.maxRSS;
    metrics.termination = termination;
  }
  signal?.throwIfAborted();
  if (termination) throw Error("Bun lint terminated: " + termination);
  if (stdout.length > limit)
    throw Error("Bun lint report exceeds output limit");
  if (!stdout.trim() || exitCode > 1)
    throw Error("Bun lint exit " + exitCode + ": " + stderr.slice(-2048));
  const parsing = performance.now();
  const { diagnostics, files } = parseLint(stdout, exitCode);
  if (metrics) {
    metrics.files = files;
    metrics.parseMs = performance.now() - parsing;
  }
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
      reason: String(error).slice(0, 4096),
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
