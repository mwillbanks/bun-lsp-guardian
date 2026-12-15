#!/usr/bin/env bun
import { join } from "node:path";
import { existsSync, statSync } from "node:fs";
import {
  serveShared,
  sharedVerifier,
  VerificationQueue,
} from "./src/lsp/shared";
import { scheduleChecks } from "./src/lsp/scheduling";
import { Provider } from "./src/lsp/client";
import {
  check,
  lintBinary,
  lintDiagnostics,
  serveTypes,
  verdict,
  type Diagnostic,
  type Evidence,
} from "./src/lsp/providers";
import type { Revision } from "./src/lsp/providers";

declare const GUARDIAN_COMPILED: boolean;
const native = typeof GUARDIAN_COMPILED !== "undefined" && GUARDIAN_COMPILED;
export async function serveMcp(
  input?: AsyncIterable<Uint8Array>,
  send = (message: object) =>
    Bun.write(Bun.stdout, JSON.stringify(message) + "\n"),
  lifecycle: Pick<NodeJS.Process, "once" | "exit"> | undefined = input
    ? undefined
    : process,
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
  const types = new Provider([
    executable,
    ...(native ? [] : [import.meta.path]),
    "--guardian-types",
  ]);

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
  function toolKey() {
    return JSON.stringify([
      process.env.GUARDIAN_TYPES,
      process.env.GUARDIAN_LINT,
      ...[
        lintBinary,
        "node_modules/typescript/package.json",
        "node_modules/oxlint/package.json",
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
    plan: Revision,
    signal: AbortSignal,
  ): Promise<readonly [Evidence, Evidence]> {
    const lintMetrics = {},
      typeMetrics = {};
    const [lint, typesResult] = await Promise.all([
      check(process.env.GUARDIAN_LINT !== "off", plan.generation, () =>
        lintDiagnostics(lintMetrics, signal),
      ),
      check(process.env.GUARDIAN_TYPES !== "off", plan.generation, async () => {
        for (const path of ["node_modules/typescript", "tsconfig.json"])
          if (!existsSync(path)) {
            types.close();
            throw Error("Missing " + path);
          }
        const response = await types.request<{
          diagnostics: Diagnostic[];
          metrics: object;
        }>("guardian/check", { plan }, signal);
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
    try {
      if (method === "bunTest/coverage")
        return await tests.request<TestResult>(method, args, signal);
      const key = toolKey();
      if (
        cache &&
        (cache.tools !== key || (cache.types.required && !types.active))
      ) {
        types.close();
        cache = undefined;
      }
      const plan = await tests.request<Revision>(
        "bunTest/prepare",
        { base: cache?.token },
        signal,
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
            : collect(plan, signal),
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
      const fence = await tests.request<Revision>("bunTest/fence", {}, signal);
      const stale =
        result.status === "STALE" ||
        result.generation !== plan.generation ||
        result.fingerprint !== plan.fingerprint ||
        (typeCheck.required &&
          typeCheck.state !== "UNAVAILABLE" &&
          !types.active) ||
        fence.token !== plan.token ||
        fence.fingerprint !== plan.fingerprint ||
        key !== toolKey();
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
      const workspaceStatus = stale
        ? "STALE"
        : status !== "PASS"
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
        activeLsps: ["bun:test", "oxlint", "typescript"].filter((_, i) =>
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
  function compact(value: Record<string, unknown>, args: { files?: string[] }) {
    const key = JSON.stringify(args.files?.slice().sort() ?? []);
    const prior = history.get(key) ?? new Map<string, Diagnostic>();
    const current = new Map(
      (value.diagnostics as Diagnostic[]).map((d) => [JSON.stringify(d), d]),
    );
    const valid =
      value.verifiedGeneration !== null &&
      Object.values(value.providers as Record<string, Evidence>).every(
        (p) => !p.required || ["PASS", "FAIL"].includes(p.state),
      );
    if (valid) {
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
  const tools = [
    {
      name: "get_details",
      method: "details",
      description:
        "Retrieve an earlier compact result by owner-issued ID. Historical, not a new verification.",
    },
    {
      name: "get_status",
      method: "bunTest/status",
      description:
        "Check the workspace or pass scope affected and nonempty files for affected tests only.",
    },
    {
      name: "get_coverage",
      method: "bunTest/coverage",
      description: "Get uncovered lines from matching coverage evidence.",
    },
    {
      name: "force_run",
      method: "bunTest/run",
      description: "Verify selected files or the entire workspace.",
    },
  ];

  const verifier = shared ?? new VerificationQueue(handle);
  const requests = new Map<string | number, AbortController>();
  let stopping = false;

  async function dispatch(line: string) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      return send({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
    }
    const id = req?.id ?? null;
    const fail = (code: number, message: string) =>
      send({ jsonrpc: "2.0", id, error: { code, message } });
    const reply = (result: unknown) => send({ jsonrpc: "2.0", id, result });
    if (req?.jsonrpc !== "2.0" || typeof req.method !== "string")
      return fail(-32600, "Invalid request");
    if (req.id === undefined) {
      if (req.method === "notifications/cancelled")
        requests.get(req.params?.requestId)?.abort();
      return;
    }
    if (req.method === "initialize") {
      try {
        await shared?.initialize();
      } catch (error) {
        return fail(-32603, String(error));
      }
      return reply({
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "mcp-lsp-bridge", version: "1.0.0" },
      });
    }
    if (req.method === "ping") return reply({});
    if (req.method === "tools/list")
      return reply({
        tools: tools.map(({ name, description }) => ({
          name,
          description,
          inputSchema: {
            type: "object",
            additionalProperties: false,
            ...(name === "get_details"
              ? {
                  required: ["id"],
                  properties: { id: { type: "string", minLength: 1 } },
                }
              : {
                  properties: {
                    files: {
                      type: "array",
                      items: { type: "string", minLength: 1 },
                      ...(name === "get_status" ? { minItems: 1 } : {}),
                    },
                    ...(name === "get_status"
                      ? {
                          scope: { enum: ["affected"] },
                          compact: { type: "boolean" },
                        }
                      : {}),
                  },
                }),
          },
        })),
      });
    if (req.method !== "tools/call") return fail(-32601, "Method not found");
    const tool = tools.find((t) => t.name === req.params?.name);
    if (!tool) return fail(-32602, "Unknown tool");
    const args = req.params.arguments === undefined ? {} : req.params.arguments;
    if (tool.name === "get_details") {
      if (
        !args ||
        typeof args.id !== "string" ||
        !args.id ||
        Object.keys(args).length !== 1
      )
        return fail(-32602, "Unknown or expired detail ID");
    } else if (
      !args ||
      typeof args !== "object" ||
      Array.isArray(args) ||
      Object.keys(args).some(
        (key) =>
          key !== "files" &&
          (tool.name !== "get_status" || !["compact", "scope"].includes(key)),
      ) ||
      ("compact" in args && typeof args.compact !== "boolean") ||
      (tool.name === "get_status" &&
        ("files" in args || "scope" in args) &&
        (args.scope !== "affected" || !args.files?.length)) ||
      ("files" in args &&
        (!Array.isArray(args.files) ||
          args.files.some(
            (file: unknown) =>
              typeof file !== "string" || !file.trim() || file.includes("\0"),
          )))
    )
      return fail(-32602, "Invalid tool arguments");
    if (requests.has(id)) return fail(-32600, "Duplicate request ID");
    const controller = new AbortController();
    requests.set(id, controller);
    void verifier
      .request(tool.method, args, controller.signal)
      .then(async (value) => {
        if (stopping || controller.signal.aborted) return;
        if (tool.name === "get_details") {
          if (typeof value.text !== "string") {
            await fail(-32602, "Unknown or expired detail ID");
            return;
          }
          await reply({ content: [{ type: "text", text: value.text }] });
          return;
        }
        await reply({
          content: [
            {
              type: "text",
              text: JSON.stringify(
                args.compact && value.id ? compact(value, args) : value,
              ),
            },
          ],
        });
      })
      .catch(async (error) => {
        if (!stopping && !controller.signal.aborted)
          await fail(-32603, String(error));
      })
      .finally(() => requests.delete(id));
  }

  function stop() {
    stopping = true;
    for (const controller of requests.values()) controller.abort();
    shared?.close();
    tests.close();
    types.close();
  }

  if (process.argv.includes("--guardian-lsp")) {
    await (await import("./bun-test-lsp")).serveLsp();
  } else if (process.argv.includes("--guardian-types")) {
    await serveTypes();
  } else if (process.argv.includes("--guardian-owner")) {
    await serveShared(entry, handle, stop);
  } else {
    for (const signal of ["SIGTERM", "SIGINT"] as const) {
      lifecycle?.once(signal, () => {
        stop();
        lifecycle.exit(0);
      });
    }
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for await (const chunk of input ?? Bun.stdin.stream()) {
        buffer += decoder.decode(chunk, { stream: true });
        let end;
        while ((end = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, end).trim();
          buffer = buffer.slice(end + 1);
          if (line) await dispatch(line);
        }
      }
    } finally {
      stop();
    }
  }
}

if (import.meta.main) {
  if (process.argv[2] === "skills") {
    const { skills } = await import("./src/intent");
    console.log(skills(process.argv.slice(3), process.cwd()));
  } else await serveMcp();
}
