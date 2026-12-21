#!/usr/bin/env bun
import { join } from "node:path";
import { now } from "./src/deadline";
import {
  orderedWriter,
  readInput,
  reportTransportError,
  watchOutput,
  writeChunk,
} from "./src/transport";
import { Interests } from "./src/verification/interests";
import { EvidenceResources } from "./src/mcp/resources";
import { projectBrief } from "./src/mcp/receipts";
import { skillRequest } from "./src/mcp/skills";
import { createStreams } from "./src/mcp/subscriptions";
import { taskExtension, taskCapabilities } from "./src/mcp/tasks";
import { eventsExtension } from "./src/mcp/events";
import { RpcError } from "./src/mcp/protocol";
import { recorder, startAnalytics } from "./src/mcp/telemetry";
import { createDispatcher } from "./src/mcp/dispatch";
import { existsSync, statSync } from "node:fs";
import {
  serveShared,
  sharedVerifier,
  profileClock,
  VerificationQueue,
} from "./src/lsp/shared";
import { scheduleChecks } from "./src/lsp/scheduling";
import { Provider } from "./src/lsp/client";
import {
  check,
  lintDiagnostics,
  serveTypes,
  verdict,
  type Diagnostic,
  type Evidence,
} from "./src/lsp/providers";
import type { Revision } from "./src/lsp/providers";
import { gitExcludes, lintArgs } from "./src/lsp/lint";
import { bunRuntime, bunTool, missingRuntime } from "./src/runtime";

declare const GUARDIAN_COMPILED: boolean;
declare const GUARDIAN_TYPE_PROVIDER: string;
const native = typeof GUARDIAN_COMPILED !== "undefined" && GUARDIAN_COMPILED;
export async function serveMcp(
  input?: AsyncIterable<Uint8Array>,
  send?: (message: object) => Promise<number>,
  lifecycle: Pick<NodeJS.Process, "once" | "exit"> | undefined = input
    ? undefined
    : process,
  serial = false,
) {
  // Source sessions can run under a compiled Guardian acting as Bun.
  // Session clears BUN_BE_BUN for native children, so select Bun explicitly here.
  const executable =
    !native && process.env.BUN_BE_BUN
      ? (Bun.which("bun") ?? "bun")
      : process.execPath;
  const tests = new Provider(
    native
      ? [process.execPath, "--guardian-lsp", "--bridged"]
      : [executable, join(import.meta.dir, "bun-test-lsp.ts"), "--bridged"],
  );
  const types = new Provider(
    typeof GUARDIAN_TYPE_PROVIDER === "string"
      ? () => {
          const tool = bunTool();
          if (!tool)
            throw Error("Guardian types require Bun 1.5.0 or later on PATH");
          return [
            tool.binary,
            "--no-env-file",
            "--config=/dev/null",
            "-e",
            GUARDIAN_TYPE_PROVIDER,
          ];
        }
      : [executable, ...(native ? [] : [import.meta.path]), "--guardian-types"],
  );

  interface TestResult extends Record<string, unknown> {
    status: string;
    generation: number;
    verifiedGeneration: number | null;
    fingerprint: string;
    workspaceStatus?: string;
    reason?: string;
    failingTests: {
      file: string;
      line: number;
      message: string;
      test: string;
    }[];
  }

  let cache:
    | { token: string; tools: string; lint: Evidence; types: Evidence }
    | undefined;
  type Runtime = Awaited<ReturnType<typeof bunRuntime>>;
  function toolKey(runtime: Runtime) {
    return JSON.stringify([
      process.env.GUARDIAN_TYPES,
      process.env.GUARDIAN_LINT,
      process.env.GUARDIAN_TOOL_ROOT,
      Bun.version,
      lintArgs,
      runtime,
      runtime && process.env.GUARDIAN_LINT !== "off" && gitExcludes(),
      ...[
        join(
          process.env.GUARDIAN_TOOL_ROOT || ".",
          "node_modules/typescript/package.json",
        ),
      ].map((path) => {
        try {
          const s = statSync(path, { bigint: true });
          return [s.ino, s.ctimeNs, s.size].join(":");
        } catch {
          return null;
        }
      }),
    ]);
  }

  async function collect(
    runtime: Runtime,
    plan: Revision,
    signal: AbortSignal,
    deadline: number,
  ): Promise<readonly [Evidence, Evidence]> {
    const lintMetrics = {},
      typeMetrics = {};
    const [lint, typesResult] = await Promise.all([
      check(process.env.GUARDIAN_LINT !== "off", plan.generation, () =>
        lintDiagnostics(runtime, lintMetrics, signal, deadline),
      ),
      check(process.env.GUARDIAN_TYPES !== "off", plan.generation, async () => {
        for (const path of [
          join(
            process.env.GUARDIAN_TOOL_ROOT || ".",
            "node_modules/typescript",
          ),
          "tsconfig.json",
        ])
          if (!existsSync(path)) {
            types.close();
            throw Error("Missing " + path);
          }
        const response = await types.request<{
          diagnostics: Diagnostic[];
          metrics: object;
        }>("guardian/check", { plan }, signal, deadline);
        Object.assign(typeMetrics, response.metrics);
        return response.diagnostics;
      }),
    ]);
    return [
      { ...lint, metrics: lintMetrics },
      { ...typesResult, metrics: typeMetrics },
    ] as const;
  }

  async function verify(method: string, args: object, signal: AbortSignal) {
    const start = performance.now();
    const deadline =
      "deadline" in args && typeof args.deadline === "number"
        ? args.deadline
        : now() + 88_000;
    const epoch = interests.epoch;
    try {
      if (method === "bunTest/coverage")
        return await tests.request<TestResult>(method, args, signal, deadline);
      const runtime = await bunRuntime(signal, deadline);
      if (!runtime) throw Error(missingRuntime);
      const key = toolKey(runtime);
      if (
        cache &&
        (cache.tools !== key || (cache.types.required && !types.active))
      ) {
        types.close();
        cache = undefined;
      }
      const plan = await tests.request<Revision>(
        "bunTest/prepare",
        { base: cache?.token, runtime: runtime.key },
        signal,
        deadline,
      );
      if (!plan?.token || !plan.fingerprint) throw Error("Invalid preparation");
      const reuse =
        method === "bunTest/status" &&
        cache?.token === plan.token &&
        cache.tools === key;
      const prepared = performance.now();
      const testRequest = () =>
        tests
          .request<TestResult>(
            method,
            { ...args, preparedGeneration: plan.generation, token: plan.token },
            signal,
            deadline,
          )
          .then((result) => ({ result, elapsed: performance.now() - start }));
      const [{ result, elapsed }, [lint, typeCheck]] = await scheduleChecks(
        testRequest,
        () =>
          reuse && cache
            ? ([
                { ...cache.lint, durationMs: 0, metrics: undefined },
                { ...cache.types, durationMs: 0, metrics: undefined },
              ] as const)
            : collect(runtime, plan, signal, deadline),
        process.env.GUARDIAN_SERIAL_PROVIDERS === "1",
      );
      if (!result?.status) throw Error("Invalid test LSP result");
      const testEvidence: Evidence = {
        required: true,
        state: result.status,
        generation: result.generation,
        durationMs: elapsed,
        reason: result.reason,
        diagnostics: result.failingTests.map((d) => ({
          server: "bun:test",
          file: d.file,
          line: d.line + 1,
          severity: "error",
          message: d.message,
          code: d.test,
        })),
      };
      const providers = { tests: testEvidence, lint, types: typeCheck };
      const all: Evidence[] = Object.values(providers);
      const checked = performance.now();
      // A version-manager shim can edit the project. Fence after its last run.
      const finalRuntime = await bunRuntime(signal, deadline);
      const fence = await tests.request<Revision>(
        "bunTest/fence",
        { runtime: finalRuntime?.key },
        signal,
        deadline,
      );
      const stale =
        epoch !== interests.epoch ||
        result.status === "STALE" ||
        result.generation !== plan.generation ||
        result.fingerprint !== plan.fingerprint ||
        (typeCheck.required &&
          typeCheck.state !== "UNAVAILABLE" &&
          !types.active) ||
        fence.token !== plan.token ||
        fence.fingerprint !== plan.fingerprint ||
        key !== toolKey(finalRuntime);
      if (stale) {
        cache = undefined;
        types.close();
        for (const p of all)
          if (p.required) {
            p.state = "STALE";
            p.reason = "Workspace changed during verification";
            p.diagnostics = [];
          }
      } else if ([lint, typeCheck].some((p) => p.state === "UNAVAILABLE"))
        cache = undefined;
      else cache = { token: plan.token, tools: key, lint, types: typeCheck };
      const status = verdict(all);
      // An empty or invalid selection says nothing about other suites.
      const emptySelection =
        result.selected === 0 &&
        result.status === "ERROR" &&
        [lint, typeCheck].every((p) => !p.required || p.state === "PASS");
      const workspaceStatus = stale
        ? "STALE"
        : status !== "PASS" && !emptySelection
          ? status
          : (result.workspaceStatus ?? status);
      return {
        ...result,
        status,
        workspaceStatus,
        providers,
        providersReused: reuse,
        ...(process.env.GUARDIAN_PROFILE === "1"
          ? {
              timing: {
                prepare: prepared - start,
                checks: checked - prepared,
                fence: performance.now() - checked,
              },
            }
          : {}),
        ...(stale
          ? {
              reason: "Workspace changed during verification",
              failingTests: [],
              identities: [],
            }
          : {}),
        verifiedGeneration:
          status === "PASS" || status === "FAIL"
            ? result.verifiedGeneration
            : null,
        activeLsps: ["bun:test", "bun:lint", "typescript"].filter((_, i) =>
          ["PASS", "FAIL", "RUNNING", "STALE"].includes(all[i].state),
        ),
        diagnostics: all.flatMap((p) => p.diagnostics),
      };
    } catch (error) {
      cache = undefined;
      types.close();
      signal.throwIfAborted();
      const reason = String(error);
      const unavailable = (required: boolean) => ({
        state: required ? "UNAVAILABLE" : "DISABLED",
        required,
        generation: -1,
        durationMs: 0,
        reason,
        diagnostics: [],
      });
      return {
        status: "UNAVAILABLE",
        workspaceStatus: "UNAVAILABLE",
        generation: -1,
        verifiedGeneration: null,
        reason,
        diagnostics: [],
        executedFiles: [],
        providers: {
          tests: unavailable(true),
          lint: unavailable(process.env.GUARDIAN_LINT !== "off"),
          types: unavailable(process.env.GUARDIAN_TYPES !== "off"),
        },
      };
    }
  }

  const ownerId = crypto.randomUUID();
  const details = new Map<string, string>();
  let retained = 0;

  // Runs in the owner (or directly in standalone mode). A lookup never enters verify.
  async function handle(
    method: string,
    args: object,
    signal: AbortSignal,
    subscriber: AbortSignal,
  ): Promise<Record<string, unknown>> {
    if (method === "details") {
      const id = "id" in args ? args.id : undefined;
      return { text: typeof id === "string" ? details.get(id) : undefined };
    }
    const result = await verify(method, args, signal);
    subscriber.throwIfAborted();
    const revision = "fingerprint" in result ? result.fingerprint : null;
    const value = { ...result, ownerId, revision };
    if (
      method !== "bunTest/status" ||
      !("compact" in args && args.compact === true)
    )
      return value;
    const encoded = JSON.stringify(value);
    const size = Buffer.byteLength(encoded);
    if (size > 4_000_000) return value;
    while (
      details.size &&
      (details.size >= 16 || retained + size > 4_000_000)
    ) {
      const oldest = details.keys().next().value!;
      retained -= Buffer.byteLength(details.get(oldest)!);
      details.delete(oldest);
    }
    const id = crypto.randomUUID();
    details.set(id, encoded);
    retained += size;
    return { ...value, id };
  }

  // Diagnostic deltas belong to the requesting stdio client, not its shared owner.
  const history = new Map<string, Map<string, Diagnostic>>();
  function compact(
    value: Record<string, unknown>,
    args: { files?: string[] },
    modern: boolean,
  ) {
    const key = JSON.stringify(args.files?.slice().sort() ?? []);
    const prior =
      (!modern && history.get(key)) || new Map<string, Diagnostic>();
    const current = new Map(
      (value.diagnostics as Diagnostic[]).map((d) => [JSON.stringify(d), d]),
    );
    const valid =
      value.verifiedGeneration !== null &&
      Object.values(value.providers as Record<string, Evidence>).every(
        (p) => !p.required || ["PASS", "FAIL"].includes(p.state),
      );
    if (valid && !modern) {
      history.delete(key);
      if (history.size >= 16) history.delete(history.keys().next().value!);
      history.set(key, current);
    }
    const delta = (a: Map<string, Diagnostic>, b: Map<string, Diagnostic>) =>
      [...a].filter(([k]) => !b.has(k)).map(([, v]) => v);
    const {
      status,
      workspaceStatus,
      generation,
      verifiedGeneration,
      scope,
      reason,
      selected,
      executed,
      reused,
      pending,
      selectionReason,
      providersReused,
    } = value;
    return {
      id: value.id,
      ownerId: value.ownerId,
      queueMs: value.queueMs,
      revision: value.revision,
      status,
      workspaceStatus,
      generation,
      verifiedGeneration,
      scope,
      reason,
      selected,
      executed,
      reused,
      pending,
      selectionReason,
      skippedTargets: value.skippedTargets,
      providersReused,
      providers: Object.fromEntries(
        Object.entries(value.providers as Record<string, Evidence>).map(
          ([name, p]) => [
            name,
            {
              state: p.state,
              reason: p.reason,
              required: p.required,
              durationMs: p.durationMs,
            },
          ],
        ),
      ),
      diagnosticCount: current.size,
      added: delta(current, prior),
      cleared: valid ? delta(prior, current) : [],
    };
  }

  const entry = native ? process.execPath : import.meta.path;
  const shared =
    process.env.GUARDIAN_SHARED === "1" &&
    !process.argv.includes("--guardian-owner") &&
    !process.argv.includes("--guardian-types")
      ? sharedVerifier(entry, native ? [entry] : [executable, entry])
      : undefined;
  const interests = new Interests(ownerId, async (signal) => {
    await tests.request("bunTest/prepare", {}, signal);
  });
  tests.onDisconnect = () => {
    cache = undefined;
    if (!lifetime.signal.aborted) interests.disconnect();
  };
  tests.onInvalidate = (file, affected) => interests.invalidate(file, affected);
  const verifier =
    shared ?? new VerificationQueue(handle, interests, profileClock());
  const lifetime = new AbortController();
  const resources = new EvidenceResources();
  const streams = createStreams({
    start: (auto, signal) =>
      verifier.subscribe(
        (value, files) => streams.publish(value, files),
        signal ?? lifetime.signal,
        auto,
      ),
    accepts: (uri) => resources.accepts(uri),
    matches: (uri, result, files) => resources.update(uri, result, files),
  });
  const localAnalytics =
    shared || process.argv.some((a) => a.startsWith("--guardian-"))
      ? undefined
      : startAnalytics();
  const analytics =
    shared && process.env.GUARDIAN_TELEMETRY === "1"
      ? recorder(shared.analytics)
      : localAnalytics;
  function fail(error: unknown) {
    if (lifetime.signal.aborted) return;
    reportTransportError(error);
    stop();
  }
  const output = orderedWriter<object>(
    send ??
      ((message) => writeChunk(process.stdout, JSON.stringify(message) + "\n")),
    fail,
  );
  const { dispatch, stop: stopRequests } = createDispatcher({
    analytics,
    build: native ? "compiled" : "source",
    send: output.send,
    initialize: () => shared?.initialize(),
    request: (method, args, signal) =>
      verifier.request(method, { ...args, deadline: now() + 88_000 }, signal),
    compact,
    capabilities: {
      resources: {},
      extensions: {
        [eventsExtension]: {},
        [taskExtension]: taskCapabilities,
        "io.modelcontextprotocol/skills": { directoryRead: true },
      },
    },
    legacyCapabilities: { resources: { subscribe: true } },
    async extension(ctx, emit) {
      if (
        ctx.method.startsWith("events/") &&
        !Object.hasOwn(ctx.extensions, eventsExtension)
      )
        return;
      if (
        (ctx.method.startsWith("skills/") ||
          ctx.method === "resources/directory/read") &&
        !Object.hasOwn(ctx.extensions, "io.modelcontextprotocol/skills")
      )
        return;
      if (
        ctx.method === "resources/read" &&
        typeof ctx.params.uri === "string"
      ) {
        const result = resources.read(ctx.params.uri, ctx.modern);
        if (result) return result;
      }
      let skill;
      try {
        skill = skillRequest(ctx.method, ctx.params);
      } catch (error) {
        if (error instanceof RangeError)
          throw new RpcError(-32602, error.message);
        throw error;
      }
      return skill ?? (await streams.extension(ctx, emit));
    },
    format(ctx, value, args) {
      if (!args.brief) return;
      const saved = resources.save(
        value,
        args.files as string[] | undefined,
        typeof args.baseline === "string" ? args.baseline : undefined,
      );
      return projectBrief(ctx.version, value, {
        ...compact(value, args, true),
        ...saved,
        files: args.files,
      });
    },
  });

  function stop() {
    if (lifetime.signal.aborted) return;
    output.close();
    lifetime.abort();
    interests.close();
    streams.close();
    stopRequests();
    shared?.close();
    tests.close();
    types.close();
  }

  if (process.argv.includes("--guardian-lsp")) {
    await (await import("./bun-test-lsp")).serveLsp();
  } else if (process.argv.includes("--guardian-types")) {
    await serveTypes();
  } else if (process.argv.includes("--guardian-owner")) {
    await serveShared(entry, handle, stop, undefined, interests);
  } else {
    const unwatch = send ? undefined : watchOutput(stop, fail);
    const terminate = () => {
      stop();
      void finish().then(() => lifecycle?.exit(0));
    };
    async function finish() {
      await Promise.all([localAnalytics?.close(), tests.exited, types.exited]);
    }
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      lifecycle?.once(signal, terminate);
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of readInput(
        input ?? Bun.stdin.stream(),
        lifetime.signal,
      )) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (line) await dispatch(line, serial);
          if (lifetime.signal.aborted) break;
        }
      }
    } finally {
      stop();
      unwatch?.();
      if (lifecycle === process) {
        process.off("SIGTERM", terminate);
        process.off("SIGINT", terminate);
      }
      await finish();
    }
  }
}

if (import.meta.main) {
  if (process.argv[2] === "skills") {
    const { skills } = await import("./src/intent");
    console.log(skills(process.argv.slice(3), process.cwd()));
  } else if (process.argv[2] && !process.argv[2].startsWith("--guardian-")) {
    const { command } = await import("./src/cli/index");
    try {
      if (process.argv[2] === "status") process.env.GUARDIAN_SHARED ??= "1";
      const result = await command(process.argv.slice(2), serveMcp);
      console.log(
        typeof result === "string" ? result : JSON.stringify(result, null, 2),
      );
      if (
        result &&
        typeof result === "object" &&
        (("ok" in result && !result.ok) ||
          ("status" in result && result.status !== "PASS"))
      )
        process.exitCode = 1;
    } catch (error) {
      console.error(
        error instanceof SyntaxError
          ? "Invalid configuration syntax"
          : String(error),
      );
      process.exitCode = 1;
    }
  } else await serveMcp();
}
